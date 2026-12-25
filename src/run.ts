import {
  chmodSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type * as TS from "typescript";
import { createUnifiedDiff } from "./diff.js";
import { applyEdits, lineCol, OffsetMap } from "./edits.js";
import { CodemodError } from "./errors.js";
import { collectManualFindings } from "./manual.js";
import {
  hasPathSegment,
  isInsideDir,
  loadProject,
  toPosixPath,
  toRelativePosixPath,
} from "./project.js";
import {
  buildReport,
  compareOrdinal,
  type FileReportInput,
  makeUnitId,
} from "./report.js";
import { analyzeAssertions } from "./transforms/assertions.js";
import { analyzeEnums } from "./transforms/enums.js";
import { analyzeParamProps } from "./transforms/params.js";
import type {
  Change,
  CodemodReport,
  Finding,
  RunOptions,
  TransformName,
} from "./types.js";
import type { Analyzer, Edit, RawFinding, StageContext, Unit } from "./units.js";
import { diagnosticKeys, OverlayHost, verifyUnits } from "./verify.js";

const ALL_TRANSFORMS: readonly TransformName[] = [
  "enums",
  "parameter-properties",
  "angle-bracket-assertions",
];
const TRANSFORM_SET: ReadonlySet<string> = new Set<string>(ALL_TRANSFORMS);
const DTS_EXT_RE = /\.d\.[cm]?ts$/i;

export interface ValidatedRunOptions {
  readonly cwd: string;
  readonly project: string | undefined;
  readonly paths: readonly string[] | undefined;
  readonly transforms: readonly TransformName[];
  readonly write: boolean;
  readonly verify: boolean;
  readonly contextLines: number;
  readonly includeDiff: boolean;
}

/** Validates and normalizes a `transforms` option into canonical deduplicated order. */
export function validateTransforms(rawTransforms: unknown): TransformName[] {
  if (rawTransforms === undefined) {
    return [...ALL_TRANSFORMS];
  }
  if (!Array.isArray(rawTransforms)) {
    throw new CodemodError("USAGE", "Option 'transforms' must be an array");
  }
  const selected = new Set<TransformName>();
  for (const name of rawTransforms) {
    if (typeof name !== "string" || !TRANSFORM_SET.has(name)) {
      throw new CodemodError(
        "USAGE",
        `Unknown transform '${String(name)}'; expected one of: ${ALL_TRANSFORMS.join(", ")}`,
      );
    }
    selected.add(name as TransformName);
  }
  return ALL_TRANSFORMS.filter((t) => selected.has(t));
}

/** Validates and normalizes `RunOptions`, throwing `CodemodError("USAGE")` on invalid values. */
export function validateRunOptions(options?: RunOptions): ValidatedRunOptions {
  if (options !== undefined && (typeof options !== "object" || options === null)) {
    throw new CodemodError("USAGE", "Options must be an object");
  }

  const raw = options ?? {};

  if (raw.cwd !== undefined && (typeof raw.cwd !== "string" || raw.cwd.trim() === "")) {
    throw new CodemodError("USAGE", "Option 'cwd' must be a non-empty string");
  }
  const cwd = raw.cwd ?? process.cwd();

  if (
    raw.project !== undefined &&
    (typeof raw.project !== "string" || raw.project.trim() === "")
  ) {
    throw new CodemodError("USAGE", "Option 'project' must be a non-empty string");
  }

  let paths: readonly string[] | undefined;
  if (raw.paths !== undefined) {
    if (!Array.isArray(raw.paths)) {
      throw new CodemodError("USAGE", "Option 'paths' must be an array of strings");
    }
    const validatedPaths: string[] = [];
    for (const entry of raw.paths) {
      if (typeof entry !== "string" || entry.trim() === "") {
        throw new CodemodError("USAGE", "Each entry in 'paths' must be a non-empty string");
      }
      validatedPaths.push(entry);
    }
    paths = validatedPaths;
  }

  if (raw.write !== undefined && typeof raw.write !== "boolean") {
    throw new CodemodError("USAGE", "Option 'write' must be a boolean");
  }
  const write = raw.write ?? false;

  if (raw.verify !== undefined && typeof raw.verify !== "boolean") {
    throw new CodemodError("USAGE", "Option 'verify' must be a boolean");
  }
  const verify = raw.verify ?? true;

  if (raw.includeDiff !== undefined && typeof raw.includeDiff !== "boolean") {
    throw new CodemodError("USAGE", "Option 'includeDiff' must be a boolean");
  }
  const includeDiff = raw.includeDiff ?? !write;

  if (raw.contextLines !== undefined) {
    if (
      typeof raw.contextLines !== "number" ||
      !Number.isInteger(raw.contextLines) ||
      raw.contextLines < 0 ||
      raw.contextLines > 50
    ) {
      throw new CodemodError(
        "USAGE",
        `Invalid contextLines: ${String(raw.contextLines)}; expected an integer between 0 and 50`,
      );
    }
  }
  const contextLines = raw.contextLines ?? 3;

  const transforms = validateTransforms(raw.transforms);

  if (transforms.length === 0 && write) {
    throw new CodemodError("USAGE", "Cannot use 'write' with an empty 'transforms' list");
  }

  return {
    cwd,
    project: raw.project,
    paths,
    transforms,
    write,
    verify,
    contextLines,
    includeDiff,
  };
}

export interface StageProjectLike {
  readonly ts: typeof TS;
  readonly cwd: string;
  readonly options: TS.CompilerOptions;
  readonly rootNames: readonly string[];
  readonly eligible: ReadonlySet<string>;
  inScope(file: string): boolean;
  readonly syntaxErrorFiles: ReadonlyMap<string, TS.DiagnosticWithLocation>;
  readonly program: TS.Program;
  createProgram(host?: TS.CompilerHost, oldProgram?: TS.Program): TS.Program;
}

export interface RunStagesInput {
  readonly project: StageProjectLike;
  readonly host: OverlayHost;
  readonly originalTexts: ReadonlyMap<string, string>;
  readonly initialProgram: TS.Program;
  readonly transforms: readonly TransformName[];
  readonly verify: boolean;
}

export interface RunStagesResult {
  readonly finalProgram: TS.Program;
  readonly finalTexts: Map<string, string>;
  readonly changesByFile: Map<string, Change[]>;
  readonly skippedByFile: Map<string, Finding[]>;
  readonly manualByFile: Map<string, Finding[]>;
  readonly verifyRollbacks: number;
  readonly remainingViolations: number;
}

const ANALYZERS: Readonly<Record<TransformName, Analyzer>> = {
  enums: analyzeEnums,
  "parameter-properties": analyzeParamProps,
  "angle-bracket-assertions": analyzeAssertions,
};

function pushToMapArray<V>(map: Map<string, V[]>, key: string, value: V): void {
  const existing = map.get(key);
  if (existing !== undefined) {
    existing.push(value);
  } else {
    map.set(key, [value]);
  }
}

function flattenOneLine(ts: typeof TS, messageText: string | TS.DiagnosticMessageChain): string {
  const raw = ts.flattenDiagnosticMessageText(messageText, " ");
  return raw.replace(/\s*[\r\n]+\s*/g, " ").trim();
}

function mapRawFindingToOriginal(
  raw: RawFinding,
  originalTexts: ReadonlyMap<string, string>,
  currentTexts: ReadonlyMap<string, string>,
  offsetMaps: ReadonlyMap<string, OffsetMap>,
): { readonly file: string; readonly finding: Finding } {
  const file = toPosixPath(raw.file);
  const map = offsetMaps.get(file) ?? OffsetMap.identity();
  const origText = originalTexts.get(file) ?? currentTexts.get(file) ?? "";
  const origStart = map.toOriginal(raw.start);
  const origEnd = Math.max(origStart, map.toOriginal(raw.end));
  const startLC = lineCol(origText, origStart);
  const endLC = lineCol(origText, origEnd);

  const finding: Finding = {
    code: raw.code,
    severity: raw.severity,
    message: raw.message,
    ...(raw.hint !== undefined ? { hint: raw.hint } : {}),
    ...(raw.transform !== undefined ? { transform: raw.transform } : {}),
    ...(raw.symbol !== undefined ? { symbol: raw.symbol } : {}),
    line: startLC.line,
    column: startLC.column,
    endLine: endLC.line,
    endColumn: endLC.column,
  };

  return { file, finding };
}

function unitOriginalSpan(
  unit: Unit,
  primaryFile: string,
  origText: string,
  map: OffsetMap,
): {
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
} {
  const origStart = map.toOriginal(unit.primaryStart);
  const matchingEdit = unit.edits.find(
    (e) =>
      toPosixPath(e.file) === primaryFile &&
      e.start >= unit.primaryStart &&
      e.end > unit.primaryStart,
  );
  const origEnd =
    matchingEdit !== undefined ? Math.max(origStart, map.toOriginal(matchingEdit.end)) : origStart;
  const startLC = lineCol(origText, origStart);
  const endLC = lineCol(origText, origEnd);
  return {
    line: startLC.line,
    column: startLC.column,
    endLine: endLC.line,
    endColumn: endLC.column,
  };
}

/**
 * Runs the selected transform stages sequentially over an in-memory `OverlayHost`,
 * composing `OffsetMap`s so every reported line/column refers to the ORIGINAL text,
 * and collects manual TS1294 findings on the final program.
 */
export function runStages(input: RunStagesInput): RunStagesResult {
  const { project, host, originalTexts, transforms, verify } = input;
  const currentTexts = new Map<string, string>();
  for (const [file, text] of originalTexts.entries()) {
    currentTexts.set(toPosixPath(file), text);
  }

  const offsetMaps = new Map<string, OffsetMap>();
  const changesByFile = new Map<string, Change[]>();
  const skippedByFile = new Map<string, Finding[]>();
  const manualByFile = new Map<string, Finding[]>();
  let verifyRollbacks = 0;
  let currentProgram = input.initialProgram;

  // Record FILE_SYNTAX_ERROR findings using diag.file.text so BOM offsets stay exact.
  const sortedSyntaxEntries = [...project.syntaxErrorFiles.entries()].sort((a, b) =>
    compareOrdinal(toPosixPath(a[0]), toPosixPath(b[0])),
  );
  for (const [rawFile, diag] of sortedSyntaxEntries) {
    const file = toPosixPath(rawFile);
    const diagText = diag.file.text;
    const startLC = lineCol(diagText, diag.start);
    const endLC = lineCol(diagText, diag.start + diag.length);
    const msg = flattenOneLine(project.ts, diag.messageText);
    pushToMapArray(skippedByFile, file, {
      code: "FILE_SYNTAX_ERROR",
      severity: "error",
      message: `File has syntax error (TS${diag.code}: ${msg}); skipped`,
      hint: "Fix syntax errors in this file before running erasable-codemod.",
      line: startLC.line,
      column: startLC.column,
      endLine: endLC.line,
      endColumn: endLC.column,
    });
  }

  let baselineKeys: Map<string, number> =
    verify && transforms.length > 0
      ? diagnosticKeys(currentProgram, project.eligible, project.cwd)
      : new Map<string, number>();

  for (let stageIdx = 0; stageIdx < transforms.length; stageIdx++) {
    const transform = transforms[stageIdx];
    if (transform === undefined) continue;
    const analyze = ANALYZERS[transform];

    const ctx: StageContext = {
      ts: project.ts,
      program: currentProgram,
      checker: currentProgram.getTypeChecker(),
      eligible: project.eligible,
      inScope: (file: string) => project.inScope(file),
      text: (file: string): string => {
        const norm = toPosixPath(file);
        const cached = currentTexts.get(norm);
        if (cached !== undefined) return cached;
        return host.readFile(file) ?? currentProgram.getSourceFile(file)?.text ?? "";
      },
    };

    const { units, findings } = analyze(ctx);

    for (const raw of findings) {
      const mapped = mapRawFindingToOriginal(raw, originalTexts, currentTexts, offsetMaps);
      pushToMapArray(skippedByFile, mapped.file, mapped.finding);
    }

    if (units.length === 0) {
      continue;
    }

    let accepted: Unit[];
    if (verify) {
      const verified = verifyUnits({
        project,
        host,
        baselineKeys,
        units,
        baseTexts: currentTexts,
        oldProgram: currentProgram,
        files: project.eligible,
      });
      accepted = verified.accepted;
      currentProgram = verified.program;
      for (const [file, text] of verified.texts.entries()) {
        currentTexts.set(toPosixPath(file), text);
      }

      for (const { unit, diagnostic } of verified.rejected) {
        verifyRollbacks++;
        const primaryFile = toPosixPath(unit.primaryFile);
        const map = offsetMaps.get(primaryFile) ?? OffsetMap.identity();
        const origText = originalTexts.get(primaryFile) ?? currentTexts.get(primaryFile) ?? "";
        const span = unitOriginalSpan(unit, primaryFile, origText, map);
        pushToMapArray(skippedByFile, primaryFile, {
          code: "VERIFY_FAILED",
          severity: "warning",
          message: `Verification failed (${diagnostic}); rolled back ${unit.description}`,
          hint: "Inspect the reported diagnostic or re-run with --no-verify after review.",
          transform: unit.transform,
          ...(unit.symbol !== undefined ? { symbol: unit.symbol } : {}),
          line: span.line,
          column: span.column,
          endLine: span.endLine,
          endColumn: span.endColumn,
        });
      }
    } else {
      accepted = [...units];
      const editsByFile = new Map<string, Edit[]>();
      for (const unit of accepted) {
        for (const edit of unit.edits) {
          pushToMapArray(editsByFile, toPosixPath(edit.file), edit);
        }
      }
      for (const [file, fileEdits] of editsByFile.entries()) {
        const base =
          currentTexts.get(file) ??
          host.readFile(file) ??
          currentProgram.getSourceFile(file)?.text ??
          "";
        const next = applyEdits(base, fileEdits);
        currentTexts.set(file, next);
        host.setText(file, next);
      }
      currentProgram = project.createProgram(host, currentProgram);
    }

    // Record accepted Changes BEFORE updating offsetMaps so coordinates refer to ORIGINAL text.
    for (const unit of accepted) {
      const primaryFile = toPosixPath(unit.primaryFile);
      const primaryRel = toRelativePosixPath(project.cwd, primaryFile);
      const map = offsetMaps.get(primaryFile) ?? OffsetMap.identity();
      const origText = originalTexts.get(primaryFile) ?? currentTexts.get(primaryFile) ?? "";
      const origStart = map.toOriginal(unit.primaryStart);
      const lc = lineCol(origText, origStart);

      const alsoEditsSet = new Set<string>();
      for (const edit of unit.edits) {
        const editFile = toPosixPath(edit.file);
        if (editFile !== primaryFile) {
          alsoEditsSet.add(toRelativePosixPath(project.cwd, editFile));
        }
      }
      const alsoEdits = [...alsoEditsSet].sort(compareOrdinal);
      const unitId = makeUnitId(primaryRel, unit.transform, lc.line, lc.column);

      pushToMapArray(changesByFile, primaryFile, {
        transform: unit.transform,
        unitId,
        ...(unit.symbol !== undefined ? { symbol: unit.symbol } : {}),
        description: unit.description,
        line: lc.line,
        column: lc.column,
        alsoEdits,
      });
    }

    // Compose OffsetMap per file from accepted units' edits.
    const acceptedEditsByFile = new Map<string, Edit[]>();
    for (const unit of accepted) {
      for (const edit of unit.edits) {
        pushToMapArray(acceptedEditsByFile, toPosixPath(edit.file), edit);
      }
    }
    for (const [file, fileEdits] of acceptedEditsByFile.entries()) {
      const prev = offsetMaps.get(file) ?? OffsetMap.identity();
      offsetMaps.set(file, prev.compose(OffsetMap.fromEdits(fileEdits)));
    }

    if (verify && accepted.length > 0 && stageIdx < transforms.length - 1) {
      baselineKeys = diagnosticKeys(currentProgram, project.eligible, project.cwd);
    }
  }

  const manualResult = collectManualFindings(
    currentProgram,
    currentProgram.getTypeChecker(),
    project.eligible,
    (file: string) => currentTexts.get(toPosixPath(file)) ?? host.readFile(file) ?? "",
  );
  for (const raw of manualResult.findings) {
    const mapped = mapRawFindingToOriginal(raw, originalTexts, currentTexts, offsetMaps);
    pushToMapArray(manualByFile, mapped.file, mapped.finding);
  }

  return {
    finalProgram: currentProgram,
    finalTexts: currentTexts,
    changesByFile,
    skippedByFile,
    manualByFile,
    verifyRollbacks,
    remainingViolations: manualResult.count,
  };
}

export interface AtomicWriteEntry {
  readonly absPath: string;
  readonly relPath: string;
  readonly content: string;
}

export interface AtomicWriteContext {
  readonly cwdReal: string;
  readonly eligible: ReadonlySet<string>;
  inScope(file: string): boolean;
  readonly caseSensitive: boolean;
}

export interface AtomicWriteFsOps {
  statSync(filePath: string): { readonly mode: number };
  writeFileSync(
    filePath: string,
    data: string,
    options: { readonly encoding: "utf8"; readonly mode: number },
  ): void;
  chmodSync(filePath: string, mode: number): void;
  renameSync(oldPath: string, newPath: string): void;
  unlinkSync(filePath: string): void;
  realpathSync(filePath: string): string;
}

const DEFAULT_FS_OPS: AtomicWriteFsOps = {
  statSync: (filePath) => statSync(filePath),
  writeFileSync: (filePath, data, options) => writeFileSync(filePath, data, options),
  chmodSync: (filePath, mode) => chmodSync(filePath, mode),
  renameSync: (oldPath, newPath) => renameSync(oldPath, newPath),
  unlinkSync: (filePath) => unlinkSync(filePath),
  realpathSync: (filePath) => realpathSync(filePath),
};

function oneLineError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/\s*[\r\n]+\s*/g, " ").trim();
}

