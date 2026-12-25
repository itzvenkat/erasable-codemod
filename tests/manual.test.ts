import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { lineCol } from "../src/edits.js";
import { collectManualFindings } from "../src/manual.js";
import { loadProject, toPosixPath, toRelativePosixPath } from "../src/project.js";
import type { RawFinding } from "../src/units.js";
import { makeProject } from "./helpers.js";

const COMMONJS_TSCONFIG: Record<string, unknown> = {
  compilerOptions: {
    target: "ES2022",
    module: "CommonJS",
    moduleResolution: "Node10",
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  },
};

function spanInfo(
  finding: RawFinding,
  content: string,
): {
  text: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
} {
  const startPos = lineCol(content, finding.start);
  const endPos = lineCol(content, finding.end);
  return {
    text: content.slice(finding.start, finding.end),
    line: startPos.line,
    column: startPos.column,
    endLine: endPos.line,
    endColumn: endPos.column,
  };
}

describe("collectManualFindings", () => {
  it("reports runtime namespaces with exact keyword-to-name spans and positions", () => {
    const src = [
      "/** Leading doc */",
      "namespace Foo { export const x = 1; }",
      "export namespace Bar { export const y = 2; }",
      "module Baz { export const z = 3; }",
      "",
    ].join("\n");

    const proj = makeProject({ "src/ns.ts": src });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const checker = loaded.program.getTypeChecker();
      const result = collectManualFindings(loaded.program, checker, loaded.eligible);

      expect(result.nonDuplicated).toBe(true);
      expect(result.count).toBe(3);
      expect(result.findings).toHaveLength(3);

      const [foo, bar, baz] = result.findings;
      expect(foo).toBeDefined();
      expect(bar).toBeDefined();
      expect(baz).toBeDefined();

      expect(foo?.code).toBe("NAMESPACE_RUNTIME");
      expect(foo?.severity).toBe("error");
      expect(foo?.symbol).toBe("Foo");
      expect(foo?.hint).toBeTruthy();
      expect(spanInfo(foo!, src)).toEqual({
        text: "namespace Foo",
        line: 2,
        column: 1,
        endLine: 2,
        endColumn: 14,
      });

      expect(bar?.code).toBe("NAMESPACE_RUNTIME");
      expect(bar?.severity).toBe("error");
      expect(bar?.symbol).toBe("Bar");
      expect(bar?.hint).toBeTruthy();
      expect(spanInfo(bar!, src)).toEqual({
        text: "namespace Bar",
        line: 3,
        column: 8,
        endLine: 3,
        endColumn: 21,
      });

      expect(baz?.code).toBe("NAMESPACE_RUNTIME");
      expect(baz?.severity).toBe("error");
      expect(baz?.symbol).toBe("Baz");
      expect(baz?.hint).toBeTruthy();
      expect(spanInfo(baz!, src)).toEqual({
        text: "module Baz",
        line: 4,
        column: 1,
        endLine: 4,
        endColumn: 11,
      });
    } finally {
      proj.cleanup();
    }
  });

  it("reports nested block and dotted namespaces", () => {
    const blockSrc = [
      "namespace Outer {",
      "  export namespace Inner {",
      "    export const y = 1;",
      "  }",
      "}",
      "",
    ].join("\n");
    const dottedSrc = "namespace A.B { export const x = 1; }\n";

    const proj = makeProject({
      "src/block.ts": blockSrc,
      "src/dotted.ts": dottedSrc,
    });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const checker = loaded.program.getTypeChecker();
      const result = collectManualFindings(loaded.program, checker, loaded.eligible);

      expect(result.count).toBe(4);
      expect(result.findings).toHaveLength(4);

      const blockFindings = result.findings.filter((f) => f.file.endsWith("src/block.ts"));
      const dottedFindings = result.findings.filter((f) => f.file.endsWith("src/dotted.ts"));

      expect(blockFindings.map((f) => ({ code: f.code, symbol: f.symbol, ...spanInfo(f, blockSrc) }))).toEqual([
        {
          code: "NAMESPACE_RUNTIME",
          symbol: "Outer",
          text: "namespace Outer",
          line: 1,
          column: 1,
          endLine: 1,
          endColumn: 16,
        },
        {
          code: "NAMESPACE_RUNTIME",
          symbol: "Inner",
          text: "namespace Inner",
          line: 2,
          column: 10,
          endLine: 2,
          endColumn: 25,
        },
      ]);

      expect(dottedFindings.map((f) => ({ code: f.code, symbol: f.symbol, ...spanInfo(f, dottedSrc) }))).toEqual([
        {
          code: "NAMESPACE_RUNTIME",
          symbol: "A",
          text: "namespace A",
          line: 1,
          column: 1,
          endLine: 1,
          endColumn: 12,
        },
        {
          code: "NAMESPACE_RUNTIME",
          symbol: "B",
          text: "B",
          line: 1,
          column: 13,
          endLine: 1,
          endColumn: 14,
        },
      ]);
    } finally {
      proj.cleanup();
    }
  });

  it("ignores ambient namespaces, declare module, and declare global", () => {
    const src = [
      "declare namespace Amb { export const x: number; }",
      'declare module "some-pkg" { export const y: string; }',
      "export {};",
      "declare global {",
      "  namespace G {",
      "    const z: number;",
      "  }",
      "}",
      "",
    ].join("\n");

    const proj = makeProject({ "src/ambient.ts": src });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const checker = loaded.program.getTypeChecker();
      const result = collectManualFindings(loaded.program, checker, loaded.eligible);

      expect(result.findings).toEqual([]);
      expect(result.count).toBe(0);
    } finally {
      proj.cleanup();
    }
  });

  it("ignores type-only and empty namespaces", () => {
    const src = [
      "namespace Types {",
      "  export type T = number;",
      "  export interface I { a: string; }",
      "  export namespace NestedTypes {",
      "    export type U = string;",
      "  }",
      "}",
      "namespace Empty {}",
      "",
    ].join("\n");

    const proj = makeProject({ "src/types.ts": src });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const checker = loaded.program.getTypeChecker();
      const result = collectManualFindings(loaded.program, checker, loaded.eligible);

      expect(result.findings).toEqual([]);
      expect(result.count).toBe(0);
    } finally {
      proj.cleanup();
    }
  });

  it("reports import = require(...) and import A = B.C with exact spans and distinct hints", () => {
    const reqSrc = [
      "/** req doc */",
      'import req = require("node:path");',
      'export import req2 = require("node:fs");',
      "",
    ].join("\n");
    const aliasSrc = [
      "declare namespace B { const C: number; }",
      "import A = B.C;",
      "export import D = B.C;",
      "",
    ].join("\n");

    const proj = makeProject(
      {
        "src/alias.ts": aliasSrc,
        "src/req.ts": reqSrc,
      },
      COMMONJS_TSCONFIG,
    );
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const checker = loaded.program.getTypeChecker();
      const result = collectManualFindings(loaded.program, checker, loaded.eligible);

      expect(result.count).toBe(4);
      expect(result.findings).toHaveLength(4);

      const aliasFindings = result.findings.filter((f) => f.file.endsWith("src/alias.ts"));
      const reqFindings = result.findings.filter((f) => f.file.endsWith("src/req.ts"));

      expect(aliasFindings.map((f) => ({ code: f.code, severity: f.severity, symbol: f.symbol, ...spanInfo(f, aliasSrc) }))).toEqual([
        {
          code: "IMPORT_EQUALS",
          severity: "error",
          symbol: "A",
          text: "import A",
          line: 2,
          column: 1,
          endLine: 2,
          endColumn: 9,
        },
        {
          code: "IMPORT_EQUALS",
          severity: "error",
          symbol: "D",
          text: "import D",
          line: 3,
          column: 8,
          endLine: 3,
          endColumn: 16,
        },
      ]);

      expect(reqFindings.map((f) => ({ code: f.code, severity: f.severity, symbol: f.symbol, ...spanInfo(f, reqSrc) }))).toEqual([
        {
          code: "IMPORT_EQUALS",
          severity: "error",
          symbol: "req",
          text: "import req",
          line: 2,
          column: 1,
          endLine: 2,
          endColumn: 11,
        },
        {
          code: "IMPORT_EQUALS",
          severity: "error",
          symbol: "req2",
          text: "import req2",
          line: 3,
          column: 8,
          endLine: 3,
          endColumn: 19,
        },
      ]);

      expect(reqFindings[0]?.hint).toBeTruthy();
      expect(aliasFindings[0]?.hint).toBeTruthy();
      expect(reqFindings[0]?.hint).not.toBe(aliasFindings[0]?.hint);
      expect(reqFindings[0]?.hint).toBe(reqFindings[1]?.hint);
      expect(aliasFindings[0]?.hint).toBe(aliasFindings[1]?.hint);
    } finally {
      proj.cleanup();
    }
  });

  it("reports export = statements covering the full statement", () => {
    const idSrc = [
      "const value = 42;",
      "export = value;",
      "",
    ].join("\n");
    const objSrc = [
      "/** doc */",
      "export = { a: 1 };",
      "",
    ].join("\n");

    const proj = makeProject(
      {
        "src/id.ts": idSrc,
        "src/obj.ts": objSrc,
      },
      COMMONJS_TSCONFIG,
    );
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const checker = loaded.program.getTypeChecker();
      const result = collectManualFindings(loaded.program, checker, loaded.eligible);

      expect(result.count).toBe(2);
      expect(result.findings).toHaveLength(2);

      const idFinding = result.findings.find((f) => f.file.endsWith("src/id.ts"));
      const objFinding = result.findings.find((f) => f.file.endsWith("src/obj.ts"));

      expect(idFinding?.code).toBe("EXPORT_EQUALS");
      expect(idFinding?.severity).toBe("error");
      expect(idFinding?.symbol).toBeUndefined();
      expect(idFinding?.hint).toBeTruthy();
      expect(spanInfo(idFinding!, idSrc)).toEqual({
        text: "export = value;",
        line: 2,
        column: 1,
        endLine: 2,
        endColumn: 16,
      });

      expect(objFinding?.code).toBe("EXPORT_EQUALS");
      expect(objFinding?.severity).toBe("error");
      expect(objFinding?.symbol).toBeUndefined();
      expect(objFinding?.hint).toBeTruthy();
      expect(spanInfo(objFinding!, objSrc)).toEqual({
        text: "export = { a: 1 };",
        line: 2,
        column: 1,
        endLine: 2,
        endColumn: 19,
      });
    } finally {
      proj.cleanup();
    }
  });

  it("counts enum and parameter-property sites without duplicating them when nonDuplicated is true", () => {
    const src = [
      "enum E { A = 1 }",
      "const enum CE { B = 2 }",
      "class C {",
      "  constructor(public a: number, private readonly b: string) {}",
      "}",
      "",
    ].join("\n");

    const proj = makeProject({ "src/dupes.ts": src });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const checker = loaded.program.getTypeChecker();

      const deduped = collectManualFindings(loaded.program, checker, loaded.eligible);
      expect(deduped.nonDuplicated).toBe(true);
      expect(deduped.count).toBe(4);
      expect(deduped.findings).toEqual([]);

      const raw = collectManualFindings(loaded.program, checker, loaded.eligible, undefined, {
        nonDuplicated: false,
      });
      expect(raw.nonDuplicated).toBe(false);
      expect(raw.count).toBe(4);
      expect(raw.findings).toHaveLength(4);
      expect(raw.findings.every((f) => f.code === "OTHER_NON_ERASABLE")).toBe(true);
      expect(raw.findings.every((f) => f.severity === "error" && Boolean(f.hint))).toBe(true);
      expect(raw.findings.map((f) => f.symbol)).toEqual(["E", "CE", "a", "b"]);
    } finally {
      proj.cleanup();
    }
  });

  it("does not misclassify enums or param properties nested inside a runtime namespace", () => {
    const src = [
      "namespace N {",
      "  export enum E { A = 1 }",
      "  export class C { constructor(public x: number) {} }",
      "}",
      "",
    ].join("\n");

    const proj = makeProject({ "src/combined.ts": src });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const checker = loaded.program.getTypeChecker();
      const result = collectManualFindings(loaded.program, checker, loaded.eligible);

      expect(result.count).toBe(3);
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.code).toBe("NAMESPACE_RUNTIME");
      expect(result.findings[0]?.symbol).toBe("N");
      expect(spanInfo(result.findings[0]!, src)).toEqual({
        text: "namespace N",
        line: 1,
        column: 1,
        endLine: 1,
        endColumn: 12,
      });
    } finally {
      proj.cleanup();
    }
  });

  it("classifies angle-bracket type assertions as OTHER_NON_ERASABLE", () => {
    const src = "export const v = <number>1;\n";

    const proj = makeProject({ "src/assertion.ts": src });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const checker = loaded.program.getTypeChecker();
      const result = collectManualFindings(loaded.program, checker, loaded.eligible);

      expect(result.count).toBe(1);
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.code).toBe("OTHER_NON_ERASABLE");
      expect(result.findings[0]?.severity).toBe("error");
      expect(result.findings[0]?.hint).toBeTruthy();
      expect(spanInfo(result.findings[0]!, src)).toEqual({
        text: "<number>",
        line: 1,
        column: 18,
        endLine: 1,
        endColumn: 26,
      });
    } finally {
      proj.cleanup();
    }
  });

  it("forces erasableSyntaxOnly when the passed program does not enable it", () => {
    const src = "export namespace Forced { export const x = 1; }\n";
    const proj = makeProject({ "src/forced.ts": src });
    try {
      const filePath = toPosixPath(path.join(proj.dir, "src/forced.ts"));
      const options: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        erasableSyntaxOnly: false,
      };
      const program = ts.createProgram([filePath], options);
      const checker = program.getTypeChecker();
      const eligible = new Set<string>([filePath]);

      const result = collectManualFindings(program, checker, eligible);
      expect(result.count).toBe(1);
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.code).toBe("NAMESPACE_RUNTIME");
      expect(result.findings[0]?.symbol).toBe("Forced");
      expect(spanInfo(result.findings[0]!, src)).toEqual({
        text: "namespace Forced",
        line: 1,
        column: 8,
        endLine: 1,
        endColumn: 24,
      });
    } finally {
      proj.cleanup();
    }
  });

  it("ignores diagnostics in ineligible files and declaration files", () => {
    const proj = makeProject({
      "src/included.ts": "export namespace Included { export const a = 1; }\n",
      "src/excluded.ts": "export namespace Excluded { export const b = 2; }\n",
      "src/ambient.d.ts": "export declare namespace Decl { const c: number; }\n",
    });
    try {
      const loaded = loadProject({ cwd: proj.dir, paths: ["src/included.ts"] });
      const checker = loaded.program.getTypeChecker();
      const result = collectManualFindings(loaded.program, checker, loaded.eligible);

      expect(result.count).toBe(1);
      expect(result.findings).toHaveLength(1);
      expect(toRelativePosixPath(loaded.cwd, result.findings[0]!.file)).toBe("src/included.ts");
      expect(result.findings[0]?.symbol).toBe("Included");
    } finally {
      proj.cleanup();
    }
  });

  it("returns deterministically sorted findings regardless of eligible set insertion order", () => {
    const proj = makeProject({
      "src/z.ts": "namespace Z { export const z = 1; }\n",
      "src/a.ts": "namespace A2 { export const a = 2; }\nnamespace A1 { export const b = 1; }\n",
      "src/m.ts": "namespace M { export const m = 1; }\n",
    });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const checker = loaded.program.getTypeChecker();
      const forward = new Set<string>([...loaded.eligible].sort());
      const reverse = new Set<string>([...forward].reverse());

      const resForward = collectManualFindings(loaded.program, checker, forward);
      const resReverse = collectManualFindings(loaded.program, checker, reverse);

      expect(resForward).toEqual(resReverse);
      expect(resForward.count).toBe(4);
      expect(
        resForward.findings.map((f) => `${toRelativePosixPath(loaded.cwd, f.file)}:${f.symbol}`),
      ).toEqual([
        "src/a.ts:A2",
        "src/a.ts:A1",
        "src/m.ts:M",
        "src/z.ts:Z",
      ]);
    } finally {
      proj.cleanup();
    }
  });
});
