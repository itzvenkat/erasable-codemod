# erasable-codemod — Public API & CLI Contract

Status: **Phase 1 specification, normative.** Implementation phases MUST match this document exactly; any deviation requires an amendment here first. Rationale and design live in [RFC.md](./RFC.md).

Conventions: RFC 2119 keywords (MUST, SHOULD, MAY). All positions are **1-based** line/column (column counted in UTF-16 code units, as TypeScript does). All paths in output are **POSIX-style, relative to `cwd`**, never absolute, so output is identical across machines and OSes.

---

## 1. Package surface

| Field | Value |
| --- | --- |
| name | `erasable-codemod` |
| module format | pure ESM (`"type": "module"`), no CJS build |
| `bin` | `erasable-codemod` → `./dist/cli.js` (shebang `#!/usr/bin/env node`) |
| `exports` | `"."` → `{ "types": "./dist/index.d.ts", "import": "./dist/index.js" }`, plus `"./package.json": "./package.json"` |
| runtime dependencies | **exactly 1**: `typescript` (`^5.8.2`) in `dependencies` |
| `engines.node` | `>=20.0.0` (the *tool* runs on Node 20+; the *transformed output* targets Node 22.18+/24 type-stripping) |
| license | `MIT` |

The `.d.ts` bundle MUST NOT import from or reference `typescript` types. Every public type below is self-contained plain TypeScript, so consumers need no extra `@types`.

---

## 2. Programmatic API (`import … from "erasable-codemod"`)

All functions are **synchronous** (the TypeScript Compiler API is synchronous) and never call `process.exit`, never write to `stdout`/`stderr`. They throw only `CodemodError` (§2.6); every expected-but-unsafe situation is returned as data, never thrown.

### 2.1 Exports (complete list; anything else is private)

```ts
export const VERSION: string;                       // package.json version, e.g. "0.1.0"
export const EXIT_CODES: Readonly<{
  OK: 0; FINDINGS: 1; USAGE: 2; PROJECT: 3; INTERNAL: 4;
}>;

export function runCodemod(options?: RunOptions): CodemodReport;
export function transformSource(input: TransformSourceInput, options?: TransformSourceOptions): TransformSourceResult;
export function auditTsconfig(options?: AuditOptions): TsconfigAudit;
export function createUnifiedDiff(path: string, before: string, after: string, contextLines?: number): string;

export class CodemodError extends Error {
  readonly code: ErrorCode;
  readonly exitCode: 2 | 3 | 4;
}

export type {
  TransformName, Severity, FindingCode, ErrorCode,
  RunOptions, CodemodReport, FileReport, Change, Finding, Summary,
  TransformSourceInput, TransformSourceOptions, TransformSourceResult,
  AuditOptions, TsconfigAudit, TsconfigCheck,
};
```

The legacy placeholder `runUtility` / `UtilityOptions` from the template is **removed**.

### 2.2 Shared types

