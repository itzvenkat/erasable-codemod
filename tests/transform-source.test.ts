import { describe, expect, it } from "vitest";
import { CodemodError } from "../src/errors.js";
import { transformSource } from "../src/transform-source.js";
import type { TransformName } from "../src/types.js";

function expectUsageError(fn: () => unknown): void {
  try {
    fn();
    throw new Error("Expected CodemodError(USAGE)");
  } catch (err) {
    expect(err).toBeInstanceOf(CodemodError);
    const ce = err as CodemodError;
    expect(ce.code).toBe("USAGE");
    expect(ce.exitCode).toBe(2);
  }
}

describe("transformSource", () => {
  it("transforms enums end-to-end with default input.ts fileName", () => {
    const text = [
      'enum Color { Red = "RED", Green = "GREEN" }',
      "enum Level { Low, Mid = 5, High }",
      "const pick: Color.Red = Color.Red;",
      "const lv: Level = Level.High;",
      "void pick; void lv;",
      "",
    ].join("\n");

    const result = transformSource({ text });
    expect(result.changed).toBe(true);
    expect(result.output).toBe(
      [
        'const Color = { Red: "RED", Green: "GREEN" } as const;',
        "type Color = (typeof Color)[keyof typeof Color];",
        "const Level = { Low: 0, Mid: 5, High: 6 } as const;",
        "type Level = (typeof Level)[keyof typeof Level];",
        "const pick: typeof Color.Red = Color.Red;",
        "const lv: Level = Level.High;",
        "void pick; void lv;",
        "",
      ].join("\n"),
    );
    expect(result.changes.map((c) => c.unitId)).toEqual([
      "input.ts#enums@1:1",
      "input.ts#enums@2:1",
    ]);
    expect(result.skipped).toEqual([]);
    expect(result.manual).toEqual([]);
  });

  it("transforms parameter-properties end-to-end including derived classes", () => {
    const text = [
      "class Base {",
      "  constructor(public opt?: number) {}",
      "}",
      "class Repo extends Base {",
      '  constructor(private readonly db: string, public name = "repo", opt?: number) {',
      "    super(opt);",
      "  }",
      "}",
      "void Repo;",
      "",
    ].join("\n");

    const result = transformSource({ text });
    expect(result.changed).toBe(true);
    expect(result.output).toBe(
      [
        "class Base {",
        "  public opt?: number;",
        "  constructor(opt?: number) { this.opt = opt; }",
        "}",
        "class Repo extends Base {",
        "  private readonly db: string;",
        "  public name: string;",
        '  constructor(db: string, name = "repo", opt?: number) {',
        "    super(opt);",
        "    this.db = db;",
        "    this.name = name;",
        "  }",
        "}",
        "void Repo;",
        "",
      ].join("\n"),
    );
    expect(result.changes.map((c) => c.transform)).toEqual([
      "parameter-properties",
      "parameter-properties",
    ]);
    expect(result.changes[0]?.line).toBe(2);
    expect(result.changes[1]?.line).toBe(5);
    expect(result.skipped).toEqual([]);
    expect(result.manual).toEqual([]);
  });

  it("transforms angle-bracket-assertions end-to-end", () => {
    const text = [
      "const raw: unknown = 1;",
      "const a = <number>raw;",
      "const b = <number>raw + 1;",
      'const c = <const>["a", "b"];',
      "void a; void b; void c;",
      "",
    ].join("\n");

    const result = transformSource({ text });
    expect(result.changed).toBe(true);
    expect(result.output).toBe(
      [
        "const raw: unknown = 1;",
        "const a = raw as number;",
        "const b = (raw as number) + 1;",
        'const c = ["a", "b"] as const;',
        "void a; void b; void c;",
        "",
      ].join("\n"),
    );
    expect(result.changes.map((c) => c.unitId)).toEqual([
      "input.ts#angle-bracket-assertions@2:11",
      "input.ts#angle-bracket-assertions@3:11",
      "input.ts#angle-bracket-assertions@4:11",
    ]);
    expect(result.skipped).toEqual([]);
    expect(result.manual).toEqual([]);
  });

  it("applies all three stages together with original line/column coordinates", () => {
    const text = [
      'enum Mode { Fast = "fast" }',
      "class Runner {",
      "  constructor(private readonly mode: Mode) {}",
      "}",
      "const x = <Mode>(Mode.Fast as unknown);",
      "void Runner; void x;",
      "",
    ].join("\n");

    const result = transformSource({ text });
    expect(result.changed).toBe(true);
    expect(result.changes.map((c) => [c.transform, c.line, c.column])).toEqual([
      ["enums", 1, 1],
      ["parameter-properties", 3, 3],
      ["angle-bracket-assertions", 5, 11],
    ]);
    expect(result.output).toContain('const Mode = { Fast: "fast" } as const;');
    expect(result.output).toContain("private readonly mode: Mode;");
    expect(result.output).toContain("const x = (Mode.Fast as unknown) as Mode;");
    expect(result.skipped).toEqual([]);
    expect(result.manual).toEqual([]);
  });

  it("returns input.text unchanged when nothing applies or file is a declaration file", () => {
    const clean = "export const sum = (a: number, b: number): number => a + b;\n";
    const cleanRes = transformSource({ text: clean });
    expect(cleanRes.changed).toBe(false);
    expect(cleanRes.output).toBe(clean);
    expect(cleanRes.changes).toEqual([]);
    expect(cleanRes.skipped).toEqual([]);
    expect(cleanRes.manual).toEqual([]);

    const dts = 'export enum Ignored { A = "a" }\n';
    const dtsRes = transformSource({ fileName: "types.d.ts", text: dts });
    expect(dtsRes.changed).toBe(false);
    expect(dtsRes.output).toBe(dts);
    expect(dtsRes.changes).toEqual([]);
    expect(dtsRes.skipped).toEqual([]);
    expect(dtsRes.manual).toEqual([]);
  });

  it("handles .tsx without touching JSX while still transforming enums and param props", () => {
    const text = [
      'enum Kind { Primary = "primary" }',
      "class Widget {",
      "  constructor(public kind: Kind) {}",
      "}",
      "const el = <div />;",
      "const x = <Box>hi</Box>;",
      "void Widget; void el; void x;",
      "",
    ].join("\n");

    const result = transformSource({ fileName: "comp.tsx", text });
    expect(result.changed).toBe(true);
    expect(result.output).toContain('const Kind = { Primary: "primary" } as const;');
    expect(result.output).toContain("public kind: Kind;");
    expect(result.output).toContain("const el = <div />;");
    expect(result.output).toContain("const x = <Box>hi</Box>;");
    expect(result.changes.map((c) => c.transform)).toEqual([
      "enums",
      "parameter-properties",
    ]);
    expect(result.changes.every((c) => c.unitId.startsWith("comp.tsx#"))).toBe(true);
    expect(result.manual).toEqual([]);
  });

  it("parses and transforms .mts and .cts virtual files", () => {
    for (const fileName of ["mod.mts", "mod.cts"]) {
      const text = 'enum Flag { On = "on" }\nconst v = <string>(Flag.On as unknown);\nvoid v;\n';
      const result = transformSource({ fileName, text });
      expect(result.changed).toBe(true);
      expect(result.output).toContain('const Flag = { On: "on" } as const;');
      expect(result.output).toContain("const v = (Flag.On as unknown) as string;");
      expect(result.changes.every((c) => c.unitId.startsWith(`${fileName}#`))).toBe(true);
    }
  });

  it("does not roll back when unresolved imports exist before and after", () => {
    const text = [
      'import { missing } from "./nonexistent.js";',
      'import other from "uninstalled-pkg";',
      'enum State { Ready = "ready" }',
      "class Service {",
      "  constructor(private readonly state: State) {}",
      "}",
      "const cast = <State>(missing as unknown);",
      "void other; void Service; void cast;",
      "",
    ].join("\n");

    const result = transformSource({ text, fileName: "svc.ts" }, { verify: true });
    expect(result.changed).toBe(true);
    expect(result.changes.map((c) => c.transform)).toEqual([
      "enums",
      "parameter-properties",
      "angle-bracket-assertions",
    ]);
    expect(result.skipped).toEqual([]);
    expect(result.manual).toEqual([]);
  });

  it("rolls back assignability-breaking numeric enum with VERIFY_FAILED and skips EXTERNAL_REFERENCES_UNCHECKED", () => {
    const text = [
      "export enum Level { Low = 0, High = 1 }",
      "export function accept(n: number): Level { return n; }",
      "",
    ].join("\n");

    const verified = transformSource({ text, fileName: "level.ts" }, { verify: true });
    expect(verified.changed).toBe(false);
    expect(verified.output).toBe(text);
    expect(verified.changes).toEqual([]);
    expect(verified.skipped.some((f) => f.code === "VERIFY_FAILED")).toBe(true);
    expect(
      verified.skipped.some((f) => f.code === "EXTERNAL_REFERENCES_UNCHECKED"),
    ).toBe(false);
    const vf = verified.skipped.find((f) => f.code === "VERIFY_FAILED");
    expect(vf?.severity).toBe("warning");
    expect(vf?.transform).toBe("enums");
    expect(vf?.symbol).toBe("Level");
    expect(vf?.line).toBe(1);
    expect(vf?.column).toBe(1);

    const unverified = transformSource({ text, fileName: "level.ts" }, { verify: false });
    expect(unverified.changed).toBe(true);
    expect(unverified.output).toContain("export const Level = { Low: 0, High: 1 } as const;");
    expect(
      unverified.skipped.some((f) => f.code === "EXTERNAL_REFERENCES_UNCHECKED"),
    ).toBe(true);
  });

  it("emits EXTERNAL_REFERENCES_UNCHECKED only for transformed exported enums", () => {
    const cases: Array<{ label: string; text: string; symbol: string }> = [
      {
        label: "export enum",
        text: 'export enum Color { Red = "RED" }\n',
        symbol: "Color",
      },
      {
        label: "export const enum",
        text: 'export const enum Flag { A = "A" }\n',
        symbol: "Flag",
      },
      {
        label: "re-exported local enum",
        text: 'enum Local { A = "A" }\nexport { Local };\n',
        symbol: "Local",
      },
    ];

    for (const tc of cases) {
      const res = transformSource({ text: tc.text });
      expect(res.changed, tc.label).toBe(true);
      const warn = res.skipped.find((f) => f.code === "EXTERNAL_REFERENCES_UNCHECKED");
      expect(warn, tc.label).toBeDefined();
      expect(warn?.severity).toBe("warning");
      expect(warn?.transform).toBe("enums");
      expect(warn?.symbol).toBe(tc.symbol);
      expect(warn?.line).toBe(1);
      expect(warn?.column).toBe(1);
    }

    // Non-exported enum: no warning.
    const internal = transformSource({ text: 'enum Internal { A = "A" }\n' });
    expect(internal.changed).toBe(true);
    expect(internal.skipped).toEqual([]);

    // Skipped exported enum (reverse mapping): no EXTERNAL_REFERENCES_UNCHECKED.
    const skippedEnum = transformSource({
      text: "export enum E { A }\nexport const s = E[0];\n",
    });
    expect(skippedEnum.changed).toBe(false);
    expect(skippedEnum.output).toBe("export enum E { A }\nexport const s = E[0];\n");
    expect(skippedEnum.skipped.some((f) => f.code === "ENUM_REVERSE_MAPPING")).toBe(true);
    expect(
      skippedEnum.skipped.some((f) => f.code === "EXTERNAL_REFERENCES_UNCHECKED"),
    ).toBe(false);

    // Ambient exported enum: ENUM_AMBIENT info only, no EXTERNAL_REFERENCES_UNCHECKED.
    const ambient = transformSource({ text: "export declare enum Amb { A }\n" });
    expect(ambient.changed).toBe(false);
    expect(ambient.skipped.map((f) => [f.code, f.severity])).toEqual([
      ["ENUM_AMBIENT", "info"],
    ]);
  });

  it("reports FILE_SYNTAX_ERROR and returns input.text unchanged on syntax errors", () => {
    const text = "export const broken = ;\n";
    const result = transformSource({ text });
    expect(result.changed).toBe(false);
    expect(result.output).toBe(text);
    expect(result.changes).toEqual([]);
    expect(result.manual).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.code).toBe("FILE_SYNTAX_ERROR");
    expect(result.skipped[0]?.severity).toBe("error");
  });

  it("reports manual findings while still applying safe transforms", () => {
    const text = [
      "namespace Runtime { export const value = 1; }",
      "const n = <number>(1 as unknown);",
      "void Runtime; void n;",
      "",
    ].join("\n");

    const result = transformSource({ text });
    expect(result.changed).toBe(true);
    expect(result.output).toContain("const n = (1 as unknown) as number;");
    expect(result.output).toContain("namespace Runtime { export const value = 1; }");
    expect(result.manual.map((f) => f.code)).toEqual(["NAMESPACE_RUNTIME"]);
  });

  it("honors transforms subset, canonical order, and empty list", () => {
    const text = [
      'enum Mode { A = "a" }',
      "const x = <Mode>(Mode.A as unknown);",
      "namespace N { export const k = 1; }",
      "void N; void x;",
      "",
    ].join("\n");

    const onlyAssertions = transformSource(
      { text },
      { transforms: ["angle-bracket-assertions"] },
    );
    expect(onlyAssertions.changes.map((c) => c.transform)).toEqual([
      "angle-bracket-assertions",
    ]);
    expect(onlyAssertions.output).toContain('enum Mode { A = "a" }');
    expect(onlyAssertions.output).toContain("const x = (Mode.A as unknown) as Mode;");

    const reversed = transformSource(
      { text },
      { transforms: ["angle-bracket-assertions", "enums"] },
    );
    expect(reversed.changes.map((c) => c.transform)).toEqual([
      "enums",
      "angle-bracket-assertions",
    ]);

    const empty = transformSource({ text }, { transforms: [] });
    expect(empty.changed).toBe(false);
    expect(empty.output).toBe(text);
    expect(empty.changes).toEqual([]);
    expect(empty.manual.map((f) => f.code)).toEqual([
      "OTHER_NON_ERASABLE",
      "NAMESPACE_RUNTIME",
    ]);
  });

  it("preserves UTF-8 BOM and CRLF line endings", () => {
    const text = '\uFEFFenum Color { Red = "RED" }\r\nconst c: Color.Red = Color.Red;\r\nvoid c;\r\n';
    const result = transformSource({ text });
    expect(result.changed).toBe(true);
    expect(result.output).toBe(
      '\uFEFFconst Color = { Red: "RED" } as const;\r\ntype Color = (typeof Color)[keyof typeof Color];\r\nconst c: typeof Color.Red = Color.Red;\r\nvoid c;\r\n',
    );
  });

  it("validates input and options, throwing CodemodError(USAGE)", () => {
    expectUsageError(() => transformSource(null as unknown as { text: string }));
    expectUsageError(() => transformSource([] as unknown as { text: string }));
    expectUsageError(() => transformSource({ text: 123 as unknown as string }));
    expectUsageError(() => transformSource({ text: "", fileName: "" }));
    expectUsageError(() => transformSource({ text: "", fileName: "   " }));
    expectUsageError(() =>
      transformSource({ text: "" }, null as unknown as { verify: boolean }),
    );
    expectUsageError(() =>
      transformSource({ text: "" }, { verify: "yes" as unknown as boolean }),
    );
    expectUsageError(() =>
      transformSource({ text: "" }, { transforms: "enums" as unknown as TransformName[] }),
    );
    expectUsageError(() =>
      transformSource({ text: "" }, { transforms: ["bogus" as TransformName] }),
    );
  });
});
