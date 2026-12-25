import path from "node:path";
import type * as TS from "typescript";
import { applyEdits } from "./edits.js";
import { CodemodError } from "./errors.js";
import { toPosixPath, toRelativePosixPath } from "./project.js";
import { loadTs } from "./ts-loader.js";
import type { Edit, Unit } from "./units.js";

const ERASABLE_SYNTAX_CODE = 1294;

function compareOrdinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function flattenMessage(ts: typeof TS, messageText: string | TS.DiagnosticMessageChain): string {
  const raw = ts.flattenDiagnosticMessageText(messageText, " ");
  return raw.replace(/\s*[\r\n]+\s*/g, " ").trim();
}

/**
 * In-memory `ts.CompilerHost` overlay wrapping a base host.
 * Overlaid files are served from memory for `fileExists`, `readFile`, and
 * `getSourceFile`; `writeFile` is always a no-op.
 */
export class OverlayHost implements TS.CompilerHost {
  private readonly ts: typeof TS;
  private readonly baseHost: TS.CompilerHost;
  private readonly cwd: string;
  private readonly overrides: Map<string, string>;

  readonly getDefaultLibLocation?: () => string;
  readonly directoryExists?: (directoryName: string) => boolean;
  readonly getDirectories?: (directoryPath: string) => string[];
  readonly realpath?: (filePath: string) => string;
  readonly readDirectory?: (
    rootDir: string,
    extensions: readonly string[],
    excludes: readonly string[] | undefined,
    includes: readonly string[],
    depth?: number,
  ) => string[];
  readonly getEnvironmentVariable?: (name: string) => string | undefined;
  readonly trace?: (s: string) => void;
  readonly createHash?: (data: string) => string;

  constructor(
    ts: typeof TS,
    options: TS.CompilerOptions,
    cwd?: string,
    baseHost?: TS.CompilerHost,
  ) {
    this.ts = ts;
    this.baseHost = baseHost ?? ts.createCompilerHost(options, true);
    this.cwd =
      cwd !== undefined
        ? toPosixPath(path.resolve(cwd))
        : toPosixPath(this.baseHost.getCurrentDirectory());
    this.overrides = new Map<string, string>();

    if (this.baseHost.getDefaultLibLocation !== undefined) {
      const fn = this.baseHost.getDefaultLibLocation.bind(this.baseHost);
      this.getDefaultLibLocation = fn;
    }
    if (this.baseHost.directoryExists !== undefined) {
      const fn = this.baseHost.directoryExists.bind(this.baseHost);
      this.directoryExists = fn;
    }
    if (this.baseHost.getDirectories !== undefined) {
      const fn = this.baseHost.getDirectories.bind(this.baseHost);
      this.getDirectories = fn;
    }
    if (this.baseHost.realpath !== undefined) {
      const fn = this.baseHost.realpath.bind(this.baseHost);
      this.realpath = fn;
    }
    if (this.baseHost.readDirectory !== undefined) {
      const fn = this.baseHost.readDirectory.bind(this.baseHost);
      this.readDirectory = fn;
    }
    if (this.baseHost.getEnvironmentVariable !== undefined) {
      const fn = this.baseHost.getEnvironmentVariable.bind(this.baseHost);
      this.getEnvironmentVariable = fn;
    }
    if (this.baseHost.trace !== undefined) {
      const fn = this.baseHost.trace.bind(this.baseHost);
      this.trace = fn;
    }
    if (this.baseHost.createHash !== undefined) {
      const fn = this.baseHost.createHash.bind(this.baseHost);
      this.createHash = fn;
    }
  }

  private normalizeKey(fileName: string): string {
    const resolved = path.isAbsolute(fileName) ? fileName : path.resolve(this.cwd, fileName);
    const posix = toPosixPath(path.normalize(resolved));
    return this.baseHost.getCanonicalFileName(posix);
  }

