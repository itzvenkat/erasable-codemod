# RFC: erasable-codemod — a type-aware codemod for `--erasableSyntaxOnly` and Node.js type-stripping

- **Status:** Accepted for implementation (Phase 1 spec)
- **Companion:** [API_CONTRACT.md](./API_CONTRACT.md) (normative public API/CLI surface)
- **Track / template:** `oss_utility` / `oss-lib-cli-ts`
- **License:** MIT

## 1. Summary

`erasable-codemod` is a CLI and programmatic API that rewrites the three TypeScript constructs that Node.js native type-stripping cannot execute and that a codebase must remove to enable `erasableSyntaxOnly`:

| Construct | Strip-mode failure | Rewrite |
| --- | --- | --- |
| `enum` / `const enum` | `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` | `as const` object + companion union type |
| constructor parameter properties | same | explicit field + `this.x = x;` |
| `<T>expr` assertions | same (verified on Node 24.15: *"The angle-bracket syntax for type assertions … is not supported in type strip mode"*) | `expr as T` |

It additionally **reports** (never auto-rewrites) runtime `namespace` blocks and `import x = …` / `export = …`, and audits `tsconfig` readiness.

Unlike text/AST-pattern codemods (`jscodeshift`, `ast-grep`), every semantic decision is guarded by the real TypeScript `TypeChecker`, and every edit is validated by re-type-checking the result. Edits are **targeted text-span replacements** so comments, decorators-adjacent trivia, and formatting survive.

Note: `tsc --erasableSyntaxOnly` (TS1294) flags enums, parameter properties, runtime namespaces, `import =` and `export =` — **but not** angle-bracket assertions. That transform exists purely because Node's strip mode rejects them, so `tsc` alone cannot be the oracle for it.

## 2. Goals and non-goals

### Goals (MVP — maps 1:1 to the approved spec)
1. Strict-ESM CLI + API on the TypeScript Compiler API (`typescript` is the only runtime dependency).
2. Checker-guarded `enum` → `as const` + union type (string, auto-increment numeric, exported, `const enum`); skip and report reverse-mapped, ambient, computed, merged, or otherwise unsafe enums.
3. Parameter-property transform with correct ordering (`this.x = x` after `super(...)`).
4. Angle-bracket assertion transform with correct parenthesization.
5. Dry-run unified diff by default, `--write`, `--json`, `--check-tsconfig`.
6. Manual-action reporter for runtime `namespace` and `import =` / `export =` with exact positions.

### Non-goals
- Rewriting merged/multi-file runtime `namespace` architectures or CJS `export =` public APIs.
- Rewriting path aliases or converting ESM↔CJS.
- Being a linter or replacing `tsc`/ESLint.
- Pretty-printing / reformatting (we never run a printer or formatter).
- Following `references` in solution-style tsconfigs (warned; run once per project with `-p`). Revisit post-MVP.
- Handling `.js`/`.jsx` sources, Vue/Svelte SFCs, or decorator metadata emit (`emitDecoratorMetadata`).

## 3. Constraints and dependency budget

Normative, from CONSTITUTION.md:

| Invariant | How this design satisfies it |
| --- | --- |
| 1. 0–2 runtime deps | **Exactly 1**: `typescript` in `dependencies` (`^5.8.2`). Everything else is Node built-ins: `node:fs`, `node:path`, `node:util` (`parseArgs`), `node:url`, `node:crypto` (not required; unit ids are positional). No chalk/commander/glob/diff/ora. |
| 2. Strict TS, clean ESM | `strict`, `noUncheckedIndexedAccess` already in `tsconfig.json`; `"type":"module"`; `tsup` ESM + bundled `.d.ts`; `publint` clean. |
| 3. Cooldown / no tokens | `pnpm-workspace.yaml` keeps `minimumReleaseAge: 10080`; `release.yml` uses OIDC trusted publishing, no `NPM_TOKEN`. Neither is modified by this project. |
| 4. CLI DX | `--help`, `--version`, `--json`, deterministic exit codes — API_CONTRACT §3. |
| 5. Quality gates | `tsc --noEmit`; vitest ≥ 80% statements; `publint`; bundle budget (§12); `osv-scanner`. |
| 6. License | `LICENSE` is MIT and `package.json` `license` is `MIT` (already present; unchanged). |