```ts
export type TransformName = "enums" | "parameter-properties" | "angle-bracket-assertions";

export type Severity = "info" | "warning" | "error";

/** Stable machine-readable identifiers. Adding codes is non-breaking; renaming/removing is breaking. */
export type FindingCode =
  // enum transform — skip reasons
  | "ENUM_REVERSE_MAPPING"        // numeric enum used as E[number]
  | "ENUM_AMBIGUOUS_INDEX"        // E[x] where x is a non-literal string / any
  | "ENUM_NUMERIC_ESCAPE"         // numeric enum value escapes (Object.keys(E), for-in, spread, `in`, passed as argument, aliased)
  | "ENUM_COMPUTED_INITIALIZER"   // member initializer is not a compile-time constant
  | "ENUM_AMBIENT"                // `declare enum` (already erasable; informational)
  | "ENUM_MERGED"                 // multiple declarations, or merged with namespace/class/function
  | "ENUM_IN_NAMESPACE"           // nested in a namespace / module block / `declare global`
  | "ENUM_UNSUPPORTED_REFERENCE"  // a reference whose required rewrite cannot be expressed safely
  // parameter-properties transform — skip reasons
  | "PARAM_PROP_DECORATED"        // parameter carries a decorator
  | "PARAM_PROP_SUPER_NOT_TOPLEVEL" // derived ctor: no single top-level `super(...)` statement
  | "PARAM_PROP_INIT_ORDER"       // instance field initializer reads `this`, order would change
  | "PARAM_PROP_FIELD_CONFLICT"   // class already declares a member with the same name
  | "PARAM_PROP_UNPRINTABLE_TYPE" // inferred type cannot be written as source text
  // angle-bracket-assertions — (no skip reasons; TSX files are simply not eligible)
  // cross-cutting skip reasons
  | "OUT_OF_SCOPE_REFERENCE"      // required edit lies in a file excluded by the positional path filter
  | "VERIFY_FAILED"               // type-check after edit introduced new diagnostics; unit rolled back
  | "FILE_SYNTAX_ERROR"           // file has syntax errors; whole file untouched
  // manual-action items (no automatic transform exists)
  | "NAMESPACE_RUNTIME"           // instantiated `namespace` / `module` block
  | "IMPORT_EQUALS"               // `import x = require(...)` / `import x = A.B`
  | "EXPORT_EQUALS"               // `export = expr`
  | "OTHER_NON_ERASABLE"          // any other TS1294 diagnostic with no dedicated handler
  // project-level warnings
  | "PROJECT_REFERENCES_NOT_FOLLOWED"
  | "NO_TSCONFIG_INFERRED"
  // transformSource only
  | "EXTERNAL_REFERENCES_UNCHECKED"; // exported enum transformed without cross-file knowledge

export type ErrorCode =
  | "USAGE" | "PROJECT_NOT_FOUND" | "PROJECT_INVALID" | "PATH_NOT_FOUND" | "IO_ERROR" | "INTERNAL";

export interface Finding {
  code: FindingCode;
  severity: Severity;
  message: string;           // single line, human readable, deterministic
  hint?: string;             // optional single-line remediation advice
  transform?: TransformName; // present for skip reasons raised by a transform
  symbol?: string;           // enum name / class name, when applicable
  line: number;              // 1-based
  column: number;            // 1-based
  endLine: number;
  endColumn: number;
}

export interface Change {
  transform: TransformName;
  unitId: string;            // stable id: `${relPath}#${transform}@${line}:${column}` of the primary node
  symbol?: string;
  description: string;       // e.g. "enum Color -> const object + union type"
  line: number;              // location of the primary node in the ORIGINAL text
  column: number;
  /** Other files edited as part of this unit (e.g. `Color.Red` type references). Sorted. */
  alsoEdits: string[];
}
```

### 2.3 `runCodemod`

```ts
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
  filesWritten: number;                       // 0 unless `write: true`
  changes: Record<TransformName, number>;     // applied (or, in dry-run, proposed) units per transform
  skipped: number;                            // total skip findings (excludes severity "info" ENUM_AMBIENT)
  manual: number;                             // total manual-action findings
  verifyRollbacks: number;                    // units rolled back by verification
}

export interface FileReport {
  path: string;               // relative POSIX path
  changed: boolean;           // proposed/applied content differs from original
  written: boolean;           // true only when bytes were actually written to disk
  changes: Change[];          // sorted by (line, column)
  skipped: Finding[];         // sorted by (line, column, code)
  manual: Finding[];          // sorted by (line, column, code)
  diff?: string;              // unified diff, present iff `includeDiff` and `changed`
}

