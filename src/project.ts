import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import type * as TS from "typescript";
import { CodemodError } from "./errors.js";
import { loadTs } from "./ts-loader.js";

const TS_EXT_RE = /\.(?:[cm]?ts|tsx)$/i;
const DTS_EXT_RE = /\.d\.[cm]?ts$/i;

export interface LoadProjectOptions {
  cwd?: string;
  project?: string;
  paths?: readonly string[];
}

export interface RawProjectWarning {
  code: "NO_TSCONFIG_INFERRED" | "PROJECT_REFERENCES_NOT_FOLLOWED";
  severity: "warning";
  message: string;
  hint?: string;
  line: 0;
  column: 0;
  endLine: 0;
  endColumn: 0;
}

export interface LoadedProject {
  readonly ts: typeof TS;
  readonly cwd: string;
  readonly configPath: string | null;
  readonly options: TS.CompilerOptions;
  readonly rootNames: readonly string[];
  readonly eligible: ReadonlySet<string>;
  inScope(file: string): boolean;
  readonly warnings: readonly RawProjectWarning[];
  readonly syntaxErrorFiles: ReadonlyMap<string, TS.DiagnosticWithLocation>;
  readonly program: TS.Program;
  createProgram(host?: TS.CompilerHost, oldProgram?: TS.Program): TS.Program;
}

interface ScopeEntry {
  readonly realPath: string;
  readonly isDir: boolean;
}

function compareOrdinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Converts Windows-style separators to POSIX `/`. */
export function toPosixPath(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Resolves symlinks when possible and returns a normalized POSIX path. */
export function safeRealpath(p: string): string {
  try {
    return toPosixPath(realpathSync(p));
  } catch {
    return toPosixPath(path.resolve(p));
  }
}

/** Returns a POSIX path relative to `fromDir`. */
export function toRelativePosixPath(fromDir: string, targetPath: string): string {
  return toPosixPath(path.relative(fromDir, targetPath));
}

function normalizeForCompare(p: string, caseSensitive: boolean): string {
  return caseSensitive ? p : p.toLowerCase();
}

/** Returns `true` if `filePath` is equal to or nested inside `dirPath`. */
export function isInsideDir(filePath: string, dirPath: string, caseSensitive = true): boolean {
  const normFile = normalizeForCompare(filePath, caseSensitive);
  const normDir = normalizeForCompare(dirPath, caseSensitive);
  const rel = path.relative(normDir, normFile);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !path.isAbsolute(rel))
  );
}

/** Returns `true` if any path segment of `filePath` matches `segment`. */
export function hasPathSegment(
  filePath: string,
  segment: string,
  caseSensitive: boolean,
): boolean {
  const target = normalizeForCompare(segment, caseSensitive);
  const parts = filePath.split(/[\\/]/);
  for (const part of parts) {
    if (normalizeForCompare(part, caseSensitive) === target) {
      return true;
    }
  }
  return false;
}

function isEligibleExtension(filePath: string): boolean {
  return TS_EXT_RE.test(filePath) && !DTS_EXT_RE.test(filePath);
}

function formatDiagnosticOneLine(ts: typeof TS, diag: TS.Diagnostic): string {
  const raw = ts.flattenDiagnosticMessageText(diag.messageText, " ");
  const oneLine = raw.replace(/\s*[\r\n]+\s*/g, " ").trim();
  return `TS${diag.code}: ${oneLine}`;
}

