import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { applyEdits } from "../src/edits.js";
import { loadProject, toPosixPath, toRelativePosixPath } from "../src/project.js";
import { analyzeEnums } from "../src/transforms/enums.js";
import type { StageContext, Unit } from "../src/units.js";
import { diagnosticKeys, OverlayHost, verifyUnits } from "../src/verify.js";
import { expectNoSyntaxErrors, makeProject, stageHarness } from "./helpers.js";

function transformFiles(files: Record<string, string>) {
  const harness = stageHarness(files, analyzeEnums);
  const outputs = harness.applyUnits();
  for (const [relPath, text] of Object.entries(outputs)) {
    expectNoSyntaxErrors(text, relPath);
  }
  return { ...harness, outputs };
}

function assertIdempotent(outputs: Record<string, string>): void {
  const second = stageHarness(outputs, analyzeEnums);
  expect(second.units).toEqual([]);
  expect(second.applyUnits()).toEqual(outputs);
}

describe("enum emission — as const object + union type", () => {
  it("matches API_CONTRACT §4.1 golden shapes exactly", () => {
    const input = [
      'export enum Color { Red = "RED", Green = "GREEN" }',
      "enum Level { Low, Mid = 5, High }",
      "",
    ].join("\n");

    const expected = [
      'export const Color = { Red: "RED", Green: "GREEN" } as const;',
      "export type Color = (typeof Color)[keyof typeof Color];",
      "const Level = { Low: 0, Mid: 5, High: 6 } as const;",
      "type Level = (typeof Level)[keyof typeof Level];",
      "",
    ].join("\n");

    const { units, findings, outputs } = transformFiles({ "src/api.ts": input });
    expect(findings).toEqual([]);
    expect(units).toHaveLength(2);
    expect(outputs["src/api.ts"]).toBe(expected);
    assertIdempotent(outputs);
  });

  it("keeps simple string/template literals verbatim and evaluates string expressions", () => {
    const input = [
      "enum Str {",
      '  Double = "dbl\\n",',
      "  Single = 'sgl',",
      "  Tpl = `tpl`,",
      '  Expr = "a" + "b",',
      '  Quoted = "q\\"x",',
      "}",
      "",
    ].join("\n");

    const expected = [
      "const Str = {",
      '  Double: "dbl\\n",',
      "  Single: 'sgl',",
      "  Tpl: `tpl`,",
      '  Expr: "ab",',
      '  Quoted: "q\\"x",',
      "} as const;",
      "type Str = (typeof Str)[keyof typeof Str];",
      "",
    ].join("\n");

    const { findings, outputs } = transformFiles({ "src/str.ts": input });
    expect(findings).toEqual([]);
    expect(outputs["src/str.ts"]).toBe(expected);
    assertIdempotent(outputs);
  });

  it("handles auto-increment, negative, formatted numeric, and constant expression members", () => {
    const input = [
      "enum Base {",
      "  X = 10,",
      "}",
      "enum Nums {",
      "  Zero,",
      "  Hex = 0xff,",
      "  Sep = 1_000,",
      "  Neg = -2,",
      "  AfterNeg,",
      "  NegHex = -0xff,",
      "  Shift = 1 << 2,",
      "  BitOr = Shift | 1,",
      "  AfterExpr,",
      "  Plus = +5,",
      "  Paren = (-2),",
      "  Tilde = ~0,",
      "  FromBase = Base.X,",
      "}",
      "",
    ].join("\n");

    const expected = [
      "const Base = {",
      "  X: 10,",
      "} as const;",
      "type Base = (typeof Base)[keyof typeof Base];",
      "const Nums = {",
      "  Zero: 0,",
      "  Hex: 0xff,",
      "  Sep: 1_000,",
      "  Neg: -2,",
      "  AfterNeg: -1,",
      "  NegHex: -0xff,",
      "  Shift: 4,",
      "  BitOr: 5,",
      "  AfterExpr: 6,",
      "  Plus: 5,",
      "  Paren: -2,",
      "  Tilde: -1,",
      "  FromBase: 10,",
      "} as const;",
      "type Nums = (typeof Nums)[keyof typeof Nums];",
      "",
    ].join("\n");

    const { findings, outputs } = transformFiles({ "src/nums.ts": input });
    expect(findings).toEqual([]);
    expect(outputs["src/nums.ts"]).toBe(expected);
    assertIdempotent(outputs);
  });

  it("handles exported, const enum, export const enum, and export default enum", () => {
    const input = [
      'const enum Fast { A = "a", B = "b" }',
      "export const enum ExpFast { X = 1, Y }",
      "export enum Exp { P = 0 }",
      "enum Def { D = 42 }",
      "export default Def;",
      "void [Fast.A, ExpFast.X, Exp.P];",
      "",
    ].join("\n");

    const expected = [
      'const Fast = { A: "a", B: "b" } as const;',
      "type Fast = (typeof Fast)[keyof typeof Fast];",
      "export const ExpFast = { X: 1, Y: 2 } as const;",
      "export type ExpFast = (typeof ExpFast)[keyof typeof ExpFast];",
      "export const Exp = { P: 0 } as const;",
      "export type Exp = (typeof Exp)[keyof typeof Exp];",
      "const Def = { D: 42 } as const;",
      "type Def = (typeof Def)[keyof typeof Def];",
      "export default Def;",
      "void [Fast.A, ExpFast.X, Exp.P];",
      "",
    ].join("\n");

    const { findings, outputs } = transformFiles({ "src/exports.ts": input });
    expect(findings).toEqual([]);
    expect(outputs["src/exports.ts"]).toBe(expected);
    assertIdempotent(outputs);
  });

  it("retains quoted and computed-string member names", () => {
    const input = [
      "enum Quoted {",
      '  "a-b" = 1,',
      "  'c-d',",
      '  ["e-f"] = "ef",',
      "  [`g-h`] = 1 << 3",
      "}",
      "",
    ].join("\n");

    const expected = [
      "const Quoted = {",
      '  "a-b": 1,',
      "  'c-d': 2,",
      '  ["e-f"]: "ef",',
      "  [`g-h`]: 8",
      "} as const;",
      "type Quoted = (typeof Quoted)[keyof typeof Quoted];",
      "",
    ].join("\n");

    const { findings, outputs } = transformFiles({ "src/quoted.ts": input });
    expect(findings).toEqual([]);
    expect(outputs["src/quoted.ts"]).toBe(expected);
    assertIdempotent(outputs);
  });

  it("preserves JSDoc, comments, trailing commas, missing trailing commas, and multiline initializers", () => {
    const input = [
      "/** Enum doc */",
      "export /* keep */ enum Trivia { /* head */",
      "  /** Member A */",
      '  A /* a1 */ = /* a2 */ "alpha", // after A',
      "  B /* b1 */ = /* b2 */ 1 << 2, // expr with comment",
      "  C =",
      '    "multiline"',
      "}",
      "",
    ].join("\n");

    const expected = [
      "/** Enum doc */",
      "export /* keep */ const Trivia = { /* head */",
      "  /** Member A */",
      '  A /* a1 */: /* a2 */ "alpha", // after A',
      "  B /* b1 */: /* b2 */ 4, // expr with comment",
      "  C:",
      '    "multiline"',
      "} as const;",
      "export type Trivia = (typeof Trivia)[keyof typeof Trivia];",
      "",
    ].join("\n");

    const { findings, outputs } = transformFiles({ "src/trivia.ts": input });
    expect(findings).toEqual([]);
    expect(outputs["src/trivia.ts"]).toBe(expected);
    assertIdempotent(outputs);
  });

  it("preserves UTF-8 BOM and CRLF line endings", () => {
    const input =
      "\uFEFFexport enum Crlf {\r\n  First = \"ONE\",\r\n  Second = \"TWO\",\r\n}\r\n";
    const expected =
      "\uFEFFexport const Crlf = {\r\n" +
      '  First: "ONE",\r\n' +
      '  Second: "TWO",\r\n' +
      "} as const;\r\n" +
      "export type Crlf = (typeof Crlf)[keyof typeof Crlf];\r\n";

    // ts.sys.readFile strips BOM when reading from disk; serve raw text via
    // OverlayHost (matching runCodemod) so sf.text retains \uFEFF at offset 0.
    const proj = makeProject({ "src/crlf.ts": input });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const file = toPosixPath(path.resolve(loaded.cwd, "src/crlf.ts"));
      const host = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      host.setText(file, input);
      const program = loaded.createProgram(host);
      const ctx: StageContext = {
        ts: loaded.ts,
        program,
        checker: program.getTypeChecker(),
        eligible: loaded.eligible,
        inScope: loaded.inScope,
        text: (f: string) =>
          toPosixPath(f) === file ? input : (program.getSourceFile(f)?.text ?? ""),
      };

      const result = analyzeEnums(ctx);
      expect(result.findings).toEqual([]);
      expect(result.units).toHaveLength(1);

      const output = applyEdits(input, result.units[0]!.edits);
      expectNoSyntaxErrors(output, "src/crlf.ts");
      expect(output).toBe(expected);
      expect(output.charCodeAt(0)).toBe(0xfeff);
      expect(output.includes("\r\n")).toBe(true);
      expect(output.replace(/\r\n/g, "")).not.toContain("\n");

      // Idempotence with BOM preserved.
      host.setText(file, output);
      const program2 = loaded.createProgram(host, program);
      const ctx2: StageContext = {
        ts: loaded.ts,
        program: program2,
        checker: program2.getTypeChecker(),
        eligible: loaded.eligible,
        inScope: loaded.inScope,
        text: (f: string) =>
          toPosixPath(f) === file ? output : (program2.getSourceFile(f)?.text ?? ""),
      };
      const second = analyzeEnums(ctx2);
      expect(second.units).toEqual([]);
      expect(second.findings).toEqual([]);
    } finally {
      proj.cleanup();
    }
  });

  it("preserves nested indentation for 2 spaces, 4 spaces, and tabs", () => {
    const twoSpace = [
      "function f2() {",
      "  enum Inner {",
      "    A,",
      "    B,",
      "  }",
      "  return Inner.A;",
      "}",
      "export { f2 };",
      "",
    ].join("\n");
    const expectedTwo = [
      "function f2() {",
      "  const Inner = {",
      "    A: 0,",
      "    B: 1,",
      "  } as const;",
      "  type Inner = (typeof Inner)[keyof typeof Inner];",
      "  return Inner.A;",
      "}",
      "export { f2 };",
      "",
    ].join("\n");

    const fourSpace = [
      "function f4() {",
      "    enum Inner {",
      "        A = 1,",
      "    }",
      "    return Inner.A;",
      "}",
      "export { f4 };",
      "",
    ].join("\n");
    const expectedFour = [
      "function f4() {",
      "    const Inner = {",
      "        A: 1,",
      "    } as const;",
      "    type Inner = (typeof Inner)[keyof typeof Inner];",
      "    return Inner.A;",
      "}",
      "export { f4 };",
      "",
    ].join("\n");

    const tabbed = [
      "function ft() {",
      "\tenum Inner {",
      '\t\tA = "a",',
      "\t}",
      "\treturn Inner.A;",
      "}",
      "export { ft };",
      "",
    ].join("\n");
    const expectedTab = [
      "function ft() {",
      "\tconst Inner = {",
      '\t\tA: "a",',
      "\t} as const;",
      "\ttype Inner = (typeof Inner)[keyof typeof Inner];",
      "\treturn Inner.A;",
      "}",
      "export { ft };",
      "",
    ].join("\n");

    const res = transformFiles({
      "src/two.ts": twoSpace,
      "src/four.ts": fourSpace,
      "src/tab.ts": tabbed,
    });
    expect(res.findings).toEqual([]);
    expect(res.outputs["src/two.ts"]).toBe(expectedTwo);
    expect(res.outputs["src/four.ts"]).toBe(expectedFour);
    expect(res.outputs["src/tab.ts"]).toBe(expectedTab);
    assertIdempotent(res.outputs);
  });

  it("handles heterogeneous and empty enums", () => {
    const input = [
      'enum Mixed { No = 0, Yes = "YES" }',
      "enum Empty {}",
      "export enum ExpEmpty {}",
      "enum EmptyComment { /* empty */ }",
      "void [Mixed.No, Empty, ExpEmpty, EmptyComment];",
      "",
    ].join("\n");

    const expected = [
      'const Mixed = { No: 0, Yes: "YES" } as const;',
      "type Mixed = (typeof Mixed)[keyof typeof Mixed];",
      "const Empty = {} as const;",
      "type Empty = (typeof Empty)[keyof typeof Empty];",
      "export const ExpEmpty = {} as const;",
      "export type ExpEmpty = (typeof ExpEmpty)[keyof typeof ExpEmpty];",
      "const EmptyComment = { /* empty */ } as const;",
      "type EmptyComment = (typeof EmptyComment)[keyof typeof EmptyComment];",
      "void [Mixed.No, Empty, ExpEmpty, EmptyComment];",
      "",
    ].join("\n");

    const { findings, outputs } = transformFiles({ "src/misc.ts": input });
    expect(findings).toEqual([]);
    expect(outputs["src/misc.ts"]).toBe(expected);
    assertIdempotent(outputs);
  });

  it("rewrites same-file and cross-file qualified type references and records multi-file Unit.edits", () => {
    const colorSrc = [
      "export type Before = Color.Red;",
      'export enum Color { Red = "RED", Green = "GREEN" }',
      "export type After = Color.Green;",
      "enum DefEnum { X = 0, Y = 1 }",
      "export default DefEnum;",
      "",
    ].join("\n");

    const consumerSrc = [
      'import Def, { Color as Alias } from "./color.js";',
      'import * as ns from "./color.js";',
      "export type T1 = Alias.Green;",
      "export type T2 = ns.Color.Red;",
      "export type T3 = Def.X;",
      "export type T4 = Alias.Red[];",
      "export type T5 = Record<Alias.Red, number>;",
      "export const v = Alias.Red;",
      "",
    ].join("\n");

    const expectedColor = [
      "export type Before = typeof Color.Red;",
      'export const Color = { Red: "RED", Green: "GREEN" } as const;',
      "export type Color = (typeof Color)[keyof typeof Color];",
      "export type After = typeof Color.Green;",
      "const DefEnum = { X: 0, Y: 1 } as const;",
      "type DefEnum = (typeof DefEnum)[keyof typeof DefEnum];",
      "export default DefEnum;",
      "",
    ].join("\n");

    const expectedConsumer = [
      'import Def, { Color as Alias } from "./color.js";',
      'import * as ns from "./color.js";',
      "export type T1 = typeof Alias.Green;",
      "export type T2 = typeof ns.Color.Red;",
      "export type T3 = typeof Def.X;",
      "export type T4 = typeof Alias.Red[];",
      "export type T5 = Record<typeof Alias.Red, number>;",
      "export const v = Alias.Red;",
      "",
    ].join("\n");

    const { units, findings, outputs, cwd } = transformFiles({
      "src/color.ts": colorSrc,
      "src/consumer.ts": consumerSrc,
    });

    expect(findings).toEqual([]);
    expect(outputs["src/color.ts"]).toBe(expectedColor);
    expect(outputs["src/consumer.ts"]).toBe(expectedConsumer);

    const colorUnit = units.find((u) => u.symbol === "Color");
    expect(colorUnit).toBeDefined();
    const colorUnitFiles = new Set(
      colorUnit!.edits.map((e) => toRelativePosixPath(cwd, e.file)),
    );
    expect(colorUnitFiles).toEqual(new Set(["src/color.ts", "src/consumer.ts"]));

    const defUnit = units.find((u) => u.symbol === "DefEnum");
    expect(defUnit).toBeDefined();
    const defUnitFiles = new Set(
      defUnit!.edits.map((e) => toRelativePosixPath(cwd, e.file)),
    );
    expect(defUnitFiles).toEqual(new Set(["src/color.ts", "src/consumer.ts"]));

    // Post-edit multi-file project compiles cleanly under erasableSyntaxOnly: true.
    const proj = makeProject(outputs);
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const diags: string[] = [];
      for (const file of loaded.eligible) {
        const sf = loaded.program.getSourceFile(file);
        if (sf === undefined) continue;
        for (const d of [
          ...loaded.program.getSyntacticDiagnostics(sf),
          ...loaded.program.getSemanticDiagnostics(sf),
        ]) {
          diags.push(
            `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`,
          );
        }
      }
      expect(diags).toEqual([]);
    } finally {
      proj.cleanup();
    }

    assertIdempotent(outputs);
  });

  it("sets Unit metadata per contract", () => {
    const input = 'export enum Status { Ok = "ok" }\n';
    const { units, cwd } = transformFiles({ "src/status.ts": input });

    expect(units).toHaveLength(1);
    const unit: Unit = units[0]!;
    expect(unit.transform).toBe("enums");
    expect(toRelativePosixPath(cwd, unit.primaryFile)).toBe("src/status.ts");
    expect(unit.primaryStart).toBe(0);
    expect(unit.symbol).toBe("Status");
    expect(unit.description).toBe("enum Status -> const object + union type");
  });

  it("is idempotent when a file mixes passing and skipped enums", () => {
    const input = [
      'export enum Safe { A = "a", B = "b" }',
      "enum Reverse { X = 0, Y = 1 }",
      "export const r = Reverse[0];",
      "",
    ].join("\n");

    const { units, findings, outputs } = transformFiles({ "src/mixed.ts": input });
    expect(units).toHaveLength(1);
    expect(units[0]?.symbol).toBe("Safe");
    expect(findings.map((f) => f.code)).toEqual(["ENUM_REVERSE_MAPPING"]);
    expect(outputs["src/mixed.ts"]).toBe(
      [
        'export const Safe = { A: "a", B: "b" } as const;',
        "export type Safe = (typeof Safe)[keyof typeof Safe];",
        "enum Reverse { X = 0, Y = 1 }",
        "export const r = Reverse[0];",
        "",
      ].join("\n"),
    );

    const second = stageHarness(outputs, analyzeEnums);
    expect(second.units).toEqual([]);
    expect(second.findings.map((f) => f.code)).toEqual(["ENUM_REVERSE_MAPPING"]);
    expect(second.applyUnits()).toEqual(outputs);
  });

  it("documents the assignability-breaking numeric enum case rejected by the verifier", () => {
    // Numeric enum -> `as const` union type is stricter than TS's legacy
    // numeric-enum assignability: assigning an arbitrary `number` to `Level`
    // compiled before, so `analyzeEnums` emits the unit (no static reference
    // hazard) and `verifyUnits` catches the TS2322 regression and rolls back.
    const src = [
      "enum Level { Low = 0, High = 1 }",
      "declare const raw: number;",
      "const lvl: Level = raw;",
      "void lvl;",
      "",
    ].join("\n");

    const proj = makeProject({ "src/assign.ts": src });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const file = toPosixPath(path.resolve(loaded.cwd, "src/assign.ts"));
      const texts = new Map<string, string>();
      for (const sf of loaded.program.getSourceFiles()) {
        texts.set(toPosixPath(sf.fileName), sf.text);
      }
      const ctx: StageContext = {
        ts: loaded.ts,
        program: loaded.program,
        checker: loaded.program.getTypeChecker(),
        eligible: loaded.eligible,
        inScope: loaded.inScope,
        text: (f: string) => texts.get(toPosixPath(f)) ?? "",
      };

      const analyzed = analyzeEnums(ctx);
      expect(analyzed.findings).toEqual([]);
      expect(analyzed.units).toHaveLength(1);
      expect(analyzed.units[0]?.description).toBe(
        "enum Level -> const object + union type",
      );

      // Verify candidate syntax is clean even though semantics tighten.
      const host = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      const baselineKeys = diagnosticKeys(loaded.program, loaded.eligible, loaded.cwd);
      const baseTexts = new Map<string, string>([[file, src]]);
      const verified = verifyUnits({
        project: loaded,
        host,
        baselineKeys,
        units: analyzed.units,
        baseTexts,
      });

      expect(verified.accepted).toEqual([]);
      expect(verified.rejected).toHaveLength(1);
      expect(verified.rejected[0]?.diagnostic).toContain("TS2322");
      expect(verified.texts.get(file)).toBe(src);
    } finally {
      proj.cleanup();
    }
  });
});