export interface CodemodReport {
  schemaVersion: 1;
  tool: { name: "erasable-codemod"; version: string; typescriptVersion: string };
  mode: "dry-run" | "write";
  project: { configPath: string | null; fileCount: number };
  summary: Summary;
  files: FileReport[];        // only files with ≥1 change, skip or manual item; sorted by `path` (ordinal)
  warnings: Finding[];        // project-level findings (no file position: line/column are 0)
  /** Unresolved non-erasable syntax remaining in scanned files AFTER this run (0 ⇒ project passes --erasableSyntaxOnly). */
  remainingViolations: number;
}
```

Behavioural guarantees:

1. **Dry-run purity:** with `write: false` no file, directory, or tsconfig is created, modified, or touched (mtime included).
2. **Determinism:** same inputs ⇒ byte-identical `CodemodReport` (no timestamps, durations, absolute paths, or hash-ordered iteration).
3. **Idempotence:** running with `write: true`, then again, yields `summary.changes` all `0` and `filesChanged === 0`.
4. **Atomic per file:** each file is written via temp-file + `rename`; BOM, newline style (LF/CRLF) and file mode are preserved.
5. **Never partially applies a unit:** a unit's edits (possibly spanning several files) are all applied or none are.
6. `remainingViolations` = count of TS1294 diagnostics (`erasableSyntaxOnly` forced on) over scanned files in the *post-run* program.

### 2.4 `transformSource` (single-file, in-memory)

For editors, tests, and embedding. Builds an isolated one-file program (default lib only; unresolved imports produce diagnostics that are identical before and after, so they never trigger rollback). Cross-file hazards cannot be seen, so for an **exported** enum, uses in other files are unknown: the enum is still transformed, and a `severity: "warning"` finding is attached noting that external references were not checked.

```ts
export interface TransformSourceInput {
  /** Virtual file name; the extension selects parsing (`.ts`, `.mts`, `.cts`, `.tsx`). Default: `"input.ts"`. */
  fileName?: string;
  text: string;
}
export interface TransformSourceOptions {
  transforms?: readonly TransformName[];   // default: all
  verify?: boolean;                        // default: true
}
export interface TransformSourceResult {
  output: string;                          // === input.text when nothing changed
  changed: boolean;
  changes: Change[];
  skipped: Finding[];
  manual: Finding[];
}
```

### 2.5 `auditTsconfig`

```ts
export interface AuditOptions { cwd?: string; project?: string; }

export interface TsconfigCheck {
  id: "erasableSyntaxOnly" | "verbatimModuleSyntax" | "rewriteRelativeImportExtensions";
  required: true;
  passed: boolean;
  actual: boolean | null;        // effective value after `extends` resolution; null = not set
  expected: true;
  message: string;               // one line, deterministic
  fix: string;                   // e.g. `Set "compilerOptions.erasableSyntaxOnly": true`
}

export interface TsconfigAudit {
  schemaVersion: 1;
  configPath: string;            // relative POSIX path
  ready: boolean;                // every check passed
  checks: TsconfigCheck[];       // fixed order: erasableSyntaxOnly, verbatimModuleSyntax, rewriteRelativeImportExtensions
  advisories: string[];          // non-gating notes, e.g. "allowImportingTsExtensions is set; rewriteRelativeImportExtensions is the recommended replacement"
}
```

Rules: values are the **effective** options after resolving `extends` (via the TypeScript config parser). `rewriteRelativeImportExtensions` passes only when it is literally `true` (the alternative `allowImportingTsExtensions` does not satisfy it but is mentioned in `advisories`). The audit never modifies the tsconfig.

### 2.6 Errors

`CodemodError` is thrown for: invalid options (`USAGE`, exitCode 2), missing/unparseable tsconfig or no project and no usable `paths` (`PROJECT_NOT_FOUND` / `PROJECT_INVALID`, 3), non-existent `paths` entry (`PATH_NOT_FOUND`, 2), write failure (`IO_ERROR`, 4), and unexpected internal failures (`INTERNAL`, 4). `message` is a single deterministic line.

### 2.7 `createUnifiedDiff`

Pure function. Returns `""` if `before === after`. Otherwise GNU-style unified diff:

```
--- a/<path>
+++ b/<path>
@@ -<oldStart>,<oldLen> +<newStart>,<newLen> @@
 context
