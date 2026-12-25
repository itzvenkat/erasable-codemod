import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { loadProject, toPosixPath } from "../src/project.js";
import type { LoadedProject } from "../src/project.js";
import type { Unit } from "../src/units.js";
import {
  diagnosticKeys,
  OverlayHost,
  verifyUnits,
} from "../src/verify.js";
import type { VerifyProjectLike } from "../src/verify.js";
import { makeProject, stageHarness } from "./helpers.js";

function collectBaseTexts(project: LoadedProject): Map<string, string> {
  const texts = new Map<string, string>();
  for (const file of project.eligible) {
    const sf = project.program.getSourceFile(file);
    if (sf !== undefined) {
      texts.set(toPosixPath(sf.fileName), sf.text);
    }
  }
  return texts;
}

function replaceUnit(
  file: string,
  source: string,
  search: string,
  replacement: string,
  symbol?: string,
  transform: Unit["transform"] = "enums",
): Unit {
  const start = source.indexOf(search);
  if (start === -1) {
    throw new Error(`Search text not found in ${file}: ${search}`);
  }
  return {
    transform,
    primaryFile: file,
    primaryStart: start,
    symbol,
    description: `${search} -> ${replacement}`,
    edits: [
      {
        file,
        start,
        end: start + search.length,
        text: replacement,
      },
    ],
  };
}

function countingProject(project: LoadedProject): {
  wrapped: VerifyProjectLike;
  count(): number;
} {
  let calls = 0;
  const wrapped: VerifyProjectLike = {
    ts: project.ts,
    cwd: project.cwd,
    options: project.options,
    rootNames: project.rootNames,
    eligible: project.eligible,
    program: project.program,
    createProgram(host, oldProgram) {
      calls++;
      return project.createProgram(host, oldProgram);
    },
  };
  return { wrapped, count: () => calls };
}

function absFile(project: LoadedProject, rel: string): string {
  return toPosixPath(path.resolve(project.cwd, rel));
}

describe("OverlayHost", () => {
  it("serves overlaid text for fileExists, readFile, and getSourceFile without writing", () => {
    const proj = makeProject({ "a.ts": "export const a: number = 1;\n" });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const host = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      const aPath = absFile(loaded, "a.ts");
      const virtualPath = absFile(loaded, "virtual.ts");

      expect(host.fileExists(aPath)).toBe(true);
      expect(host.readFile(aPath)).toBe("export const a: number = 1;\n");
      expect(host.fileExists(virtualPath)).toBe(false);

      host.setText(aPath, "export const a: string = 'hi';\n");
      host.setText(virtualPath, "export const v = true;\n");

      expect(host.hasText(aPath)).toBe(true);
      expect(host.readFile(aPath)).toBe("export const a: string = 'hi';\n");
      expect(host.getSourceFile(aPath, ts.ScriptTarget.ES2022)?.text).toBe(
        "export const a: string = 'hi';\n",
      );

      expect(host.fileExists(virtualPath)).toBe(true);
      expect(host.readFile(virtualPath)).toBe("export const v = true;\n");
      expect(host.getSourceFile(virtualPath, ts.ScriptTarget.ES2022)?.text).toBe(
        "export const v = true;\n",
      );

      host.writeFile(virtualPath, "ignored", false);
      expect(host.readFile(virtualPath)).toBe("export const v = true;\n");

      host.deleteText(aPath);
      expect(host.hasText(aPath)).toBe(false);
      expect(host.readFile(aPath)).toBe("export const a: number = 1;\n");
    } finally {
      proj.cleanup();
    }
  });
});

describe("diagnosticKeys", () => {
  it("computes a multiset excluding TS1294 and deduplicating repeated file paths", () => {
    const proj = makeProject({
      "a.ts": [
        "export enum Color { Red = 'R' }",
        "export const x: number = 'oops';",
        "export const y: number = 'oops';",
        "",
      ].join("\n"),
    });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const aPath = absFile(loaded, "a.ts");
      const keys = diagnosticKeys(loaded.program, [aPath, aPath], loaded.cwd);

      expect(keys.size).toBe(1);
      const expectedKey = "a.ts|2322|Type 'string' is not assignable to type 'number'.";
      expect(keys.get(expectedKey)).toBe(2);
      for (const key of keys.keys()) {
        expect(key).not.toContain("|1294|");
      }
    } finally {
      proj.cleanup();
    }
  });
});

