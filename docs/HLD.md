# HLD — erasable-codemod

Normative inputs: [RFC.md](./RFC.md) (design), [API_CONTRACT.md](./API_CONTRACT.md) (public surface), `CONSTITUTION.md`. This document fixes the **system shape and build order**; [LLD.md](./LLD.md) fixes module-level interfaces; [TASKS.json](./TASKS.json) is the atomic task graph.

## 1. Purpose

CLI + API that rewrites the three non-erasable TypeScript constructs (enums, constructor parameter properties, `<T>expr` assertions) into Node type-stripping–compatible code, using the real TypeScript `TypeChecker` for safety gates and a re-type-check for verification. It reports (never rewrites) runtime namespaces and `import =` / `export =`, and audits tsconfig readiness.

## 2. Context and constraints

| Constraint | Decision |
| --- | --- |
| Runtime deps | Exactly 1: `typescript` in `dependencies` (moved from devDependencies). All else Node built-ins (`node:fs`, `node:path`, `node:util`, `node:module`, `node:url`). |
| Build/test tooling | Only pre-baked packages: `typescript`, `@types/node`, `vitest`, `tsup`, `publint`. **No new packages** (see §9, risk on coverage provider). |
| Module format | Pure ESM, `tsup` ESM + `.d.ts`; `typescript` external, loaded lazily via `createRequire` so `--help`/`--version` stay fast. |
| Quality gates after every task | `pnpm typecheck`, `pnpm lint` (`tsc --noEmit`), `pnpm test` green. Every task therefore ships its own tests and leaves `src/` self-consistent. |
| Self-hosting | `src/` and `tests/` compile with `erasableSyntaxOnly: true`: no enums, parameter properties, or namespaces in this repo. |

## 3. Component view

```mermaid
flowchart LR
  CLI[cli.ts] -->|lazy| API[index.ts]
  API --> RUN[run.ts]
  API --> AUD[audit.ts]
  API --> DIFF[diff.ts]
  API --> TS[transform-source.ts]
  RUN --> PRJ[project.ts]
  RUN --> STG{{stages}}
  STG --> EN[transforms/enums.ts]
  STG --> PP[transforms/params.ts]
  STG --> AB[transforms/assertions.ts]
  STG --> VER[verify.ts]
  RUN --> MAN[manual.ts]
  RUN --> EDT[edits.ts]
  RUN --> REP[report.ts]
  PRJ --> TSL[ts-loader.ts]
  AUD --> TSL
  TS --> RUN
```

Layers (dependency direction is strictly downward; no cycles):

1. **Leaf utilities** (no TypeScript API): `errors.ts`, `types.ts`, `version.ts`, `diff.ts`, `edits.ts`.
2. **TypeScript adapters**: `ts-loader.ts`, `project.ts`, `audit.ts`, `verify.ts`, `manual.ts`.
3. **Analyzers** (pure functions over a `StageContext`, produce `Unit`s + raw findings, never touch disk): `transforms/enums.ts`, `transforms/params.ts`, `transforms/assertions.ts`.
4. **Orchestration**: `run.ts` (stages, verification, report, write), `transform-source.ts`, `report.ts`.
5. **Entrypoints**: `index.ts` (API), `cli.ts` (only module touching `process`).

## 4. Key runtime flow (`runCodemod`)

1. Load project → `Program` + eligible-file set (`project.ts`).
2. For each selected transform, in the fixed order enums → parameter-properties → angle-bracket-assertions (a **stage**):
   1. Analyze current in-memory text (original + accepted earlier stages, served through an overlay `CompilerHost`) → `Unit[]` + raw findings.
   2. Verify (`verify.ts`): multiset diff of diagnostics vs baseline, cluster-wise rollback → accepted units, `VERIFY_FAILED` findings.
   3. Apply accepted edits to the in-memory text; compose the offset map back to original coordinates.
3. Collect TS1294 from the post-edit program (`manual.ts`) → manual findings + `remainingViolations`.
4. Build `CodemodReport` (`report.ts`): original-coordinate positions, deterministic ordering, unified diffs.
5. `--write` only: atomic temp-file + rename per changed file preserving mode/BOM/EOL.