  setText(file: string, text: string): void {
    this.overrides.set(this.normalizeKey(file), text);
  }

  deleteText(file: string): void {
    this.overrides.delete(this.normalizeKey(file));
  }

  hasText(file: string): boolean {
    return this.overrides.has(this.normalizeKey(file));
  }

  getText(file: string): string | undefined {
    return this.overrides.get(this.normalizeKey(file));
  }

  clear(): void {
    this.overrides.clear();
  }

  fileExists(fileName: string): boolean {
    if (this.overrides.has(this.normalizeKey(fileName))) {
      return true;
    }
    return this.baseHost.fileExists(fileName);
  }

  readFile(fileName: string): string | undefined {
    const override = this.overrides.get(this.normalizeKey(fileName));
    if (override !== undefined) {
      return override;
    }
    return this.baseHost.readFile(fileName);
  }

  getSourceFile(
    fileName: string,
    languageVersionOrOptions: TS.ScriptTarget | TS.CreateSourceFileOptions,
    onError?: (message: string) => void,
    shouldCreateNewSourceFile?: boolean,
  ): TS.SourceFile | undefined {
    const override = this.overrides.get(this.normalizeKey(fileName));
    if (override !== undefined) {
      return this.ts.createSourceFile(fileName, override, languageVersionOrOptions, true);
    }
    return this.baseHost.getSourceFile(
      fileName,
      languageVersionOrOptions,
      onError,
      shouldCreateNewSourceFile,
    );
  }

  writeFile: TS.WriteFileCallback = () => {
    // Verification host never writes to disk.
  };

  getDefaultLibFileName(options: TS.CompilerOptions): string {
    return this.baseHost.getDefaultLibFileName(options);
  }

  getCurrentDirectory(): string {
    return this.cwd;
  }

  getCanonicalFileName(fileName: string): string {
    return this.baseHost.getCanonicalFileName(fileName);
  }

  useCaseSensitiveFileNames(): boolean {
    return this.baseHost.useCaseSensitiveFileNames();
  }

  getNewLine(): string {
    return this.baseHost.getNewLine();
  }
}

interface CollectedDiagnostic {
  readonly relPath: string;
  readonly line: number;
  readonly start: number;
  readonly code: number;
  readonly message: string;
  readonly key: string;
}

function collectDiagnostics(
  ts: typeof TS,
  program: TS.Program,
  files: Iterable<string>,
  cwd?: string,
): CollectedDiagnostic[] {
  const baseDir =
    cwd !== undefined ? toPosixPath(cwd) : toPosixPath(program.getCurrentDirectory());

  const uniqueSources = new Map<string, { readonly relPath: string; readonly sf: TS.SourceFile }>();
  for (const file of files) {
    const sf = program.getSourceFile(file);
    if (sf === undefined) continue;
    const norm = toPosixPath(sf.fileName);
    if (uniqueSources.has(norm)) continue;
    uniqueSources.set(norm, {
      relPath: toRelativePosixPath(baseDir, norm),
      sf,
    });
  }

  const orderedSources = [...uniqueSources.values()].sort((a, b) =>
    compareOrdinal(a.relPath, b.relPath),
  );

  const collected: CollectedDiagnostic[] = [];
  for (const { relPath, sf } of orderedSources) {
    const syntactic = program.getSyntacticDiagnostics(sf);
    const semantic = program.getSemanticDiagnostics(sf);
    for (const diag of [...syntactic, ...semantic]) {
      if (diag.code === ERASABLE_SYNTAX_CODE) continue;
      const start = diag.start ?? 0;
      const line =
        diag.file !== undefined && diag.start !== undefined
          ? diag.file.getLineAndCharacterOfPosition(diag.start).line + 1
          : 0;
      const message = flattenMessage(ts, diag.messageText);
      const key = `${relPath}|${diag.code}|${message}`;
      collected.push({ relPath, line, start, code: diag.code, message, key });
    }
  }

  collected.sort(
    (a, b) =>
      compareOrdinal(a.relPath, b.relPath) ||
      a.start - b.start ||
      a.code - b.code ||
      compareOrdinal(a.message, b.message),
  );

  return collected;
}