describe("verifyUnits", () => {
  it("returns immediately with zero program builds when units is empty", () => {
    const proj = makeProject({ "a.ts": "export const a = 1;\n" });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const host = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      const baseTexts = collectBaseTexts(loaded);
      const baselineKeys = diagnosticKeys(loaded.program, loaded.eligible, loaded.cwd);
      const counter = countingProject(loaded);

      const result = verifyUnits({
        project: counter.wrapped,
        host,
        baselineKeys,
        units: [],
        baseTexts,
      });

      expect(counter.count()).toBe(0);
      expect(result.accepted).toEqual([]);
      expect(result.rejected).toEqual([]);
      expect(result.program).toBe(loaded.program);
      expect(result.texts).toEqual(baseTexts);
    } finally {
      proj.cleanup();
    }
  });

  it("accepts clean units from stageHarness and ignores TS1294 disappearance", () => {
    const original = "export enum Color { Red = 'RED' }\nexport const c: Color = Color.Red;\n";
    const replacement =
      "export const Color = { Red: 'RED' } as const;\n" +
      "export type Color = (typeof Color)[keyof typeof Color];";
    const search = "export enum Color { Red = 'RED' }";

    const harness = stageHarness({ "color.ts": original }, (ctx) => {
      const file = [...ctx.eligible][0];
      if (file === undefined) return { units: [], findings: [] };
      const text = ctx.text(file);
      return {
        units: [replaceUnit(file, text, search, replacement, "Color")],
        findings: [],
      };
    });
    expect(harness.units).toHaveLength(1);

    const proj = makeProject({ "color.ts": original });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const file = absFile(loaded, "color.ts");
      const host = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      const baseTexts = collectBaseTexts(loaded);
      const baselineKeys = diagnosticKeys(loaded.program, loaded.eligible, loaded.cwd);
      const counter = countingProject(loaded);

      const unit = replaceUnit(file, original, search, replacement, "Color");
      const result = verifyUnits({
        project: counter.wrapped,
        host,
        baselineKeys,
        units: [unit],
        baseTexts,
      });

      expect(counter.count()).toBe(1);
      expect(result.accepted).toEqual([unit]);
      expect(result.rejected).toEqual([]);
      expect(result.texts.get(file)).toBe(
        `${replacement}\nexport const c: Color = Color.Red;\n`,
      );
      expect(diagnosticKeys(result.program, loaded.eligible, loaded.cwd).size).toBe(0);
    } finally {
      proj.cleanup();
    }
  });

  it("rejects a numeric-enum-to-union edit that breaks assignability", () => {
    const src = [
      "export enum Level { Low = 0, High = 1 }",
      "export function accept(n: number): Level { return n; }",
      "",
    ].join("\n");
    const proj = makeProject({ "level.ts": src });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const file = absFile(loaded, "level.ts");
      const host = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      const baseTexts = collectBaseTexts(loaded);
      const baselineKeys = diagnosticKeys(loaded.program, loaded.eligible, loaded.cwd);
      const counter = countingProject(loaded);

      const unit = replaceUnit(
        file,
        src,
        "export enum Level { Low = 0, High = 1 }",
        "export const Level = { Low: 0, High: 1 } as const;\nexport type Level = (typeof Level)[keyof typeof Level];",
        "Level",
      );

      const result = verifyUnits({
        project: counter.wrapped,
        host,
        baselineKeys,
        units: [unit],
        baseTexts,
      });

      expect(counter.count()).toBe(1);
      expect(result.accepted).toEqual([]);
      expect(result.rejected).toHaveLength(1);
      expect(result.rejected[0]?.unit).toBe(unit);
      expect(result.rejected[0]?.diagnostic).toBe("level.ts:3 TS2322");
      expect(result.texts.get(file)).toBe(src);
      expect(result.program).toBe(loaded.program);
      expect(host.readFile(file)).toBe(src);
    } finally {
      proj.cleanup();
    }
  });

  it("rolls back only the failing cluster when two independent clusters exist", () => {
    const goodSrc = [
      "export enum Color { Red = 'RED' }",
      "export const c: Color = Color.Red;",
      "",
    ].join("\n");
    const badSrc = [
      "export enum Level { Low = 0, High = 1 }",
      "export function accept(n: number): Level { return n; }",
      "",
    ].join("\n");

    const proj = makeProject({ "good.ts": goodSrc, "bad.ts": badSrc });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const goodFile = absFile(loaded, "good.ts");
      const badFile = absFile(loaded, "bad.ts");
      const host = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      const baseTexts = collectBaseTexts(loaded);
      const baselineKeys = diagnosticKeys(loaded.program, loaded.eligible, loaded.cwd);
      const counter = countingProject(loaded);

      const goodReplacement =
        "export const Color = { Red: 'RED' } as const;\nexport type Color = (typeof Color)[keyof typeof Color];";
      const goodUnit = replaceUnit(
        goodFile,
        goodSrc,
        "export enum Color { Red = 'RED' }",
        goodReplacement,
        "Color",
      );
      const badUnit = replaceUnit(
        badFile,
        badSrc,
        "export enum Level { Low = 0, High = 1 }",
        "export const Level = { Low: 0, High: 1 } as const;\nexport type Level = (typeof Level)[keyof typeof Level];",
        "Level",
      );

      const result = verifyUnits({
        project: counter.wrapped,
        host,
        baselineKeys,
        units: [goodUnit, badUnit],
        baseTexts,
      });

      expect(counter.count()).toBeLessThanOrEqual(2 + 2);
      expect(result.accepted).toEqual([goodUnit]);
      expect(result.rejected).toHaveLength(1);
      expect(result.rejected[0]?.unit).toBe(badUnit);
      expect(result.rejected[0]?.diagnostic).toBe("bad.ts:3 TS2322");
      expect(result.texts.get(goodFile)).toContain(goodReplacement);
      expect(result.texts.get(badFile)).toBe(badSrc);
      expect(host.readFile(goodFile)).toContain(goodReplacement);
      expect(host.readFile(badFile)).toBe(badSrc);
      expect(diagnosticKeys(result.program, loaded.eligible, loaded.cwd).size).toBe(0);
    } finally {
      proj.cleanup();
    }
  });

  it("clusters units sharing an edited file via union-find", () => {
    const sharedSrc = [
      "export const flag = true;",
      "export const other = 1;",
      "",
    ].join("\n");
    const refsSrc = [
      "import { flag } from './shared.js';",
      "export const useFlag: boolean = flag;",
      "",
    ].join("\n");
    const cleanSrc = "export const clean: string = 'ok';\n";

    const proj = makeProject({
      "shared.ts": sharedSrc,
      "refs.ts": refsSrc,
      "clean.ts": cleanSrc,
    });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const sharedFile = absFile(loaded, "shared.ts");
      const refsFile = absFile(loaded, "refs.ts");
      const cleanFile = absFile(loaded, "clean.ts");
      const host = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      const baseTexts = collectBaseTexts(loaded);
      const baselineKeys = diagnosticKeys(loaded.program, loaded.eligible, loaded.cwd);
      const counter = countingProject(loaded);

      // Unit 1 edits shared.ts (breaks refs.ts type check) and refs.ts (comment).
      const unit1: Unit = {
        transform: "enums",
        primaryFile: sharedFile,
        primaryStart: 0,
        description: "break shared flag",
        edits: [
          { file: sharedFile, start: 20, end: 24, text: "'yes'" },
          { file: refsFile, start: 0, end: 0, text: "// linked\n" },
        ],
      };
      // Unit 2 is harmless on its own, but shares refs.ts with Unit 1 so they form one cluster.
      const unit2 = replaceUnit(refsFile, refsSrc, "useFlag", "useFlag2", undefined, "angle-bracket-assertions");
      // Unit 3 edits only clean.ts, so it is a separate cluster and must be accepted.
      const unit3 = replaceUnit(cleanFile, cleanSrc, "'ok'", "'still-ok'", undefined, "angle-bracket-assertions");

      const result = verifyUnits({
        project: counter.wrapped,
        host,
        baselineKeys,
        units: [unit1, unit2, unit3],
        baseTexts,
      });

      expect(counter.count()).toBeLessThanOrEqual(2 + 2);
      expect(result.accepted).toEqual([unit3]);
      expect(result.rejected.map((r) => r.unit)).toEqual([unit1, unit2]);
      expect(result.texts.get(sharedFile)).toBe(sharedSrc);
      expect(result.texts.get(refsFile)).toBe(refsSrc);
      expect(result.texts.get(cleanFile)).toBe("export const clean: string = 'still-ok';\n");
    } finally {
      proj.cleanup();
    }
  });

  it("rolls back all units on cross-cluster interaction between two passing clusters", () => {
    const aSrc = "export type A = number;\n";
    const bSrc = "export type B = number;\n";
    const cSrc = [
      "import type { A } from './a.js';",
      "import type { B } from './b.js';",
      "type Check = A extends number ? true : B extends number ? true : never;",
      "export const ok: Check = true;",
      "",
    ].join("\n");

    const proj = makeProject({ "a.ts": aSrc, "b.ts": bSrc, "c.ts": cSrc });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const aFile = absFile(loaded, "a.ts");
      const bFile = absFile(loaded, "b.ts");
      const host = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      const baseTexts = collectBaseTexts(loaded);
      const baselineKeys = diagnosticKeys(loaded.program, loaded.eligible, loaded.cwd);
      const counter = countingProject(loaded);

      const uA = replaceUnit(aFile, aSrc, "number", "string", "A");
      const uB = replaceUnit(bFile, bSrc, "number", "string", "B");

      const result = verifyUnits({
        project: counter.wrapped,
        host,
        baselineKeys,
        units: [uA, uB],
        baseTexts,
      });

      expect(counter.count()).toBeLessThanOrEqual(2 + 2);
      expect(result.accepted).toEqual([]);
      expect(result.rejected.map((r) => r.unit)).toEqual([uA, uB]);
      expect(result.rejected[0]?.diagnostic).toBe("c.ts:4 TS2322");
      expect(result.rejected[1]?.diagnostic).toBe("c.ts:4 TS2322");
      expect(result.texts.get(aFile)).toBe(aSrc);
      expect(result.texts.get(bFile)).toBe(bSrc);
      expect(host.readFile(aFile)).toBe(aSrc);
      expect(host.readFile(bFile)).toBe(bSrc);
    } finally {
      proj.cleanup();
    }
  });

  it("handles 3 clusters: rolls back remaining 2 when their union fails", () => {
    const aSrc = "export type A = number;\n";
    const bSrc = "export type B = number;\n";
    const badSrc = "export const bad: number = 1;\n";
    const cSrc = [
      "import type { A } from './a.js';",
      "import type { B } from './b.js';",
      "type Check = A extends number ? true : B extends number ? true : never;",
      "export const ok: Check = true;",
      "",
    ].join("\n");

    const proj = makeProject({
      "a.ts": aSrc,
      "b.ts": bSrc,
      "bad.ts": badSrc,
      "c.ts": cSrc,
    });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const aFile = absFile(loaded, "a.ts");
      const bFile = absFile(loaded, "b.ts");
      const badFile = absFile(loaded, "bad.ts");
      const host = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      const baseTexts = collectBaseTexts(loaded);
      const baselineKeys = diagnosticKeys(loaded.program, loaded.eligible, loaded.cwd);
      const counter = countingProject(loaded);

      const uA = replaceUnit(aFile, aSrc, "number", "string", "A");
      const uB = replaceUnit(bFile, bSrc, "number", "string", "B");
      const uBad = replaceUnit(badFile, badSrc, "1", "'nope'");

      const result = verifyUnits({
        project: counter.wrapped,
        host,
        baselineKeys,
        units: [uA, uB, uBad],
        baseTexts,
      });

      // 1 (all) + 3 (per cluster) + 1 (union of uA + uB) = 5 = clusters + 2.
      expect(counter.count()).toBe(5);
      expect(result.accepted).toEqual([]);
      expect(result.rejected.map((r) => r.unit)).toEqual([uA, uB, uBad]);
      expect(result.rejected[0]?.diagnostic).toBe("c.ts:4 TS2322");
      expect(result.rejected[1]?.diagnostic).toBe("c.ts:4 TS2322");
      expect(result.rejected[2]?.diagnostic).toBe("bad.ts:1 TS2322");
      expect(result.texts.get(aFile)).toBe(aSrc);
      expect(result.texts.get(bFile)).toBe(bSrc);
      expect(result.texts.get(badFile)).toBe(badSrc);
      expect(host.readFile(aFile)).toBe(aSrc);
      expect(host.readFile(bFile)).toBe(bSrc);
      expect(host.readFile(badFile)).toBe(badSrc);
    } finally {
      proj.cleanup();
    }
  });

  it("handles 3 clusters: accepts union of the 2 passing clusters after rolling back the failing one", () => {
    const aSrc = "export const a: number = 1;\n";
    const bSrc = "export const b: string = 'x';\n";
    const badSrc = "export const bad: number = 1;\n";

    const proj = makeProject({
      "a.ts": aSrc,
      "b.ts": bSrc,
      "bad.ts": badSrc,
    });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const aFile = absFile(loaded, "a.ts");
      const bFile = absFile(loaded, "b.ts");
      const badFile = absFile(loaded, "bad.ts");
      const host = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      const baseTexts = collectBaseTexts(loaded);
      const baselineKeys = diagnosticKeys(loaded.program, loaded.eligible, loaded.cwd);
      const counter = countingProject(loaded);

      const uA = replaceUnit(aFile, aSrc, "1", "2");
      const uB = replaceUnit(bFile, bSrc, "'x'", "'y'");
      const uBad = replaceUnit(badFile, badSrc, "1", "'nope'");

      const result = verifyUnits({
        project: counter.wrapped,
        host,
        baselineKeys,
        units: [uA, uB, uBad],
        baseTexts,
      });

      expect(counter.count()).toBe(5);
      expect(result.accepted).toEqual([uA, uB]);
      expect(result.rejected).toHaveLength(1);
      expect(result.rejected[0]?.unit).toBe(uBad);
      expect(result.texts.get(aFile)).toBe("export const a: number = 2;\n");
      expect(result.texts.get(bFile)).toBe("export const b: string = 'y';\n");
      expect(result.texts.get(badFile)).toBe(badSrc);
      expect(host.readFile(aFile)).toBe("export const a: number = 2;\n");
      expect(host.readFile(bFile)).toBe("export const b: string = 'y';\n");
      expect(host.readFile(badFile)).toBe(badSrc);
    } finally {
      proj.cleanup();
    }
  });

  it("ignores pre-existing baseline diagnostics even after line shifts, but rejects duplicate count increases", () => {
    const src = [
      "export const existing: number = 'already-broken';",
      "export const value: number = 1;",
      "",
    ].join("\n");

    const proj = makeProject({ "a.ts": src });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const file = absFile(loaded, "a.ts");
      const host = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      const baseTexts = collectBaseTexts(loaded);
      const baselineKeys = diagnosticKeys(loaded.program, loaded.eligible, loaded.cwd);

      // Shift the pre-existing diagnostic down by inserting lines above it.
      const shiftUnit = replaceUnit(
        file,
        src,
        "export const existing",
        "// line 1\n// line 2\nexport const existing",
      );
      const shiftedResult = verifyUnits({
        project: loaded,
        host,
        baselineKeys,
        units: [shiftUnit],
        baseTexts,
      });
      expect(shiftedResult.accepted).toEqual([shiftUnit]);
      expect(shiftedResult.rejected).toEqual([]);

      // Adding a second identical TS2322 diagnostic increases multiset count 1 -> 2 and must reject.
      const dupUnit = replaceUnit(file, src, "1", "'also-broken'");
      const host2 = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      const dupResult = verifyUnits({
        project: loaded,
        host: host2,
        baselineKeys,
        units: [dupUnit],
        baseTexts,
      });
      expect(dupResult.accepted).toEqual([]);
      expect(dupResult.rejected).toHaveLength(1);
      expect(dupResult.rejected[0]?.diagnostic).toBe("a.ts:2 TS2322");
    } finally {
      proj.cleanup();
    }
  });

  it("does not treat remaining or disappearing TS1294 diagnostics as new errors", () => {
    const src = [
      "export namespace RuntimeNs { export const n = 1; }",
      "export enum Color { Red = 'RED' }",
      "export const c: Color = Color.Red;",
      "",
    ].join("\n");

    const proj = makeProject({ "a.ts": src });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const file = absFile(loaded, "a.ts");
      const host = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      const baseTexts = collectBaseTexts(loaded);
      const baselineKeys = diagnosticKeys(loaded.program, loaded.eligible, loaded.cwd);

      // Baseline has 2 TS1294 diagnostics (namespace + enum), both excluded from baselineKeys.
      expect(baselineKeys.size).toBe(0);

      const unit = replaceUnit(
        file,
        src,
        "export enum Color { Red = 'RED' }",
        "export const Color = { Red: 'RED' } as const;\nexport type Color = (typeof Color)[keyof typeof Color];",
        "Color",
      );
      const result = verifyUnits({
        project: loaded,
        host,
        baselineKeys,
        units: [unit],
        baseTexts,
      });

      expect(result.accepted).toEqual([unit]);
      expect(result.rejected).toEqual([]);
    } finally {
      proj.cleanup();
    }
  });
});
