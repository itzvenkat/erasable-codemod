import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { HELP_TEXT } from "../src/help.js";
import { VERSION } from "../src/version.js";
import { makeProject } from "./helpers.js";

interface CliRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runCli(argv: readonly string[], cwd?: string): Promise<CliRunResult> {
  let stdout = "";
  let stderr = "";
  const exitCode = await main(argv, {
    stdout(chunk: string): void {
      stdout += chunk;
    },
    stderr(chunk: string): void {
      stderr += chunk;
    },
    ...(cwd !== undefined ? { cwd } : {}),
  });
  return { exitCode, stdout, stderr };
}

function parseSingleJson(stdout: string): Record<string, unknown> {
  expect(stdout.endsWith("\n")).toBe(true);
  const parsed: unknown = JSON.parse(stdout);
  expect(typeof parsed).toBe("object");
  expect(parsed).not.toBeNull();
  expect(Array.isArray(parsed)).toBe(false);
  return parsed as Record<string, unknown>;
}

describe("CLI --help and --version", () => {
  it("prints exact HELP_TEXT to stdout and exits 0 with no tsconfig present", async () => {
    const proj = makeProject({}, null);
    try {
      const doc = readFileSync(new URL("../docs/API_CONTRACT.md", import.meta.url), "utf8");
      const section = doc.slice(doc.indexOf("### 3.5"));
      const match = /```\n([\s\S]*?)\n```/.exec(section);
      expect(match).not.toBeNull();

      for (const flag of ["--help", "-h"]) {
        const res = await runCli([flag], proj.dir);
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toBe(`${HELP_TEXT}\n`);
        expect(res.stdout).toBe(`${match?.[1]}\n`);
        expect(res.stderr).toBe("");
      }
    } finally {
      proj.cleanup();
    }
  });

  it("prints VERSION to stdout and exits 0 with no tsconfig present", async () => {
    const proj = makeProject({}, null);
    try {
      for (const flag of ["--version", "-v"]) {
        const res = await runCli([flag], proj.dir);
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toBe(`${VERSION}\n`);
        expect(res.stderr).toBe("");
      }
    } finally {
      proj.cleanup();
    }
  });

  it("gives --help and --version precedence over invalid flags and combinations", async () => {
    const proj = makeProject({}, null);
    try {
      const cases = [
        ["--write", "--dry-run", "--help"],
        ["--unknown", "-v"],
        ["--check-tsconfig", "--write", "--help"],
        ["--context", "bad", "--version"],
      ];
      for (const argv of cases) {
        const res = await runCli(argv, proj.dir);
        expect(res.exitCode, argv.join(" ")).toBe(0);
        expect(res.stderr, argv.join(" ")).toBe("");
        expect(res.stdout.length).toBeGreaterThan(0);
      }
    } finally {
      proj.cleanup();
    }
  });

  it("stops option parsing at -- so --help after -- is treated as a positional path", async () => {
    const proj = makeProject({ "src/a.ts": "export const x = 1;\n" });
    try {
      const res = await runCli(["--", "--help"], proj.dir);
      expect(res.exitCode).toBe(2);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("--help");
    } finally {
      proj.cleanup();
    }
  });
});