/** Resolves a tsconfig path from an explicit `--project` argument or by walking up from `cwdReal`. */
export function resolveConfigPath(
  ts: typeof TS,
  cwdReal: string,
  project?: string,
): string | null {
  if (project !== undefined) {
    if (project.trim() === "") {
      throw new CodemodError("USAGE", "Option 'project' must not be empty");
    }
    const candidate = path.resolve(cwdReal, project);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(candidate);
    } catch {
      throw new CodemodError("PROJECT_NOT_FOUND", `tsconfig not found: ${project}`);
    }

    if (stat.isDirectory()) {
      const nested = path.join(candidate, "tsconfig.json");
      let nestedStat: ReturnType<typeof statSync>;
      try {
        nestedStat = statSync(nested);
      } catch {
        throw new CodemodError(
          "PROJECT_NOT_FOUND",
          `No tsconfig.json found in directory: ${project}`,
        );
      }
      if (!nestedStat.isFile()) {
        throw new CodemodError(
          "PROJECT_NOT_FOUND",
          `No tsconfig.json found in directory: ${project}`,
        );
      }
      return safeRealpath(nested);
    }

    if (!stat.isFile()) {
      throw new CodemodError("PROJECT_NOT_FOUND", `tsconfig not found: ${project}`);
    }
    return safeRealpath(candidate);
  }

  const found = ts.findConfigFile(cwdReal, ts.sys.fileExists, "tsconfig.json");
  return found !== undefined ? safeRealpath(found) : null;
}

/** Parses a tsconfig file (resolving `extends` and file lists) without creating a `Program`. */
export function parseTsconfig(
  ts: typeof TS,
  cwdReal: string,
  configPath: string,
  options?: { ignoreNoInputs?: boolean },
): TS.ParsedCommandLine {
  const unrecoverable: TS.Diagnostic[] = [];
  const parseHost: TS.ParseConfigFileHost = {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    readDirectory: (rootDir, extensions, excludes, includes, depth) =>
      ts.sys.readDirectory(rootDir, extensions, excludes, includes, depth),
    fileExists: (fileName) => ts.sys.fileExists(fileName),
    readFile: (fileName) => ts.sys.readFile(fileName),
    getCurrentDirectory: () => cwdReal,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      unrecoverable.push(diagnostic);
    },
  };

  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, undefined, parseHost);
  const allDiagnostics = [...unrecoverable, ...(parsed?.errors ?? [])];
  const relevant = options?.ignoreNoInputs
    ? allDiagnostics.filter((diag) => diag.code !== 18003)
    : allDiagnostics;

  if (relevant.length > 0) {
    const first = relevant[0];
    const message =
      first !== undefined
        ? formatDiagnosticOneLine(ts, first)
        : `Invalid tsconfig: ${configPath}`;
    throw new CodemodError("PROJECT_INVALID", message);
  }

  if (parsed === undefined) {
    throw new CodemodError("PROJECT_INVALID", `Failed to parse tsconfig: ${configPath}`);
  }

  return parsed;
}

function applyInMemoryOverrides(raw: TS.CompilerOptions): TS.CompilerOptions {
  const options: TS.CompilerOptions = {
    ...raw,
    erasableSyntaxOnly: true,
    noEmit: true,
    incremental: false,
    composite: false,
    declaration: false,
    declarationMap: false,
    emitDeclarationOnly: false,
    emitBOM: false,
    sourceMap: false,
    inlineSourceMap: false,
  };
  delete options.tsBuildInfoFile;
  return options;
}

function dedupeAndSort(paths: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const p of paths) {
    unique.add(toPosixPath(path.resolve(p)));
  }
  return [...unique].sort(compareOrdinal);
}

/**
 * Loads a TypeScript project (or infers one from positional `paths`), applies
 * safe in-memory compiler overrides, and computes the eligible file set without
 * modifying any file on disk.
 */
