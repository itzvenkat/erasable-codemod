import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CodemodError } from "../src/errors.js";
import { toPosixPath } from "../src/project.js";
import { type AtomicWriteFsOps, runCodemod, writeFilesAtomically } from "../src/run.js";
import type { TransformName } from "../src/types.js";
import { makeProject } from "./helpers.js";

function snapshotTree(dir: string): Map<string, { bytes: Buffer; mtimeMs: number }> {
  const result = new Map<string, { bytes: Buffer; mtimeMs: number }>();
  const walk = (curr: string): void => {
    for (const entry of readdirSync(curr, { withFileTypes: true })) {
      const full = path.join(curr, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = toPosixPath(path.relative(dir, full));
        result.set(rel, {
          bytes: readFileSync(full),
          mtimeMs: statSync(full).mtimeMs,
        });
      }
    }
  };
  walk(dir);
  return result;
}

describe("runCodemod", () => {
  it("dry-run leaves fixture tree byte- and mtime-identical with diffs included", () => {
    const proj = makeProject({
      "src/index.ts": [
        'export enum Color { Red = "RED", Green = "GREEN" }',
        "export class Box {",
        "  constructor(public value: number) {}",
        "}",
        "export const n = <number>(1 as unknown);",
        "",
      ].join("\n"),
    });
    try {
      const past = new Date("2025-01-01T00:00:00.000Z");
      for (const rel of ["tsconfig.json", "src/index.ts"]) {
        utimesSync(path.join(proj.dir, rel), past, past);
      }
      const before = snapshotTree(proj.dir);

      const report = runCodemod({ cwd: proj.dir });
      const after = snapshotTree(proj.dir);

      expect(report.mode).toBe("dry-run");
      expect(report.summary.filesChanged).toBe(1);
      expect(report.summary.filesWritten).toBe(0);
      expect(report.summary.changes).toEqual({
        enums: 1,
        "parameter-properties": 1,
        "angle-bracket-assertions": 1,
      });
      expect(report.remainingViolations).toBe(0);
      expect(report.files[0]?.written).toBe(false);
      expect(report.files[0]?.diff).toContain("--- a/src/index.ts");
      expect(report.files[0]?.diff).toContain("+++ b/src/index.ts");

      expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
      for (const [rel, snap] of before.entries()) {
        const afterSnap = after.get(rel);
        expect(afterSnap?.bytes.equals(snap.bytes), rel).toBe(true);
        expect(afterSnap?.mtimeMs, rel).toBe(snap.mtimeMs);
      }
    } finally {
      proj.cleanup();
    }
  });

  it("writes changes atomically, preserves file mode, and is idempotent on rerun", () => {
    const proj = makeProject({
      "src/index.ts": [
        'export enum Color { Red = "RED", Green = "GREEN" }',
        "export class Box {",
        "  constructor(private readonly id: string) {}",
        "}",
        "export const v = <string>(Color.Red as unknown);",
        "",
      ].join("\n"),
    });
    try {
      const filePath = path.join(proj.dir, "src/index.ts");
      chmodSync(filePath, 0o755);
      const originalMode = statSync(filePath).mode & 0o777;

      const first = runCodemod({ cwd: proj.dir, write: true });
      expect(first.mode).toBe("write");
      expect(first.summary.filesChanged).toBe(1);
      expect(first.summary.filesWritten).toBe(1);
      expect(first.summary.changes).toEqual({
        enums: 1,
        "parameter-properties": 1,
        "angle-bracket-assertions": 1,
      });
      expect(first.files[0]?.written).toBe(true);
      expect("diff" in (first.files[0] ?? {})).toBe(false);
      expect(first.remainingViolations).toBe(0);

      // No leftover .tmp files in src/.
      expect(readdirSync(path.join(proj.dir, "src"))).toEqual(["index.ts"]);
      expect(statSync(filePath).mode & 0o777).toBe(originalMode);

      const second = runCodemod({ cwd: proj.dir, write: true });
      expect(second.summary.filesChanged).toBe(0);
      expect(second.summary.filesWritten).toBe(0);
      expect(second.summary.changes).toEqual({
        enums: 0,
        "parameter-properties": 0,
        "angle-bracket-assertions": 0,
      });
      expect(second.summary.skipped).toBe(0);
      expect(second.summary.manual).toBe(0);
      expect(second.summary.verifyRollbacks).toBe(0);
      expect(second.files).toEqual([]);
      expect(second.remainingViolations).toBe(0);
    } finally {
      proj.cleanup();
    }
  });

  it("applies multi-file enum units and records alsoEdits", () => {
    const proj = makeProject({
      "src/color.ts": 'export enum Color { Red = "RED", Blue = "BLUE" }\n',
      "src/consumer.ts": [
        'import { Color } from "./color.js";',
        "export const favorite: Color.Red = Color.Red;",
        "",
      ].join("\n"),
    });
    try {
      const report = runCodemod({ cwd: proj.dir, write: true });
      expect(report.summary.filesChanged).toBe(2);
      expect(report.summary.filesWritten).toBe(2);
      expect(report.summary.changes.enums).toBe(1);
      expect(report.remainingViolations).toBe(0);

      const colorReport = report.files.find((f) => f.path === "src/color.ts");
      const consumerReport = report.files.find((f) => f.path === "src/consumer.ts");
      expect(colorReport?.changes[0]?.alsoEdits).toEqual(["src/consumer.ts"]);
      expect(consumerReport?.changed).toBe(true);
      expect(consumerReport?.changes).toEqual([]);

      expect(readFileSync(path.join(proj.dir, "src/color.ts"), "utf8")).toBe(
        [
          'export const Color = { Red: "RED", Blue: "BLUE" } as const;',
          "export type Color = (typeof Color)[keyof typeof Color];",
          "",
        ].join("\n"),
      );
      expect(readFileSync(path.join(proj.dir, "src/consumer.ts"), "utf8")).toBe(
        [
          'import { Color } from "./color.js";',
          "export const favorite: typeof Color.Red = Color.Red;",
          "",
        ].join("\n"),
      );
    } finally {
      proj.cleanup();
    }
  });

  it("rolls back assignability-breaking numeric enum with VERIFY_FAILED and leaves bytes unchanged", () => {
    const original = [
      "enum Level { Low = 0, High = 1 }",
      "export function accept(n: number): Level { return n; }",
      "",
    ].join("\n");
    const proj = makeProject({ "src/level.ts": original });
    try {
      const report = runCodemod({ cwd: proj.dir, write: true });
      expect(report.summary.filesChanged).toBe(0);
      expect(report.summary.filesWritten).toBe(0);
      expect(report.summary.changes.enums).toBe(0);
      expect(report.summary.verifyRollbacks).toBe(1);
      expect(report.remainingViolations).toBeGreaterThanOrEqual(1);

      const skipped = report.files[0]?.skipped ?? [];
      const verifyFinding = skipped.find((f) => f.code === "VERIFY_FAILED");
      expect(verifyFinding).toBeDefined();
      expect(verifyFinding?.severity).toBe("warning");
      expect(verifyFinding?.transform).toBe("enums");
      expect(verifyFinding?.symbol).toBe("Level");
      expect(verifyFinding?.message).toMatch(/src\/level\.ts:\d+ TS\d+/);
      expect(verifyFinding?.line).toBe(1);
      expect(verifyFinding?.column).toBe(1);

      expect(readFileSync(path.join(proj.dir, "src/level.ts"), "utf8")).toBe(original);
    } finally {
      proj.cleanup();
    }
  });

  it("applies the same edit without rollback when verify is false", () => {
    const proj = makeProject({
      "src/level.ts": [
        "enum Level { Low = 0, High = 1 }",
        "export function accept(n: number): Level { return n; }",
        "",
      ].join("\n"),
    });
    try {
      const report = runCodemod({ cwd: proj.dir, write: true, verify: false });
      expect(report.summary.verifyRollbacks).toBe(0);
      expect(report.summary.changes.enums).toBe(1);
      expect(report.summary.filesWritten).toBe(1);
      expect(report.remainingViolations).toBe(0);
      expect(readFileSync(path.join(proj.dir, "src/level.ts"), "utf8")).toContain(
        "const Level = { Low: 0, High: 1 } as const;",
      );
    } finally {
      proj.cleanup();
    }
  });

  it("respects path filters and reports OUT_OF_SCOPE_REFERENCE", () => {
    const colorOrig = 'export enum Color { Red = "RED", Blue = "BLUE" }\n';
    const consumerOrig = [
      'import { Color } from "./b.js";',
      "export const c: Color.Red = Color.Red;",
      "",
    ].join("\n");
    const proj = makeProject({
      "src/b.ts": colorOrig,
      "src/a.ts": consumerOrig,
    });
    try {
      const report = runCodemod({ cwd: proj.dir, paths: ["src/b.ts"], write: true });
      expect(report.summary.filesChanged).toBe(0);
      expect(report.summary.filesWritten).toBe(0);
      expect(report.files[0]?.path).toBe("src/b.ts");
      expect(report.files[0]?.skipped.some((f) => f.code === "OUT_OF_SCOPE_REFERENCE")).toBe(
        true,
      );
      expect(readFileSync(path.join(proj.dir, "src/b.ts"), "utf8")).toBe(colorOrig);
      expect(readFileSync(path.join(proj.dir, "src/a.ts"), "utf8")).toBe(consumerOrig);
    } finally {
      proj.cleanup();
    }
  });

  it("produces deterministic deep-equal reports across runs", () => {
    const proj = makeProject({
      "src/a.ts": 'export enum E { A = "a" }\n',
      "src/b.ts": [
        'import { E } from "./a.js";',
        "export class C { constructor(public e: E.A) {} }",
        "export const v = <E.A>(E.A as unknown);",
        "export namespace N { export const k = 1; }",
        "",
      ].join("\n"),
    });
    try {
      const r1 = runCodemod({ cwd: proj.dir });
      const r2 = runCodemod({ cwd: proj.dir });
      expect(r1).toEqual(r2);
      expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
    } finally {
      proj.cleanup();
    }
  });

  it("reports ORIGINAL line/column coordinates after earlier stages shift text", () => {
    const source = [
      'export enum Mode { Fast = "fast", Safe = "safe" }', // line 1
      "export class Runner {", // line 2
      "  constructor(public mode: Mode.Fast) {}", // line 3 (shifts down after stage 1)
      "}", // line 4
      "export const chosen = <Mode.Fast>(Mode.Fast as unknown);", // line 5 (shifts down after stages 1 & 2)
      "export namespace Extra { export const x = 1; }", // line 6 (manual finding, shifts down after stages 1 & 2)
      "",
    ].join("\n");
    const proj = makeProject({ "src/combo.ts": source });
    try {
      const report = runCodemod({ cwd: proj.dir });
      const file = report.files[0];
      expect(file?.path).toBe("src/combo.ts");

      const enumChange = file?.changes.find((c) => c.transform === "enums");
      const paramChange = file?.changes.find((c) => c.transform === "parameter-properties");
      const assertChange = file?.changes.find((c) => c.transform === "angle-bracket-assertions");
      const nsManual = file?.manual.find((m) => m.code === "NAMESPACE_RUNTIME");

      expect(enumChange?.line).toBe(1);
      expect(enumChange?.column).toBe(1);
      expect(enumChange?.unitId).toBe("src/combo.ts#enums@1:1");

      expect(paramChange?.line).toBe(3);
      expect(paramChange?.column).toBe(3);
      expect(paramChange?.unitId).toBe("src/combo.ts#parameter-properties@3:3");

      expect(assertChange?.line).toBe(5);
      expect(assertChange?.column).toBe(23);
      expect(assertChange?.unitId).toBe("src/combo.ts#angle-bracket-assertions@5:23");

      expect(nsManual?.line).toBe(6);
      expect(nsManual?.column).toBe(8);
      expect(report.remainingViolations).toBe(1);
    } finally {
      proj.cleanup();
    }
  });

  it("records FILE_SYNTAX_ERROR and leaves broken file untouched while transforming valid files", () => {
    const broken = "export const oops = (\n";
    const proj = makeProject({
      "src/broken.ts": broken,
      "src/valid.ts": 'export enum Ok { Yes = "yes" }\n',
    });
    try {
      const report = runCodemod({ cwd: proj.dir, write: true });
      const brokenReport = report.files.find((f) => f.path === "src/broken.ts");
      const validReport = report.files.find((f) => f.path === "src/valid.ts");

      expect(brokenReport?.changed).toBe(false);
      expect(brokenReport?.written).toBe(false);
      expect(brokenReport?.skipped.some((f) => f.code === "FILE_SYNTAX_ERROR")).toBe(true);
      expect(readFileSync(path.join(proj.dir, "src/broken.ts"), "utf8")).toBe(broken);

      expect(validReport?.changed).toBe(true);
      expect(validReport?.written).toBe(true);
      expect(readFileSync(path.join(proj.dir, "src/valid.ts"), "utf8")).toContain(
        'export const Ok = { Yes: "yes" } as const;',
      );
    } finally {
      proj.cleanup();
    }
  });

  it("preserves UTF-8 BOM bytes and CRLF line endings through dry-run and write", () => {
    const input =
      '\uFEFFexport enum Crlf {\r\n  First = "ONE",\r\n  Second = "TWO",\r\n}\r\n';
    const expected =
      '\uFEFFexport const Crlf = {\r\n' +
      '  First: "ONE",\r\n' +
      '  Second: "TWO",\r\n' +
      "} as const;\r\n" +
      "export type Crlf = (typeof Crlf)[keyof typeof Crlf];\r\n";

    const proj = makeProject({ "src/win.ts": input });
    try {
      const dry = runCodemod({ cwd: proj.dir });
      expect(dry.files[0]?.changes[0]?.line).toBe(1);
      expect(dry.files[0]?.changes[0]?.column).toBe(1);
      expect(dry.files[0]?.diff).toBeDefined();

      const written = runCodemod({ cwd: proj.dir, write: true });
      expect(written.summary.filesWritten).toBe(1);

      const rawBytes = readFileSync(path.join(proj.dir, "src/win.ts"));
      expect(rawBytes[0]).toBe(0xef);
      expect(rawBytes[1]).toBe(0xbb);
      expect(rawBytes[2]).toBe(0xbf);
      expect(rawBytes.toString("utf8")).toBe(expected);
    } finally {
      proj.cleanup();
    }
  });

  it("honors transforms subset and executes stages in canonical order", () => {
    const source = [
      'export enum Color { Red = "RED" }',
      "export const v = <Color.Red>(Color.Red as unknown);",
      "",
    ].join("\n");
    const proj = makeProject({ "src/subset.ts": source });
    try {
      const onlyAssertions = runCodemod({
        cwd: proj.dir,
        transforms: ["angle-bracket-assertions"],
      });
      expect(onlyAssertions.summary.changes).toEqual({
        enums: 0,
        "parameter-properties": 0,
        "angle-bracket-assertions": 1,
      });
      expect(onlyAssertions.files[0]?.diff).toContain(
        "+export const v = (Color.Red as unknown) as Color.Red;",
      );

      const reversedOrder = runCodemod({
        cwd: proj.dir,
        transforms: ["angle-bracket-assertions", "enums"],
        write: true,
      });
      expect(reversedOrder.summary.changes).toEqual({
        enums: 1,
        "parameter-properties": 0,
        "angle-bracket-assertions": 1,
      });
      expect(readFileSync(path.join(proj.dir, "src/subset.ts"), "utf8")).toBe(
        [
          'export const Color = { Red: "RED" } as const;',
          "export type Color = (typeof Color)[keyof typeof Color];",
          "export const v = (Color.Red as unknown) as typeof Color.Red;",
          "",
        ].join("\n"),
      );
    } finally {
      proj.cleanup();
    }
  });

  it("validates options and throws CodemodError(USAGE)", () => {
    const cases: Array<() => unknown> = [
      () => runCodemod({ contextLines: -1 }),
      () => runCodemod({ contextLines: 51 }),
      () => runCodemod({ contextLines: 1.5 }),
      () => runCodemod({ transforms: ["bogus" as TransformName] }),
      () => runCodemod({ transforms: [], write: true }),
      () => runCodemod({ project: "   " }),
      () => runCodemod({ cwd: "" }),
      () => runCodemod({ paths: [""] }),
    ];

    for (const invoke of cases) {
      expect(invoke).toThrow(CodemodError);
      try {
        invoke();
      } catch (err) {
        expect(err).toBeInstanceOf(CodemodError);
        const ce = err as CodemodError;
        expect(ce.code).toBe("USAGE");
        expect(ce.exitCode).toBe(2);
      }
    }
  });

  it("refuses unsafe paths in writeFilesAtomically and reports written vs unwritten on IO_ERROR", () => {
    const proj = makeProject({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 2;\n",
      "src/types.d.ts": "export declare const t: number;\n",
      "node_modules/pkg/index.ts": "export const x = 1;\n",
    });
    const outside = makeProject({ "ext.ts": "export const ext = 1;\n" });
    try {
      const aPath = toPosixPath(path.join(proj.dir, "src/a.ts"));
      const bPath = toPosixPath(path.join(proj.dir, "src/b.ts"));
      const dtsPath = toPosixPath(path.join(proj.dir, "src/types.d.ts"));
      const nmPath = toPosixPath(path.join(proj.dir, "node_modules/pkg/index.ts"));
      const symlinkPath = path.join(proj.dir, "src/link.ts");
      symlinkSync(path.join(outside.dir, "ext.ts"), symlinkPath);
      const linkNorm = toPosixPath(symlinkPath);

      const baseCtx = {
        cwdReal: proj.dir,
        eligible: new Set([aPath, bPath, dtsPath, nmPath, linkNorm]),
        inScope: () => true,
        caseSensitive: true,
      };

      const expectIoError = (fn: () => unknown, pattern: RegExp): void => {
        try {
          fn();
          throw new Error("Expected IO_ERROR");
        } catch (err) {
          expect(err).toBeInstanceOf(CodemodError);
          const ce = err as CodemodError;
          expect(ce.code).toBe("IO_ERROR");
          expect(ce.exitCode).toBe(4);
          expect(ce.message).toMatch(pattern);
        }
      };

      expectIoError(
        () =>
          writeFilesAtomically(
            [{ absPath: dtsPath, relPath: "src/types.d.ts", content: "x" }],
            baseCtx,
          ),
        /declaration file/,
      );
      expectIoError(
        () =>
          writeFilesAtomically(
            [{ absPath: nmPath, relPath: "node_modules/pkg/index.ts", content: "x" }],
            baseCtx,
          ),
        /node_modules/,
      );
      expectIoError(
        () =>
          writeFilesAtomically(
            [{ absPath: linkNorm, relPath: "src/link.ts", content: "x" }],
            baseCtx,
          ),
        /outside cwd/,
      );

      // Simulate renameSync failing on the second file; temp file must be cleaned up.
      const unlinked: string[] = [];
      let renameCalls = 0;
      const tmpDir = path.join(proj.dir, "src");
      mkdirSync(tmpDir, { recursive: true });
      const failingOps: AtomicWriteFsOps = {
        statSync: (p) => statSync(p),
        writeFileSync: (p, data, opts) => writeFileSync(p, data, opts),
        chmodSync: (p, mode) => chmodSync(p, mode),
        renameSync: (oldP, newP) => {
          renameCalls++;
          if (renameCalls === 2) {
            throw new Error("disk full");
          }
          expect(existsSync(oldP)).toBe(true);
          void newP;
        },
        unlinkSync: (p) => {
          unlinked.push(p);
          if (existsSync(p)) {
            // clean up on real disk too
            chmodSync(p, 0o600);
          }
        },
        realpathSync: (p) => p,
      };

      expectIoError(
        () =>
          writeFilesAtomically(
            [
              { absPath: bPath, relPath: "src/b.ts", content: "export const b = 20;\n" },
              { absPath: aPath, relPath: "src/a.ts", content: "export const a = 10;\n" },
            ],
            baseCtx,
            failingOps,
          ),
        /written: \[src\/a\.ts\]; unwritten: \[src\/b\.ts\]/,
      );
      expect(unlinked).toHaveLength(1);
      expect(unlinked[0]).toContain(`.b.ts.${process.pid}.tmp`);
    } finally {
      proj.cleanup();
      outside.cleanup();
    }
  });
});
