import { describe, expect, it } from "vitest";
import { buildReport, compareOrdinal, makeUnitId, renderHuman } from "../src/report.js";
import type { Change, Finding } from "../src/types.js";
import { VERSION } from "../src/version.js";

function makeChange(overrides: Partial<Change> & Pick<Change, "transform" | "line" | "column">): Change {
  return {
    unitId: makeUnitId("src/a.ts", overrides.transform, overrides.line, overrides.column),
    description: `${overrides.transform} change`,
    alsoEdits: [],
    ...overrides,
  };
}

function makeFinding(
  overrides: Partial<Finding> & Pick<Finding, "code" | "severity" | "line" | "column">,
): Finding {
  return {
    message: `${overrides.code} message`,
    endLine: overrides.line,
    endColumn: overrides.column + 1,
    ...overrides,
  };
}

describe("report helpers", () => {
  it("compares strings ordinally regardless of locale", () => {
    expect(compareOrdinal("B", "a")).toBe(-1);
    expect(compareOrdinal("a", "B")).toBe(1);
    expect(compareOrdinal("same", "same")).toBe(0);
    expect(["b", "a", "B", "A"].sort(compareOrdinal)).toEqual(["A", "B", "a", "b"]);
  });

  it("formats unitId as relPath#transform@line:column", () => {
    expect(makeUnitId("src/colors.ts", "enums", 12, 3)).toBe("src/colors.ts#enums@12:3");
    expect(makeUnitId("a.ts", "parameter-properties", 4, 15)).toBe(
      "a.ts#parameter-properties@4:15",
    );
    expect(makeUnitId("x/y.ts", "angle-bracket-assertions", 1, 1)).toBe(
      "x/y.ts#angle-bracket-assertions@1:1",
    );
  });
});