export function loadProject(opts?: LoadProjectOptions): LoadedProject {
  const ts = loadTs();
  const caseSensitive = ts.sys.useCaseSensitiveFileNames;
  const cwdReal = safeRealpath(path.resolve(opts?.cwd ?? process.cwd()));
  const configPath = resolveConfigPath(ts, cwdReal, opts?.project);

  const requestedPaths = opts?.paths ?? [];
  const scopeEntries: ScopeEntry[] = [];
  for (const rawPath of requestedPaths) {
    const resolved = path.resolve(cwdReal, rawPath);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(resolved);
    } catch {
      throw new CodemodError("PATH_NOT_FOUND", `Path not found: ${rawPath}`);
    }
    scopeEntries.push({
      realPath: safeRealpath(resolved),
      isDir: stat.isDirectory(),
    });
  }

  if (configPath === null && scopeEntries.length === 0) {
    throw new CodemodError(
      "PROJECT_NOT_FOUND",
      "No tsconfig.json found and no paths provided",
    );
  }

  const inScope = (file: string): boolean => {
    if (scopeEntries.length === 0) return true;
    const fileReal = safeRealpath(file);
    const normFile = normalizeForCompare(fileReal, caseSensitive);
    for (const entry of scopeEntries) {
      if (entry.isDir) {
        if (isInsideDir(fileReal, entry.realPath, caseSensitive)) {
          return true;
        }
      } else if (normFile === normalizeForCompare(entry.realPath, caseSensitive)) {
        return true;
      }
    }
    return false;
  };

  const warnings: RawProjectWarning[] = [];
  let effectiveOptions: TS.CompilerOptions;
  let rootNames: string[];

  if (configPath !== null) {
    const parsed = parseTsconfig(ts, cwdReal, configPath);
    if (parsed.projectReferences !== undefined && parsed.projectReferences.length > 0) {
      warnings.push({
        code: "PROJECT_REFERENCES_NOT_FOLLOWED",
        severity: "warning",
        message: "tsconfig contains project references which are not followed",
        hint: "Run erasable-codemod separately for each referenced project with --project",
        line: 0,
        column: 0,
        endLine: 0,
        endColumn: 0,
      });
    }
    effectiveOptions = applyInMemoryOverrides(parsed.options);
    rootNames = dedupeAndSort(parsed.fileNames);
  } else {
    warnings.push({
      code: "NO_TSCONFIG_INFERRED",
      severity: "warning",
      message: "No tsconfig.json found; using inferred compiler options for provided paths",
      line: 0,
      column: 0,
      endLine: 0,
      endColumn: 0,
    });
    effectiveOptions = applyInMemoryOverrides({
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      jsx: ts.JsxEmit.Preserve,
    });

    const discovered: string[] = [];
    for (const entry of scopeEntries) {
      if (entry.isDir) {
        const files = ts.sys.readDirectory(
          entry.realPath,
          [".ts", ".mts", ".cts", ".tsx"],
          ["**/node_modules/**"],
        );
        for (const f of files) {
          if (isEligibleExtension(f) && !hasPathSegment(f, "node_modules", caseSensitive)) {
            discovered.push(f);
          }
        }
      } else if (
        isEligibleExtension(entry.realPath) &&
        !hasPathSegment(entry.realPath, "node_modules", caseSensitive)
      ) {
        discovered.push(entry.realPath);
      }
    }
    rootNames = dedupeAndSort(discovered);
  }

  const createProgram = (host?: TS.CompilerHost, oldProgram?: TS.Program): TS.Program => {
    return ts.createProgram({
      rootNames,
      options: effectiveOptions,
      host,
      oldProgram,
    });
  };

  const program = createProgram();
  const eligible = new Set<string>();
  const syntaxErrorFiles = new Map<string, TS.DiagnosticWithLocation>();

  for (const rootFile of rootNames) {
    const sf = program.getSourceFile(rootFile);
    if (sf === undefined) continue;
    const normalizedFile = toPosixPath(sf.fileName);
    if (sf.isDeclarationFile || !isEligibleExtension(normalizedFile)) continue;

    const realFile = safeRealpath(normalizedFile);
    if (
      hasPathSegment(normalizedFile, "node_modules", caseSensitive) ||
      hasPathSegment(realFile, "node_modules", caseSensitive)
    ) {
      continue;
    }
    if (program.isSourceFileFromExternalLibrary(sf) || program.isSourceFileDefaultLibrary(sf)) {
      continue;
    }
    if (!isInsideDir(realFile, cwdReal, caseSensitive)) {
      continue;
    }
    if (!inScope(normalizedFile)) {
      continue;
    }

    const synDiags = program.getSyntacticDiagnostics(sf);
    const firstSyn = synDiags[0];
    if (firstSyn !== undefined) {
      syntaxErrorFiles.set(normalizedFile, firstSyn);
    } else {
      eligible.add(normalizedFile);
    }
  }

  return {
    ts,
    cwd: cwdReal,
    configPath,
    options: effectiveOptions,
    rootNames,
    eligible,
    inScope,
    warnings,
    syntaxErrorFiles,
    program,
    createProgram,
  };
}