describe("CLI exit 2 usage errors", () => {
  it("exits 2 on unknown options in human and --json modes", async () => {
    const proj = makeProject({ "src/a.ts": "export const x = 1;\n" });
    try {
      const human = await runCli(["--wirte"], proj.dir);
      expect(human.exitCode).toBe(2);
      expect(human.stdout).toBe("");
      expect(human.stderr).toContain("--wirte");

      const json = await runCli(["--json", "--wirte"], proj.dir);
      expect(json.exitCode).toBe(2);
      expect(json.stderr).toBe("");
      const data = parseSingleJson(json.stdout);
      expect(Object.keys(data)).toEqual(["schemaVersion", "ok", "exitCode", "error"]);
      expect(data).toMatchObject({
        schemaVersion: 1,
        ok: false,
        exitCode: 2,
        error: { code: "USAGE" },
      });
    } finally {
      proj.cleanup();
    }
  });

  it("exits 2 on missing option values, repeated non-repeatable options, and conflicts", async () => {
    const proj = makeProject({ "src/a.ts": "export const x = 1;\n" });
    try {
      const invalidArgvs: readonly (readonly string[])[] = [
        // Missing values
        ["--project"],
        ["-p"],
        ["--transform"],
        ["-t"],
        ["--context"],
        // Repeated non-repeatable options
        ["--project", "a", "--project", "b"],
        ["-p", "a", "--project", "b"],
        ["--dry-run", "--dry-run"],
        ["--write", "--write"],
        ["--context", "1", "--context", "2"],
        ["--json", "--json"],
        ["--check-tsconfig", "--check-tsconfig"],
        ["--no-verify", "--no-verify"],
        ["--fail-on-skip", "--fail-on-skip"],
        ["--fail-on-changes", "--fail-on-changes"],
        // Conflicting flags
        ["--write", "--dry-run"],
        ["--check-tsconfig", "--write"],
        ["--check-tsconfig", "--transform", "enums"],
        ["--check-tsconfig", "-t", "enums"],
        // Invalid --context
        ["--context", "-1"],
        ["--context", "51"],
        ["--context", "3.5"],
        ["--context", "abc"],
        ["--context", ""],
        // Invalid --transform
        ["--transform", "bogus"],
        ["--transform", "enums,bogus"],
        ["--transform", ""],
        ["--transform", "enums,"],
        ["--transform", ",enums"],
        // Empty --project
        ["--project", ""],
      ];

      for (const argv of invalidArgvs) {
        if (argv.includes("--json")) {
          const json = await runCli(argv, proj.dir);
          expect(json.exitCode, `json ${argv.join(" ")}`).toBe(2);
          expect(json.stderr, `json stderr ${argv.join(" ")}`).toBe("");
          const data = parseSingleJson(json.stdout);
          expect(Object.keys(data)).toEqual(["schemaVersion", "ok", "exitCode", "error"]);
          expect(data).toMatchObject({
            schemaVersion: 1,
            ok: false,
            exitCode: 2,
            error: { code: "USAGE" },
          });
          continue;
        }

        const human = await runCli(argv, proj.dir);
        expect(human.exitCode, `human ${argv.join(" ")}`).toBe(2);
        expect(human.stdout, `human stdout ${argv.join(" ")}`).toBe("");
        expect(human.stderr.length, `human stderr ${argv.join(" ")}`).toBeGreaterThan(0);

        const json = await runCli([...argv, "--json"], proj.dir);
        expect(json.exitCode, `json ${argv.join(" ")}`).toBe(2);
        expect(json.stderr, `json stderr ${argv.join(" ")}`).toBe("");
        const data = parseSingleJson(json.stdout);
        expect(Object.keys(data)).toEqual(["schemaVersion", "ok", "exitCode", "error"]);
        expect(data).toMatchObject({
          schemaVersion: 1,
          ok: false,
          exitCode: 2,
          error: { code: "USAGE" },
        });
      }
    } finally {
      proj.cleanup();
    }
  });

  it("exits 2 with PATH_NOT_FOUND for nonexistent positional paths", async () => {
    const proj = makeProject({ "src/a.ts": "export const x = 1;\n" });
    try {
      const human = await runCli(["missing.ts"], proj.dir);
      expect(human.exitCode).toBe(2);
      expect(human.stdout).toBe("");
      expect(human.stderr).toContain("missing.ts");

      const json = await runCli(["--json", "missing.ts"], proj.dir);
      expect(json.exitCode).toBe(2);
      expect(json.stderr).toBe("");
      const data = parseSingleJson(json.stdout);
      expect(data).toMatchObject({
        schemaVersion: 1,
        ok: false,
        exitCode: 2,
        error: { code: "PATH_NOT_FOUND" },
      });
    } finally {
      proj.cleanup();
    }
  });
});

