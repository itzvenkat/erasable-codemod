# erasable-codemod

A zero-config, TypeScript-compiler-powered CLI and programmatic API that refactors non-erasable `enum` declarations, class constructor parameter properties, and legacy angle-bracket type assertions so existing repositories pass `tsc --erasableSyntaxOnly` and run natively under Node.js type-stripping.

Every semantic decision is guarded by the real TypeScript `TypeChecker`, edits are targeted text-span replacements that preserve comments and formatting, and modified units are re-type-checked and rolled back if they introduce new diagnostics.

## Requirements

- **Tool runtime:** Node.js `>= 20.0.0` (pure ESM, single runtime dependency: `typescript ^5.8.2`)
- **Transformed output target:** Node.js `>= 22.18` / `24+` native type-stripping and TypeScript `--erasableSyntaxOnly`

## Install & Usage

Run directly with `npx` (dry-run is the default — no files are modified):

```sh
npx erasable-codemod
```

Or install locally as a devDependency:

```sh
pnpm add -D erasable-codemod
```

### Common workflows

```sh
# Preview unified diffs (default dry-run, modifies nothing)
npx erasable-codemod

# Restrict edits to specific files or directories (whole project still loaded for types)
npx erasable-codemod src/models src/utils.ts

# Apply changes atomically to disk
npx erasable-codemod --write

# Run only a subset of transforms
npx erasable-codemod --transform enums,angle-bracket-assertions --write

# Audit tsconfig.json readiness for erasable syntax
npx erasable-codemod --check-tsconfig

# Machine-readable JSON output (always one JSON document on stdout, empty stderr)
npx erasable-codemod --json
npx erasable-codemod --check-tsconfig --json

# CI gates
npx erasable-codemod --dry-run --fail-on-changes
npx erasable-codemod --dry-run --fail-on-skip
```

## CLI Options

```
erasable-codemod [options] [path ...]
```

Positional `path` arguments are files or directories relative to `cwd` (no glob expansion). When omitted, every eligible project source file may be modified.

| Option | Alias | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `--dry-run` | | boolean | on | Print unified diffs and modify nothing. Mutually exclusive with `--write`. |
| `--write` | | boolean | off | Apply edits to disk atomically (temp file + rename). |
| `--check-tsconfig` | | boolean | off | Audit tsconfig readiness only. Incompatible with `--write` and `--transform`. |
| `--project <file\|dir>` | `-p` | string | nearest `tsconfig.json` | Path to a `tsconfig.json` file or directory containing one. |
| `--transform <names>` | `-t` | string | all | Comma-separated subset of `enums`, `parameter-properties`, `angle-bracket-assertions`. Repeatable. |
| `--no-verify` | | boolean | verify on | Skip post-edit type-checking and rollback. |
| `--context <n>` | | integer `0–50` | `3` | Context lines per unified diff hunk. |
| `--fail-on-skip` | | boolean | off | Exit `1` if any skip finding (severity `warning` or higher) or manual-action item exists. |
| `--fail-on-changes` | | boolean | off | Exit `1` if any change is proposed or applied. |
| `--json` | | boolean | off | Emit a single JSON document to `stdout` and keep `stderr` empty (including errors). |
| `--help` | `-h` | boolean | | Print usage text to `stdout` and exit `0`. |
| `--version` | `-v` | boolean | | Print version to `stdout` and exit `0`. |

`--` ends option parsing. `--help` and `--version` take precedence over all other flags and work without a `tsconfig.json`.

## Exit Codes

| Code | Name | Meaning |
| --- | --- | --- |
| `0` | `OK` | Completed with no gating condition tripped. Dry-run with proposed changes or skips still exits `0` unless `--fail-on-changes` / `--fail-on-skip` is passed. |
| `1` | `FINDINGS` | `--fail-on-skip` or `--fail-on-changes` tripped, or `--check-tsconfig` found a failing check. |
| `2` | `USAGE` | Invalid flags, conflicting options, invalid `--context` or `--transform`, or nonexistent positional `path`. |
| `3` | `PROJECT` | `tsconfig.json` not found, unreadable, or invalid (and no usable `paths` given). |
| `4` | `INTERNAL` | Write failure (`IO_ERROR`) or unexpected internal error. |

Precedence when multiple conditions apply: `4 > 3 > 2 > 1 > 0`.

## Transforms

Transforms run in sequential stages (`enums` → `parameter-properties` → `angle-bracket-assertions`), preserving comments, JSDoc, trailing commas, BOM, newline style (`LF`/`CRLF`), and indentation.

### 1. `enums`

Rewrites `enum` and `const enum` declarations into an `as const` object plus a companion union type, and updates qualified type-position member references (`Color.Red` → `typeof Color.Red`) across files.

```ts
// Before
export enum Color { Red = "RED", Green = "GREEN" }
enum Level { Low, Mid = 5, High }

// After
export const Color = { Red: "RED", Green: "GREEN" } as const;
export type Color = (typeof Color)[keyof typeof Color];
const Level = { Low: 0, Mid: 5, High: 6 } as const;
type Level = (typeof Level)[keyof typeof Level];
```