**Why `dependencies`, not `peerDependencies`:** the acceptance criteria require "= 1 runtime dependency", and the codemod must parse with a TypeScript ≥ 5.8 that understands `erasableSyntaxOnly` and `rewriteRelativeImportExtensions` regardless of what the target repo has installed. A peer would make `npx erasable-codemod` in a repo pinned to TS 5.4 fail or mis-parse. Cost: ~23 MB install for one-shot use; accepted (and `typescript` is already pre-baked for offline verification). The target repo's own TypeScript is never imported.

**`package.json` deltas required of implementers:**
- Move `typescript` from `devDependencies` to `dependencies` (same range `^5.8.2`); keep `dependencies` at exactly one key.
- Add `"./package.json": "./package.json"` to `exports`.
- Add devDependency `@vitest/coverage-v8` pinned to the installed `vitest` major/minor (see Risk R1).
- Add scripts: `size` (bundle budget check), `pack:smoke`. Keep `build`, `typecheck`, `test`, `verify:pkg`.
- `engines.node` stays `>=20.0.0` (the tool needs no Node 22 APIs; see §4.6 — no `fs.glob`).

No new files outside `src/`, `tests/`, `scripts/`, `docs/`, `README.md`.

## 4. Architecture

### 4.1 Pipeline

```mermaid
flowchart LR
  A[CLI parseArgs] --> B[Project loader]
  B --> C[Program + TypeChecker]
  C --> S1["Stage 1: enums"]
  S1 --> S2["Stage 2: parameter properties"]
  S2 --> S3["Stage 3: angle-bracket assertions"]
  S3 --> D4[manual reporter via TS1294]
  S1 & S2 & S3 -. each stage .-> V[Units -> edit engine -> verifier with cluster rollback]
  D4 --> I[Differ / Writer]
  I --> J[Reporter: human / JSON]
```

### 4.2 Module layout (`src/`)

| Module | Responsibility | Public? |
| --- | --- | --- |
| `index.ts` | Re-exports the API of API_CONTRACT §2.1 only. | yes |
| `cli.ts` | `parseArgs`, option validation, output formatting, exit codes. Only place that touches `process`. | bin |
| `run.ts` | `runCodemod` orchestration. | no |
| `project.ts` | Locate/parse tsconfig, build `ts.Program`, file filtering. | no |
| `audit.ts` | `auditTsconfig`. | no |
| `units.ts` | `Unit`, `Edit`, `Finding` types; id generation. | no |
| `transforms/enums.ts` | Enum analyzer. | no |
| `transforms/params.ts` | Parameter-property analyzer. | no |
| `transforms/assertions.ts` | Angle-bracket analyzer. | no |
| `manual.ts` | TS1294 classification. | no |
| `edits.ts` | Overlap detection, ordered application, newline/indent helpers. | no |
| `verify.ts` | Overlay `CompilerHost`, diagnostic diffing, cluster bisection. | no |
| `diff.ts` | Myers diff + unified formatter (`createUnifiedDiff`). | partly |
| `report.ts` | Report assembly, sorting, human renderer. | no |
| `errors.ts` | `CodemodError`, `EXIT_CODES`. | yes |

Core types:

```ts
interface Edit { file: string; start: number; end: number; text: string }   // offsets into ORIGINAL text
interface Unit {                         // atomic: all edits applied or none
  id: string; transform: TransformName; primaryFile: string;
  edits: Edit[]; change: Change;
}
```

`index.ts` must not re-export anything from `typescript`; no `ts.*` type may appear in an exported signature (keeps the `.d.ts` self-contained and the import of the package cheap — `typescript` is imported lazily inside `run.ts`/`project.ts` so `--help`/`--version` never load it; this is what keeps `--version` fast).

### 4.3 Project loading

1. Resolve config: `--project` (file or dir) or `ts.findConfigFile(cwd, ts.sys.fileExists)`. Parse with `ts.getParsedCommandLineOfConfigFile` (handles `extends`, `include`/`exclude`, `files`). Any config error diagnostic ⇒ `PROJECT_INVALID` (exit 3).
2. Effective options = parsed options **plus overrides applied only to the in-memory program**: `erasableSyntaxOnly: true`, `noEmit: true`, `incremental: false`, `composite: false`, `tsBuildInfoFile` unset, `declaration/emit*` off. The tsconfig on disk is never touched.
3. No tsconfig but positional paths given ⇒ inferred project (`target: ESNext`, `module/moduleResolution: NodeNext`, `strict`, `skipLibCheck`, `noEmit`) over the files under those paths; emit warning `NO_TSCONFIG_INFERRED`. No tsconfig and no paths ⇒ exit 3.
4. `files: []` + `references` ⇒ warning `PROJECT_REFERENCES_NOT_FOLLOWED`; zero files ⇒ report is empty, exit 0.
5. **Eligible files** to modify: project root files that are not `.d.ts`, not under `node_modules`, not from an external library (`program.isSourceFileFromExternalLibrary`), extension `.ts/.mts/.cts/.tsx`, and inside the positional path filter. Others are read-only context.
6. Files with syntactic diagnostics (`program.getSyntacticDiagnostics(sf)`) ⇒ `FILE_SYNTAX_ERROR`, file left untouched.