describe("buildReport", () => {
  it("filters empty files, keeps secondary changed files, sorts ordinally, and tallies summary", () => {
    const report = buildReport({
      mode: "dry-run",
      typescriptVersion: "5.8.2",
      configPath: "tsconfig.json",
      fileCount: 4,
      filesScanned: 4,
      verifyRollbacks: 2,
      remainingViolations: 3,
      warnings: [
        makeFinding({
          code: "PROJECT_REFERENCES_NOT_FOLLOWED",
          severity: "warning",
          line: 0,
          column: 0,
        }),
        makeFinding({
          code: "NO_TSCONFIG_INFERRED",
          severity: "warning",
          line: 0,
          column: 0,
        }),
      ],
      files: [
        {
          path: "src/clean.ts",
          changed: false,
          written: false,
          changes: [],
          skipped: [],
          manual: [],
        },
        {
          path: "src/z.ts",
          changed: true,
          written: true, // forced false in dry-run
          changes: [
            makeChange({
              transform: "angle-bracket-assertions",
              unitId: "src/z.ts#angle-bracket-assertions@5:10",
              line: 5,
              column: 10,
            }),
            makeChange({
              transform: "enums",
              unitId: "src/z.ts#enums@1:1",
              symbol: "Color",
              line: 1,
              column: 1,
              alsoEdits: ["src/secondary.ts", "src/a.ts", "src/secondary.ts"],
            }),
            makeChange({
              transform: "parameter-properties",
              unitId: "src/z.ts#parameter-properties@5:3",
              symbol: "Repo",
              line: 5,
              column: 3,
            }),
          ],
          skipped: [
            makeFinding({
              code: "ENUM_MERGED",
              severity: "warning",
              transform: "enums",
              symbol: "Merged",
              line: 9,
              column: 1,
            }),
            makeFinding({
              code: "ENUM_AMBIENT",
              severity: "info",
              transform: "enums",
              symbol: "Amb",
              line: 2,
              column: 1,
            }),
            makeFinding({
              code: "ENUM_COMPUTED_INITIALIZER",
              severity: "warning",
              transform: "enums",
              line: 9,
              column: 1,
            }),
          ],
          manual: [
            makeFinding({
              code: "NAMESPACE_RUNTIME",
              severity: "error",
              line: 20,
              column: 1,
            }),
            makeFinding({
              code: "EXPORT_EQUALS",
              severity: "error",
              line: 12,
              column: 1,
            }),
          ],
          diff: "--- a/src/z.ts\n+++ b/src/z.ts\n@@ -1 +1 @@\n-old\n+new\n",
        },
        {
          path: "src/secondary.ts",
          changed: true,
          written: true, // forced false in dry-run
          changes: [],
          skipped: [],
          manual: [],
          diff: "--- a/src/secondary.ts\n+++ b/src/secondary.ts\n@@ -1 +1 @@\n-a\n+b\n",
        },
        {
          path: "src/unchanged-with-diff.ts",
          changed: false,
          written: false,
          changes: [],
          skipped: [
            makeFinding({
              code: "FILE_SYNTAX_ERROR",
              severity: "error",
              line: 1,
              column: 5,
            }),
          ],
          manual: [],
          diff: "should-be-omitted",
        },
      ],
    });

    expect(Object.keys(report)).toEqual([
      "schemaVersion",
      "tool",
      "mode",
      "project",
      "summary",
      "files",
      "warnings",
      "remainingViolations",
    ]);
    expect(report.schemaVersion).toBe(1);
    expect(report.tool).toEqual({
      name: "erasable-codemod",
      version: VERSION,
      typescriptVersion: "5.8.2",
    });
    expect(report.mode).toBe("dry-run");
    expect(report.project).toEqual({ configPath: "tsconfig.json", fileCount: 4 });
    expect(report.remainingViolations).toBe(3);

    expect(report.summary).toEqual({
      filesScanned: 4,
      filesChanged: 2,
      filesWritten: 0,
      changes: {
        enums: 1,
        "parameter-properties": 1,
        "angle-bracket-assertions": 1,
      },
      // ENUM_AMBIENT (info) is excluded; ENUM_COMPUTED_INITIALIZER, ENUM_MERGED, FILE_SYNTAX_ERROR counted.
      skipped: 3,
      manual: 2,
      verifyRollbacks: 2,
    });

    expect(report.files.map((f) => f.path)).toEqual([
      "src/secondary.ts",
      "src/unchanged-with-diff.ts",
      "src/z.ts",
    ]);
    expect(report.files[0]?.written).toBe(false);
    expect(report.files[0]?.changes).toEqual([]);
    expect("diff" in (report.files[1] ?? {})).toBe(false);

    const zFile = report.files[2];
    expect(zFile?.changes.map((c) => `${c.line}:${c.column}`)).toEqual(["1:1", "5:3", "5:10"]);
    expect(zFile?.changes[0]?.alsoEdits).toEqual(["src/a.ts", "src/secondary.ts"]);
    expect(zFile?.skipped.map((s) => s.code)).toEqual([
      "ENUM_AMBIENT",
      "ENUM_COMPUTED_INITIALIZER",
      "ENUM_MERGED",
    ]);
    expect(zFile?.manual.map((m) => m.code)).toEqual(["EXPORT_EQUALS", "NAMESPACE_RUNTIME"]);
    expect(report.warnings.map((w) => w.code)).toEqual([
      "NO_TSCONFIG_INFERRED",
      "PROJECT_REFERENCES_NOT_FOLLOWED",
    ]);
  });

  it("counts filesWritten in write mode and omits diff when undefined", () => {
    const report = buildReport({
      mode: "write",
      typescriptVersion: "5.8.2",
      configPath: null,
      fileCount: 1,
      filesScanned: 1,
      verifyRollbacks: 0,
      remainingViolations: 0,
      warnings: [],
      files: [
        {
          path: "src/only.ts",
          changed: true,
          written: true,
          changes: [makeChange({ transform: "enums", line: 1, column: 1 })],
          skipped: [],
          manual: [],
        },
      ],
    });

    expect(report.summary.filesWritten).toBe(1);
    expect(report.files[0]?.written).toBe(true);
    expect("diff" in (report.files[0] ?? {})).toBe(false);
  });
});