/**
 * Computes a multiset of syntactic and semantic diagnostic keys across `files`,
 * excluding TS1294 (`erasableSyntaxOnly`).
 * Keys have the form `${relPath}|${code}|${flattenedMessage}`.
 */
export function diagnosticKeys(
  program: TS.Program,
  files: Iterable<string>,
  cwd?: string,
): Map<string, number> {
  const ts = loadTs();
  const counts = new Map<string, number>();
  for (const diag of collectDiagnostics(ts, program, files, cwd)) {
    counts.set(diag.key, (counts.get(diag.key) ?? 0) + 1);
  }
  return counts;
}

export interface VerifyProjectLike {
  readonly ts: typeof TS;
  readonly cwd: string;
  readonly options: TS.CompilerOptions;
  readonly rootNames: readonly string[];
  readonly eligible: ReadonlySet<string>;
  readonly program: TS.Program;
  createProgram(host?: TS.CompilerHost, oldProgram?: TS.Program): TS.Program;
}

export interface RejectedUnit {
  readonly unit: Unit;
  readonly diagnostic: string;
}

export interface VerifyUnitsInput {
  readonly project: VerifyProjectLike;
  readonly host: OverlayHost;
  readonly baselineKeys: ReadonlyMap<string, number>;
  readonly units: readonly Unit[];
  readonly baseTexts: ReadonlyMap<string, string>;
  readonly oldProgram?: TS.Program;
  readonly files?: ReadonlySet<string>;
}

export interface VerifyUnitsResult {
  readonly accepted: Unit[];
  readonly rejected: RejectedUnit[];
  readonly program: TS.Program;
  readonly texts: Map<string, string>;
}

class UnionFind {
  private readonly parent: number[];

  constructor(size: number) {
    this.parent = [];
    for (let i = 0; i < size; i++) {
      this.parent.push(i);
    }
  }

  find(x: number): number {
    let root = x;
    while (true) {
      const p = this.parent[root];
      if (p === undefined || p === root) break;
      root = p;
    }
    let curr = x;
    while (curr !== root) {
      const next = this.parent[curr];
      this.parent[curr] = root;
      if (next === undefined) break;
      curr = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA === rootB) return;
    if (rootA < rootB) {
      this.parent[rootB] = rootA;
    } else {
      this.parent[rootA] = rootB;
    }
  }
}

function buildClusters(units: readonly Unit[]): number[][] {
  const uf = new UnionFind(units.length);
  const fileOwner = new Map<string, number>();

  for (let i = 0; i < units.length; i++) {
    const unit = units[i];
    if (unit === undefined) continue;
    for (const edit of unit.edits) {
      const file = toPosixPath(edit.file);
      const owner = fileOwner.get(file);
      if (owner === undefined) {
        fileOwner.set(file, i);
      } else {
        uf.union(owner, i);
      }
    }
  }

  const byRoot = new Map<number, number[]>();
  for (let i = 0; i < units.length; i++) {
    const root = uf.find(i);
    const cluster = byRoot.get(root);
    if (cluster !== undefined) {
      cluster.push(i);
    } else {
      byRoot.set(root, [i]);
    }
  }

  return [...byRoot.values()];
}

function formatFirstNewDiagnostic(
  ts: typeof TS,
  program: TS.Program,
  files: ReadonlySet<string>,
  cwd: string,
  baselineKeys: ReadonlyMap<string, number>,
): string | undefined {
  const seen = new Map<string, number>();
  for (const diag of collectDiagnostics(ts, program, files, cwd)) {
    const count = (seen.get(diag.key) ?? 0) + 1;
    seen.set(diag.key, count);
    if (count > (baselineKeys.get(diag.key) ?? 0)) {
      return `${diag.relPath}:${diag.line} TS${diag.code}`;
    }
  }
  return undefined;
}