File enumeration uses `ts.sys.readDirectory` via the config parser (no `fs.glob`, which is Node 22+ only).

### 4.4 Edit engine

- Every transform produces `Unit`s of `Edit`s expressed against the **original** text. Edits never reformat anything outside their spans.
- `edits.ts` sorts edits per file by `start` descending and splices. Before applying, it asserts that edits in one file do not overlap and do not touch each other's span unless they are zero-width inserts at distinct positions (two inserts at the same position keep unit order, then parameter order). Within one stage, units are analysed independently and any overlap (inside or between units) is an implementation bug ⇒ `INTERNAL` error (exit 4), never silent data loss.
- **Nested units:** angle-bracket assertions nested in assertions are handled inside the assertion analyzer, which builds the replacement text recursively from the final text of the children and emits a single outermost edit. Overlaps *between different transforms* cannot occur because transforms run in sequential stages (§4.5).
- **Trivia:** CRLF is detected per file (first newline); inserted text uses it. Indentation unit is detected from the enclosing construct (class/enum body members), falling back to the file's first indented line, then two spaces. UTF-8 BOM preserved.

### 4.5 Stages, verification and rollback

**Stages.** Transforms run as sequential stages in a fixed order — `enums` → `parameter-properties` → `angle-bracket-assertions` — each analysing the *current in-memory text* (original text with all previously accepted stages applied, served to TypeScript through the overlay host below). This is required for correctness: an enum unit rewrites `Color.Red` → `typeof Color.Red` inside type text that a later stage copies (a parameter-property type annotation) or wraps (an assertion's `<Color.Red>`); analysing all transforms against the original text would yield overlapping edits and stale copied text. Disabled transforms (`--transform`) are simply skipped stages. Each stage ends with verification (below); the stage-N result program is the baseline for stage N+1, so verification costs no extra baseline program.

**Reported coordinates.** All `line`/`column` values in `Change`/`Finding` refer to the **original** file text. Stage-local offsets are mapped back through an offset map composed from each stage's accepted edits (positions inside inserted/replaced text snap to the start of the edit). `unitId` uses original coordinates.

Goal: the guarantee "`--write` never turns a compiling project into a non-compiling one" (modulo cluster-level granularity).

1. **Baseline (per stage):** `B` = multiset of `(relPath, code, messageText)` for syntactic + semantic diagnostics of all eligible files **excluding TS1294** (those are expected to vanish), computed once on the original program.
2. **Candidate:** build a new program with a `CompilerHost` overlay whose `readFile`/`getSourceFile` serve edited text for changed files (passing `oldProgram` for structure reuse). `C` = same multiset. `new = C − B`. (Positions are excluded from the key, since edits shift them.)
3. If `new` is empty ⇒ accept everything.
4. Otherwise compute **clusters**: connected components of units linked by shared edited files. Verify each cluster alone (against `B`); a cluster with new diagnostics is rolled back, each of its units recorded as `VERIFY_FAILED` (message embeds the first new diagnostic, `file:line TSxxxx`). Then re-verify the union of accepted clusters once; if that *still* fails (cross-cluster interaction), roll back **all** and mark all remaining units `VERIFY_FAILED`. Never write a result that did not pass its verification (unless `--no-verify`). Rolled-back units of one stage do not affect other stages' units, but a later stage re-analyses the surviving text, so a skipped enum simply remains an enum (still reported by the manual/TS1294 pass).
5. Cost control: verification builds ≤ `clusters + 2` programs per stage that has edits (with `oldProgram` reuse). Documented trade-off: a cluster is the rollback granularity.

Typical failure that this catches: numeric enum → union literal is stricter than TS's numeric-enum assignability, so `const l: Level = 99` or `Level` assigned from arbitrary `number` that previously compiled now errors.

### 4.6 Diff and write

- `diff.ts`: in-house Myers O(ND) line diff + GNU unified formatter (~120 LOC). Path labels `a/<rel>` / `b/<rel>`. Deterministic (files sorted by path using ordinal comparison, not locale).
- Write: `writeFileSync(tmp)` in the same directory (`.<name>.<pid>.tmp`) then `renameSync`; copy original `mode`; BOM and newlines preserved by construction (edits are splices). On a write failure the tool stops, reports which files were written and which were not, exits 4. Idempotence makes re-running safe.

## 5. Transform design

### 5.1 Enums

**Candidate selection.** Walk each eligible file for `EnumDeclaration`. A *unit* is one enum; it may carry edits in other files.

**Eligibility gates (each failure ⇒ skip finding, no edit):**

| Gate | Check | Code |
| --- | --- | --- |
| Ambient | node has `Ambient` flag (`declare enum`) — already erasable, info only | `ENUM_AMBIENT` (severity `info`) |
| Placement | any ancestor is `ModuleDeclaration`/`ModuleBlock`/`declare global` | `ENUM_IN_NAMESPACE` |
| Merging | `symbol.declarations.length > 1`, or symbol flags include `ValueModule`, `Class`, `Function`, `NamespaceModule` | `ENUM_MERGED` |
| Constants | every member has `checker.getConstantValue(member)` of type `string \| number`, finite (not `NaN`/`±Infinity`) | `ENUM_COMPUTED_INITIALIZER` (reported on the offending member) |
| Reference safety | see below | `ENUM_REVERSE_MAPPING` / `ENUM_AMBIGUOUS_INDEX` / `ENUM_NUMERIC_ESCAPE` / `ENUM_UNSUPPORTED_REFERENCE` |
| Scope | all edits fall in files passing the positional filter | `OUT_OF_SCOPE_REFERENCE` |

**Reference index.** One pass over all program source files (not just eligible ones — a reverse-mapped use could be anywhere, including excluded files, so they still *block*): for each `Identifier`, `checker.getSymbolAtLocation(id)`; if it is an alias (`SymbolFlags.Alias`) resolve with `checker.getAliasedSymbol`; if it equals an enum's symbol, record the reference with its syntactic context. This handles imports, re-exports (`export { E } from`), `import * as ns` (`ns.E` property access resolves through the namespace symbol's exports), and renamed imports. Built once, O(identifiers).

