import path from "node:path";
import type * as TS from "typescript";
import { lineCol } from "./edits.js";
import { CodemodError } from "./errors.js";
import { isInsideDir, toPosixPath } from "./project.js";
import { compareOrdinal } from "./report.js";
import { runStages, type StageProjectLike, validateTransforms } from "./run.js";
import { loadTs } from "./ts-loader.js";
import type {
  Change,
  Finding,
  TransformName,
  TransformSourceInput,
  TransformSourceOptions,
  TransformSourceResult,
} from "./types.js";
import { OverlayHost } from "./verify.js";

const TS_EXT_RE = /\.(?:[cm]?ts|tsx)$/i;
const DTS_EXT_RE = /\.d\.[cm]?ts$/i;
const VIRTUAL_CWD_DEFAULT = "/__erasable_codemod_virtual__";

interface ExportedEnumInfo {
  readonly name: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
}

function compareChanges(a: Change, b: Change): number {
  return (
    a.line - b.line ||
    a.column - b.column ||
    compareOrdinal(a.transform, b.transform) ||
    compareOrdinal(a.unitId, b.unitId)
  );
}

function compareFindings(a: Finding, b: Finding): number {
  return (
    a.line - b.line ||
    a.column - b.column ||
    compareOrdinal(a.code, b.code) ||
    compareOrdinal(a.message, b.message)
  );
}

function validateInputAndOptions(
  input: TransformSourceInput,
  options?: TransformSourceOptions,
): {
  readonly fileName: string;
  readonly text: string;
  readonly transforms: readonly TransformName[];
  readonly verify: boolean;
} {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new CodemodError("USAGE", "Input must be an object with a 'text' string");
  }
  if (typeof input.text !== "string") {
    throw new CodemodError("USAGE", "Input 'text' must be a string");
  }
  if (
    input.fileName !== undefined &&
    (typeof input.fileName !== "string" || input.fileName.trim() === "")
  ) {
    throw new CodemodError("USAGE", "Input 'fileName' must be a non-empty string");
  }

  if (
    options !== undefined &&
    (typeof options !== "object" || options === null || Array.isArray(options))
  ) {
    throw new CodemodError("USAGE", "Options must be an object");
  }
  if (options?.verify !== undefined && typeof options.verify !== "boolean") {
    throw new CodemodError("USAGE", "Option 'verify' must be a boolean");
  }

  const transforms = validateTransforms(options?.transforms);
  return {
    fileName: input.fileName ?? "input.ts",
    text: input.text,
    transforms,
    verify: options?.verify ?? true,
  };
}

function createIsolatedBaseHost(
  ts: typeof TS,
  compilerOptions: TS.CompilerOptions,
  virtualCwd: string,
): TS.CompilerHost {
  const defaultHost = ts.createCompilerHost(compilerOptions, true);
  const caseSensitive = defaultHost.useCaseSensitiveFileNames();
  const defaultLibLocation = toPosixPath(
    defaultHost.getDefaultLibLocation?.() ??
      path.dirname(defaultHost.getDefaultLibFileName(compilerOptions)),
  );

  const isDefaultLibPath = (fileName: string): boolean => {
    const resolved = path.isAbsolute(fileName)
      ? fileName
      : path.resolve(virtualCwd, fileName);
    const posix = toPosixPath(path.normalize(resolved));
    return isInsideDir(posix, defaultLibLocation, caseSensitive);
  };

  const baseHost: TS.CompilerHost = {
    fileExists(fileName: string): boolean {
      return isDefaultLibPath(fileName) && defaultHost.fileExists(fileName);
    },
    readFile(fileName: string): string | undefined {
      return isDefaultLibPath(fileName) ? defaultHost.readFile(fileName) : undefined;
    },
    getSourceFile(
      fileName: string,
      languageVersionOrOptions: TS.ScriptTarget | TS.CreateSourceFileOptions,
      onError?: (message: string) => void,
      shouldCreateNewSourceFile?: boolean,
    ): TS.SourceFile | undefined {
      if (!isDefaultLibPath(fileName)) {
        return undefined;
      }
      return defaultHost.getSourceFile(
        fileName,
        languageVersionOrOptions,
        onError,
        shouldCreateNewSourceFile,
      );
    },
    writeFile(): void {
      // Isolated host never writes to disk.
    },
    getDefaultLibFileName(opts: TS.CompilerOptions): string {
      return defaultHost.getDefaultLibFileName(opts);
    },
    getCurrentDirectory(): string {
      return virtualCwd;
    },
    getCanonicalFileName(fileName: string): string {
      return defaultHost.getCanonicalFileName(fileName);
    },
    useCaseSensitiveFileNames(): boolean {
      return caseSensitive;
    },
    getNewLine(): string {
      return defaultHost.getNewLine();
    },
    directoryExists(directoryName: string): boolean {
      return isDefaultLibPath(directoryName);
    },
    getDirectories(): string[] {
      return [];
    },
    ...(defaultHost.getDefaultLibLocation !== undefined
      ? { getDefaultLibLocation: () => defaultLibLocation }
      : {}),
  };

  return baseHost;
}

