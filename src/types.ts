// Public types of erasable-codemod (API_CONTRACT §2.2–2.5).
// Self-contained plain TypeScript: no `typescript` imports.

export type TransformName = "enums" | "parameter-properties" | "angle-bracket-assertions";

export type Severity = "info" | "warning" | "error";

/** Stable machine-readable identifiers. Adding codes is non-breaking; renaming/removing is breaking. */
export type FindingCode =
  // enum transform — skip reasons
  | "ENUM_REVERSE_MAPPING"
  | "ENUM_AMBIGUOUS_INDEX"
  | "ENUM_NUMERIC_ESCAPE"
  | "ENUM_COMPUTED_INITIALIZER"
  | "ENUM_AMBIENT"
  | "ENUM_MERGED"
  | "ENUM_IN_NAMESPACE"
  | "ENUM_UNSUPPORTED_REFERENCE"
  // parameter-properties transform — skip reasons
  | "PARAM_PROP_DECORATED"
  | "PARAM_PROP_SUPER_NOT_TOPLEVEL"
  | "PARAM_PROP_INIT_ORDER"
  | "PARAM_PROP_FIELD_CONFLICT"
  | "PARAM_PROP_UNPRINTABLE_TYPE"
  // cross-cutting skip reasons
  | "OUT_OF_SCOPE_REFERENCE"
  | "VERIFY_FAILED"
  | "FILE_SYNTAX_ERROR"
  // manual-action items (no automatic transform exists)
  | "NAMESPACE_RUNTIME"
  | "IMPORT_EQUALS"
  | "EXPORT_EQUALS"
  | "OTHER_NON_ERASABLE"
  // project-level warnings
  | "PROJECT_REFERENCES_NOT_FOLLOWED"
  | "NO_TSCONFIG_INFERRED"
  // transformSource only
  | "EXTERNAL_REFERENCES_UNCHECKED";

export type ErrorCode =
  | "USAGE"
  | "PROJECT_NOT_FOUND"
  | "PROJECT_INVALID"
  | "PATH_NOT_FOUND"
  | "IO_ERROR"
  | "INTERNAL";

export interface Finding {
  code: FindingCode;
  severity: Severity;
  /** Single line, human readable, deterministic. */
  message: string;
  /** Optional single-line remediation advice. */
  hint?: string;
  /** Present for skip reasons raised by a transform. */
  transform?: TransformName;
  /** Enum name / class name, when applicable. */
  symbol?: string;
  /** 1-based. */
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface Change {
  transform: TransformName;
  /** Stable id: `${relPath}#${transform}@${line}:${column}` of the primary node. */
  unitId: string;
  symbol?: string;
  /** e.g. "enum Color -> const object + union type" */
  description: string;
  /** Location of the primary node in the ORIGINAL text. */
  line: number;
  column: number;
  /** Other files edited as part of this unit (e.g. `Color.Red` type references). Sorted. */
  alsoEdits: string[];
}

export interface RunOptions {
  /** Working directory used to resolve `project`, `paths` and to relativize output. Default: `process.cwd()`. */
  cwd?: string;
  /** tsconfig path (file or directory). Default: nearest `tsconfig.json` found walking up from `cwd`. */
  project?: string;
  /**
   * Restrict which files may be MODIFIED (files or directories, relative to `cwd`; no globs).
   * The whole project is still loaded for type information. Default: every project source file.
   */
  paths?: readonly string[];
  /** Transforms to run. Default: all three, in the order of `TransformName`. */
  transforms?: readonly TransformName[];
  /** `false` (default) = dry-run: nothing is written. `true` = apply and write. */
  write?: boolean;
  /** Type-check edited output and roll back units that introduce new diagnostics. Default: `true`. */
  verify?: boolean;
  /** Context lines per unified-diff hunk. Default: `3`. Integer 0–50. */
  contextLines?: number;
  /** Include per-file unified diff text in `FileReport.diff`. Default: `true` when `write` is false, else `false`. */
  includeDiff?: boolean;
}

export interface Summary {
  filesScanned: number;
  filesChanged: number;
  /** 0 unless `write: true`. */
  filesWritten: number;
  /** Applied (or, in dry-run, proposed) units per transform. */
  changes: Record<TransformName, number>;
  /** Total skip findings (excludes severity "info" ENUM_AMBIENT). */
  skipped: number;
  /** Total manual-action findings. */
  manual: number;
  /** Units rolled back by verification. */
  verifyRollbacks: number;
}

export interface FileReport {
  /** Relative POSIX path. */
  path: string;
  /** Proposed/applied content differs from original. */
  changed: boolean;
  /** True only when bytes were actually written to disk. */
  written: boolean;
  /** Sorted by (line, column). */
  changes: Change[];
  /** Sorted by (line, column, code). */
  skipped: Finding[];
  /** Sorted by (line, column, code). */
  manual: Finding[];
  /** Unified diff, present iff `includeDiff` and `changed`. */
  diff?: string;
}

export interface CodemodReport {
  schemaVersion: 1;
  tool: { name: "erasable-codemod"; version: string; typescriptVersion: string };
  mode: "dry-run" | "write";
  project: { configPath: string | null; fileCount: number };
  summary: Summary;
  /** Only files with ≥1 change, skip or manual item; sorted by `path` (ordinal). */
  files: FileReport[];
  /** Project-level findings (no file position: line/column are 0). */
  warnings: Finding[];
  /** Unresolved non-erasable syntax remaining in scanned files AFTER this run (0 ⇒ passes --erasableSyntaxOnly). */
  remainingViolations: number;
}

export interface TransformSourceInput {
  /** Virtual file name; the extension selects parsing (`.ts`, `.mts`, `.cts`, `.tsx`). Default: `"input.ts"`. */
  fileName?: string;
  text: string;
}

export interface TransformSourceOptions {
  /** Default: all. */
  transforms?: readonly TransformName[];
  /** Default: true. */
  verify?: boolean;
}

export interface TransformSourceResult {
  /** === input.text when nothing changed. */
  output: string;
  changed: boolean;
  changes: Change[];
  skipped: Finding[];
  manual: Finding[];
}

export interface AuditOptions {
  cwd?: string;
  project?: string;
}

export interface TsconfigCheck {
  id: "erasableSyntaxOnly" | "verbatimModuleSyntax" | "rewriteRelativeImportExtensions";
  required: true;
  passed: boolean;
  /** Effective value after `extends` resolution; null = not set. */
  actual: boolean | null;
  expected: true;
  /** One line, deterministic. */
  message: string;
  /** e.g. `Set "compilerOptions.erasableSyntaxOnly": true` */
  fix: string;
}

export interface TsconfigAudit {
  schemaVersion: 1;
  /** Relative POSIX path. */
  configPath: string;
  /** Every check passed. */
  ready: boolean;
  /** Fixed order: erasableSyntaxOnly, verbatimModuleSyntax, rewriteRelativeImportExtensions. */
  checks: TsconfigCheck[];
  /** Non-gating notes. */
  advisories: string[];
}
