import { readFileSync } from "node:fs";
import path from "node:path";
import type * as TS from "typescript";
import { describe, expect, it } from "vitest";
import { loadProject, toPosixPath, toRelativePosixPath } from "../src/project.js";
import {
  analyzeEnums,
  buildReferenceIndex,
  classifyEnum,
  type EnumAnalysisResult,
  type EnumRef,
  type EnumRefContext,
} from "../src/transforms/enums.js";
import type { StageContext } from "../src/units.js";
import { makeProject, stageHarness } from "./helpers.js";

function runEnumAnalysis(
  files: Record<string, string>,
  options?: { paths?: readonly string[] },
): { result: EnumAnalysisResult; cwd: string } {
  let captured: EnumAnalysisResult | undefined;
  const harness = stageHarness(
    files,
    (ctx) => {
      captured = analyzeEnums(ctx);
      return captured;
    },
    { paths: options?.paths },
  );
  expect(captured).toBeDefined();
  expect(harness.units).toHaveLength(captured!.candidates.length);
  return { result: captured!, cwd: harness.cwd };
}

function withStageContext<T>(
  files: Record<string, string>,
  fn: (ctx: StageContext, cwd: string) => T,
  options?: { paths?: readonly string[] },
): T {
  const proj = makeProject(files);
  try {
    const loaded = loadProject({ cwd: proj.dir, paths: options?.paths });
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
      text: (file: string): string => {
        const normalized = toPosixPath(file);
        const cached = texts.get(normalized);
        if (cached !== undefined) return cached;
        const disk = readFileSync(path.resolve(file), "utf8");
        texts.set(normalized, disk);
        return disk;
      },
    };
    return fn(ctx, loaded.cwd);
  } finally {
    proj.cleanup();
  }
}

function refsForEnum(
  index: Map<TS.Symbol, EnumRef[]>,
  name: string,
  cwd: string,
): Array<{ file: string; context: EnumRefContext; text: string }> {
  for (const [sym, refs] of index.entries()) {
    if (sym.name === name) {
      return refs.map((ref) => ({
        file: toRelativePosixPath(cwd, ref.file),
        context: ref.context,
        text: ref.node.getText(ref.node.getSourceFile()),
      }));
    }
  }
  return [];
}