describe("CLI exit 3 project errors", () => {
  it("exits 3 without tsconfig in dry-run and --check-tsconfig modes", async () => {
    const proj = makeProject({}, null);
    try {
      for (const baseArgs of [[], ["--check-tsconfig"]]) {
        const human = await runCli(baseArgs, proj.dir);
        expect(human.exitCode, `human ${baseArgs.join(" ")}`).toBe(3);
        expect(human.stdout).toBe("");
        expect(human.stderr.length).toBeGreaterThan(0);

        const json = await runCli([...baseArgs, "--json"], proj.dir);
        expect(json.exitCode, `json ${baseArgs.join(" ")}`).toBe(3);
        expect(json.stderr).toBe("");
        const data = parseSingleJson(json.stdout);
        expect(Object.keys(data)).toEqual(["schemaVersion", "ok", "exitCode", "error"]);
        expect(data).toMatchObject({
          schemaVersion: 1,
          ok: false,
          exitCode: 3,
          error: { code: "PROJECT_NOT_FOUND" },
        });
      }
    } finally {
      proj.cleanup();
    }
  });

  it("exits 3 with PROJECT_INVALID on malformed tsconfig", async () => {
    const proj = makeProject({ "tsconfig.json": "{ bad json" }, null);
    try {
      for (const baseArgs of [[], ["--check-tsconfig"]]) {
        const json = await runCli([...baseArgs, "--json"], proj.dir);
        expect(json.exitCode).toBe(3);
        expect(json.stderr).toBe("");
        const data = parseSingleJson(json.stdout);
        expect(data).toMatchObject({
          schemaVersion: 1,
          ok: false,
          exitCode: 3,
          error: { code: "PROJECT_INVALID" },
        });
      }
    } finally {
      proj.cleanup();
    }
  });
});

describe("CLI --check-tsconfig", () => {
  it("exits 0 when all checks pass and preserves JSON key order", async () => {
    const proj = makeProject(
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            erasableSyntaxOnly: true,
            verbatimModuleSyntax: true,
            rewriteRelativeImportExtensions: true,
          },
        }),
      },
      null,
    );
    try {
      const human = await runCli(["--check-tsconfig"], proj.dir);
      expect(human.exitCode).toBe(0);
      expect(human.stderr).toBe("");
      expect(human.stdout).toBe(
        [
          "tsconfig.json",
          "  [pass] erasableSyntaxOnly",
          "  [pass] verbatimModuleSyntax",
          "  [pass] rewriteRelativeImportExtensions",
          "ready: all 3 checks passed",
          "",
        ].join("\n"),
      );

      const json = await runCli(["--check-tsconfig", "--json"], proj.dir);
      expect(json.exitCode).toBe(0);
      expect(json.stderr).toBe("");
      const data = parseSingleJson(json.stdout);
      expect(Object.keys(data)).toEqual([
        "schemaVersion",
        "ok",
        "exitCode",
        "configPath",
        "ready",
        "checks",
        "advisories",
      ]);
      expect(data.schemaVersion).toBe(1);
      expect(data.ok).toBe(true);
      expect(data.exitCode).toBe(0);
      expect(data.ready).toBe(true);
      expect(data.configPath).toBe("tsconfig.json");
      expect(data.advisories).toEqual([]);
    } finally {
      proj.cleanup();
    }
  });

  it("exits 1 when checks fail and matches API_CONTRACT §3.4 human output", async () => {
    const proj = makeProject(
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            erasableSyntaxOnly: true,
          },
        }),
      },
      null,
    );
    try {
      const human = await runCli(["--check-tsconfig"], proj.dir);
      expect(human.exitCode).toBe(1);
      expect(human.stderr).toBe("");
      expect(human.stdout).toBe(
        [
          "tsconfig.json",
          "  [pass] erasableSyntaxOnly",
          '  [fail] verbatimModuleSyntax \u2014 not set; Set "compilerOptions.verbatimModuleSyntax": true',
          '  [fail] rewriteRelativeImportExtensions \u2014 not set; Set "compilerOptions.rewriteRelativeImportExtensions": true',
          "not ready: 2 of 3 checks failed",
          "",
        ].join("\n"),
      );

      const json = await runCli(["--check-tsconfig", "--json"], proj.dir);
      expect(json.exitCode).toBe(1);
      expect(json.stderr).toBe("");
      const data = parseSingleJson(json.stdout);
      expect(data.ok).toBe(false);
      expect(data.exitCode).toBe(1);
      expect(data.ready).toBe(false);
    } finally {
      proj.cleanup();
    }
  });

  it("reports advisories and supports -p/--project targeting a subdirectory or file", async () => {
    const proj = makeProject(
      {
        "sub/tsconfig.json": JSON.stringify({
          compilerOptions: {
            erasableSyntaxOnly: true,
            verbatimModuleSyntax: true,
            allowImportingTsExtensions: true,
            noEmit: true,
          },
        }),
      },
      null,
    );
    try {
      const byDir = await runCli(["--check-tsconfig", "-p", "sub"], proj.dir);
      expect(byDir.exitCode).toBe(1);
      expect(byDir.stderr).toBe("");
      expect(byDir.stdout).toContain("sub/tsconfig.json\n");
      expect(byDir.stdout).toContain("note: allowImportingTsExtensions");

      const byFile = await runCli(
        ["--check-tsconfig", "--project", "sub/tsconfig.json", "--json"],
        proj.dir,
      );
      expect(byFile.exitCode).toBe(1);
      expect(byFile.stderr).toBe("");
      const data = parseSingleJson(byFile.stdout);
      expect(data.configPath).toBe("sub/tsconfig.json");
      expect(data.advisories).toEqual([
        "allowImportingTsExtensions is set; rewriteRelativeImportExtensions is the recommended replacement",
      ]);
    } finally {
      proj.cleanup();
    }
  });
});

