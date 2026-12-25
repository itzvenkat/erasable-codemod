# LLD — erasable-codemod

Module-level contracts. Public types/behavior: [API_CONTRACT.md](./API_CONTRACT.md). Algorithms and edge-case decisions: [RFC.md](./RFC.md) §4–§6 (not repeated here). Import specifiers in `src/` use `.js` suffixes (NodeNext). Every file is erasable-syntax clean.

## 1. File map

```
src/
  index.ts            public re-exports only (API_CONTRACT §2.1)
  cli.ts              bin; exports main(argv, io) for tests; only file using process
  types.ts            public types (API_CONTRACT §2.2–2.5) — no `typescript` imports
  errors.ts           CodemodError, EXIT_CODES
  version.ts          VERSION (reads ../package.json relative to import.meta.url)
  units.ts            internal Edit / Unit / RawFinding / StageContext types + helpers
  ts-loader.ts        loadTs(): lazy createRequire("typescript"), version guard (>= 5.8)
  diff.ts             createUnifiedDiff (Myers)
  edits.ts            applyEdits, assertNoOverlap, detectNewline/indent/BOM, OffsetMap
  project.ts          loadProject()
  audit.ts            auditTsconfig()
  verify.ts           OverlayHost, collectDiagnostics, verifyUnits()
  manual.ts           collectManualFindings()
  transforms/enums.ts | params.ts | assertions.ts
  report.ts           buildReport(), renderHuman(), sorting
  run.ts              runCodemod()
  transform-source.ts transformSource()
scripts/check-size.mjs   bundle budget
tests/                   one *.test.ts per module + helpers.ts + fixtures/
```

## 2. Internal types (`units.ts`)

```ts
export interface Edit { file: string; start: number; end: number; text: string }  // offsets in the text analysed by the stage

export interface RawFinding {
  code: FindingCode; severity: Severity; message: string; hint?: string;
  transform?: TransformName; symbol?: string;
  file: string; start: number; end: number;     // stage-local offsets; run.ts maps to original line/col
}

export interface Unit {
  transform: TransformName;
  primaryFile: string; primaryStart: number;    // anchor for unitId and Change.line/column
  symbol?: string; description: string;
  edits: Edit[];                                // may span several files; all-or-none
}

export interface StageContext {                 // handed to every analyzer
  ts: typeof import("typescript");
  program: import("typescript").Program;
  checker: import("typescript").TypeChecker;
  eligible: ReadonlySet<string>;                // absolute normalized paths that may be edited
  inScope(file: string): boolean;               // positional path filter
  text(file: string): string;                   // current stage text
}

export interface AnalyzerResult { units: Unit[]; findings: RawFinding[] }
export type Analyzer = (ctx: StageContext) => AnalyzerResult;
```

Paths inside the pipeline are absolute with `/` separators (`ts.sys` normalised); relativisation to `cwd` happens only in `report.ts`.

## 3. Module contracts

### `errors.ts`
`EXIT_CODES = Object.freeze({OK:0,FINDINGS:1,USAGE:2,PROJECT:3,INTERNAL:4})`. `class CodemodError extends Error { code; exitCode }` with explicit field declarations and an assignment in the constructor (no parameter properties). Exit code derived from `code`: USAGE/PATH_NOT_FOUND→2, PROJECT_NOT_FOUND/PROJECT_INVALID→3, IO_ERROR/INTERNAL→4. Helper `toCodemodError(unknown): CodemodError` wraps arbitrary throws as `INTERNAL`.

### `ts-loader.ts`
`loadTs(): typeof import("typescript")` — memoized `createRequire(import.meta.url)("typescript")`; throws `INTERNAL` if `ts.version` < 5.8. Only this file (and `import type`) references the package so that `index.ts`/`cli.ts` import cost stays near zero.

### `diff.ts`
`createUnifiedDiff(path, before, after, contextLines = 3)`; Myers O(ND) on `split("\n")`; hunk header GNU rules (`,len` omitted when 1; start is `line-1` for empty ranges); EOF-newline marker; always ends with `\n`; `""` when equal. Context validated integer 0–50 else `USAGE`.