describe("renderHuman", () => {
  it("renders dry-run diffs in path order, blank line, exact summary block, and sorted stderr", () => {
    const report = buildReport({
      mode: "dry-run",
      typescriptVersion: "5.8.2",
      configPath: null,
      fileCount: 2,
      filesScanned: 2,
      verifyRollbacks: 0,
      remainingViolations: 2,
      warnings: [
        makeFinding({
          code: "NO_TSCONFIG_INFERRED",
          severity: "warning",
          message: "No tsconfig found",
          line: 0,
          column: 0,
        }),
      ],
      files: [
        {
          path: "src/b.ts",
          changed: true,
          written: false,
          changes: [
            makeChange({ transform: "enums", line: 1, column: 1 }),
            makeChange({ transform: "enums", line: 5, column: 1 }),
          ],
          skipped: [
            makeFinding({
              code: "ENUM_MERGED",
              severity: "warning",
              message: "Merged enum",
              line: 8,
              column: 1,
            }),
          ],
          manual: [
            makeFinding({
              code: "NAMESPACE_RUNTIME",
              severity: "error",
              message: "Runtime namespace",
              line: 2,
              column: 1,
            }),
          ],
          diff: "--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-b1\n+b2\n",
        },
        {
          path: "src/a.ts",
          changed: true,
          written: false,
          changes: [
            makeChange({ transform: "parameter-properties", line: 2, column: 3 }),
            makeChange({ transform: "angle-bracket-assertions", line: 9, column: 5 }),
          ],
          skipped: [],
          manual: [
            makeFinding({
              code: "EXPORT_EQUALS",
              severity: "error",
              message: "export = not allowed",
              line: 4,
              column: 1,
            }),
          ],
          diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a1\n+a2\n",
        },
      ],
    });

    const { stdout, stderr } = renderHuman(report);
    expect(stdout).toBe(
      [
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1 +1 @@",
        "-a1",
        "+a2",
        "--- a/src/b.ts",
        "+++ b/src/b.ts",
        "@@ -1 +1 @@",
        "-b1",
        "+b2",
        "",
        "erasable-codemod: dry-run (no files modified)",
        "  files changed : 2",
        "  enums         : 2",
        "  param props   : 1",
        "  angle-brackets: 1",
        "  skipped       : 1",
        "  manual action : 2",
        "",
      ].join("\n"),
    );

    expect(stderr).toBe(
      [
        "<project>:0:0: warning NO_TSCONFIG_INFERRED: No tsconfig found",
        "src/a.ts:4:1: error EXPORT_EQUALS: export = not allowed",
        "src/b.ts:2:1: error NAMESPACE_RUNTIME: Runtime namespace",
        "src/b.ts:8:1: warning ENUM_MERGED: Merged enum",
        "",
      ].join("\n"),
    );
  });

  it("renders dry-run summary without leading blank line when no diffs exist", () => {
    const report = buildReport({
      mode: "dry-run",
      typescriptVersion: "5.8.2",
      configPath: "tsconfig.json",
      fileCount: 1,
      filesScanned: 1,
      verifyRollbacks: 0,
      remainingViolations: 0,
      warnings: [],
      files: [],
    });

    const { stdout, stderr } = renderHuman(report);
    expect(stdout).toBe(
      [
        "erasable-codemod: dry-run (no files modified)",
        "  files changed : 0",
        "  enums         : 0",
        "  param props   : 0",
        "  angle-brackets: 0",
        "  skipped       : 0",
        "  manual action : 0",
        "",
      ].join("\n"),
    );
    expect(stderr).toBe("");
  });

  it("renders write mode with sorted updated lines and no diffs", () => {
    const report = buildReport({
      mode: "write",
      typescriptVersion: "5.8.2",
      configPath: "tsconfig.json",
      fileCount: 2,
      filesScanned: 2,
      verifyRollbacks: 0,
      remainingViolations: 0,
      warnings: [
        makeFinding({
          code: "PROJECT_REFERENCES_NOT_FOLLOWED",
          severity: "warning",
          message: "References ignored",
          line: 0,
          column: 0,
        }),
      ],
      files: [
        {
          path: "src/b.ts",
          changed: true,
          written: true,
          changes: [makeChange({ transform: "enums", line: 1, column: 1 })],
          skipped: [],
          manual: [],
        },
        {
          path: "src/a.ts",
          changed: true,
          written: true,
          changes: [makeChange({ transform: "enums", line: 1, column: 1 })],
          skipped: [],
          manual: [],
        },
      ],
    });

    const { stdout, stderr } = renderHuman(report, { write: true });
    expect(stdout).toBe(
      [
        "updated src/a.ts",
        "updated src/b.ts",
        "",
        "erasable-codemod: wrote 2 file(s)",
        "  files changed : 2",
        "  enums         : 2",
        "  param props   : 0",
        "  angle-brackets: 0",
        "  skipped       : 0",
        "  manual action : 0",
        "",
      ].join("\n"),
    );
    expect(stderr).toBe(
      "tsconfig.json:0:0: warning PROJECT_REFERENCES_NOT_FOLLOWED: References ignored\n",
    );
  });
});