**Context classification** of each reference to enum `E`:

| Context | Numeric enum | String-only enum |
| --- | --- | --- |
| Type position `E`, `typeof E`, `keyof typeof E` | OK | OK |
| Type position qualified `E.M` | OK — rewrite to `typeof E.M` | same |
| Value `E.M` (property access) | OK | OK |
| Value `E["M"]` / `E[k]` where arg type is a union of member-name string literals | OK | OK |
| Value `E[n]` where arg type has `NumberLike` | **skip** `ENUM_REVERSE_MAPPING` | n/a (type error already) |
| Value `E[s]` where arg is `string`/`any`/unresolvable | **skip** `ENUM_AMBIGUOUS_INDEX` | OK |
| `export { E }`, `import { E }`, `export * ` | OK | OK |
| Any other value use: argument to a call (`Object.keys(E)`, `Object.entries`, `fn(E)`), `for…in`, spread, `x in E`, assigned/aliased (`const m = E`), returned | **skip** `ENUM_NUMERIC_ESCAPE` — numeric enum objects contain reverse keys at runtime, so enumeration semantics differ | OK (string enum objects have identical own-keys/values) |
| `E.M` used as a heritage/`implements` target, or other type position with no `typeof`-expressible rewrite | skip `ENUM_UNSUPPORTED_REFERENCE` | skip |

A *numeric* enum is one where any member's constant value is a `number` (heterogeneous enums are treated as numeric — their numeric members have reverse keys).

**Emission** (token-level edits, preserving all trivia):

Given `export const enum Color { /*c*/ Red = "R", Green, }`:

1. Replace the span from the `const` keyword (const enum) or `enum` keyword up to and including `{` with `const <Name> = {`. A leading `export` and any JSDoc before it stay untouched (JSDoc is outside `node.getStart()`).
2. Per member:
   - has initializer that is a *simple literal* (string, no-substitution template, numeric, `-numeric`): replace the `=` token and surrounding whitespace with `: `, keep the literal text verbatim (preserves quote style, hex/underscore numerics, escapes);
   - has initializer that is any other constant expression: replace `= <expr>` with `: <evaluated literal>` (strings via `JSON.stringify`; numbers via `String`);
   - no initializer: insert `: <value>` immediately after the name (`value` from `getConstantValue`, which implements auto-increment including after a negative/expression member).
   - Member names (identifiers, string literals, computed-string names) are retained as object keys.
3. Replace the closing `}` with `} as const;` + newline(s) + indent + `[export ]type <Name> = (typeof <Name>)[keyof typeof <Name>];`.
4. Trailing commas and comments after members stay where they are; a missing trailing comma is not added.
5. For each qualified type reference `E.M` found in the index, replace the `QualifiedName` node with `typeof E.M` (edit may be in another file).

Resulting semantics notes (documented in README "Behavior differences"):
- `E.M` is still a runtime value with the same primitive; `E` as a type is the same union of literal values.
- `isolatedModules`/`verbatimModuleSyntax` friendly: `const` + `type` with the same name export both meanings, so `import { E }` and `export { E }` keep working; `import type { E }` still yields only the type (as before).
- Exported enums from a published library change `.d.ts` shape — a **public API change** for downstream users who wrote `let x: E.A` types. This is documented in the README and tool help rather than emitted as per-enum findings, to avoid noise.
- Numeric enums lose TS's "any `number` is assignable to numeric enum" laxness (already tightened in TS 5.0 for out-of-range literals) — verification catches the cases that matter.
- `const enum` inlining is lost (value is read from the object at runtime).

### 5.2 Constructor parameter properties

**Analyzer.** For each `ClassDeclaration`/`ClassExpression` with a constructor **implementation** (has body) having ≥1 parameter with an accessibility modifier or `readonly` (and `override`).

**Skip gates:**

| Gate | Code |
| --- | --- |
| Any parameter-property parameter carries a decorator (moving it changes `experimentalDecorators` / metadata semantics, and decorators are themselves not strip-compatible) | `PARAM_PROP_DECORATED` |
| Derived class (`extends`): the constructor body does not contain **exactly one** top-level `super(...)` `ExpressionStatement` | `PARAM_PROP_SUPER_NOT_TOPLEVEL` |
| Any non-static property initializer (or computed member name or static-free `constructor`-adjacent `accessor`) reads `this` outside a deferred function boundary (arrow/function/method body, nested class) — field initializers now run *before* the assignments, whereas TS ran parameter-property assignments *first* | `PARAM_PROP_INIT_ORDER` |
| The class already declares a member named like a parameter property (`x: number;` redeclaration, accessor, method) | `PARAM_PROP_FIELD_CONFLICT` |
| Parameter has no type annotation, an initializer, and the checker's printed type is unusable (`any` from failure, contains `import("…")`, or `NodeBuilder` returns `undefined`) | `PARAM_PROP_UNPRINTABLE_TYPE` |

**Field type:** annotation text copied verbatim. If absent: with an initializer, use `checker.typeToString(checker.getWidenedType(checker.getTypeAtLocation(param)), param, NoTruncation | UseAliasDefinedOutsideCurrentScope)`. For an optional parameter `x?: T` the field is `x?: T`; under `exactOptionalPropertyTypes` the field is `x?: T | undefined`.

**Edits:**
1. Delete modifiers: span from the first modifier's start to the parameter name's start (removes `private readonly `, keeps everything after).
2. Insert fields before the constructor's leading trivia start line, one per parameter in order, indented as the constructor: `<modifiers> <name>[?]: <type>;` (modifier order canonical: accessibility, `override`, `readonly`).
3. Insert assignments `this.<name> = <name>;` one per line, same indentation as the statement they follow/precede; single-line bodies (`{ super(a); }`) get ` this.x = x;` inserted on the same line.
4. Non-derived class: insert before the first statement after the directive prologue (or into an empty body). Derived class: insert after the `super(...)` statement.

**Why fields go before the constructor:** it is the minimal span edit that keeps the class member order stable and never collides with existing members' edits.

`useDefineForClassFields` interaction: an explicitly declared field `x: T;` with `useDefineForClassFields: true` is initialized to `undefined` *before* the constructor body, then assigned; the observable result is identical because nothing can observe the intermediate state except base-class constructors calling overridden members that read the field — those already read `undefined` before the original param-property assignment too (assignment occurs after `super`).