-removed
+added
```

- Line-based Myers diff; hunks merged when their contexts touch/overlap; `,len` omitted when len is 1 (GNU convention).
- Lines split on `\n`; a trailing `\r` is kept as part of the line content. Missing final newline emits `\ No newline at end of file`.
- Output always ends with `\n`. No color, no timestamps.

---

## 3. CLI contract

```
erasable-codemod [options] [path ...]
```

`path` — zero or more files or directories (relative to cwd; **no glob expansion**) restricting which files may be modified. Default: whole project.

### 3.1 Options

| Option | Alias | Type | Default | Meaning |
| --- | --- | --- | --- | --- |
| `--dry-run` | | boolean | **on** | Print unified diffs; modify nothing. Explicit form accepted for clarity. |
| `--write` | | boolean | off | Apply edits to disk. Mutually exclusive with `--dry-run`. |
| `--check-tsconfig` | | boolean | off | Audit-only mode (§3.4). Runs no transforms and writes nothing; incompatible with `--write` and `--transform`. |
| `--project <file\|dir>` | `-p` | string | nearest `tsconfig.json` | tsconfig to load. |
| `--transform <names>` | `-t` | string | all | Comma-separated subset of `enums`, `parameter-properties`, `angle-bracket-assertions`. Repeatable. Unknown name ⇒ exit 2. |
| `--no-verify` | | boolean | verify on | Skip post-edit type-check and rollback. |
| `--context <n>` | | integer 0–50 | `3` | Diff context lines. |
| `--fail-on-skip` | | boolean | off | Exit 1 if any skip finding (severity ≥ warning) or manual-action item exists after the run. |
| `--fail-on-changes` | | boolean | off | Exit 1 if the run proposes/applies ≥1 change (use as a CI "is the repo migrated?" gate with `--dry-run`). |
| `--json` | | boolean | off | Machine-readable output (§3.3). |
| `--help` | `-h` | boolean | | Print usage to stdout, exit 0. |
| `--version` | `-v` | boolean | | Print `VERSION` and a newline to stdout, exit 0. |

Parsing uses `node:util` `parseArgs` with `strict: true`; `--` ends option parsing. `--help`/`--version` take precedence over everything else (including invalid combinations). Unknown options, missing values, repeated non-repeatable options, or conflicting flags ⇒ exit 2.

### 3.2 Exit codes (deterministic)

| Code | Name | When |
| --- | --- | --- |
| `0` | OK | Run completed; no gating condition tripped. Dry-run that found changes is still `0` unless `--fail-on-changes`. Skips/manual items are `0` unless `--fail-on-skip`. |
| `1` | FINDINGS | `--fail-on-skip` or `--fail-on-changes` tripped; or `--check-tsconfig` found a failing check. |
| `2` | USAGE | Invalid CLI arguments / option combinations / nonexistent `path`. |
| `3` | PROJECT | tsconfig not found, unreadable, or invalid (and none can be inferred). |
| `4` | INTERNAL | I/O failure while writing, or an unexpected internal error. |

Precedence when multiple apply: `4` > `3` > `2` > `1` > `0`. Skipped/manual findings **never** cause exit `4`. A crash MUST NOT exit `0` or `1`.

### 3.3 Output

**Streams.** Human mode: results on `stdout`, errors on `stderr`. `--json` mode: **exactly one JSON document followed by `\n` on `stdout`; `stderr` stays empty** (including usage and project errors), so `erasable-codemod --json | jq` is always parseable.

**Human mode, dry-run** (stdout): for each changed file, in path order, its unified diff; then a blank line; then a summary block:

```
erasable-codemod: dry-run (no files modified)
  files changed : 3
  enums         : 2
  param props   : 4
  angle-brackets: 1
  skipped       : 1
  manual action : 2
