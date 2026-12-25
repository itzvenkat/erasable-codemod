import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HELP_TEXT } from "../src/help.js";
import { VERSION } from "../src/version.js";
import { makeProject } from "./helpers.js";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const CLI_DIST_PATH = path.join(REPO_ROOT, "dist", "cli.js");
const HAS_DIST_CLI = existsSync(CLI_DIST_PATH);

const require = createRequire(import.meta.url);
const TSC_BIN = require.resolve("typescript/bin/tsc");

function supportsNativeTypeStripping(version: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 22 || (major === 22 && minor >= 18);
}

const NODE_SUPPORTS_TYPE_STRIPPING = supportsNativeTypeStripping(process.versions.node);

interface SpawnCliResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function spawnCli(args: readonly string[], cwd: string): SpawnCliResult {
  const result = spawnSync(process.execPath, [CLI_DIST_PATH, ...args], {
    cwd,
    encoding: "utf8",
  });
  expect(result.error).toBeUndefined();
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function parseContractJson(res: SpawnCliResult): Record<string, unknown> {
  expect(res.stderr).toBe("");
  expect(res.stdout.endsWith("\n")).toBe(true);
  const parsed: unknown = JSON.parse(res.stdout);
  expect(typeof parsed).toBe("object");
  expect(parsed).not.toBeNull();
  expect(Array.isArray(parsed)).toBe(false);
  const obj = parsed as Record<string, unknown>;
  expect(Object.keys(obj).slice(0, 3)).toEqual(["schemaVersion", "ok", "exitCode"]);
  expect(obj.schemaVersion).toBe(1);
  expect(obj.exitCode).toBe(res.status);
  expect(obj.ok).toBe(res.status === 0);
  return obj;
}

function snapshotTree(dir: string): Map<string, { bytes: Buffer; mtimeMs: number }> {
  const snap = new Map<string, { bytes: Buffer; mtimeMs: number }>();
  const walk = (curr: string): void => {
    for (const entry of readdirSync(curr, { withFileTypes: true })) {
      const full = path.join(curr, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(dir, full).replaceAll(path.sep, "/");
        snap.set(rel, {
          bytes: readFileSync(full),
          mtimeMs: statSync(full).mtimeMs,
        });
      }
    }
  };
  walk(dir);
  return snap;
}

const SAFE_PROJECT_TSCONFIG: Record<string, unknown> = {
  compilerOptions: {
    target: "ES2022",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    verbatimModuleSyntax: true,
    rewriteRelativeImportExtensions: true,
  },
};

const SAFE_PROJECT_FILES: Record<string, string> = {
  "package.json": `${JSON.stringify({ type: "module" }, null, 2)}\n`,
  "src/types.ts": [
    "export enum Color {",
    '  Red = "RED",',
    '  Green = "GREEN",',
    "}",
    "",
  ].join("\n"),
  "src/entry.ts": [
    'import { Color } from "./types.ts";',
    "",
    "class Badge {",
    "  constructor(public readonly color: Color.Red | Color.Green) {}",
    "}",
    "",
    "const raw: unknown = Color.Red;",
    "const badge = new Badge(<Color.Red>raw);",
    "console.log(badge.color);",
    "",
  ].join("\n"),
};

describe.skipIf(!HAS_DIST_CLI)(
  "CLI contract via built dist/cli.js (skipped if dist/cli.js does not exist)",
  () => {
    it("invariant 1: --help and --version exit 0, stdout only, with no tsconfig present", () => {
      const proj = makeProject({}, null);
      try {
        for (const flag of ["--help", "-h"]) {
          const res = spawnCli([flag], proj.dir);
          expect(res.status).toBe(0);
          expect(res.stderr).toBe("");
          expect(res.stdout).toBe(`${HELP_TEXT}\n`);
        }

        for (const flag of ["--version", "-v"]) {
          const res = spawnCli([flag], proj.dir);
          expect(res.status).toBe(0);
          expect(res.stderr).toBe("");
          expect(res.stdout).toBe(`${VERSION}\n`);
        }
      } finally {
        proj.cleanup();
      }
    });

    it("invariant 2: --json stdout is always a single valid JSON doc and stderr is empty", () => {
      const proj = makeProject(SAFE_PROJECT_FILES, SAFE_PROJECT_TSCONFIG);
      const badProj = makeProject({ "tsconfig.json": "{ not valid json" }, null);
      const emptyProj = makeProject({}, null);
      try {
        // Success: dry-run
        const dryJson = spawnCli(["--json"], proj.dir);
        expect(dryJson.status).toBe(0);
        const dryObj = parseContractJson(dryJson);
        expect(dryObj.mode).toBe("dry-run");

        // Findings: --fail-on-changes
        const failChanges = spawnCli(["--fail-on-changes", "--json"], proj.dir);
        expect(failChanges.status).toBe(1);
        parseContractJson(failChanges);

        // Findings: --check-tsconfig missing erasableSyntaxOnly
        const checkFail = spawnCli(["--check-tsconfig", "--json"], proj.dir);
        expect(checkFail.status).toBe(1);
        const checkFailObj = parseContractJson(checkFail);
        expect(checkFailObj.ready).toBe(false);

        // Success: --write
        const writeJson = spawnCli(["--write", "--json"], proj.dir);
        expect(writeJson.status).toBe(0);
        const writeObj = parseContractJson(writeJson);
        expect(writeObj.mode).toBe("write");

        // Exit 2: usage error
        const usageErr = spawnCli(["--json", "--bogus-flag"], proj.dir);
        expect(usageErr.status).toBe(2);
        const usageObj = parseContractJson(usageErr);
        expect(usageObj.error).toMatchObject({ code: "USAGE" });

        // Exit 3: missing tsconfig
        const missingErr = spawnCli(["--json"], emptyProj.dir);
        expect(missingErr.status).toBe(3);
        const missingObj = parseContractJson(missingErr);
        expect(missingObj.error).toMatchObject({ code: "PROJECT_NOT_FOUND" });

        // Exit 3: invalid tsconfig
        const invalidErr = spawnCli(["--json"], badProj.dir);
        expect(invalidErr.status).toBe(3);
        const invalidObj = parseContractJson(invalidErr);
        expect(invalidObj.error).toMatchObject({ code: "PROJECT_INVALID" });
      } finally {
        proj.cleanup();
        badProj.cleanup();
        emptyProj.cleanup();
      }
    }, 30_000);

    it("invariant 3: --dry-run (and default mode) leaves fixture tree byte- and mtime-identical", () => {
      const proj = makeProject(SAFE_PROJECT_FILES, SAFE_PROJECT_TSCONFIG);
      try {
        const past = new Date("2025-01-01T00:00:00.000Z");
        for (const rel of ["tsconfig.json", "package.json", "src/types.ts", "src/entry.ts"]) {
          utimesSync(path.join(proj.dir, rel), past, past);
        }
        const before = snapshotTree(proj.dir);

        for (const args of [[], ["--dry-run"]]) {
          const res = spawnCli(args, proj.dir);
          expect(res.status, args.join(" ")).toBe(0);
          const after = snapshotTree(proj.dir);
          expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
          for (const [rel, snap] of before.entries()) {
            const afterSnap = after.get(rel);
            expect(afterSnap?.bytes.equals(snap.bytes), rel).toBe(true);
            expect(afterSnap?.mtimeMs, rel).toBe(snap.mtimeMs);
          }
        }
      } finally {
        proj.cleanup();
      }
    }, 30_000);

    it("invariants 4 & 5: --write passes tsc --erasableSyntaxOnly, runs under Node type-stripping, and is idempotent", () => {
      const proj = makeProject(SAFE_PROJECT_FILES, SAFE_PROJECT_TSCONFIG);
      try {
        const first = spawnCli(["--write"], proj.dir);
        expect(first.status).toBe(0);

        const afterFirst = snapshotTree(proj.dir);

        const tscResult = spawnSync(
          process.execPath,
          [TSC_BIN, "--noEmit", "--erasableSyntaxOnly", "-p", path.join(proj.dir, "tsconfig.json")],
          { cwd: proj.dir, encoding: "utf8" },
        );
        expect(tscResult.error).toBeUndefined();
        expect(tscResult.stdout, tscResult.stdout).toBe("");
        expect(tscResult.stderr, tscResult.stderr).toBe("");
        expect(tscResult.status).toBe(0);

        if (NODE_SUPPORTS_TYPE_STRIPPING) {
          const nodeResult = spawnSync(
            process.execPath,
            [path.join(proj.dir, "src", "entry.ts")],
            { cwd: proj.dir, encoding: "utf8" },
          );
          expect(nodeResult.error).toBeUndefined();
          expect(nodeResult.stderr).toBe("");
          expect(nodeResult.status).toBe(0);
          expect(nodeResult.stdout.trim()).toBe("RED");
        }

        // Invariant 5: re-running --write is a no-op and exits 0.
        const second = spawnCli(["--write", "--json"], proj.dir);
        expect(second.status).toBe(0);
        const secondJson = parseContractJson(second);
        expect(secondJson.summary).toMatchObject({
          filesChanged: 0,
          filesWritten: 0,
          changes: {
            enums: 0,
            "parameter-properties": 0,
            "angle-bracket-assertions": 0,
          },
        });

        const afterSecond = snapshotTree(proj.dir);
        expect([...afterSecond.keys()].sort()).toEqual([...afterFirst.keys()].sort());
        for (const [rel, snap] of afterFirst.entries()) {
          expect(afterSecond.get(rel)?.bytes.equals(snap.bytes), rel).toBe(true);
        }
      } finally {
        proj.cleanup();
      }
    }, 30_000);

    it("invariant 6: invalid flag combinations and values exit 2", () => {
      const proj = makeProject(SAFE_PROJECT_FILES, SAFE_PROJECT_TSCONFIG);
      try {
        const invalidCases: readonly (readonly string[])[] = [
          ["--write", "--dry-run"],
          ["--check-tsconfig", "--write"],
          ["--unknown-flag"],
          ["--context", "-1"],
          ["--context", "abc"],
          ["--transform", "bogus"],
        ];

        for (const args of invalidCases) {
          const human = spawnCli(args, proj.dir);
          expect(human.status, `human ${args.join(" ")}`).toBe(2);
          expect(human.stdout, `human stdout ${args.join(" ")}`).toBe("");
          expect(human.stderr.length, `human stderr ${args.join(" ")}`).toBeGreaterThan(0);

          const json = spawnCli([...args, "--json"], proj.dir);
          expect(json.status, `json ${args.join(" ")}`).toBe(2);
          const obj = parseContractJson(json);
          expect(obj.error).toMatchObject({ code: "USAGE" });
        }
      } finally {
        proj.cleanup();
      }
    }, 30_000);

    it("invariant 7: missing tsconfig with no path exits 3", () => {
      const proj = makeProject({}, null);
      try {
        const human = spawnCli([], proj.dir);
        expect(human.status).toBe(3);
        expect(human.stdout).toBe("");
        expect(human.stderr.length).toBeGreaterThan(0);

        const json = spawnCli(["--json"], proj.dir);
        expect(json.status).toBe(3);
        const obj = parseContractJson(json);
        expect(obj.error).toMatchObject({ code: "PROJECT_NOT_FOUND" });
      } finally {
        proj.cleanup();
      }
    });
  },
);