### 5.3 Angle-bracket assertions

1. For each `TypeAssertion` node in a `.ts/.mts/.cts` file (TSX files cannot contain them; skipped).
2. Replacement for the node span: `<operandText> as <typeText>` where both come from the original source slices (after recursive substitution for nested assertions); keep inner whitespace/comments between `<T>` and the operand by moving them with the operand slice (slice from the end of `>` to node end, trimmed at the edges).
3. Parenthesize per the parent table in API_CONTRACT §4.3. Rule of thumb: `as` has the precedence of relational operators, so any binary/unary/conditional/member-access parent needs `(…)`; when in doubt the table errs toward parens (always semantically safe; verified by the test-suite via `ts.createSourceFile` re-parse comparing the AST *type* of the operand: `parse(output)` must contain an `AsExpression` whose `.expression` text equals the original operand).
4. `<T>{…}` and `<T>function…` at statement start or arrow-body start are wrapped (`({ … } as T)`), because a leading `{` would parse as a block.
5. No type-checker involvement is needed; verification still runs (an assertion rewrite cannot change typing, so this is a safety net).

### 5.4 Manual-action reporter

Rather than re-implementing "is this namespace instantiated?", the reporter **asks the compiler**: with `erasableSyntaxOnly` forced on, it collects TS1294 diagnostics from the *post-edit* program. Each diagnostic position is mapped to its smallest enclosing node and classified: `ModuleDeclaration` → `NAMESPACE_RUNTIME`; `ImportEqualsDeclaration` → `IMPORT_EQUALS`; `ExportAssignment` → `EXPORT_EQUALS`; anything else (including parameter properties/enums we skipped — these are *not* duplicated; they already have skip findings) → `OTHER_NON_ERASABLE`. This guarantees the reporter agrees exactly with `tsc` on what is a violation, and gives `remainingViolations`.

Ambient/type-only namespaces are never flagged by `tsc`, therefore never reported.

### 5.5 `--check-tsconfig`

Reads effective options after `extends` and reports the three required checks in a fixed order (API_CONTRACT §2.5). Pure data, no program creation, so it works even if sources don't compile.

## 6. Edge cases (explicit decisions)

| # | Case | Decision |
| --- | --- | --- |
| 1 | `enum E { A = 1, B }` | `B: 2` (checker constant). |
| 2 | `enum E { A = 1 << 2, B = A \| 1 }` | `A: 4, B: 5` (evaluated). |
| 3 | `enum E { A = "a".length }` / `A = foo()` / `A = Other.X` (non-const) | Skip `ENUM_COMPUTED_INITIALIZER`. |
| 4 | `enum E { 'a-b' = 1 }` | Key retained quoted: `'a-b': 1`. |
| 5 | Heterogeneous `enum E { A = 0, B = "b" }` | Supported; treated as numeric for reference gating. |
| 6 | `E[E.A]` or `E[v]` with `v: number` | Skip `ENUM_REVERSE_MAPPING` (whole enum, all files unchanged). |
| 7 | `Object.keys(NumericEnum)` | Skip `ENUM_NUMERIC_ESCAPE`. `Object.keys(StringEnum)` is allowed. |
| 8 | `let x: E.A` | Rewritten to `let x: typeof E.A`. |
| 9 | `declare enum` | `ENUM_AMBIENT` info; no edit. |
| 10 | Enum merged with namespace (`namespace E { … }`) | Skip `ENUM_MERGED` (namespace also reported manual). |
| 11 | Two `enum E` blocks (merged enum) | Skip `ENUM_MERGED`. |
| 12 | Enum used only in other (excluded-by-path) files with `E.M` types | Skip `OUT_OF_SCOPE_REFERENCE`. |
| 13 | `export default` of an enum identifier | Fine (`export default E;` keeps value+type). |
| 14 | Param property in derived ctor with code before `super()` | Assignment goes after `super(...)`; pre-super code untouched. |
| 15 | `super()` inside `if`/`try` or two `super` calls | Skip `PARAM_PROP_SUPER_NOT_TOPLEVEL`. |
| 16 | Constructor overloads | Only the implementation has parameter properties (language rule); overload signatures untouched. |
| 17 | Class expression / nested class | Supported; indentation from the constructor line. |
| 18 | `constructor(private x = this.y)` style defaults referencing `this` | Unchanged semantics (default evaluated at call as before). |
| 19 | Field initializer `y = this.x * 2` with param prop `x` | Skip `PARAM_PROP_INIT_ORDER`. `handler = () => this.x` is allowed. |
| 20 | Directive prologue (`"use strict"`) in ctor body | Assignments inserted after the prologue. |
| 21 | `<T>x + 1`, `<A><B>x`, `<T>{}` | Correct parenthesization (API_CONTRACT §4.3). |
| 22 | `<const>[…]` | `[…] as const`. |
| 23 | `.tsx` file | Angle-bracket transform not applied; enums/param-props still are. |
| 24 | Syntax errors in a file | `FILE_SYNTAX_ERROR`; file untouched; other files proceed. |
| 25 | CRLF / BOM / no trailing newline | Preserved. |
| 26 | Re-running after `--write` | No-op (idempotent). |
| 27 | `// @ts-ignore` / `@ts-expect-error` above edited lines | Preserved in place (edits never remove comments); verification diff may drop an unused `@ts-expect-error` TS2578 ⇒ would roll back; acceptable and reported. |
| 28 | Project with already-erasable code | Report with `summary.changes` all 0, exit 0. |
| 29 | Symlinked file outside the project root | Not eligible (must be inside `cwd` after `realpath`). |
| 30 | Windows paths | Output normalised to POSIX relative paths; tool itself is not Windows-gated, but CI covers Linux + macOS. |