describe("enum analyzer — reference index and safety gates", () => {
  it("returns empty units, findings, and candidates when no enums exist", () => {
    const { result } = runEnumAnalysis({
      "src/index.ts": "export const answer = 42;\n",
    });

    expect(result.units).toEqual([]);
    expect(result.findings).toEqual([]);
    expect(result.candidates).toEqual([]);
  });

  it("skips ambient enums with ENUM_AMBIENT info severity", () => {
    const src = [
      "declare enum Amb { A = 1, B = 2 }",
      "declare const enum AmbConst { X = 'x' }",
      "",
    ].join("\n");
    const { result } = runEnumAnalysis({ "src/ambient.ts": src });

    expect(result.candidates).toEqual([]);
    expect(result.findings).toHaveLength(2);
    expect(result.findings.map((f) => ({
      code: f.code,
      severity: f.severity,
      symbol: f.symbol,
      transform: f.transform,
      span: src.slice(f.start, f.end),
    }))).toEqual([
      {
        code: "ENUM_AMBIENT",
        severity: "info",
        symbol: "Amb",
        transform: "enums",
        span: "declare enum Amb",
      },
      {
        code: "ENUM_AMBIENT",
        severity: "info",
        symbol: "AmbConst",
        transform: "enums",
        span: "declare const enum AmbConst",
      },
    ]);
  });

  it("skips enums nested inside namespaces, module blocks, declare namespace, and declare global", () => {
    const src = [
      "namespace N { export enum InNs { A } }",
      "module M { export enum InMod { A } }",
      "declare namespace DN { enum InDeclNs { A } }",
      "export {};",
      "declare global { enum InGlobal { A } }",
      "",
    ].join("\n");
    const { result } = runEnumAnalysis({ "src/ns.ts": src });

    expect(result.candidates).toEqual([]);
    expect(result.findings).toHaveLength(4);
    expect(result.findings.map((f) => ({ code: f.code, severity: f.severity, symbol: f.symbol }))).toEqual([
      { code: "ENUM_IN_NAMESPACE", severity: "warning", symbol: "InNs" },
      { code: "ENUM_IN_NAMESPACE", severity: "warning", symbol: "InMod" },
      { code: "ENUM_IN_NAMESPACE", severity: "warning", symbol: "InDeclNs" },
      { code: "ENUM_IN_NAMESPACE", severity: "warning", symbol: "InGlobal" },
    ]);
  });

  it("skips merged enums (split enum blocks, enum + runtime namespace, enum + type-only namespace)", () => {
    const src = [
      "enum Split { A }",
      "enum Split { B = 1 }",
      "enum WithValNs { A }",
      "namespace WithValNs { export const x = 1; }",
      "enum WithTypeNs { A }",
      "namespace WithTypeNs { export type T = string; }",
      "",
    ].join("\n");
    const { result } = runEnumAnalysis({ "src/merged.ts": src });

    expect(result.candidates).toEqual([]);
    expect(result.findings).toHaveLength(4);
    for (const f of result.findings) {
      expect(f.code).toBe("ENUM_MERGED");
      expect(f.severity).toBe("warning");
      expect(f.transform).toBe("enums");
    }
    expect(result.findings.map((f) => f.symbol)).toEqual([
      "Split",
      "Split",
      "WithValNs",
      "WithTypeNs",
    ]);
  });

  it("skips enums with computed or non-finite initializers and reports on the offending member", () => {
    const src = [
      "declare function foo(): number;",
      "enum CallInit { A = 1, B = foo() }",
      "enum LenInit { A = 'a'.length }",
      "enum InfInit { A = 1 / 0 }",
      "enum NegInfInit { A = -1 / 0 }",
      "enum NanInit { A = 0 / 0 }",
      "",
    ].join("\n");
    const { result } = runEnumAnalysis({ "src/computed.ts": src });

    expect(result.candidates).toEqual([]);
    expect(result.findings.map((f) => ({
      code: f.code,
      severity: f.severity,
      symbol: f.symbol,
      span: src.slice(f.start, f.end),
    }))).toEqual([
      {
        code: "ENUM_COMPUTED_INITIALIZER",
        severity: "warning",
        symbol: "CallInit",
        span: "B = foo()",
      },
      {
        code: "ENUM_COMPUTED_INITIALIZER",
        severity: "warning",
        symbol: "LenInit",
        span: "A = 'a'.length",
      },
      {
        code: "ENUM_COMPUTED_INITIALIZER",
        severity: "warning",
        symbol: "InfInit",
        span: "A = 1 / 0",
      },
      {
        code: "ENUM_COMPUTED_INITIALIZER",
        severity: "warning",
        symbol: "NegInfInit",
        span: "A = -1 / 0",
      },
      {
        code: "ENUM_COMPUTED_INITIALIZER",
        severity: "warning",
        symbol: "NanInit",
        span: "A = 0 / 0",
      },
    ]);
  });

  it("skips numeric and heterogeneous enums with reverse mapping (ENUM_REVERSE_MAPPING)", () => {
    const src = [
      "declare const n: number;",
      "declare const mixedKey: number | 'A';",
      "enum RevSelf { A = 0, B = 1 }",
      "const r1 = RevSelf[RevSelf.A];",
      "enum RevNum { A = 0, B = 1 }",
      "const r2 = RevNum[n];",
      "enum RevLit { A = 0, B = 1 }",
      "const r3 = RevLit[0];",
      "enum RevUnion { A = 0, B = 1 }",
      "const r4 = RevUnion[mixedKey];",
      "enum RevEnumVar { A = 0, B = 1 }",
      "declare const eVar: RevEnumVar;",
      "const r5 = RevEnumVar[eVar];",
      "enum RevGeneric { A = 0, B = 1 }",
      "function getG<K extends number>(k: K) { return RevGeneric[k]; }",
      "enum RevHetero { A = 0, B = 'b' }",
      "const r6 = RevHetero[0];",
      "enum StrOk { X = 'x', Y = 'y' }",
      "const s1 = StrOk[StrOk.X];",
      "void [r1, r2, r3, r4, r5, r6, s1, getG];",
      "",
    ].join("\n");
    const { result } = runEnumAnalysis({ "src/reverse.ts": src });

    expect(result.candidates.map((c) => c.name)).toEqual(["StrOk"]);
    expect(result.candidates[0]?.isNumeric).toBe(false);
    expect(result.findings.map((f) => ({ code: f.code, symbol: f.symbol }))).toEqual([
      { code: "ENUM_REVERSE_MAPPING", symbol: "RevSelf" },
      { code: "ENUM_REVERSE_MAPPING", symbol: "RevNum" },
      { code: "ENUM_REVERSE_MAPPING", symbol: "RevLit" },
      { code: "ENUM_REVERSE_MAPPING", symbol: "RevUnion" },
      { code: "ENUM_REVERSE_MAPPING", symbol: "RevEnumVar" },
      { code: "ENUM_REVERSE_MAPPING", symbol: "RevGeneric" },
      { code: "ENUM_REVERSE_MAPPING", symbol: "RevHetero" },
    ]);
  });

  it("skips numeric enums with ambiguous indexing while allowing string enums", () => {
    const src = [
      "declare const s: string;",
      "declare const a: any;",
      "declare const u: unknown;",
      "declare const partial: 'A' | 'Z';",
      "enum NumStr { A = 0, B = 1 }",
      "const v1 = NumStr[s];",
      "enum NumAny { A = 0, B = 1 }",
      "const v2 = NumAny[a];",
      "enum NumUnknown { A = 0, B = 1 }",
      "const v3 = NumUnknown[u];",
      "enum NumNonMember { A = 0, B = 1 }",
      "const v4 = NumNonMember['0' as '0'];",
      "enum NumPartial { A = 0, B = 1 }",
      "const v5 = NumPartial[partial as keyof typeof NumPartial | 'Z'];",
      "enum HeteroStr { A = 0, B = 'b' }",
      "const v6 = HeteroStr[s];",
      "enum StrAllowed { X = 'x', Y = 'y' }",
      "const s1 = StrAllowed[s];",
      "void [v1, v2, v3, v4, v5, v6, s1];",
      "",
    ].join("\n");
    const { result } = runEnumAnalysis({ "src/ambiguous.ts": src });

    expect(result.candidates.map((c) => c.name)).toEqual(["StrAllowed"]);
    expect(result.findings.map((f) => ({ code: f.code, symbol: f.symbol }))).toEqual([
      { code: "ENUM_AMBIGUOUS_INDEX", symbol: "NumStr" },
      { code: "ENUM_AMBIGUOUS_INDEX", symbol: "NumAny" },
      { code: "ENUM_AMBIGUOUS_INDEX", symbol: "NumUnknown" },
      { code: "ENUM_AMBIGUOUS_INDEX", symbol: "NumNonMember" },
      { code: "ENUM_AMBIGUOUS_INDEX", symbol: "NumPartial" },
      { code: "ENUM_AMBIGUOUS_INDEX", symbol: "HeteroStr" },
    ]);
  });

  it("skips numeric and heterogeneous enums on escape (Object.keys etc.) while allowing string enums", () => {
    const src = [
      "enum NumKeys { A = 0, B = 1 }",
      "const k1 = Object.keys(NumKeys);",
      "enum NumEntries { A = 0, B = 1 }",
      "const k2 = Object.entries(NumEntries);",
      "enum NumForIn { A = 0, B = 1 }",
      "for (const k in NumForIn) { void k; }",
      "enum NumSpread { A = 0, B = 1 }",
      "const k3 = { ...NumSpread };",
      "enum NumInOp { A = 0, B = 1 }",
      "const k4 = 'A' in NumInOp;",
      "enum NumArg { A = 0, B = 1 }",
      "const take = (x: unknown) => x;",
      "take(NumArg);",
      "enum NumAlias { A = 0, B = 1 }",
      "const k5 = NumAlias;",
      "enum NumShorthand { A = 0, B = 1 }",
      "const k6 = { NumShorthand };",
      "enum NumReturn { A = 0, B = 1 }",
      "function ret() { return NumReturn; }",
      "enum NumNonMemberProp { A = 0, B = 1 }",
      "const k7 = NumNonMemberProp.hasOwnProperty('0');",
      "enum HeteroKeys { A = 0, B = 'b' }",
      "const k8 = Object.keys(HeteroKeys);",
      "enum StrKeys { X = 'x', Y = 'y' }",
      "const sk1 = Object.keys(StrKeys);",
      "const sk2 = { ...StrKeys };",
      "const sk3 = StrKeys;",
      "void [k1, k2, k3, k4, k5, k6, k7, k8, ret, sk1, sk2, sk3];",
      "",
    ].join("\n");
    const { result } = runEnumAnalysis({ "src/escape.ts": src });

    expect(result.candidates.map((c) => c.name)).toEqual(["StrKeys"]);
    expect(result.findings.map((f) => ({ code: f.code, symbol: f.symbol }))).toEqual([
      { code: "ENUM_NUMERIC_ESCAPE", symbol: "NumKeys" },
      { code: "ENUM_NUMERIC_ESCAPE", symbol: "NumEntries" },
      { code: "ENUM_NUMERIC_ESCAPE", symbol: "NumForIn" },
      { code: "ENUM_NUMERIC_ESCAPE", symbol: "NumSpread" },
      { code: "ENUM_NUMERIC_ESCAPE", symbol: "NumInOp" },
      { code: "ENUM_NUMERIC_ESCAPE", symbol: "NumArg" },
      { code: "ENUM_NUMERIC_ESCAPE", symbol: "NumAlias" },
      { code: "ENUM_NUMERIC_ESCAPE", symbol: "NumShorthand" },
      { code: "ENUM_NUMERIC_ESCAPE", symbol: "NumReturn" },
      { code: "ENUM_NUMERIC_ESCAPE", symbol: "NumNonMemberProp" },
      { code: "ENUM_NUMERIC_ESCAPE", symbol: "HeteroKeys" },
    ]);
  });

  it("skips enums with unsupported references (heritage targets, non-typeof import().E.M)", () => {
    const { result } = runEnumAnalysis({
      "src/defs.ts": [
        "export enum NumExt { A = 0 }",
        "export enum StrImpl { X = 'x' }",
        "export enum ImpQual { A = 0 }",
        "export enum SafeImp { A = 0 }",
        "",
      ].join("\n"),
      "src/uses.ts": [
        "import { NumExt, StrImpl } from './defs.js';",
        "interface I extends NumExt.A {}",
        "class C implements StrImpl.X {}",
        "type BadImp = import('./defs.js').ImpQual.A;",
        "type OkTypeofImp = typeof import('./defs.js').SafeImp.A;",
        "type OkImpEnum = import('./defs.js').SafeImp;",
        "export type { I, BadImp, OkTypeofImp, OkImpEnum };",
        "export { C };",
        "",
      ].join("\n"),
    });

    expect(result.candidates.map((c) => c.name)).toEqual(["SafeImp"]);
    expect(result.findings.map((f) => ({ code: f.code, symbol: f.symbol }))).toEqual([
      { code: "ENUM_UNSUPPORTED_REFERENCE", symbol: "NumExt" },
      { code: "ENUM_UNSUPPORTED_REFERENCE", symbol: "StrImpl" },
      { code: "ENUM_UNSUPPORTED_REFERENCE", symbol: "ImpQual" },
    ]);
  });

  it("allows string-literal member key indexing on numeric enums", () => {
    const src = [
      "enum Dir { Up = 0, Down = 1 }",
      "declare const key: 'Up' | 'Down';",
      "declare const kof: keyof typeof Dir;",
      "function pick<K extends keyof typeof Dir>(k: K) { return Dir[k]; }",
      "const a = Dir['Up'];",
      "const b = Dir[key];",
      "const c = Dir[kof];",
      "void [a, b, c, pick];",
      "",
    ].join("\n");
    const { result } = runEnumAnalysis({ "src/index-lit.ts": src });

    expect(result.findings).toEqual([]);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.name).toBe("Dir");
    expect(result.candidates[0]?.isNumeric).toBe(true);
    expect(
      result.candidates[0]?.refs.filter((r) => r.context === "indexLiteral"),
    ).toHaveLength(4);
  });

  it("resolves import aliases, namespace imports, re-exports, and export default", () => {
    const { result, cwd } = runEnumAnalysis({
      "src/defs.ts": [
        "export enum Safe { A = 0, B = 1 }",
        "export enum BadRev { A = 0, B = 1 }",
        "export enum BadAmb { A = 0, B = 1 }",
        "export enum BadNsEsc { A = 0, B = 1 }",
        "enum DefSafe { X = 0, Y = 1 }",
        "export default DefSafe;",
        "",
      ].join("\n"),
      "src/reexport.ts": [
        "export { Safe, BadRev, BadAmb } from './defs.js';",
        "export { default as ReDef } from './defs.js';",
        "export * from './defs.js';",
        "",
      ].join("\n"),
      "src/consumer.ts": [
        "import Def, { Safe as Alias, BadRev as RevAlias, BadAmb as AmbAlias } from './defs.js';",
        "import * as ns from './defs.js';",
        "import { ReDef } from './reexport.js';",
        "declare const s: string;",
        "const ok1 = Alias.A;",
        "const ok2 = ns.Safe.B;",
        "const ok3 = Def.X;",
        "const ok4 = ReDef.Y;",
        "type T1 = Alias.A;",
        "type T2 = ns.Safe;",
        "type T3 = ns.Safe.B;",
        "type T4 = typeof ns.Safe.A;",
        "type T5 = Def.X;",
        "const bad1 = RevAlias[0];",
        "const bad2 = AmbAlias[s];",
        "const bad3 = Object.keys(ns.BadNsEsc);",
        "export type { T1, T2, T3, T4, T5 };",
        "void [ok1, ok2, ok3, ok4, bad1, bad2, bad3];",
        "",
      ].join("\n"),
    });

    expect(result.findings.map((f) => ({ code: f.code, symbol: f.symbol }))).toEqual([
      { code: "ENUM_REVERSE_MAPPING", symbol: "BadRev" },
      { code: "ENUM_AMBIGUOUS_INDEX", symbol: "BadAmb" },
      { code: "ENUM_NUMERIC_ESCAPE", symbol: "BadNsEsc" },
    ]);

    expect(result.candidates.map((c) => c.name)).toEqual(["Safe", "DefSafe"]);
    const safe = result.candidates.find((c) => c.name === "Safe")!;
    expect(
      safe.qualifiedTypeRefs.map((r) => ({
        file: toRelativePosixPath(cwd, r.file),
        text: r.node.getText(r.node.getSourceFile()),
      })),
    ).toEqual([
      { file: "src/consumer.ts", text: "Alias.A" },
      { file: "src/consumer.ts", text: "ns.Safe.B" },
    ]);

    const defSafe = result.candidates.find((c) => c.name === "DefSafe")!;
    expect(
      defSafe.qualifiedTypeRefs.map((r) => ({
        file: toRelativePosixPath(cwd, r.file),
        text: r.node.getText(r.node.getSourceFile()),
      })),
    ).toEqual([{ file: "src/consumer.ts", text: "Def.X" }]);
  });

  it("blocks excluded-file references and reports OUT_OF_SCOPE_REFERENCE when edits are needed outside scope", () => {
    const { result } = runEnumAnalysis(
      {
        "src/enums.ts": [
          "export enum SafeRefOnly { A = 0 }",
          "export enum QualOutOfScope { A = 0 }",
          "export enum RevOutOfScope { A = 0 }",
          "export enum EscOutOfScope { A = 0 }",
          "",
        ].join("\n"),
        "src/excluded.ts": [
          "import { SafeRefOnly, QualOutOfScope, RevOutOfScope, EscOutOfScope } from './enums.js';",
          "const v = SafeRefOnly.A;",
          "type TVal = SafeRefOnly;",
          "type TQual = QualOutOfScope.A;",
          "const rev = RevOutOfScope[0];",
          "const keys = Object.keys(EscOutOfScope);",
          "export type { TVal, TQual };",
          "void [v, rev, keys];",
          "",
        ].join("\n"),
      },
      { paths: ["src/enums.ts"] },
    );

    expect(result.candidates.map((c) => c.name)).toEqual(["SafeRefOnly"]);
    expect(result.findings.map((f) => ({ code: f.code, severity: f.severity, symbol: f.symbol }))).toEqual([
      { code: "OUT_OF_SCOPE_REFERENCE", severity: "warning", symbol: "QualOutOfScope" },
      { code: "ENUM_REVERSE_MAPPING", severity: "warning", symbol: "RevOutOfScope" },
      { code: "ENUM_NUMERIC_ESCAPE", severity: "warning", symbol: "EscOutOfScope" },
    ]);
  });

  it("handles auto-increment, negative, expression, const, empty, and heterogeneous candidates", () => {
    const { result } = runEnumAnalysis({
      "src/candidates.ts": [
        "enum Auto { A, B = 5, C, D = -2, E }",
        "enum Expr { A = 1 << 2, B = A | 1 }",
        "const enum Fast { One = 'one', Two = 'two' }",
        "enum Empty {}",
        "enum Hetero { Zero = 0, Label = 'label' }",
        "void [Auto.A, Expr.B, Fast.One, Empty, Hetero.Zero];",
        "",
      ].join("\n"),
    });

    expect(result.units).toHaveLength(5);
    expect(result.findings).toEqual([]);
    expect(result.candidates.map((c) => ({
      name: c.name,
      isNumeric: c.isNumeric,
      values: c.members.map((m) => m.value),
    }))).toEqual([
      { name: "Auto", isNumeric: true, values: [0, 5, 6, -2, -1] },
      { name: "Expr", isNumeric: true, values: [4, 5] },
      { name: "Fast", isNumeric: false, values: ["one", "two"] },
      { name: "Empty", isNumeric: false, values: [] },
      { name: "Hetero", isNumeric: true, values: [0, "label"] },
    ]);
  });

  it("enforces gate order: ambient -> placement -> merging -> constants -> references", () => {
    const src = [
      "declare function dyn(): number;",
      "declare enum AmbComputed { A = dyn() }",
      "namespace N {",
      "  export enum NsMerged { A }",
      "  export enum NsMerged { B = 1 }",
      "}",
      "enum MergedComputed { A = dyn() }",
      "enum MergedComputed { B = 1 }",
      "enum CompRev { A = dyn() }",
      "const bad = CompRev[0];",
      "void [N, bad];",
      "",
    ].join("\n");
    const { result } = runEnumAnalysis({ "src/order.ts": src });

    expect(result.candidates).toEqual([]);
    expect(result.findings.map((f) => ({ code: f.code, symbol: f.symbol }))).toEqual([
      { code: "ENUM_AMBIENT", symbol: "AmbComputed" },
      { code: "ENUM_IN_NAMESPACE", symbol: "NsMerged" },
      { code: "ENUM_IN_NAMESPACE", symbol: "NsMerged" },
      { code: "ENUM_MERGED", symbol: "MergedComputed" },
      { code: "ENUM_MERGED", symbol: "MergedComputed" },
      { code: "ENUM_COMPUTED_INITIALIZER", symbol: "CompRev" },
    ]);
  });

  it("buildReferenceIndex records all 10 EnumRefContext values directly", () => {
    withStageContext(
      {
        "src/e.ts": "export enum E { A = 0, B = 1 }\n",
        "src/use.ts": [
          "import { E } from './e.js';",
          "export { E as E2 } from './e.js';",
          "declare const n: number;",
          "declare const s: string;",
          "type TType = E;",
          "type TTypeof = typeof E;",
          "type TKeyof = keyof typeof E;",
          "type TQual = E.A;",
          "const vVal = E.A;",
          "const vLit = E['A'];",
          "const vNum = E[n];",
          "const vStr = E[s];",
          "const vEsc = Object.keys(E);",
          "interface I extends E.A {}",
          "export type { TType, TTypeof, TKeyof, TQual, I };",
          "void [vVal, vLit, vNum, vStr, vEsc];",
          "",
        ].join("\n"),
      },
      (ctx, cwd) => {
        const index = buildReferenceIndex(ctx);
        const refs = refsForEnum(index, "E", cwd);
        const contexts = new Set(refs.map((r) => r.context));
        expect(contexts).toEqual(
          new Set<EnumRefContext>([
            "type",
            "qualifiedType",
            "value",
            "indexLiteral",
            "indexNumber",
            "indexString",
            "export",
            "import",
            "escape",
            "unsupported",
          ]),
        );

        const qual = refs.filter((r) => r.context === "qualifiedType");
        expect(qual).toEqual([{ file: "src/use.ts", context: "qualifiedType", text: "E.A" }]);

        // Direct classifyEnum check with empty refs succeeds on E.
        const sf = ctx.program.getSourceFile(toPosixPath(path.join(cwd, "src/e.ts")))!;
        let enumDecl: TS.EnumDeclaration | undefined;
        sf.forEachChild((node) => {
          if (ctx.ts.isEnumDeclaration(node)) {
            enumDecl = node;
          }
        });
        expect(enumDecl).toBeDefined();
        const direct = classifyEnum(enumDecl!, [], ctx);
        expect(direct.ok).toBe(true);
      },
    );
  });

  it("never embeds absolute paths in finding messages or hints", () => {
    const { result, cwd } = runEnumAnalysis(
      {
        "src/enums.ts": [
          "declare enum Amb { A }",
          "export enum OutScope { A }",
          "enum NumEsc { A = 0 }",
          "Object.keys(NumEsc);",
          "",
        ].join("\n"),
        "src/other.ts": "import { OutScope } from './enums.js'; export type T = OutScope.A;\n",
      },
      { paths: ["src/enums.ts"] },
    );

    expect(result.findings.length).toBeGreaterThan(0);
    for (const f of result.findings) {
      expect(f.message).not.toContain(cwd);
      if (f.hint !== undefined) {
        expect(f.hint).not.toContain(cwd);
      }
    }
  });
});
