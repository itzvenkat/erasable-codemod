# CONSTITUTION — `oss-lib-cli-ts` Golden Template

Every autonomous agent generating specs, designs, or code in this repository MUST obey these non-negotiable invariants:

1. **Zero/Minimal Runtime Dependencies:** `package.json` `dependencies` MUST contain **0 to 2** packages maximum (prefer `0`). Never install bloated utility libraries (`lodash`, `moment`, `axios`).
2. **Strict TypeScript & Clean ESM:** `strict: true`, `noUncheckedIndexedAccess: true`, pure ESM (`"type": "module"`) or explicit dual ESM/CJS with verified `.d.ts` declarations passing `publint`.
3. **Supply-Chain Cooldown & No Static Tokens:** `pnpm-workspace.yaml` MUST enforce `minimumReleaseAge: 10080` (7-day registry cooldown). Never introduce `NPM_TOKEN` or static publish secrets in `.github/workflows/` or source files.
4. **CLI DX Contract (if CLI included):** Must support `--help`, `--version`, `--json` machine-readable output, and deterministic non-zero exit codes on invalid input.
5. **Deterministic Quality Gates:** `tsc --noEmit`, unit tests (`>= 80%` statement coverage), `publint`, bundle-size budget, and `osv-scanner` (`0` critical/high advisories) MUST pass before Phase 5.
6. **License Hygiene:** Clean `MIT` or `Apache-2.0` `LICENSE` file matching `package.json`.