describe("CLI transform runs, summaries, JSON, and gating flags", () => {
  it("renders dry-run diffs + summary snapshot on stdout and skips/manual on stderr", async () => {
    const proj = makeProject({
      "src/a.ts": [
        "export enum Color { Red = \"RED\" }",
        "export namespace Runtime { export const value = 1; }",
        "",
      ].join("\n"),
    });
    const original = readFileSync(path.join(proj.dir, "src/a.ts"), "utf8");
    try {
      const res = await runCli(["--dry-run"], proj.dir);
      expect(res.exitCode).toBe(0);
      expect(readFileSync(path.join(proj.dir, "src/a.ts"), "utf8")).toBe(original);
      expect(res.stdout).toBe(
        [
          "--- a/src/a.ts",
          "+++ b/src/a.ts",
          "@@ -1,2 +1,3 @@",
          '-export enum Color { Red = "RED" }',
          '+export const Color = { Red: "RED" } as const;',
          "+export type Color = (typeof Color)[keyof typeof Color];",
          " export namespace Runtime { export const value = 1; }",
          "",
          "erasable-codemod: dry-run (no files modified)",
          "  files changed : 1",
          "  enums         : 1",
          "  param props   : 0",
          "  angle-brackets: 0",
          "  skipped       : 0",
          "  manual action : 1",
          "",
        ].join("\n"),
      );
      expect(res.stderr).toMatch(/^src\/a\.ts:2:\d+: error NAMESPACE_RUNTIME: /);
    } finally {
      proj.cleanup();
    }
  });

  it("writes changes with human summary snapshot and is idempotent on rerun", async () => {
    const proj = makeProject({
      "src/a.ts": "export enum Color { Red = \"RED\" }\n",
    });
    try {
      const first = await runCli(["--write"], proj.dir);
      expect(first.exitCode).toBe(0);
      expect(first.stderr).toBe("");
      expect(first.stdout).toBe(
        [
          "updated src/a.ts",
          "",
          "erasable-codemod: wrote 1 file(s)",
          "  files changed : 1",
          "  enums         : 1",
          "  param props   : 0",
          "  angle-brackets: 0",
          "  skipped       : 0",
          "  manual action : 0",
          "",
        ].join("\n"),
      );
      expect(readFileSync(path.join(proj.dir, "src/a.ts"), "utf8")).toBe(
        [
          'export const Color = { Red: "RED" } as const;',
          "export type Color = (typeof Color)[keyof typeof Color];",
          "",
        ].join("\n"),
      );

      const second = await runCli(["--write"], proj.dir);
      expect(second.exitCode).toBe(0);
      expect(second.stderr).toBe("");
      expect(second.stdout).toBe(
        [
          "erasable-codemod: wrote 0 file(s)",
          "  files changed : 0",
          "  enums         : 0",
          "  param props   : 0",
          "  angle-brackets: 0",
          "  skipped       : 0",
          "  manual action : 0",
          "",
        ].join("\n"),
      );
    } finally {
      proj.cleanup();
    }
  });

  it("supports repeated -t/--transform and comma-separated transform lists", async () => {
    const proj = makeProject({
      "src/a.ts": [
        "export enum Color { Red = \"RED\" }",
        "export class Box { constructor(public x: number) {} }",
        "export const n = <number>(1 as unknown);",
        "",
      ].join("\n"),
    });
    try {
      const repeated = await runCli(
        ["-t", "enums", "-t", "angle-bracket-assertions", "--json"],
        proj.dir,
      );
      expect(repeated.exitCode).toBe(0);
      expect(repeated.stderr).toBe("");
      const repeatedData = parseSingleJson(repeated.stdout);
      expect((repeatedData.summary as { changes: Record<string, number> }).changes).toEqual({
        enums: 1,
        "parameter-properties": 0,
        "angle-bracket-assertions": 1,
      });

      const comma = await runCli(
        ["--transform", "enums,parameter-properties", "--json"],
        proj.dir,
      );
      expect(comma.exitCode).toBe(0);
      expect(comma.stderr).toBe("");
      const commaData = parseSingleJson(comma.stdout);
      expect((commaData.summary as { changes: Record<string, number> }).changes).toEqual({
        enums: 1,
        "parameter-properties": 1,
        "angle-bracket-assertions": 0,
      });
    } finally {
      proj.cleanup();
    }
  });

  it("supports --context, --no-verify, and positional path filtering", async () => {
    const proj = makeProject({
      "src/a.ts": [
        "enum Level { Low = 0, High = 1 }",
        "export function accept(n: number): Level { return n; }",
        "",
      ].join("\n"),
      "src/b.ts": "export const y = <number>(1 as unknown);\n",
    });
    try {
      const scoped = await runCli(
        ["--context", "0", "--json", "src/b.ts"],
        proj.dir,
      );
      expect(scoped.exitCode).toBe(0);
      expect(scoped.stderr).toBe("");
      const scopedData = parseSingleJson(scoped.stdout);
      const files = scopedData.files as { path: string; diff?: string }[];
      expect(files.map((f) => f.path)).toEqual(["src/b.ts"]);
      expect(files[0]?.diff).toBe(
        [
          "--- a/src/b.ts",
          "+++ b/src/b.ts",
          "@@ -1 +1 @@",
          "-export const y = <number>(1 as unknown);",
          "+export const y = (1 as unknown) as number;",
          "",
        ].join("\n"),
      );

      const withVerify = await runCli(["--json", "src/a.ts"], proj.dir);
      expect(withVerify.exitCode).toBe(0);
      expect(withVerify.stderr).toBe("");
      const verifiedData = parseSingleJson(withVerify.stdout);
      expect((verifiedData.summary as { verifyRollbacks: number }).verifyRollbacks).toBe(1);

      const noVerify = await runCli(
        ["--no-verify", "--context", "0", "--json", "src/a.ts"],
        proj.dir,
      );
      expect(noVerify.exitCode).toBe(0);
      expect(noVerify.stderr).toBe("");
      const noVerifyData = parseSingleJson(noVerify.stdout);
      expect((noVerifyData.summary as { verifyRollbacks: number }).verifyRollbacks).toBe(0);
      expect((noVerifyData.summary as { changes: Record<string, number> }).changes.enums).toBe(1);
    } finally {
      proj.cleanup();
    }
  });

  it("enforces --fail-on-changes and --fail-on-skip exit codes", async () => {
    const clean = makeProject({ "src/a.ts": "export const ok = 1;\n" });
    const changeable = makeProject({ "src/a.ts": "export enum E { A = \"a\" }\n" });
    const ambientOnly = makeProject({ "src/a.ts": "declare enum Amb { A = \"a\" }\n" });
    const skipped = makeProject({
      "src/a.ts": "enum Num { A, B }\nexport const x = Num[0];\n",
    });
    const manual = makeProject({
      "src/a.ts": "export namespace Ns { export const v = 1; }\n",
    });
    try {
      expect((await runCli(["--fail-on-changes"], clean.dir)).exitCode).toBe(0);
      expect((await runCli(["--fail-on-skip"], clean.dir)).exitCode).toBe(0);

      const failChanges = await runCli(["--fail-on-changes", "--json"], changeable.dir);
      expect(failChanges.exitCode).toBe(1);
      expect(failChanges.stderr).toBe("");
      expect(parseSingleJson(failChanges.stdout)).toMatchObject({ ok: false, exitCode: 1 });

      const failChangesWrite = await runCli(["--write", "--fail-on-changes"], changeable.dir);
      expect(failChangesWrite.exitCode).toBe(1);

      expect((await runCli(["--fail-on-skip"], ambientOnly.dir)).exitCode).toBe(0);
      expect((await runCli(["--fail-on-skip"], skipped.dir)).exitCode).toBe(1);
      expect((await runCli(["--fail-on-skip"], manual.dir)).exitCode).toBe(1);
    } finally {
      clean.cleanup();
      changeable.cleanup();
      ambientOnly.cleanup();
      skipped.cleanup();
      manual.cleanup();
    }
  });

  it("keeps --json key order exact, omits diff on --write, and leaves stderr empty", async () => {
    const proj = makeProject({
      "src/a.ts": [
        "export enum Color { Red = \"RED\" }",
        "export namespace Runtime { export const value = 1; }",
        "",
      ].join("\n"),
    });
    try {
      const dry = await runCli(["--json"], proj.dir);
      expect(dry.exitCode).toBe(0);
      expect(dry.stderr).toBe("");
      const dryData = parseSingleJson(dry.stdout);
      expect(Object.keys(dryData)).toEqual([
        "schemaVersion",
        "ok",
        "exitCode",
        "tool",
        "mode",
        "project",
        "summary",
        "files",
        "warnings",
        "remainingViolations",
      ]);
      expect(dryData.ok).toBe(true);
      expect(dryData.exitCode).toBe(0);
      expect(dryData.mode).toBe("dry-run");
      const dryFiles = dryData.files as Record<string, unknown>[];
      expect(typeof dryFiles[0]?.diff).toBe("string");

      const written = await runCli(["--write", "--json"], proj.dir);
      expect(written.exitCode).toBe(0);
      expect(written.stderr).toBe("");
      const writtenData = parseSingleJson(written.stdout);
      expect(Object.keys(writtenData)).toEqual([
        "schemaVersion",
        "ok",
        "exitCode",
        "tool",
        "mode",
        "project",
        "summary",
        "files",
        "warnings",
        "remainingViolations",
      ]);
      expect(writtenData.mode).toBe("write");
      const writtenFiles = writtenData.files as Record<string, unknown>[];
      expect("diff" in (writtenFiles[0] ?? {})).toBe(false);
    } finally {
      proj.cleanup();
    }
  });
});