/**
 * Validates every target path before touching disk, then atomically writes each
 * file via a temp file (`<dir>/.<name>.<pid>.tmp`) + `renameSync` while preserving
 * file mode. On failure, removes the temp file and throws `CodemodError("IO_ERROR")`
 * listing written and unwritten files.
 */
export function writeFilesAtomically(
  files: readonly AtomicWriteEntry[],
  context: AtomicWriteContext,
  fsOps: AtomicWriteFsOps = DEFAULT_FS_OPS,
): Set<string> {
  const sorted = files.slice().sort((a, b) => compareOrdinal(a.relPath, b.relPath));
  const cwdReal = toPosixPath(context.cwdReal);

  // Pre-validate every target before performing any write.
  for (const entry of sorted) {
    const absNorm = toPosixPath(entry.absPath);
    if (DTS_EXT_RE.test(absNorm)) {
      throw new CodemodError("IO_ERROR", `Refusing to write declaration file: ${entry.relPath}`);
    }
    if (hasPathSegment(absNorm, "node_modules", context.caseSensitive)) {
      throw new CodemodError(
        "IO_ERROR",
        `Refusing to write file inside node_modules: ${entry.relPath}`,
      );
    }

    let realFile: string;
    try {
      realFile = toPosixPath(fsOps.realpathSync(entry.absPath));
    } catch (error) {
      throw new CodemodError(
        "IO_ERROR",
        `Refusing to write unresolvable path ${entry.relPath}: ${oneLineError(error)}`,
      );
    }

    if (DTS_EXT_RE.test(realFile)) {
      throw new CodemodError("IO_ERROR", `Refusing to write declaration file: ${entry.relPath}`);
    }
    if (hasPathSegment(realFile, "node_modules", context.caseSensitive)) {
      throw new CodemodError(
        "IO_ERROR",
        `Refusing to write file inside node_modules: ${entry.relPath}`,
      );
    }
    if (!isInsideDir(realFile, cwdReal, context.caseSensitive)) {
      throw new CodemodError(
        "IO_ERROR",
        `Refusing to write file outside cwd: ${entry.relPath}`,
      );
    }
    if (!context.eligible.has(absNorm)) {
      throw new CodemodError("IO_ERROR", `Refusing to write ineligible file: ${entry.relPath}`);
    }
    if (!context.inScope(absNorm)) {
      throw new CodemodError("IO_ERROR", `Refusing to write out-of-scope file: ${entry.relPath}`);
    }
  }

  const writtenRelPaths: string[] = [];
  const writtenRelSet = new Set<string>();
  const writtenAbsPaths = new Set<string>();

  for (const entry of sorted) {
    const absNorm = toPosixPath(entry.absPath);
    const tmpPath = path.join(
      path.dirname(entry.absPath),
      `.${path.basename(entry.absPath)}.${process.pid}.tmp`,
    );
    let wroteTmp = false;
    try {
      const mode = fsOps.statSync(entry.absPath).mode & 0o7777;
      fsOps.writeFileSync(tmpPath, entry.content, { encoding: "utf8", mode });
      wroteTmp = true;
      fsOps.chmodSync(tmpPath, mode);
      fsOps.renameSync(tmpPath, entry.absPath);
      writtenRelPaths.push(entry.relPath);
      writtenRelSet.add(entry.relPath);
      writtenAbsPaths.add(absNorm);
    } catch (error) {
      if (wroteTmp) {
        try {
          fsOps.unlinkSync(tmpPath);
        } catch {
          // Best-effort temp cleanup.
        }
      }
      const unwritten = sorted
        .map((f) => f.relPath)
        .filter((rel) => !writtenRelSet.has(rel));
      throw new CodemodError(
        "IO_ERROR",
        `Failed to write ${entry.relPath}: ${oneLineError(error)}; written: [${writtenRelPaths.join(", ")}]; unwritten: [${unwritten.join(", ")}]`,
      );
    }
  }

  return writtenAbsPaths;
}