## 7. Security and safety

- Dry-run by default; `--write` is explicit.
- Never executes user code; only parses/type-checks.
- Never follows output paths outside `cwd`'s realpath; refuses to write `.d.ts`, `node_modules`, or non-eligible files.
- No network access, no telemetry, no child processes, no `eval`/`Function`.
- No secrets, no tokens; workflows unchanged.

## 8. Performance targets

- `--help`/`--version`: < 100 ms (lazy-load `typescript`).
- 1,000-file project dry-run: one `Program` build per stage that has work + one reference-index pass (enums only) + (only if edits exist) ≤ `clusters + 2` verification programs per stage using `oldProgram` reuse; target < 30 s on a modern laptop. Reference index is skipped entirely when the `enums` transform is not selected or no enums exist.

## 9. Test plan

Vitest, Node built-ins only (`mkdtempSync` fixture copies; no network).

| Layer | Content |
| --- | --- |
| Unit | `diff.ts` (hunks, no-EOL marker, context merging), `edits.ts` (overlap, ordering, CRLF/BOM), `audit.ts` (extends resolution), arg parser (every exit-2 path). |
| Transform goldens (`tests/fixtures/<name>/{input.ts,expected.ts}`) | string enum; auto-increment numeric; exported; `const enum`; negative/expression members; quoted names; comments preserved; `E.A` type refs (cross-file); reverse mapping skipped; computed skipped; `Object.keys` numeric skipped vs string OK; ambient; merged; param props simple/derived/before-super/optional/default/readonly/override/JSDoc/one-line body/directive prologue; skips (decorated, super nested, init order); angle brackets (all parens cases, nested, `<const>`, object literal, `.tsx` ignored). |
| Property tests (hand-rolled generator, seeded) | idempotence: `transform(transform(x)) === transform(x)`; re-parse cleanliness: no syntactic diagnostics in outputs; unchanged-skip: skipped units leave bytes identical. |
| Integration | for every "safe" fixture repo: `runCodemod({write:true})` then (a) programmatic `tsc --noEmit --erasableSyntaxOnly` via the TS API reports zero TS1294 and zero new diagnostics, (b) `spawnSync(process.execPath, [file])` executes the written entry under Node ≥ 22.18 native stripping (skipped with a clear reason on older Node). |
| Verification | fixture where enum→union breaks assignability ⇒ rolled back with `VERIFY_FAILED`, bytes unchanged. |
| CLI contract | spawn built `dist/cli.js`: all §3.6 invariants; `--json` parse in every error path; exit codes; dry-run mtime unchanged. |
| Package smoke | `npm pack --dry-run --json` file list ⊆ `dist/`, `README.md`, `LICENSE`, `package.json`; install tarball into temp dir offline (`npm i ./pkg.tgz` using the local TypeScript copy via the lockfile — if impossible offline, assert on the packed file list and `import()` the built `dist/index.js` instead). |

Coverage gate: ≥ 80% statements (vitest v8 provider), enforced in `vitest.config.ts` thresholds.

## 10. Task breakdown (7 tasks)