describe("CLI exit 4 internal errors", () => {
  it("maps unexpected throws to exit code 4 in both human and --json modes", async () => {
    vi.resetModules();
    vi.doMock("../src/index.js", () => ({
      runCodemod(): never {
        throw new Error("unexpected boom");
      },
      auditTsconfig(): never {
        throw new Error("unexpected boom");
      },
    }));
    try {
      const { main: mockedMain } = await import("../src/cli.js");

      let humanOut = "";
      let humanErr = "";
      const humanCode = await mockedMain([], {
        stdout(chunk: string): void {
          humanOut += chunk;
        },
        stderr(chunk: string): void {
          humanErr += chunk;
        },
      });
      expect(humanCode).toBe(4);
      expect(humanOut).toBe("");
      expect(humanErr).toContain("unexpected boom");

      let jsonOut = "";
      let jsonErr = "";
      const jsonCode = await mockedMain(["--json"], {
        stdout(chunk: string): void {
          jsonOut += chunk;
        },
        stderr(chunk: string): void {
          jsonErr += chunk;
        },
      });
      expect(jsonCode).toBe(4);
      expect(jsonErr).toBe("");
      expect(parseSingleJson(jsonOut)).toEqual({
        schemaVersion: 1,
        ok: false,
        exitCode: 4,
        error: {
          code: "INTERNAL",
          message: "unexpected boom",
        },
      });
    } finally {
      vi.doUnmock("../src/index.js");
      vi.resetModules();
    }
  });
});