/**
 * Runs the erasable-syntax codemod over a TypeScript project.
 * Dry-run by default (`write: false`), performing zero filesystem writes.
 */
export function runCodemod(options?: RunOptions): CodemodReport {
  const validated = validateRunOptions(options);
  const project = loadProject({
    cwd: validated.cwd,
    project: validated.project,
    paths: validated.paths,
  });

  const host = new OverlayHost(project.ts, project.options, project.cwd);
  const originalTexts = new Map<string, string>();
  let needsOverlayInit = false;

  for (const file of project.eligible) {
    const norm = toPosixPath(file);
    const rawText = readFileSync(norm, "utf8");
    originalTexts.set(norm, rawText);
    const sfText = project.program.getSourceFile(file)?.text;
    if (sfText !== undefined && sfText !== rawText) {
      host.setText(norm, rawText);
      needsOverlayInit = true;
    }
  }

  const initialProgram = needsOverlayInit
    ? project.createProgram(host, project.program)
    : project.program;

  const stageResult = runStages({
    project,
    host,
    originalTexts,
    initialProgram,
    transforms: validated.transforms,
    verify: validated.verify,
  });

  const changedEntries: AtomicWriteEntry[] = [];
  const changedSet = new Set<string>();
  for (const [absPath, origText] of originalTexts.entries()) {
    const finalText = stageResult.finalTexts.get(absPath) ?? origText;
    if (finalText !== origText) {
      changedSet.add(absPath);
      changedEntries.push({
        absPath,
        relPath: toRelativePosixPath(project.cwd, absPath),
        content: finalText,
      });
    }
  }
  changedEntries.sort((a, b) => compareOrdinal(a.relPath, b.relPath));

  let writtenAbsPaths = new Set<string>();
  if (validated.write && changedEntries.length > 0) {
    writtenAbsPaths = writeFilesAtomically(changedEntries, {
      cwdReal: project.cwd,
      eligible: project.eligible,
      inScope: (file: string) => project.inScope(file),
      caseSensitive: project.ts.sys.useCaseSensitiveFileNames,
    });
  }

  const allReportFiles = new Set<string>([
    ...changedSet,
    ...stageResult.changesByFile.keys(),
    ...stageResult.skippedByFile.keys(),
    ...stageResult.manualByFile.keys(),
  ]);

  const fileInputs: FileReportInput[] = [];
  for (const absPath of allReportFiles) {
    const relPath = toRelativePosixPath(project.cwd, absPath);
    const changed = changedSet.has(absPath);
    const written = validated.write && writtenAbsPaths.has(absPath);
    const changes = stageResult.changesByFile.get(absPath) ?? [];
    const skipped = stageResult.skippedByFile.get(absPath) ?? [];
    const manual = stageResult.manualByFile.get(absPath) ?? [];

    let diff: string | undefined;
    if (validated.includeDiff && changed) {
      const before = originalTexts.get(absPath) ?? "";
      const after = stageResult.finalTexts.get(absPath) ?? before;
      diff = createUnifiedDiff(relPath, before, after, validated.contextLines);
    }

    fileInputs.push({
      path: relPath,
      changed,
      written,
      changes,
      skipped,
      manual,
      ...(diff !== undefined ? { diff } : {}),
    });
  }

  const warnings: Finding[] = project.warnings.map((w) => ({
    code: w.code,
    severity: w.severity,
    message: w.message,
    ...(w.hint !== undefined ? { hint: w.hint } : {}),
    line: w.line,
    column: w.column,
    endLine: w.endLine,
    endColumn: w.endColumn,
  }));

  const filesScanned = project.eligible.size + project.syntaxErrorFiles.size;
  const configPathRel =
    project.configPath !== null ? toRelativePosixPath(project.cwd, project.configPath) : null;

  return buildReport({
    mode: validated.write ? "write" : "dry-run",
    typescriptVersion: project.ts.version,
    configPath: configPathRel,
    fileCount: project.rootNames.length,
    filesScanned,
    files: fileInputs,
    warnings,
    verifyRollbacks: stageResult.verifyRollbacks,
    remainingViolations: stageResult.remainingViolations,
  });
}