function collectExportedEnums(
  ts: typeof TS,
  program: TS.Program,
  sf: TS.SourceFile,
  sourceText: string,
): Map<string, ExportedEnumInfo> {
  const checker = program.getTypeChecker();
  const exportedSymbols = new Set<TS.Symbol>();
  const moduleSym = checker.getSymbolAtLocation(sf);
  if (moduleSym !== undefined) {
    for (const exp of checker.getExportsOfModule(moduleSym)) {
      const target =
        (exp.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(exp) : exp;
      exportedSymbols.add(target);
    }
  }

  const result = new Map<string, ExportedEnumInfo>();
  const walk = (node: TS.Node): void => {
    if (ts.isEnumDeclaration(node)) {
      const hasExportMod =
        (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0;
      const sym = checker.getSymbolAtLocation(node.name);
      const isReexported = sym !== undefined && exportedSymbols.has(sym);
      if (hasExportMod || isReexported) {
        const startLC = lineCol(sourceText, node.getStart(sf));
        const endLC = lineCol(sourceText, node.name.getEnd());
        result.set(`${startLC.line}:${startLC.column}`, {
          name: node.name.text,
          line: startLC.line,
          column: startLC.column,
          endLine: endLC.line,
          endColumn: endLC.column,
        });
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);

  return result;
}

/**
 * Transforms a single TypeScript source file in memory using an isolated
 * one-file compiler program (default lib only).
 *
 * Exported enums that are transformed receive an `EXTERNAL_REFERENCES_UNCHECKED`
 * warning in `skipped` because cross-file references cannot be inspected.
 */
export function transformSource(
  input: TransformSourceInput,
  options?: TransformSourceOptions,
): TransformSourceResult {
  const validated = validateInputAndOptions(input, options);
  const rawFileName = validated.fileName;

  let virtualCwd: string;
  let virtualFile: string;
  if (path.isAbsolute(rawFileName)) {
    virtualFile = toPosixPath(path.normalize(rawFileName));
    virtualCwd = toPosixPath(path.dirname(virtualFile));
  } else {
    virtualCwd = toPosixPath(path.resolve(VIRTUAL_CWD_DEFAULT));
    virtualFile = toPosixPath(path.resolve(virtualCwd, rawFileName));
  }

  if (!TS_EXT_RE.test(virtualFile) || DTS_EXT_RE.test(virtualFile)) {
    return {
      output: validated.text,
      changed: false,
      changes: [],
      skipped: [],
      manual: [],
    };
  }

  const ts = loadTs();
  const compilerOptions: TS.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    jsx: ts.JsxEmit.Preserve,
    erasableSyntaxOnly: true,
    incremental: false,
    composite: false,
    declaration: false,
    declarationMap: false,
    emitDeclarationOnly: false,
    emitBOM: false,
    sourceMap: false,
    inlineSourceMap: false,
    types: [],
    typeRoots: [],
  };

  const isolatedBaseHost = createIsolatedBaseHost(ts, compilerOptions, virtualCwd);
  const host = new OverlayHost(ts, compilerOptions, virtualCwd, isolatedBaseHost);
  // Seed the overlay BEFORE runStages so verifyUnits restores input.text on rollback.
  host.setText(virtualFile, validated.text);

  const rootNames = [virtualFile];
  const createProgram = (
    customHost?: TS.CompilerHost,
    oldProgram?: TS.Program,
  ): TS.Program => {
    return ts.createProgram({
      rootNames,
      options: compilerOptions,
      host: customHost ?? host,
      oldProgram,
    });
  };

  const initialProgram = createProgram(host);
  const sf = initialProgram.getSourceFile(virtualFile);
  const eligible = new Set<string>();
  const syntaxErrorFiles = new Map<string, TS.DiagnosticWithLocation>();

  if (sf !== undefined) {
    const synDiags = initialProgram.getSyntacticDiagnostics(sf);
    const firstSyn = synDiags[0];
    if (firstSyn !== undefined) {
      syntaxErrorFiles.set(virtualFile, firstSyn);
    } else {
      eligible.add(virtualFile);
    }
  }

  const exportedEnumsByLoc =
    sf !== undefined && eligible.has(virtualFile)
      ? collectExportedEnums(ts, initialProgram, sf, validated.text)
      : new Map<string, ExportedEnumInfo>();

  const project: StageProjectLike = {
    ts,
    cwd: virtualCwd,
    options: compilerOptions,
    rootNames,
    eligible,
    inScope: (file: string) => toPosixPath(file) === virtualFile,
    syntaxErrorFiles,
    program: initialProgram,
    createProgram,
  };

  const stageResult = runStages({
    project,
    host,
    originalTexts: new Map([[virtualFile, validated.text]]),
    initialProgram,
    transforms: validated.transforms,
    verify: validated.verify,
  });

  const changes = (stageResult.changesByFile.get(virtualFile) ?? []).slice();
  const skipped = (stageResult.skippedByFile.get(virtualFile) ?? []).slice();
  const manual = (stageResult.manualByFile.get(virtualFile) ?? []).slice();

  for (const change of changes) {
    if (change.transform !== "enums") continue;
    const info = exportedEnumsByLoc.get(`${change.line}:${change.column}`);
    if (info !== undefined) {
      skipped.push({
        code: "EXTERNAL_REFERENCES_UNCHECKED",
        severity: "warning",
        message: `Exported enum '${info.name}' was transformed without checking external references`,
        hint: "Run runCodemod over the full project to verify cross-file references.",
        transform: "enums",
        symbol: info.name,
        line: info.line,
        column: info.column,
        endLine: info.endLine,
        endColumn: info.endColumn,
      });
    }
  }

  changes.sort(compareChanges);
  skipped.sort(compareFindings);
  manual.sort(compareFindings);

  const rawOutput = stageResult.finalTexts.get(virtualFile) ?? validated.text;
  const changed = rawOutput !== validated.text;
  const output = changed ? rawOutput : validated.text;

  return {
    output,
    changed,
    changes,
    skipped,
    manual,
  };
}