```

Skip and manual items are printed to **stderr** in human mode, one per line, as `path:line:col: <severity> <CODE>: <message>`, and are sorted by path, line, column, code. Project-level warnings use `<project>:0:0:`.

**Human mode, `--write`:** no diffs; stdout shows per changed file `updated <path>` (sorted), then the summary block with the first line `erasable-codemod: wrote N file(s)`.

**`--json` mode, transform run:** the `CodemodReport` of §2.3 serialized with 2-space indent, plus a top-level `"exitCode": <number>` and `"ok": <boolean>` (`ok === (exitCode === 0)`). `files[].diff` is present in dry-run, absent in `--write` (override not exposed on the CLI).

**`--json` error:**

```json
{ "schemaVersion": 1, "ok": false, "exitCode": 2, "error": { "code": "USAGE", "message": "Unknown option '--wirte'" } }
```

**`--json` and `--check-tsconfig`:** the `TsconfigAudit` object plus `"ok"` and `"exitCode"`.

Property order in JSON output is fixed: `schemaVersion`, `ok`, `exitCode`, then the remaining properties in the order the interfaces above declare them.

### 3.4 `--check-tsconfig`

Human output (stdout):

```
tsconfig.json
  [pass] erasableSyntaxOnly
  [fail] verbatimModuleSyntax — not set; Set "compilerOptions.verbatimModuleSyntax": true
  [fail] rewriteRelativeImportExtensions — not set; Set "compilerOptions.rewriteRelativeImportExtensions": true
not ready: 2 of 3 checks failed
```

Exit `0` if `ready`, `1` otherwise, `3` if the tsconfig cannot be loaded.

### 3.5 Help text (exact)

`--help` prints exactly the following (followed by one `\n`) to stdout:

```
Usage: erasable-codemod [options] [path ...]

Refactor TypeScript so it passes --erasableSyntaxOnly and runs under Node.js
native type-stripping. Dry-run by default.

Transforms:
  enums                      enum -> `as const` object + union type
  parameter-properties       constructor(private x) -> field + this.x = x
  angle-bracket-assertions   <T>expr -> expr as T

Options:
      --dry-run              Print unified diffs, modify nothing (default)
      --write                Apply changes to disk
      --check-tsconfig       Audit tsconfig for erasable-syntax readiness
  -p, --project <path>       tsconfig.json file or directory
  -t, --transform <names>    Comma-separated subset of transforms
      --no-verify            Skip post-edit type-check and rollback
      --context <n>          Diff context lines (default 3)
      --fail-on-skip         Exit 1 if anything was skipped or needs manual work
      --fail-on-changes      Exit 1 if any change is proposed or applied
      --json                 Machine-readable JSON output
  -h, --help                 Show this help
  -v, --version              Show version