## 5. Cross-cutting decisions

- **Targeted span edits only** — no printer; all text is spliced from original slices (`edits.ts`).
- **Unsafe ⇒ skip with a finding code**; never guess. Unknown reference contexts skip the whole enum.
- **Dry-run purity & determinism** — no timestamps/absolute paths; ordinal sorting; no hash iteration order.
- **Errors**: only `CodemodError` is thrown (exit 2/3/4); everything else is data. `cli.ts` maps outcomes to exit codes with precedence 4 > 3 > 2 > 1 > 0 and, in `--json` mode, keeps stderr empty.
- **TS types never leak** from `index.ts`; `.d.ts` is self-contained.

## 6. Test strategy

| Layer | Where | Gate |
| --- | --- | --- |
| Unit (diff, edits, audit, project, verify, manual, arg parsing) | `tests/*.test.ts` | per task |
| Transform goldens via in-memory `transformSource`-style harness (`tests/helpers.ts`) | `tests/enums.test.ts`, `params.test.ts`, `assertions.test.ts` | per task |
| Orchestrator + report + write (temp-dir fixtures via `mkdtempSync`) | `tests/run.test.ts` | T-11 |
| CLI (in-process `main(argv, io)` for exit codes; built `dist/cli.js` spawn only in final contract test) | `tests/cli.test.ts`, `tests/cli-contract.test.ts` | T-13, T-14 |
| Property (seeded generator): idempotence, re-parse cleanliness, skip ⇒ bytes identical | `tests/properties.test.ts` | T-14 |
| Integration: write fixtures then `tsc --erasableSyntaxOnly` via TS API and execute under native strip mode (skipped on Node < 22.18) | `tests/integration.test.ts` | T-14 |
| Package/size/self-hosting | `tests/package.test.ts`, `scripts/check-size.mjs` | T-01, T-14, T-15 |

## 7. Build order / task graph

```mermaid
flowchart TD
  T01[T-01 foundations] --> T02[T-02 diff]
  T01 --> T03[T-03 edits]
  T01 --> T04[T-04 project+audit]
  T03 --> T04
  T03 --> T05[T-05 verify]
  T04 --> T05
  T04 --> T06[T-06 manual]
  T03 --> T07[T-07 enum analysis]
  T04 --> T07
  T07 --> T08[T-08 enum emission]
  T03 --> T09[T-09 param props]
  T04 --> T09
  T03 --> T10[T-10 assertions]
  T04 --> T10
  T02 & T05 & T06 & T08 & T09 & T10 --> T11[T-11 runCodemod]
  T11 --> T12[T-12 transformSource]
  T12 --> T13[T-13 CLI]
  T13 --> T14[T-14 hardening]
  T14 --> T15[T-15 packaging + README]
```

IDs are topologically ordered, so executing `T-01 … T-15` sequentially is always valid.

## 8. Quality gates (map to CONSTITUTION §5)

`tsc --noEmit` (every task) · vitest all pass (every task) · coverage ≥ 80 % statements (T-14 config, run when the provider is available) · `publint` via `pnpm verify:pkg` (T-15) · bundle budget `scripts/check-size.mjs` (T-14/T-15) · `osv-scanner` on `pnpm-lock.yaml` (orchestrator, Phase 5) · `dependencies` count test (T-01).

## 9. Risks

| Risk | Mitigation |
| --- | --- |
| `@vitest/coverage-v8` absent from the offline cache (RFC R1). | No dependency is added by any task (task rule: no uncached packages). T-14 writes `vitest.config.ts` thresholds that are only evaluated under `--coverage`; the orchestrator must supply the provider for Phase 5. Not silently dropped. |
| Lockfile drift when moving `typescript` to `dependencies`. | T-01 edits `pnpm-lock.yaml` importer section by hand-equivalent `pnpm install --offline --frozen-lockfile=false`; no new packages resolved. |
| Task size (verifier, enums). | Enums split into analysis (T-07) and emission (T-08); each independently tested via the in-memory harness. |
| Public-API change for exported enums. | Documented in README (T-15). |