1. **Foundations:** error/exit-code types, `edits.ts`, `diff.ts`, `report.ts` skeleton, package.json/exports deltas, remove template placeholder.
2. **Project + audit:** `project.ts`, `audit.ts`, `--check-tsconfig`, TS1294 `manual.ts`.
3. **Enums:** analyzer, reference index, emission, goldens.
4. **Parameter properties:** analyzer, emission, goldens.
5. **Angle-bracket assertions** + nested/parenthesization goldens.
6. **Verifier + CLI:** `verify.ts`, `run.ts`, `cli.ts`, JSON schema, help text, exit codes, CLI contract suite.
7. **Hardening/packaging:** fixture-repo integration (Node strip execution), property tests, bundle budget script, `publint`, `npm pack` smoke, README, coverage threshold.

## 11. Alternatives considered

| Alternative | Why rejected |
| --- | --- |
| `jscodeshift` / `ts-morph` / `ast-grep` | Extra runtime deps (violates budget; ts-morph also wraps `typescript`); jscodeshift lacks a type checker. |
| `ts.createPrinter` / `ts.transform` to emit new AST | Re-prints the file: loses formatting and comments, can reorder trivia. Violates the "targeted text-span edits" acceptance criterion. |
| `typescript` as `peerDependency` | Breaks "exactly 1 runtime dependency" and fails on repos with old TS (§3). |
| TypeScript `LanguageService.getCodeFixes` | No code fix exists for converting enums/parameter properties; language service adds weight. |
| Rewrite enums to `Object.freeze({...} as const)` | Changes runtime identity/behavior; not needed (type-level `readonly` via `as const` suffices). |
| Skipping all numeric enums | Too conservative; numeric enums without reverse mapping are the common case. |
| Using `erasableSyntaxOnly` diagnostics as the only enum/param-prop oracle | Cannot detect reverse-mapping or ordering hazards; used only for the manual reporter and `remainingViolations`. |
| Top-level `await`/ESM-only API using `fs/promises` | TS Compiler API is synchronous; async adds nothing. |

## 12. Quality gates and budgets

| Gate | Threshold | Tool |
| --- | --- | --- |
| Type check | zero errors | `tsc --noEmit` |
| Tests | all pass; ≥ 80% statements | `vitest run --coverage` |
| Package lint | zero publint errors/warnings | `publint` |
| Bundle budget | `dist/**/*.js` ≤ 120 KiB total raw; `dist/**/*.d.ts` ≤ 16 KiB; `npm pack` tarball ≤ 60 KiB; `typescript` MUST NOT be bundled (`external`) | `scripts/check-size.mjs` (`node:fs`) |
| Runtime deps | `Object.keys(dependencies).length === 1` | test in `tests/package.test.ts` |
| Vulnerabilities | 0 critical/high | `osv-scanner` against `pnpm-lock.yaml` |
| Self-hosting | repo's own `src/` must be erasable-clean: `tsc --noEmit --erasableSyntaxOnly` passes on this project (no enums/param-props/namespaces) | `tsc` |

## 13. Risks and open items

| ID | Risk | Mitigation |
| --- | --- | --- |
| R1 | `@vitest/coverage-v8` is **not** in the pre-baked offline `node_modules` (only `vitest`, `tsup`, `publint`, `typescript`, `@types/node`), so the ≥ 80% gate cannot run offline unless it is baked/added to the lockfile (and then passes the 7-day cooldown). | The orchestrator must add it to the template's offline cache. If that is impossible, escalate: the gate must not be silently dropped, and a hand-rolled V8-coverage script is explicitly out of scope. |
| R2 | TS API semantics drift across minor versions (`getConstantValue`, `isSourceFileFromExternalLibrary`). | Pin `^5.8.2`; CI matrix is the lockfile version; tests assert `ts.version` ≥ 5.8 at startup (clear error otherwise). |
| R3 | Verification only detects regressions the compiler sees; runtime behavior changes (e.g., enum iteration) are covered by reference gating, not verification. | Gating table (§5.1) is conservative; unknown contexts skip. |
| R4 | Cluster-level rollback is coarse. | Documented; `--no-verify` and `--transform` provide manual control. |
| R5 | `import()`-qualified inferred types for param props. | `PARAM_PROP_UNPRINTABLE_TYPE` skip rather than guess. |
| R6 | Exported-enum rewrite is a library public-API change. | Documented loudly in README/`--help` text of the summary; users can scope with positional paths. |