Exit codes: 0 ok, 1 findings, 2 usage error, 3 project error, 4 internal error
```

### 3.6 Invariants tested by the CLI contract suite

1. `--help` and `--version` exit 0, print to stdout only, work with no tsconfig present.
2. `--json` stdout is always a single valid JSON document, in success **and** every error path.
3. `--dry-run` leaves a fixture tree byte-identical and mtime-unchanged.
4. `--write` then `tsc --noEmit --erasableSyntaxOnly` passes on all "safe" fixtures; written `.ts` files run under `node` (≥22.18) with no flag.
5. Re-running `--write` is a no-op (idempotent), exit 0.
6. `--write --dry-run`, `--check-tsconfig --write`, unknown flags, bad `--context`, unknown transform ⇒ exit 2.
7. Missing tsconfig with no `path` ⇒ exit 3.

---

## 4. Transform output contract (exact shapes)

Whitespace not shown is **preserved from the source** (edits are targeted text-span replacements, never re-printed ASTs).

### 4.1 `enums`

```ts
// before
export enum Color { Red = "RED", Green = "GREEN" }
enum Level { Low, Mid = 5, High }
// after
export const Color = { Red: "RED", Green: "GREEN" } as const;
export type Color = (typeof Color)[keyof typeof Color];
const Level = { Low: 0, Mid: 5, High: 6 } as const;
type Level = (typeof Level)[keyof typeof Level];
```

- Declaration keyword is `const`; `export` retained; `const enum` → same output (`const` keyword consumed); `declare enum` untouched.
- The type alias is emitted on a new line directly after the closing `}` + `as const;`, with the same indentation and an `export ` prefix iff the enum was exported.
- Member initializers: string literal, no-substitution template, numeric literal, and `-<numeric literal>` are kept verbatim; every other constant expression (e.g. `1 << 2`, `A | B`, references to earlier members) and every implicit initializer is replaced by its evaluated literal.
- Existing comments/JSDoc on the enum and members, trailing commas, and quoted member names are preserved.
- Qualified **type-position** references to a member (`let x: Color.Red`) are rewritten to `typeof Color.Red` (possibly in other files; this is a multi-file unit).
- Empty enum → `const E = {} as const;` / `type E = (typeof E)[keyof typeof E];` (resolves to `never`).

### 4.2 `parameter-properties`

```ts
// before
class Repo extends Base {
  constructor(private readonly db: Db, public name = "repo", opt?: number) {
    super(opt);
    this.init();
  }
}
// after
class Repo extends Base {
  private readonly db: Db;
  public name: string;
  constructor(db: Db, name = "repo", opt?: number) {
    super(opt);
    this.db = db;
    this.name = name;
    this.init();
  }
}
```

- Fields are inserted immediately before the constructor (before its leading JSDoc), in parameter order, same indentation as the constructor; accessibility, `readonly`, `override` modifiers and `?` are copied; an explicit type annotation is copied verbatim.
- Assignments are inserted as new statements: **non-derived class** — first statement of the body (after any directive prologue); **derived class** — immediately after the single top-level `super(...)` expression statement. Order equals parameter order.
- Parameter modifiers are deleted from the parameter; all other tokens (defaults, comments, decorators-free names) are untouched.
- A leading JSDoc on a parameter is copied onto its field.

### 4.3 `angle-bracket-assertions`

```ts
const a = <Foo>bar;            // const a = bar as Foo;
const b = (<Foo>bar).baz;      // const b = (bar as Foo).baz;
const c = <number>x + 1;       // const c = (x as number) + 1;
const d = <A><B>x;             // const d = x as B as A;
const e = <const>["a", "b"];   // const e = ["a", "b"] as const;
```

Parentheses are added **iff** the assertion's parent is not one of: expression statement (unless the result starts with `{`), variable/property/parameter initializer, assignment right-hand side, call/`new` argument, array element, return/throw expression, parenthesized expression, template span, spread element, arrow concise body (unless result starts with `{`), `as`/`satisfies`/non-null operand. Applies only to `.ts`, `.mts`, `.cts`; `.tsx` files are ineligible (the syntax is not an assertion there).

### 4.4 Manual-action reporter

No edits. For each unresolved TS1294 site: `NAMESPACE_RUNTIME`, `IMPORT_EQUALS`, `EXPORT_EQUALS`, else `OTHER_NON_ERASABLE`; `severity: "error"`; `line`/`column`/`endLine`/`endColumn` span the offending declaration head (keyword through name, or the full `export = expr` statement); each has a `hint`.

---

## 5. Stability & versioning

- Semver. The following are public contract: exports in §2.1, `schemaVersion` + JSON shapes, `FindingCode` strings, exit codes, flag names, `--help` text structure, transform output shapes in §4.
- `schemaVersion` increments only on a breaking JSON change.
- Human-readable `message`/`hint` wording is **not** contract (but is deterministic); automation MUST key off `code`.
