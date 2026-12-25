import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { applyEdits } from "../src/edits.js";
import { loadProject, toPosixPath, toRelativePosixPath } from "../src/project.js";
import { analyzeParamProps } from "../src/transforms/params.js";
import type { StageContext, Unit } from "../src/units.js";
import { OverlayHost } from "../src/verify.js";
import {
  DEFAULT_TEST_TSCONFIG,
  expectNoSyntaxErrors,
  makeProject,
  stageHarness,
} from "./helpers.js";

function transformFiles(
  files: Record<string, string>,
  tsconfig?: Record<string, unknown> | null,
) {
  const harness = stageHarness(files, analyzeParamProps, { tsconfig });
  const outputs = harness.applyUnits();
  for (const [relPath, text] of Object.entries(outputs)) {
    expectNoSyntaxErrors(text, relPath);
  }
  return { ...harness, outputs };
}

function assertIdempotent(
  outputs: Record<string, string>,
  tsconfig?: Record<string, unknown> | null,
): void {
  const second = stageHarness(outputs, analyzeParamProps, { tsconfig });
  expect(second.units).toEqual([]);
  expect(second.applyUnits()).toEqual(outputs);
}

function assertNoTsDiagnostics(
  files: Record<string, string>,
  tsconfig?: Record<string, unknown> | null,
): void {
  const proj = makeProject(files, tsconfig);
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
        diags.push(`TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
      }
    }
    expect(diags).toEqual([]);
  } finally {
    proj.cleanup();
  }
}

describe("parameter-properties transform", () => {
  it("matches API_CONTRACT §4.2 golden example exactly", () => {
    const input = [
      "interface Db { query(): void; }",
      "class Base {",
      "  constructor(opt?: number) { void opt; }",
      "  init(): void {}",
      "}",
      "class Repo extends Base {",
      '  constructor(private readonly db: Db, public name = "repo", opt?: number) {',
      "    super(opt);",
      "    this.init();",
      "  }",
      "}",
      "export { Repo };",
      "",
    ].join("\n");

    const expected = [
      "interface Db { query(): void; }",
      "class Base {",
      "  constructor(opt?: number) { void opt; }",
      "  init(): void {}",
      "}",
      "class Repo extends Base {",
      "  private readonly db: Db;",
      "  public name: string;",
      '  constructor(db: Db, name = "repo", opt?: number) {',
      "    super(opt);",
      "    this.db = db;",
      "    this.name = name;",
      "    this.init();",
      "  }",
      "}",
      "export { Repo };",
      "",
    ].join("\n");

    const { units, findings, outputs } = transformFiles({ "src/repo.ts": input });
    expect(findings).toEqual([]);
    expect(units).toHaveLength(1);
    expect(outputs["src/repo.ts"]).toBe(expected);
    assertNoTsDiagnostics(outputs);
    assertIdempotent(outputs);
  });

  it("handles simple non-derived classes with mixed params and empty or non-empty bodies", () => {
    const input = [
      "class EmptyMulti {",
      "  constructor(public a: number, protected b: string) {",
      "  }",
      "}",
      "class NonEmpty {",
      "  constructor(private x: number, plain: boolean, public y: string) {",
      "    void plain;",
      "  }",
      "}",
      "export { EmptyMulti, NonEmpty };",
      "",
    ].join("\n");

    const expected = [
      "class EmptyMulti {",
      "  public a: number;",
      "  protected b: string;",
      "  constructor(a: number, b: string) {",
      "    this.a = a;",
      "    this.b = b;",
      "  }",
      "}",
      "class NonEmpty {",
      "  private x: number;",
      "  public y: string;",
      "  constructor(x: number, plain: boolean, y: string) {",
      "    this.x = x;",
      "    this.y = y;",
      "    void plain;",
      "  }",
      "}",
      "export { EmptyMulti, NonEmpty };",
      "",
    ].join("\n");

    const { findings, outputs } = transformFiles({ "src/simple.ts": input });
    expect(findings).toEqual([]);
    expect(outputs["src/simple.ts"]).toBe(expected);
    assertNoTsDiagnostics(outputs);
    assertIdempotent(outputs);
  });

  it("handles derived classes with code before super, super.method(), trailing comment, and nested class", () => {
    const input = [
      "class Base {",
      "  constructor(id: string) { void id; }",
      "  greet(): string { return 'hi'; }",
      "}",
      "class Child extends Base {",
      "  constructor(private tag: string, raw: string) {",
      "    const normalized = raw.trim();",
      "    super(normalized); // call base",
      "    class Inner extends Base {",
      "      constructor(private v: number) {",
      "        super('inner');",
      "      }",
      "    }",
      "    void new Inner(1);",
      "    super.greet();",
      "  }",
      "}",
      "export { Child };",
      "",
    ].join("\n");

    const expected = [
      "class Base {",
      "  constructor(id: string) { void id; }",
      "  greet(): string { return 'hi'; }",
      "}",
      "class Child extends Base {",
      "  private tag: string;",
      "  constructor(tag: string, raw: string) {",
      "    const normalized = raw.trim();",
      "    super(normalized); // call base",
      "    this.tag = tag;",
      "    class Inner extends Base {",
      "      private v: number;",
      "      constructor(v: number) {",
      "        super('inner');",
      "        this.v = v;",
      "      }",
      "    }",
      "    void new Inner(1);",
      "    super.greet();",
      "  }",
      "}",
      "export { Child };",
      "",
    ].join("\n");

    const { units, findings, outputs } = transformFiles({ "src/derived.ts": input });
    expect(findings).toEqual([]);
    expect(units).toHaveLength(2);
    expect(outputs["src/derived.ts"]).toBe(expected);
    assertNoTsDiagnostics(outputs);
    assertIdempotent(outputs);
  });

  it("handles optional parameter properties under default tsconfig and exactOptionalPropertyTypes", () => {
    const input = [
      "export class Opt {",
      "  constructor(",
      "    public a?: string,",
      "    private cb?: () => void,",
      "    protected already?: number | undefined,",
      "  ) {}",
      "}",
      "",
    ].join("\n");

    const expectedDefault = [
      "export class Opt {",
      "  public a?: string;",
      "  private cb?: () => void;",
      "  protected already?: number | undefined;",
      "  constructor(",
      "    a?: string,",
      "    cb?: () => void,",
      "    already?: number | undefined,",
      "  ) { this.a = a; this.cb = cb; this.already = already; }",
      "}",
      "",
    ].join("\n");

    const resDefault = transformFiles({ "src/opt.ts": input });
    expect(resDefault.findings).toEqual([]);
    expect(resDefault.outputs["src/opt.ts"]).toBe(expectedDefault);
    assertNoTsDiagnostics(resDefault.outputs);
    assertIdempotent(resDefault.outputs);

    const exactTsconfig = {
      compilerOptions: {
        ...(DEFAULT_TEST_TSCONFIG["compilerOptions"] as Record<string, unknown>),
        exactOptionalPropertyTypes: true,
      },
    };
    const expectedExact = [
      "export class Opt {",
      "  public a?: string | undefined;",
      "  private cb?: (() => void) | undefined;",
      "  protected already?: number | undefined;",
      "  constructor(",
      "    a?: string,",
      "    cb?: () => void,",
      "    already?: number | undefined,",
      "  ) { this.a = a; this.cb = cb; this.already = already; }",
      "}",
      "",
    ].join("\n");

    const resExact = transformFiles({ "src/opt.ts": input }, exactTsconfig);
    expect(resExact.findings).toEqual([]);
    expect(resExact.outputs["src/opt.ts"]).toBe(expectedExact);
    assertNoTsDiagnostics(resExact.outputs, exactTsconfig);
    assertIdempotent(resExact.outputs, exactTsconfig);
  });

  it("infers widened types from default values and preserves explicit annotations", () => {
    const input = [
      "type Config = { retries: number };",
      "const defaultCfg: Config = { retries: 3 };",
      "export class Defaults {",
      "  constructor(",
      '    public label = "ok",',
      '    readonly mode = "fast",',
      "    private items = [1, 2],",
      "    private cfg = defaultCfg,",
      "    private explicit: number = 10,",
      "  ) {}",
      "}",
      "",
    ].join("\n");

    const expected = [
      "type Config = { retries: number };",
      "const defaultCfg: Config = { retries: 3 };",
      "export class Defaults {",
      "  public label: string;",
      "  readonly mode: string;",
      "  private items: number[];",
      "  private cfg: Config;",
      "  private explicit: number;",
      "  constructor(",
      '    label = "ok",',
      '    mode = "fast",',
      "    items = [1, 2],",
      "    cfg = defaultCfg,",
      "    explicit: number = 10,",
      "  ) { this.label = label; this.mode = mode; this.items = items; this.cfg = cfg; this.explicit = explicit; }",
      "}",
      "",
    ].join("\n");

    const { findings, outputs } = transformFiles({ "src/defaults.ts": input });
    expect(findings).toEqual([]);
    expect(outputs["src/defaults.ts"]).toBe(expected);
    assertNoTsDiagnostics(outputs);
    assertIdempotent(outputs);
  });

  it("normalizes modifier order (accessibility, override, readonly) and handles private constructor", () => {
    const input = [
      "class Base {",
      "  x: number = 0;",
      '  protected y: string = "";',
      "}",
      "class Sub extends Base {",
      "  private constructor(",
      "    readonly r: number,",
      "    override readonly x: number,",
      "    readonly override protected y: string,",
      "  ) {",
      "    super();",
      "  }",
      "  static make(): Sub { return new Sub(1, 2, 'ok'); }",
      "}",
      "export { Sub };",
      "",
    ].join("\n");

    const expected = [
      "class Base {",
      "  x: number = 0;",
      '  protected y: string = "";',
      "}",
      "class Sub extends Base {",
      "  readonly r: number;",
      "  override readonly x: number;",
      "  protected override readonly y: string;",
      "  private constructor(",
      "    r: number,",
      "    x: number,",
      "    y: string,",
      "  ) {",
      "    super();",
      "    this.r = r;",
      "    this.x = x;",
      "    this.y = y;",
      "  }",
      "  static make(): Sub { return new Sub(1, 2, 'ok'); }",
      "}",
      "export { Sub };",
      "",
    ].join("\n");

    const { findings, outputs } = transformFiles({ "src/mods.ts": input });
    expect(findings).toEqual([]);
    expect(outputs["src/mods.ts"]).toBe(expected);
    assertNoTsDiagnostics(outputs);
    assertIdempotent(outputs);
  });

  it("places fields before constructor JSDoc and copies single/multi-line parameter JSDoc", () => {
    const input = [
      "export class Documented {",
      "  existing = 1; // trailing comment",
      "",
      "  /** Construct a Documented instance. */",
      "  constructor(",
      "    /** Single-line doc */",
      "    private a: string,",
      "    /**",
      "     * Multi-line",
      "     * parameter doc",
      "     */",
      "    public readonly b: number,",
      "  ) {}",
      "}",
      "",
    ].join("\n");

    const expected = [
      "export class Documented {",
      "  existing = 1; // trailing comment",
      "",
      "  /** Single-line doc */",
      "  private a: string;",
      "  /**",
      "   * Multi-line",
      "   * parameter doc",
      "   */",
      "  public readonly b: number;",
      "  /** Construct a Documented instance. */",
      "  constructor(",
      "    /** Single-line doc */",
      "    a: string,",
      "    /**",
      "     * Multi-line",
      "     * parameter doc",
      "     */",
      "    b: number,",
      "  ) { this.a = a; this.b = b; }",
      "}",
      "",
    ].join("\n");

    const { findings, outputs } = transformFiles({ "src/jsdoc.ts": input });
    expect(findings).toEqual([]);
    expect(outputs["src/jsdoc.ts"]).toBe(expected);
    assertNoTsDiagnostics(outputs);
    assertIdempotent(outputs);
  });

  it("handles one-line bodies and single-line class declarations", () => {
    const input = [
      "class Base {}",
      "class EmptyOne { constructor(private x: number) {} }",
      "class WithComment { constructor(private x: number) { /* empty */ } }",
      "class DerivedSemi extends Base {",
      "  constructor(private x: number) { super(); }",
      "}",
      "class DerivedNoSemi extends Base {",
      "  constructor(private x: number) { super() }",
      "}",
      "class WithStmt {",
      "  init(): void {}",
      "  constructor(private x: number) { this.init(); }",
      "}",
      "export { EmptyOne, WithComment, DerivedSemi, DerivedNoSemi, WithStmt };",
      "",
    ].join("\n");

    const expected = [
      "class Base {}",
      "class EmptyOne { private x: number; constructor(x: number) { this.x = x; } }",
      "class WithComment { private x: number; constructor(x: number) { /* empty */ this.x = x; } }",
      "class DerivedSemi extends Base {",
      "  private x: number;",
      "  constructor(x: number) { super(); this.x = x; }",
      "}",
      "class DerivedNoSemi extends Base {",
      "  private x: number;",
      "  constructor(x: number) { super(); this.x = x; }",
      "}",
      "class WithStmt {",
      "  init(): void {}",
      "  private x: number;",
      "  constructor(x: number) { this.x = x; this.init(); }",
      "}",
      "export { EmptyOne, WithComment, DerivedSemi, DerivedNoSemi, WithStmt };",
      "",
    ].join("\n");

    const { findings, outputs } = transformFiles({ "src/oneline.ts": input });
    expect(findings).toEqual([]);
    expect(outputs["src/oneline.ts"]).toBe(expected);
    assertNoTsDiagnostics(outputs);
    assertIdempotent(outputs);
  });

  it("inserts assignments after directive prologue statements", () => {
    const input = [
      "export class DirMulti {",
      "  constructor(private x: number) {",
      '    "use strict";',
      "    void this.x;",
      "  }",
      "}",
      "export class DirOnly {",
      "  constructor(private x: number) {",
      '    "use strict";',
      "  }",
      "}",
      "export class DirOneLine {",
      '  constructor(private x: number) { "use strict"; void this.x; }',
      "}",
      "",
    ].join("\n");

    const expected = [
      "export class DirMulti {",
      "  private x: number;",
      "  constructor(x: number) {",
      '    "use strict";',
      "    this.x = x;",
      "    void this.x;",
      "  }",
      "}",
      "export class DirOnly {",
      "  private x: number;",
      "  constructor(x: number) {",
      '    "use strict";',
      "    this.x = x;",
      "  }",
      "}",
      "export class DirOneLine {",
      "  private x: number;",
      '  constructor(x: number) { "use strict"; this.x = x; void this.x; }',
      "}",
      "",
    ].join("\n");

    const { findings, outputs } = transformFiles({ "src/dir.ts": input });
    expect(findings).toEqual([]);
    expect(outputs["src/dir.ts"]).toBe(expected);
    assertNoTsDiagnostics(outputs);
    assertIdempotent(outputs);
  });

  it("handles named and anonymous class expressions and sets unit metadata", () => {
    const input = [
      "export const Named = class NamedExpr {",
      "  constructor(public id: string) {}",
      "};",
      "export const Anon = class {",
      "  constructor(private count: number) {}",
      "};",
      "",
    ].join("\n");

    const expected = [
      "export const Named = class NamedExpr {",
      "  public id: string;",
      "  constructor(id: string) { this.id = id; }",
      "};",
      "export const Anon = class {",
      "  private count: number;",
      "  constructor(count: number) { this.count = count; }",
      "};",
      "",
    ].join("\n");

    const { units, findings, outputs, cwd } = transformFiles({ "src/expr.ts": input });
    expect(findings).toEqual([]);
    expect(units).toHaveLength(2);
    expect(outputs["src/expr.ts"]).toBe(expected);

    const namedUnit: Unit = units[0]!;
    expect(namedUnit.transform).toBe("parameter-properties");
    expect(namedUnit.symbol).toBe("NamedExpr");
    expect(toRelativePosixPath(cwd, namedUnit.primaryFile)).toBe("src/expr.ts");

    const anonUnit: Unit = units[1]!;
    expect(anonUnit.transform).toBe("parameter-properties");
    expect(anonUnit.symbol).toBeUndefined();

    assertNoTsDiagnostics(outputs);
    assertIdempotent(outputs);
  });

  it("keeps constructor overloads untouched and inserts fields before the first overload", () => {
    const input = [
      "export class Overloaded {",
      "  constructor(x: number);",
      "  constructor(x: number, y: string);",
      "  constructor(public x: number, public y?: string) {}",
      "}",
      "",
    ].join("\n");

    const expected = [
      "export class Overloaded {",
      "  public x: number;",
      "  public y?: string;",
      "  constructor(x: number);",
      "  constructor(x: number, y: string);",
      "  constructor(x: number, y?: string) { this.x = x; this.y = y; }",
      "}",
      "",
    ].join("\n");

    const { findings, outputs } = transformFiles({ "src/overloads.ts": input });
    expect(findings).toEqual([]);
    expect(outputs["src/overloads.ts"]).toBe(expected);
    assertNoTsDiagnostics(outputs);
    assertIdempotent(outputs);
  });

  it("preserves CRLF, UTF-8 BOM, 4-space indentation, and tab indentation", () => {
    const crlfInput =
      "\uFEFFexport class Crlf {\r\n  constructor(private x: number) {\r\n    void x;\r\n  }\r\n}\r\n";
    const crlfExpected =
      "\uFEFFexport class Crlf {\r\n" +
      "  private x: number;\r\n" +
      "  constructor(x: number) {\r\n" +
      "    this.x = x;\r\n" +
      "    void x;\r\n" +
      "  }\r\n" +
      "}\r\n";

    const proj = makeProject({ "src/crlf.ts": crlfInput });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const file = toPosixPath(path.resolve(loaded.cwd, "src/crlf.ts"));
      const host = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      host.setText(file, crlfInput);
      const program = loaded.createProgram(host);
      const ctx: StageContext = {
        ts: loaded.ts,
        program,
        checker: program.getTypeChecker(),
        eligible: loaded.eligible,
        inScope: loaded.inScope,
        text: (f: string) =>
          toPosixPath(f) === file ? crlfInput : (program.getSourceFile(f)?.text ?? ""),
      };

      const result = analyzeParamProps(ctx);
      expect(result.findings).toEqual([]);
      expect(result.units).toHaveLength(1);
      const output = applyEdits(crlfInput, result.units[0]!.edits);
      expectNoSyntaxErrors(output, "src/crlf.ts");
      expect(output).toBe(crlfExpected);
      expect(output.charCodeAt(0)).toBe(0xfeff);
      expect(output.replace(/\r\n/g, "")).not.toContain("\n");
    } finally {
      proj.cleanup();
    }

    const indentInput = [
      "export class Four {",
      "    constructor(private a: number) {",
      "    }",
      "}",
      "export class Tabs {",
      "\tconstructor(private a: number) {",
      "\t}",
      "}",
      "",
    ].join("\n");
    const indentExpected = [
      "export class Four {",
      "    private a: number;",
      "    constructor(a: number) {",
      "        this.a = a;",
      "    }",
      "}",
      "export class Tabs {",
      "\tprivate a: number;",
      "\tconstructor(a: number) {",
      "\t\tthis.a = a;",
      "\t}",
      "}",
      "",
    ].join("\n");

    const res = transformFiles({ "src/indent.ts": indentInput });
    expect(res.findings).toEqual([]);
    expect(res.outputs["src/indent.ts"]).toBe(indentExpected);
    assertNoTsDiagnostics(res.outputs);
    assertIdempotent(res.outputs);
  });

  it("skips decorated parameter properties (PARAM_PROP_DECORATED)", () => {
    const input = [
      "function dec(_target: object, _key: string | symbol | undefined, _idx: number): void {}",
      "export class Dec {",
      "  constructor(@dec private x: number) {}",
      "}",
      "",
    ].join("\n");

    const { units, findings, outputs } = transformFiles({ "src/dec.ts": input });
    expect(units).toEqual([]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      code: "PARAM_PROP_DECORATED",
      severity: "warning",
      transform: "parameter-properties",
      symbol: "Dec",
    });
    expect(outputs["src/dec.ts"]).toBe(input);
  });

  it("skips derived constructors without exactly one top-level super() (PARAM_PROP_SUPER_NOT_TOPLEVEL)", () => {
    const cases: Record<string, string> = {
      "src/if-super.ts": [
        "class Base {}",
        "export class IfSuper extends Base {",
        "  constructor(private x: number, cond: boolean) {",
        "    if (cond) { super(); } else { super(); }",
        "  }",
        "}",
        "",
      ].join("\n"),
      "src/try-super.ts": [
        "class Base {}",
        "export class TrySuper extends Base {",
        "  constructor(private x: number) {",
        "    try { super(); } catch {}",
        "  }",
        "}",
        "",
      ].join("\n"),
      "src/dup-super.ts": [
        "class Base {}",
        "export class DupSuper extends Base {",
        "  constructor(private x: number) {",
        "    super();",
        "    super();",
        "  }",
        "}",
        "",
      ].join("\n"),
      "src/expr-super.ts": [
        "class Base {}",
        "export class ExprSuper extends Base {",
        "  constructor(private x: number) {",
        "    const s = super();",
        "    void s;",
        "  }",
        "}",
        "",
      ].join("\n"),
      "src/missing-super.ts": [
        "class Base {}",
        "export class MissingSuper extends Base {",
        "  constructor(private x: number) {}",
        "}",
        "",
      ].join("\n"),
    };

    for (const [file, input] of Object.entries(cases)) {
      const { units, findings, outputs } = transformFiles({ [file]: input });
      expect(units, file).toEqual([]);
      expect(findings, file).toHaveLength(1);
      expect(findings[0], file).toMatchObject({
        code: "PARAM_PROP_SUPER_NOT_TOPLEVEL",
        severity: "warning",
        transform: "parameter-properties",
      });
      expect(outputs[file], file).toBe(input);
    }
  });

  it("skips init-order hazards reading this (PARAM_PROP_INIT_ORDER) but allows deferred boundaries", () => {
    const skipCases: Record<string, string> = {
      "src/field.ts": [
        "export class FieldRead {",
        "  y = this.x * 2;",
        "  constructor(public x: number) {}",
        "}",
        "",
      ].join("\n"),
      "src/accessor.ts": [
        "export class AccessorRead {",
        "  accessor y = this.x;",
        "  constructor(public x: number) {}",
        "}",
        "",
      ].join("\n"),
      "src/computed.ts": [
        "export class ComputedRead {",
        "  k = 'a';",
        "  [this.k] = 1;",
        "  constructor(public x: number) {}",
        "}",
        "",
      ].join("\n"),
    };

    for (const [file, input] of Object.entries(skipCases)) {
      const { units, findings, outputs } = transformFiles({ [file]: input });
      expect(units, file).toEqual([]);
      expect(findings, file).toHaveLength(1);
      expect(findings[0], file).toMatchObject({
        code: "PARAM_PROP_INIT_ORDER",
        severity: "warning",
        transform: "parameter-properties",
      });
      expect(outputs[file], file).toBe(input);
    }

    const allowedInput = [
      "export class Deferred {",
      "  static s = this.name;",
      "  handler = () => this.x;",
      "  fn = function (this: Deferred) { return this.x; };",
      "  nested = class { v = this; };",
      "  self: this | undefined = undefined;",
      "  method(): number { return this.x; }",
      "  constructor(public x: number) {}",
      "}",
      "",
    ].join("\n");

    const { units, findings, outputs } = transformFiles({ "src/allowed.ts": allowedInput });
    expect(findings).toEqual([]);
    expect(units).toHaveLength(1);
    expect(outputs["src/allowed.ts"]).toContain("public x: number;");
    assertNoTsDiagnostics(outputs);
    assertIdempotent(outputs);
  });

  it("skips conflicting member names (PARAM_PROP_FIELD_CONFLICT) but allows static members", () => {
    const skipCases: Record<string, string> = {
      "src/dup-field.ts": [
        "export class DupField {",
        "  x!: number;",
        "  constructor(public x: number) {}",
        "}",
        "",
      ].join("\n"),
      "src/dup-method.ts": [
        "export class DupMethod {",
        "  x(): void {}",
        "  constructor(public x: number) {}",
        "}",
        "",
      ].join("\n"),
      "src/dup-getter.ts": [
        "export class DupGetter {",
        "  get x(): number { return 1; }",
        "  constructor(public x: number) {}",
        "}",
        "",
      ].join("\n"),
    };

    for (const [file, input] of Object.entries(skipCases)) {
      const { units, findings, outputs } = transformFiles({ [file]: input });
      expect(units, file).toEqual([]);
      expect(findings, file).toHaveLength(1);
      expect(findings[0], file).toMatchObject({
        code: "PARAM_PROP_FIELD_CONFLICT",
        severity: "warning",
        transform: "parameter-properties",
      });
      expect(outputs[file], file).toBe(input);
    }

    const staticInput = [
      "export class StaticOk {",
      "  static x = 1;",
      "  constructor(public x: number) {}",
      "}",
      "",
    ].join("\n");
    const { units, findings, outputs } = transformFiles({ "src/static.ts": staticInput });
    expect(findings).toEqual([]);
    expect(units).toHaveLength(1);
    assertNoTsDiagnostics(outputs);
  });

  it("skips unprintable inferred types (PARAM_PROP_UNPRINTABLE_TYPE)", () => {
    // 1. Unimported cross-file type (would require import("...")).
    const extFiles = {
      "src/ext.ts": [
        "export interface Hidden { secret: number; }",
        "export function makeHidden(): Hidden { return { secret: 1 }; }",
        "",
      ].join("\n"),
      "src/unimported.ts": [
        'import { makeHidden } from "./ext.js";',
        "export class UsesUnimported {",
        "  constructor(private h = makeHidden()) {}",
        "}",
        "",
      ].join("\n"),
    };
    const r1 = transformFiles(extFiles);
    expect(r1.units).toEqual([]);
    expect(r1.findings).toHaveLength(1);
    expect(r1.findings[0]).toMatchObject({
      code: "PARAM_PROP_UNPRINTABLE_TYPE",
      severity: "warning",
      transform: "parameter-properties",
      symbol: "UsesUnimported",
    });
    expect(r1.outputs["src/unimported.ts"]).toBe(extFiles["src/unimported.ts"]);

    // 2. Anonymous class instance.
    const anonCls = [
      "export class AnonProp {",
      "  constructor(private inner = new (class { a = 1 })()) {}",
      "}",
      "",
    ].join("\n");
    const r2 = transformFiles({ "src/anon-cls.ts": anonCls });
    expect(r2.units).toEqual([]);
    expect(r2.findings[0]).toMatchObject({
      code: "PARAM_PROP_UNPRINTABLE_TYPE",
      severity: "warning",
      transform: "parameter-properties",
    });
    expect(r2.outputs["src/anon-cls.ts"]).toBe(anonCls);

    // 3. `any` initializer.
    const anyInit = [
      "export class AnyInit {",
      "  constructor(private a = 1 as any) {}",
      "}",
      "",
    ].join("\n");
    const r3 = transformFiles({ "src/any-init.ts": anyInit });
    expect(r3.units).toEqual([]);
    expect(r3.findings[0]).toMatchObject({
      code: "PARAM_PROP_UNPRINTABLE_TYPE",
      severity: "warning",
      transform: "parameter-properties",
    });
    expect(r3.outputs["src/any-init.ts"]).toBe(anyInit);

    // 4. Untyped parameter with noImplicitAny: false.
    const untyped = [
      "export class Untyped {",
      "  constructor(private u) {}",
      "}",
      "",
    ].join("\n");
    const r4 = transformFiles(
      { "src/untyped.ts": untyped },
      {
        compilerOptions: {
          ...(DEFAULT_TEST_TSCONFIG["compilerOptions"] as Record<string, unknown>),
          strict: false,
          noImplicitAny: false,
        },
      },
    );
    expect(r4.units).toEqual([]);
    expect(r4.findings[0]).toMatchObject({
      code: "PARAM_PROP_UNPRINTABLE_TYPE",
      severity: "warning",
      transform: "parameter-properties",
    });
    expect(r4.outputs["src/untyped.ts"]).toBe(untyped);
  });

  it("is idempotent when a file mixes passing and skipped classes", () => {
    const input = [
      "export class Good {",
      "  constructor(public a: number) {}",
      "}",
      "export class Bad {",
      "  b = this.a;",
      "  constructor(public a: number) {}",
      "}",
      "",
    ].join("\n");

    const { units, findings, outputs } = transformFiles({ "src/mixed.ts": input });
    expect(units).toHaveLength(1);
    expect(units[0]?.symbol).toBe("Good");
    expect(findings.map((f) => f.code)).toEqual(["PARAM_PROP_INIT_ORDER"]);
    expect(outputs["src/mixed.ts"]).toBe(
      [
        "export class Good {",
        "  public a: number;",
        "  constructor(a: number) { this.a = a; }",
        "}",
        "export class Bad {",
        "  b = this.a;",
        "  constructor(public a: number) {}",
        "}",
        "",
      ].join("\n"),
    );

    const second = stageHarness(outputs, analyzeParamProps);
    expect(second.units).toEqual([]);
    expect(second.findings.map((f) => f.code)).toEqual(["PARAM_PROP_INIT_ORDER"]);
    expect(second.applyUnits()).toEqual(outputs);
  });
});