### `edits.ts`
- `applyEdits(text, edits): string` — validates then splices descending by `start`; zero-width inserts at the same offset keep input order.
- `assertNoOverlap(edits)` throws `INTERNAL` on overlapping non-identical ranges.
- `detectNewline(text): "\n" | "\r\n"`, `hasBom(text)`, `detectIndentUnit(text, nodeHint?)` (fallback two spaces), `indentOf(text, pos)` (leading whitespace of the line containing `pos`).
- `class OffsetMap` (plain class, explicit fields): `static fromEdits(edits)`, `compose(other)`, `toOriginal(offset)`; offsets inside inserted/replaced text snap to the edit start.
- `lineCol(text, offset): {line, column}` (1-based, UTF-16 units; BOM not counted).

### `project.ts`
`loadProject(opts: {cwd, project?, paths?}): LoadedProject` with
`{ ts, configPath: string|null, options: CompilerOptions (overrides applied), rootNames: string[], eligible: Set<string>, inScope(f), warnings: RawProjectWarning[], syntaxErrorFiles: Map<string,Diagnostic> , createProgram(host?, oldProgram?) }`. Implements RFC §4.3 (config discovery walking up from `cwd`, `PROJECT_INVALID` on config diagnostics, forced overrides, inferred project when only `paths` given, `PROJECT_REFERENCES_NOT_FOLLOWED`, eligibility rules, symlink realpath check, `PATH_NOT_FOUND` for missing `paths`). Never creates/touches files.

### `audit.ts`
`auditTsconfig({cwd, project})` — `ts.getParsedCommandLineOfConfigFile` options only (no program), three checks in fixed order, `rewriteRelativeImportExtensions` passes only when `=== true`, advisory when `allowImportingTsExtensions` is set. Missing config ⇒ `PROJECT_NOT_FOUND`; parse errors ⇒ `PROJECT_INVALID`.

### `verify.ts`
- `class OverlayHost` (wraps `ts.createCompilerHost`): `setText(file, text)`; serves edited text for `readFile`/`getSourceFile`/`fileExists`.
- `diagnosticKeys(program, files): Map<string, number>` — multiset keyed `relPath|code|flattenedMessage`, excluding code 1294.
- `verifyUnits(input: {project, host, baselineKeys, units, baseTexts}): { accepted: Unit[]; rejected: {unit: Unit; diagnostic: string}[] }` — implements RFC §4.5: candidate program with `oldProgram`; cluster = connected components over shared edited files (union-find); per-cluster verification; union re-verification; full rollback fallback. Returns the post-accept program for reuse as the next baseline.
- `verify=false` path is handled by the caller (accept everything).

### `manual.ts`
`collectManualFindings(program, checker, eligible, textOf): RawFinding[]` — TS1294 diagnostics with `erasableSyntaxOnly` forced; smallest enclosing node → `NAMESPACE_RUNTIME | IMPORT_EQUALS | EXPORT_EQUALS | OTHER_NON_ERASABLE`; spans per API_CONTRACT §4.4; non-reported for enums/param props that already have skip findings **only** for codes classified `OTHER_NON_ERASABLE` at those node kinds (dedupe by enclosing declaration kind). Also returns `count` = number of TS1294 diagnostics (feeds `remainingViolations`).

### `transforms/enums.ts`
`analyzeEnums: Analyzer`. Internals (each separately testable):
- `buildReferenceIndex(ctx): Map<ts.Symbol, EnumRef[]>` — one identifier pass with alias resolution; `EnumRef = { node, file, context: "type" | "qualifiedType" | "value" | "indexLiteral" | "indexNumber" | "indexString" | "export" | "import" | "escape" | "unsupported" }`.
- `checkGates(enumDecl, refs)` → `RawFinding | undefined` using RFC §5.1 gate table order: ambient (info) → placement → merging → constants → references → scope.
- `emitEnum(enumDecl, ctx): Unit` — token-level edits RFC §5.1 "Emission", plus `typeof E.M` edits for qualified type refs; newline/indent from `edits.ts`.
`numeric` = any member constant is a `number`.