/**
 * Verifies proposed `units` against `baselineKeys` using `OverlayHost` and
 * `oldProgram` reuse (RFC §4.5). On regression, splits units into connected
 * clusters over shared edited files, rolls back failing clusters, and
 * re-verifies the union of accepted clusters (falling back to full rollback if
 * cross-cluster interaction still introduces new diagnostics).
 *
 * Total `createProgram` calls are bounded by `clusters + 2`.
 */
export function verifyUnits(input: VerifyUnitsInput): VerifyUnitsResult {
  const { project, host, baselineKeys, units, baseTexts } = input;
  const prevProgram = input.oldProgram ?? project.program;
  const targetFiles = input.files ?? project.eligible;

  if (units.length === 0) {
    return {
      accepted: [],
      rejected: [],
      program: prevProgram,
      texts: new Map(baseTexts),
    };
  }

  const initialTexts = new Map<string, string>();
  for (const [file, text] of baseTexts.entries()) {
    initialTexts.set(toPosixPath(file), text);
  }

  const allEditedFiles = new Set<string>();
  for (const unit of units) {
    for (const edit of unit.edits) {
      allEditedFiles.add(toPosixPath(edit.file));
    }
  }

  for (const file of allEditedFiles) {
    if (!initialTexts.has(file)) {
      const existing = host.readFile(file) ?? prevProgram.getSourceFile(file)?.text;
      if (existing === undefined) {
        throw new CodemodError("INTERNAL", `Cannot read source text for edited file: ${file}`);
      }
      initialTexts.set(file, existing);
    }
  }

  const trackedFiles = new Set<string>([...initialTexts.keys(), ...allEditedFiles]);
  const initialOverlay = new Map<string, string | undefined>();
  for (const file of trackedFiles) {
    initialOverlay.set(file, host.hasText(file) ? host.getText(file) : undefined);
  }

  const syncHost = (targetTexts: ReadonlyMap<string, string>): void => {
    for (const file of trackedFiles) {
      const targetText = targetTexts.get(file);
      const baseText = initialTexts.get(file);
      if (targetText !== undefined && targetText !== baseText) {
        host.setText(file, targetText);
      } else {
        const prior = initialOverlay.get(file);
        if (prior !== undefined) {
          host.setText(file, prior);
        } else {
          host.deleteText(file);
        }
      }
    }
  };

  const applyUnitSubset = (subsetIndices: readonly number[]): Map<string, string> => {
    const editsByFile = new Map<string, Edit[]>();
    for (const idx of subsetIndices) {
      const unit = units[idx];
      if (unit === undefined) continue;
      for (const edit of unit.edits) {
        const file = toPosixPath(edit.file);
        const list = editsByFile.get(file);
        if (list !== undefined) {
          list.push(edit);
        } else {
          editsByFile.set(file, [edit]);
        }
      }
    }

    const nextTexts = new Map<string, string>(initialTexts);
    for (const [file, fileEdits] of editsByFile.entries()) {
      const original = initialTexts.get(file);
      if (original === undefined) {
        throw new CodemodError("INTERNAL", `Missing base text for file: ${file}`);
      }
      nextTexts.set(file, applyEdits(original, fileEdits));
    }
    return nextTexts;
  };

  const buildResult = (
    rejectedDiagByIndex: ReadonlyMap<number, string>,
    program: TS.Program,
    texts: Map<string, string>,
  ): VerifyUnitsResult => {
    const accepted: Unit[] = [];
    const rejected: RejectedUnit[] = [];
    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      if (unit === undefined) continue;
      const diag = rejectedDiagByIndex.get(i);
      if (diag !== undefined) {
        rejected.push({ unit, diagnostic: diag });
      } else {
        accepted.push(unit);
      }
    }
    return { accepted, rejected, program, texts };
  };

  const rollbackAll = (diagnostic: string): VerifyUnitsResult => {
    syncHost(initialTexts);
    const rejectedDiagByIndex = new Map<number, string>();
    for (let i = 0; i < units.length; i++) {
      rejectedDiagByIndex.set(i, diagnostic);
    }
    return buildResult(rejectedDiagByIndex, prevProgram, new Map(baseTexts));
  };

  const allIndices: number[] = [];
  for (let i = 0; i < units.length; i++) {
    allIndices.push(i);
  }

  // Step 1: verify all units together.
  const allTexts = applyUnitSubset(allIndices);
  syncHost(allTexts);
  const allProgram = project.createProgram(host, prevProgram);
  const allFirstDiag = formatFirstNewDiagnostic(
    project.ts,
    allProgram,
    targetFiles,
    project.cwd,
    baselineKeys,
  );
  if (allFirstDiag === undefined) {
    return {
      accepted: [...units],
      rejected: [],
      program: allProgram,
      texts: allTexts,
    };
  }

  // Step 2: cluster units by shared edited files.
  const clusters = buildClusters(units);
  if (clusters.length === 1) {
    return rollbackAll(allFirstDiag);
  }

  // Step 3: verify each cluster individually.
  const rejectedDiagByIndex = new Map<number, string>();
  const acceptedClusters: {
    readonly indices: number[];
    readonly program: TS.Program;
    readonly texts: Map<string, string>;
  }[] = [];

  for (const clusterIndices of clusters) {
    const clusterTexts = applyUnitSubset(clusterIndices);
    syncHost(clusterTexts);
    const clusterProgram = project.createProgram(host, prevProgram);
    const clusterDiag = formatFirstNewDiagnostic(
      project.ts,
      clusterProgram,
      targetFiles,
      project.cwd,
      baselineKeys,
    );
    if (clusterDiag !== undefined) {
      for (const idx of clusterIndices) {
        rejectedDiagByIndex.set(idx, clusterDiag);
      }
    } else {
      acceptedClusters.push({
        indices: clusterIndices,
        program: clusterProgram,
        texts: clusterTexts,
      });
    }
  }

  // Step 4: re-verify the union of accepted clusters.
  if (acceptedClusters.length === 0) {
    syncHost(initialTexts);
    return buildResult(rejectedDiagByIndex, prevProgram, new Map(baseTexts));
  }

  if (acceptedClusters.length === 1) {
    const only = acceptedClusters[0];
    if (only === undefined) {
      syncHost(initialTexts);
      return buildResult(rejectedDiagByIndex, prevProgram, new Map(baseTexts));
    }
    syncHost(only.texts);
    return buildResult(rejectedDiagByIndex, only.program, only.texts);
  }

  // Every cluster passed alone, so their union is the full set that already failed in Step 1.
  if (acceptedClusters.length === clusters.length) {
    return rollbackAll(allFirstDiag);
  }

  const unionIndices: number[] = [];
  for (const cluster of acceptedClusters) {
    for (const idx of cluster.indices) {
      unionIndices.push(idx);
    }
  }
  unionIndices.sort((a, b) => a - b);

  const unionTexts = applyUnitSubset(unionIndices);
  syncHost(unionTexts);
  const unionProgram = project.createProgram(host, prevProgram);
  const unionDiag = formatFirstNewDiagnostic(
    project.ts,
    unionProgram,
    targetFiles,
    project.cwd,
    baselineKeys,
  );
  if (unionDiag !== undefined) {
    for (const idx of unionIndices) {
      rejectedDiagByIndex.set(idx, unionDiag);
    }
    syncHost(initialTexts);
    return buildResult(rejectedDiagByIndex, prevProgram, new Map(baseTexts));
  }

  return buildResult(rejectedDiagByIndex, unionProgram, unionTexts);
}