- `declare enum` is already erasable and left untouched (reported as `ENUM_AMBIENT` with severity `info`).
- String, no-substitution template, numeric, and negative numeric literal initializers are kept verbatim. Other constant expressions (e.g. `1 << 2`, `A | B`) and implicit auto-increment members are replaced with their evaluated literal value.
- Empty enums emit `const E = {} as const;` and `type E = (typeof E)[keyof typeof E];`.

### 2. `parameter-properties`

Rewrites constructor parameter properties into explicit class field declarations (before the constructor and its leading JSDoc) and `this.<name> = <name>;` assignments (after `super(...)` in derived classes, or after any directive prologue in non-derived classes).

```ts
// Before
class Repo extends Base {
  constructor(private readonly db: Db, public name = "repo", opt?: number) {
    super(opt);
    this.init();
  }
}

// After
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

- Explicit type annotations are copied verbatim; omitted types are inferred and widened from the initializer.
- Modifier order is normalized (`accessibility`, `override`, `readonly`), and leading JSDoc on a parameter is copied onto its field.

### 3. `angle-bracket-assertions`

Rewrites `<T>expr` type assertions into `expr as T`, adding parentheses only when required for operator precedence or statement/arrow-body parsing (such as leading `{`).

```ts
const a = <Foo>bar;            // const a = bar as Foo;
const b = (<Foo>bar).baz;      // const b = (bar as Foo).baz;
const c = <number>x + 1;       // const c = (x as number) + 1;
const d = <A><B>x;             // const d = x as B as A;
const e = <const>["a", "b"];   // const e = ["a", "b"] as const;
```

- Applies only to `.ts`, `.mts`, and `.cts` files; `.tsx` files are ineligible because angle brackets are JSX syntax there.

## Manual-Action Items

No automatic rewrite is performed for the following unresolved `TS1294` diagnostics; they are reported with exact source positions and a remediation hint:

- **`NAMESPACE_RUNTIME`** — instantiated `namespace` or `module` block with runtime emit.
- **`IMPORT_EQUALS`** — `import x = require(...)` or `import x = A.B`.
- **`EXPORT_EQUALS`** — `export = expr` CommonJS export assignment.
- **`OTHER_NON_ERASABLE`** — any other `TS1294` diagnostic without a dedicated handler.

## Finding Codes

All finding codes are stable machine-readable strings intended for automation (wording in `message`/`hint` is deterministic but not contractual).

### Enum transform skips
| Code | Severity | Meaning |
| --- | --- | --- |
| `ENUM_REVERSE_MAPPING` | `warning` | Numeric enum is indexed with a numeric value (`E[n]`). |
| `ENUM_AMBIGUOUS_INDEX` | `warning` | Numeric enum is indexed with a non-literal `string`/`any` expression (`E[x]`). |
| `ENUM_NUMERIC_ESCAPE` | `warning` | Numeric enum object escapes (`Object.keys(E)`, `for...in`, spread, `in`, argument, alias, etc.). |
| `ENUM_COMPUTED_INITIALIZER` | `warning` | Member initializer is not a finite compile-time constant. |
| `ENUM_AMBIENT` | `info` | `declare enum` is already erasable; left untouched and excluded from `summary.skipped`. |
| `ENUM_MERGED` | `warning` | Multiple declarations of the enum, or merged with a namespace, class, or function. |
| `ENUM_IN_NAMESPACE` | `warning` | Enum is nested inside a `namespace`, `module` block, or `declare global`. |
| `ENUM_UNSUPPORTED_REFERENCE` | `warning` | A reference requires a rewrite that cannot be expressed safely (e.g. heritage target). |

### Parameter-property transform skips
| Code | Severity | Meaning |
| --- | --- | --- |
| `PARAM_PROP_DECORATED` | `warning` | Parameter carries a decorator. |
| `PARAM_PROP_SUPER_NOT_TOPLEVEL` | `warning` | Derived constructor does not have exactly one top-level `super(...)` statement. |
| `PARAM_PROP_INIT_ORDER` | `warning` | Non-static field initializer reads `this` outside a deferred function boundary, so reordering would change semantics. |
| `PARAM_PROP_FIELD_CONFLICT` | `warning` | Class already declares a member with the same name. |
| `PARAM_PROP_UNPRINTABLE_TYPE` | `warning` | Inferred type cannot be safely printed as source text. |

### Cross-cutting skips & diagnostics
| Code | Severity | Meaning |
| --- | --- | --- |
| `OUT_OF_SCOPE_REFERENCE` | `warning` | Required edit falls in a file excluded by the positional `path` filter. |
| `VERIFY_FAILED` | `warning` | Post-edit type-check introduced new diagnostics; unit/cluster was rolled back. |
| `FILE_SYNTAX_ERROR` | `error` | File contains syntax errors; the entire file is left untouched. |

### Manual-action items
| Code | Severity | Meaning |
| --- | --- | --- |
| `NAMESPACE_RUNTIME` | `error` | Runtime `namespace` / `module` block. |
| `IMPORT_EQUALS` | `error` | `import x = require(...)` or `import x = A.B`. |
| `EXPORT_EQUALS` | `error` | `export = expr`. |
| `OTHER_NON_ERASABLE` | `error` | Other `TS1294` non-erasable syntax diagnostic. |

### Project-level warnings & single-file caveats
| Code | Severity | Meaning |
| --- | --- | --- |
| `PROJECT_REFERENCES_NOT_FOLLOWED` | `warning` | Solution-style `tsconfig.json` has `references`; run once per referenced project with `-p`. |
| `NO_TSCONFIG_INFERRED` | `warning` | No `tsconfig.json` found, so compiler options were inferred from positional `paths`. |
| `EXTERNAL_REFERENCES_UNCHECKED` | `warning` | Returned by `transformSource` only: an exported enum was transformed without cross-file analysis. |

## Programmatic API

All functions are synchronous, pure ESM, never call `process.exit`, and never write to `stdout`/`stderr`. They throw only `CodemodError` (with `.code` and `.exitCode`). The bundled `.d.ts` has zero `typescript` type imports.

Exports: `VERSION`, `EXIT_CODES`, `CodemodError`, `runCodemod`, `transformSource`, `auditTsconfig`, `createUnifiedDiff`, and all companion TypeScript types.

### `runCodemod(options?)`

```ts
import { runCodemod } from "erasable-codemod";

const report = runCodemod({
  cwd: process.cwd(),
  project: "tsconfig.json",
  paths: ["src"],
  transforms: ["enums", "parameter-properties", "angle-bracket-assertions"],
  write: false,
  verify: true,
  contextLines: 3,
});

console.log(report.summary, report.remainingViolations);
```

### `transformSource(input, options?)`

In-memory single-file transform for editors, tests, and tooling:

```ts
import { transformSource } from "erasable-codemod";

const result = transformSource(
  {
    fileName: "example.ts",
    text: 'export enum Color { Red = "RED", Green = "GREEN" }\n',
  },
  { transforms: ["enums"], verify: true },
);

console.log(result.changed, result.output, result.skipped);
```

### `auditTsconfig(options?)`

Checks effective compiler options (after resolving `extends`) for `erasableSyntaxOnly`, `verbatimModuleSyntax`, and `rewriteRelativeImportExtensions`:

```ts
import { auditTsconfig } from "erasable-codemod";

const audit = auditTsconfig({ project: "tsconfig.json" });
console.log(audit.ready, audit.checks, audit.advisories);
```

### `createUnifiedDiff(path, before, after, contextLines?)`

Generates a deterministic GNU-style unified diff (returns `""` when `before === after`):

```ts
import { createUnifiedDiff } from "erasable-codemod";

const diff = createUnifiedDiff("src/color.ts", beforeText, afterText, 3);
console.log(diff);
```

## Behavior Differences

Converting TypeScript-only runtime syntax into erasable JavaScript introduces a few subtle semantic and API differences to be aware of:

1. **`as const` object semantics:** Enums become plain frozen-by-type objects (`as const`) plus a union type alias with the same name. `E.Member` still holds the same primitive value, and `import { E }` / `export { E }` / `import type { E }` continue to work under `verbatimModuleSyntax`. However, numeric enum objects no longer carry reverse-mapping keys (`0 -> "Low"`), which is why numeric enums with reverse lookups or object escapes are skipped.
2. **Numeric enum assignability laxness lost:** TypeScript treats numeric enums more loosely than union literals (for example, assigning arbitrary `number` values where a numeric enum is expected). After conversion to a literal union type, such assignments become type errors. Verification catches these cases and rolls the unit back.
3. **`const enum` inlining lost:** A `const enum` is converted to a regular `as const` runtime object. Values are read as property accesses at runtime rather than inlined as literals at compile time.
4. **Exported enum public `.d.ts` change:** For published libraries, rewriting an exported `enum` to `export const E = ... as const; export type E = ...;` changes the emitted `.d.ts` shape. Downstream consumers writing `let x: E.A` as a type reference will see a breaking type-level change unless they switch to `typeof E.A` or `E`.
5. **Verification granularity:** Post-edit verification checks new compiler diagnostics per connected cluster of units sharing edited files. If a cluster introduces a new diagnostic, every unit in that cluster is rolled back with `VERIFY_FAILED`. If the union of accepted clusters still fails due to a cross-cluster interaction, the entire stage is rolled back.

## Limitations & Non-Goals

- Runtime `namespace` blocks, `import x = require(...)` / `import x = A.B`, and `export = expr` are reported as manual-action items, never auto-rewritten.
- Solution-style `tsconfig.json` `references` are not followed automatically (emits `PROJECT_REFERENCES_NOT_FOLLOWED`); run once per project with `-p`.
- Does not rewrite path aliases, convert ESM ↔ CJS, or handle `.js`/`.jsx`, Vue/Svelte SFCs, or `emitDecoratorMetadata`.
- Never reformats or pretty-prints code outside edited spans.
- `transformSource` operates on a single isolated file, so exported enums emit `EXTERNAL_REFERENCES_UNCHECKED` because usages in other files cannot be inspected.

## License

[MIT](./LICENSE)