### `transforms/params.ts`
`analyzeParamProps: Analyzer` — gates RFC §5.2, field type text, edits: modifier deletion, field insertion before constructor leading trivia (copy parameter JSDoc), assignment insertion (non-derived: first statement after directive prologue / empty body; derived: after the single top-level `super(...)`; single-line bodies insert inline). Helper `fieldTypeText(param, checker)` returns `string | undefined` (undefined ⇒ `PARAM_PROP_UNPRINTABLE_TYPE`).

### `transforms/assertions.ts`
`analyzeAssertions: Analyzer` — `TypeAssertion` in `.ts/.mts/.cts`; recursive replacement text builder; `needsParens(parent)` implementing API_CONTRACT §4.3 table; wraps `{`/`function`/`class`-leading results at statement start or arrow concise body; emits only outermost edits. Verification re-parse oracle lives in tests.

### `report.ts`
`buildReport(state): CodemodReport` and `renderHuman(report, {write}): {stdout: string; stderr: string}` per API_CONTRACT §3.3. All sorting uses ordinal comparison (`a < b ? -1 : a > b ? 1 : 0`). `unitId = ${relPath}#${transform}@${line}:${column}` using original coordinates.

### `run.ts`
```ts
export function runCodemod(options?: RunOptions): CodemodReport
```
Validates options (`USAGE`), loads project, runs stages with `OverlayHost` + `verifyUnits`, composes `OffsetMap` per file, calls `collectManualFindings`, builds report, writes files atomically when `write` (`<dir>/.<name>.<pid>.tmp` → `renameSync`, preserve `mode`; `IO_ERROR` lists written/unwritten files). Dry-run performs zero filesystem writes. Refuses to write `.d.ts`, `node_modules`, or paths outside realpath(`cwd`).

### `transform-source.ts`
`transformSource(input, options)` — one-file in-memory program (`OverlayHost` with virtual file, default lib only, inferred options as RFC §4.3.3), reuses the run.ts stage engine through an internal `runStages(projectLike, …)` function; adds `EXTERNAL_REFERENCES_UNCHECKED` warning for transformed exported enums.

### `cli.ts`
`export async function main(argv: string[], io: {stdout(s): void; stderr(s): void}): Promise<number>` — `parseArgs({strict:true, allowPositionals:true, options})`; `--help`/`--version` handled first; validation → `USAGE`; lazily `await import("./index.js")`; JSON mode emits exactly one document on stdout and nothing on stderr (errors as `{schemaVersion, ok:false, exitCode, error}`); exit code precedence 4>3>2>1>0. The bottom of the file runs `main(process.argv.slice(2), …)` then sets `process.exitCode` only when invoked as the entry (guard: `import.meta.url === pathToFileURL(process.argv[1]).href` or the realpath equivalent) so tests can import `main` safely.

## 4. Test helpers (`tests/helpers.ts`, created in T-03 and extended later)

- `makeProject(files: Record<string,string>, tsconfig?: object): { dir: string; cleanup(): void }` — `mkdtempSync` fixture.
- `stageHarness(files, analyzer)` (added with T-04's loader): builds a `StageContext` for a temp project and returns raw `units`/`findings` plus `applyUnits()` → resulting texts, so analyzer tests assert on output text without the orchestrator.
- `expectNoSyntaxErrors(text, fileName)` — `ts.createSourceFile` + `parseDiagnostics` check.

## 5. Package/config deltas (T-01 unless noted)

- `package.json`: `typescript` → `dependencies`; add `"./package.json"` export; scripts `size` (`node scripts/check-size.mjs`, T-14) and `pack:smoke` (T-15); `lint` stays `tsc --noEmit`.
- `tsconfig.json`: add `"erasableSyntaxOnly": true`; `include` adds `vitest.config.ts` and `scripts/**` is NOT included (plain `.mjs`).
- `tsup.config.ts`: `external: ["typescript"]`, `entry` unchanged, shebang preserved on `cli.js`.
- `pnpm-workspace.yaml`, `.github/workflows/*`, `LICENSE`: untouched.
