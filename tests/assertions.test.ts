import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { applyEdits } from "../src/edits.js";
import { loadProject, toPosixPath } from "../src/project.js";
import { analyzeAssertions, needsParens } from "../src/transforms/assertions.js";
import { loadTs } from "../src/ts-loader.js";
import type { StageContext } from "../src/units.js";
import { OverlayHost } from "../src/verify.js";
import { expectNoSyntaxErrors, makeProject, stageHarness } from "./helpers.js";

function transformFiles(
  files: Record<string, string>,
  tsconfig?: Record<string, unknown> | null,
) {
  const harness = stageHarness(files, analyzeAssertions, { tsconfig });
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
  const second = stageHarness(outputs, analyzeAssertions, { tsconfig });
  expect(second.units).toEqual([]);
  expect(second.findings).toEqual([]);
  expect(second.applyUnits()).toEqual(outputs);
}

interface SourceFileWithParseDiagnostics extends ts.SourceFile {
  parseDiagnostics?: readonly ts.DiagnosticWithLocation[];
}

function getParseDiagnostics(sf: ts.SourceFile): readonly ts.DiagnosticWithLocation[] {
  return (sf as SourceFileWithParseDiagnostics).parseDiagnostics ?? [];
}

function assertReparseOracle(before: string, after: string, fileName = "oracle.ts"): void {
  const beforeSf = ts.createSourceFile(fileName, before, ts.ScriptTarget.Latest, true);
  const afterSf = ts.createSourceFile(fileName, after, ts.ScriptTarget.Latest, true);

  expect(getParseDiagnostics(beforeSf), `before syntax errors in: ${before}`).toEqual([]);
  expect(getParseDiagnostics(afterSf), `after syntax errors in: ${after}`).toEqual([]);

  const beforeAssertions: ts.TypeAssertion[] = [];
  const collectBefore = (node: ts.Node): void => {
    if (ts.isTypeAssertionExpression(node)) {
      beforeAssertions.push(node);
    }
    ts.forEachChild(node, collectBefore);
  };
  collectBefore(beforeSf);

  const afterAssertions: ts.TypeAssertion[] = [];
  const afterAsExprs: ts.AsExpression[] = [];
  const collectAfter = (node: ts.Node): void => {
    if (ts.isTypeAssertionExpression(node)) {
      afterAssertions.push(node);
    }
    if (ts.isAsExpression(node)) {
      afterAsExprs.push(node);
    }
    ts.forEachChild(node, collectAfter);
  };
  collectAfter(afterSf);

  expect(afterAssertions, `remaining TypeAssertion in: ${after}`).toEqual([]);
  expect(beforeAssertions.length).toBe(1);
  const orig = beforeAssertions[0];
  expect(orig).toBeDefined();
  if (orig === undefined) return;

  const expectedExpr = orig.expression.getText(beforeSf);
  const expectedType = orig.type.getText(beforeSf);
  const match = afterAsExprs.find(
    (asNode) =>
      asNode.expression.getText(afterSf) === expectedExpr &&
      asNode.type.getText(afterSf) === expectedType,
  );
  expect(
    match,
    `expected AsExpression with expr=${JSON.stringify(expectedExpr)} type=${JSON.stringify(expectedType)} in ${JSON.stringify(after)} (found: ${JSON.stringify(afterAsExprs.map((a) => ({ expr: a.expression.getText(afterSf), type: a.type.getText(afterSf) })))})`,
  ).toBeDefined();
}

describe("angle-bracket assertion transform", () => {
  it("matches API_CONTRACT §4.3 golden examples exactly", () => {
    const input = [
      "const a = <Foo>bar;",
      "const b = (<Foo>bar).baz;",
      "const c = <number>x + 1;",
      "const d = <A><B>x;",
      'const e = <const>["a", "b"];',
      "",
    ].join("\n");

    const expected = [
      "const a = bar as Foo;",
      "const b = (bar as Foo).baz;",
      "const c = (x as number) + 1;",
      "const d = x as B as A;",
      'const e = ["a", "b"] as const;',
      "",
    ].join("\n");

    const { units, findings, outputs } = transformFiles({ "src/example.ts": input });
    expect(findings).toEqual([]);
    expect(units).toHaveLength(5);
    expect(outputs["src/example.ts"]).toBe(expected);

    for (const unit of units) {
      expect(unit.transform).toBe("angle-bracket-assertions");
      expect(unit.edits).toHaveLength(1);
    }
    expect(units.map((u) => u.description)).toEqual([
      "<Foo> -> as Foo",
      "<Foo> -> as Foo",
      "<number> -> as number",
      "<A> -> as A",
      "<const> -> as const",
    ]);
    expect(units[0]?.primaryStart).toBe(input.indexOf("<Foo>bar"));
    expect(units[3]?.primaryStart).toBe(input.indexOf("<A><B>x"));
    expect(units[4]?.primaryStart).toBe(input.indexOf('<const>["a", "b"]'));

    assertIdempotent(outputs);
  });

  it("handles every no-paren parent kind without redundant parens", () => {
    const cases: Array<[string, string, string]> = [
      ["expression statement", "<Foo>bar;", "bar as Foo;"],
      ["expression statement identifier starting with function", "<Foo>functional;", "functional as Foo;"],
      ["expression statement identifier starting with class", "<Foo>className;", "className as Foo;"],
      ["variable initializer", "const a = <Foo>bar;", "const a = bar as Foo;"],
      ["property declaration initializer", "class C { p = <Foo>bar; }", "class C { p = bar as Foo; }"],
      ["property assignment", "const o = { a: <Foo>bar };", "const o = { a: bar as Foo };"],
      ["parameter initializer", "function f(a = <Foo>bar) { return a; }", "function f(a = bar as Foo) { return a; }"],
      ["binding element initializer", "const { a = <Foo>bar } = obj;", "const { a = bar as Foo } = obj;"],
      ["assignment RHS", "x = <Foo>y;", "x = y as Foo;"],
      ["compound assignment RHS", "x += <Foo>y;", "x += y as Foo;"],
      ["call argument", "fn(<Foo>x);", "fn(x as Foo);"],
      ["new argument", "new Cls(<Foo>x);", "new Cls(x as Foo);"],
      ["array element", "const a = [<Foo>x];", "const a = [x as Foo];"],
      ["return expression", "function f() { return <Foo>x; }", "function f() { return x as Foo; }"],
      ["throw expression", "function f() { throw <Foo>e; }", "function f() { throw e as Foo; }"],
      ["parenthesized expression member access", "const v = (<Foo>x).y;", "const v = (x as Foo).y;"],
      ["parenthesized expression non-null", "const v = (<Foo>x)!;", "const v = (x as Foo)!;"],
      ["template span", "const s = `${<Foo>x}`;", "const s = `${x as Foo}`;"],
      ["array spread element", "const a = [...<Foo>x];", "const a = [...x as Foo];"],
      ["call spread element", "fn(...<Foo>x);", "fn(...x as Foo);"],
      ["object spread assignment", "const o = { ...<Foo>x };", "const o = { ...x as Foo };"],
      ["arrow concise body", "const f = () => <Foo>x;", "const f = () => x as Foo;"],
      ["as operand", "const v = <Foo>x as Bar;", "const v = x as Foo as Bar;"],
      ["satisfies operand", "const v = <Foo>x satisfies Bar;", "const v = x as Foo satisfies Bar;"],
      ["non-null inside operand", "const v = <Foo>x!;", "const v = x! as Foo;"],
    ];

    const files: Record<string, string> = {};
    cases.forEach(([, input], i) => {
      files[`src/case-${String(i).padStart(2, "0")}.ts`] = input;
    });
    const { units, findings, outputs, fileMap } = transformFiles(files);
    expect(findings).toEqual([]);
    expect(units).toHaveLength(cases.length);
    cases.forEach(([label, input, expected], i) => {
      const rel = `src/case-${String(i).padStart(2, "0")}.ts`;
      const abs = fileMap.get(rel);
      expect(units.filter((u) => u.primaryFile === abs), label).toHaveLength(1);
      expect(outputs[rel], label).toBe(expected);
      assertReparseOracle(input, expected, rel);
    });
    assertIdempotent(outputs);
  });

  it("wraps return/throw when a comment + newline precedes the operand (ASI safety)", () => {
    const returnInput = "function f() {\n  return <Foo>\n    // comment\n    x;\n}\n";
    const returnExpected = "function f() {\n  return (// comment\n    x as Foo);\n}\n";
    const throwInput = "function f() {\n  throw <Error>\n    /* note */\n    err;\n}\n";
    const throwExpected = "function f() {\n  throw (/* note */\n    err as Error);\n}\n";

    const { units, findings, outputs } = transformFiles({
      "src/asi-return.ts": returnInput,
      "src/asi-throw.ts": throwInput,
    });
    expect(findings).toEqual([]);
    expect(units).toHaveLength(2);
    expect(outputs["src/asi-return.ts"]).toBe(returnExpected);
    expect(outputs["src/asi-throw.ts"]).toBe(throwExpected);
    assertReparseOracle(returnInput, returnExpected, "src/asi-return.ts");
    assertReparseOracle(throwInput, throwExpected, "src/asi-throw.ts");
    assertIdempotent(outputs);
  });

  it("handles every paren-required parent kind", () => {
    const cases: Array<[string, string, string]> = [
      ["binary plus left", "const v = <number>x + 1;", "const v = (x as number) + 1;"],
      ["binary plus right", "const v = 1 + <number>x;", "const v = 1 + (x as number);"],
      ["binary logical and", "const v = <boolean>x && y;", "const v = (x as boolean) && y;"],
      ["binary equality", "const v = <number>x === 1;", "const v = (x as number) === 1;"],
      ["binary exponentiation", "const v = 2 ** <number>x;", "const v = 2 ** (x as number);"],
      ["binary comma", "const v = (<number>x, y);", "const v = ((x as number), y);"],
      ["unary bang", "const v = !<boolean>x;", "const v = !(x as boolean);"],
      ["unary minus", "const v = -<number>x;", "const v = -(x as number);"],
      ["unary plus", "const v = +<number>x;", "const v = +(x as number);"],
      ["unary tilde", "const v = ~<number>x;", "const v = ~(x as number);"],
      ["typeof unary", "const v = typeof <Foo>x;", "const v = typeof (x as Foo);"],
      ["void unary", "const v = void <Foo>x;", "const v = void (x as Foo);"],
      ["await expression", "async function f() { return await <Foo>x; }", "async function f() { return await (x as Foo); }"],
      ["yield expression", "function* g() { yield <Foo>x; }", "function* g() { yield (x as Foo); }"],
      ["element access index", "const v = arr[<number>i];", "const v = arr[(i as number)];"],
      ["member access as operand child", "const v = <Foo>x.bar;", "const v = x.bar as Foo;"],
      ["conditional test", "const v = <boolean>a ? b : c;", "const v = (a as boolean) ? b : c;"],
      ["conditional whenTrue", "const v = a ? <Foo>b : c;", "const v = a ? (b as Foo) : c;"],
      ["conditional whenFalse", "const v = a ? b : <Foo>c;", "const v = a ? b : (c as Foo);"],
      ["export default", "export default <Foo>x;", "export default (x as Foo);"],
      ["computed property name", "const o = { [<string>k]: 1 };", "const o = { [(k as string)]: 1 };"],
    ];

    const files: Record<string, string> = {};
    cases.forEach(([, input], i) => {
      files[`src/paren-${String(i).padStart(2, "0")}.ts`] = input;
    });
    const { units, findings, outputs, fileMap } = transformFiles(files);
    expect(findings).toEqual([]);
    expect(units).toHaveLength(cases.length);
    cases.forEach(([label, input, expected], i) => {
      const rel = `src/paren-${String(i).padStart(2, "0")}.ts`;
      const abs = fileMap.get(rel);
      expect(units.filter((u) => u.primaryFile === abs), label).toHaveLength(1);
      expect(outputs[rel], label).toBe(expected);
      assertReparseOracle(input, expected, rel);
    });
    assertIdempotent(outputs);
  });

  it("wraps object literal, function, async function, and class at statement start or arrow concise body", () => {
    const cases: Array<[string, string, string]> = [
      ["statement object literal", "<Foo>{ a: 1 };", "({ a: 1 } as Foo);"],
      ["statement function expression", "<Foo>function () {};", "(function () {} as Foo);"],
      ["statement async function expression", "<Foo>async function () {};", "(async function () {} as Foo);"],
      ["statement class expression", "<Foo>class {};", "(class {} as Foo);"],
      ["statement object literal with comment", "<Foo>/* c */ { a: 1 };", "(/* c */ { a: 1 } as Foo);"],
      ["arrow body object literal", "const f = () => <Foo>{ a: 1 };", "const f = () => ({ a: 1 } as Foo);"],
      ["arrow body function expression", "const g = () => <Foo>function () {};", "const g = () => (function () {} as Foo);"],
      ["arrow body class expression", "const h = () => <Foo>class {};", "const h = () => (class {} as Foo);"],
      ["statement object literal followed by as", "<Foo>{ a: 1 } as Bar;", "({ a: 1 } as Foo) as Bar;"],
      ["arrow body object literal followed by as", "const i = () => <Foo>{ a: 1 } as Bar;", "const i = () => ({ a: 1 } as Foo) as Bar;"],
      ["arrow body object literal followed by satisfies", "const j = () => <Foo>{ a: 1 } satisfies Bar;", "const j = () => ({ a: 1 } as Foo) satisfies Bar;"],
      ["object literal in variable initializer needs no parens", "const o = <Foo>{ a: 1 };", "const o = { a: 1 } as Foo;"],
    ];

    const files: Record<string, string> = {};
    cases.forEach(([, input], i) => {
      files[`src/hazard-${String(i).padStart(2, "0")}.ts`] = input;
    });
    const { units, findings, outputs, fileMap } = transformFiles(files);
    expect(findings).toEqual([]);
    expect(units).toHaveLength(cases.length);
    cases.forEach(([label, input, expected], i) => {
      const rel = `src/hazard-${String(i).padStart(2, "0")}.ts`;
      const abs = fileMap.get(rel);
      expect(units.filter((u) => u.primaryFile === abs), label).toHaveLength(1);
      expect(outputs[rel], label).toBe(expected);
      assertReparseOracle(input, expected, rel);
    });
    assertIdempotent(outputs);
  });

  it("handles nested assertions (direct and indirect), generic types, and <const>", () => {
    const cases: Array<[string, string, string]> = [
      ["direct double nesting", "const a = <A><B>x;", "const a = x as B as A;"],
      ["direct triple nesting", "const a = <A><B><C>x;", "const a = x as C as B as A;"],
      ["direct nesting in binary", "const a = <A><B>x + 1;", "const a = (x as B as A) + 1;"],
      ["direct nesting at statement start", "<A><B>{ a: 1 };", "({ a: 1 } as B as A);"],
      ["indirect nesting in call", "const a = <Foo>fn(<Bar>y);", "const a = fn(y as Bar) as Foo;"],
      ["indirect nesting in parens binary", "const a = <Foo>(<Bar>x + 1);", "const a = ((x as Bar) + 1) as Foo;"],
      ["indirect nesting in object", "const a = <Foo>({ a: <Bar>x });", "const a = ({ a: x as Bar }) as Foo;"],
      ["generic nested >>", "const a = <Array<number>>x;", "const a = x as Array<number>;"],
      ["generic nested >>>", "const a = <Map<string, Array<number>>>x;", "const a = x as Map<string, Array<number>>;"],
      ["const array", 'const a = <const>["a", "b"];', 'const a = ["a", "b"] as const;'],
      ["const object", "const a = <const>{ x: 1 };", "const a = { x: 1 } as const;"],
      ["const string", 'const a = <const>"hello";', 'const a = "hello" as const;'],
      ["const number", "const a = <const>42;", "const a = 42 as const;"],
    ];

    const files: Record<string, string> = {};
    cases.forEach(([, input], i) => {
      files[`src/nested-${String(i).padStart(2, "0")}.ts`] = input;
    });
    const { units, findings, outputs, fileMap } = transformFiles(files);
    expect(findings).toEqual([]);
    expect(units).toHaveLength(cases.length);
    cases.forEach(([label, , expected], i) => {
      const rel = `src/nested-${String(i).padStart(2, "0")}.ts`;
      const abs = fileMap.get(rel);
      expect(units.filter((u) => u.primaryFile === abs), label).toHaveLength(1);
      expect(outputs[rel], label).toBe(expected);
    });
    assertIdempotent(outputs);
  });

  it("preserves comments, whitespace, CRLF, and UTF-8 BOM", () => {
    const commentCases: Array<[string, string, string]> = [
      [
        "leading and trailing comments",
        "/* before */ const a = <Foo>bar; /* after */",
        "/* before */ const a = bar as Foo; /* after */",
      ],
      [
        "comment between > and operand",
        "const a = <Foo> /* keep */ bar;",
        "const a = /* keep */ bar as Foo;",
      ],
      [
        "multiline comment between > and operand",
        "const a = <Foo>\n  // comment\n  bar;",
        "const a = // comment\n  bar as Foo;",
      ],
      [
        "nested assertions with comments",
        "const a = <A> /* c1 */ <B> /* c2 */ x;",
        "const a = /* c1 */ /* c2 */ x as B as A;",
      ],
    ];

    const commentFiles: Record<string, string> = {};
    commentCases.forEach(([, input], i) => {
      commentFiles[`src/comment-${String(i).padStart(2, "0")}.ts`] = input;
    });
    const { units: commentUnits, findings: commentFindings, outputs: commentOutputs, fileMap } =
      transformFiles(commentFiles);
    expect(commentFindings).toEqual([]);
    expect(commentUnits).toHaveLength(commentCases.length);
    commentCases.forEach(([label, , expected], i) => {
      const rel = `src/comment-${String(i).padStart(2, "0")}.ts`;
      const abs = fileMap.get(rel);
      expect(commentUnits.filter((u) => u.primaryFile === abs), label).toHaveLength(1);
      expect(commentOutputs[rel], label).toBe(expected);
    });
    assertIdempotent(commentOutputs);

    const bomCrlfInput = "\uFEFFconst a = <Foo>bar;\r\nconst b = <number>x + 1;\r\n";
    const bomCrlfExpected = "\uFEFFconst a = bar as Foo;\r\nconst b = (x as number) + 1;\r\n";
    const proj = makeProject({ "src/win.ts": bomCrlfInput });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      const file = toPosixPath(path.resolve(loaded.cwd, "src/win.ts"));
      const host = new OverlayHost(loaded.ts, loaded.options, loaded.cwd);
      host.setText(file, bomCrlfInput);
      const program = loaded.createProgram(host);
      const ctx: StageContext = {
        ts: loaded.ts,
        program,
        checker: program.getTypeChecker(),
        eligible: loaded.eligible,
        inScope: loaded.inScope,
        text: (f: string) =>
          toPosixPath(f) === file ? bomCrlfInput : (program.getSourceFile(f)?.text ?? ""),
      };

      const result = analyzeAssertions(ctx);
      expect(result.findings).toEqual([]);
      expect(result.units).toHaveLength(2);
      const output = applyEdits(
        bomCrlfInput,
        result.units.flatMap((u) => u.edits),
      );
      expectNoSyntaxErrors(output, "src/win.ts");
      expect(output).toBe(bomCrlfExpected);
      expect(output.charCodeAt(0)).toBe(0xfeff);
      expect(output.replace(/\r\n/g, "")).not.toContain("\n");

      // Re-run via OverlayHost to verify idempotence without sf.text stripping BOM.
      host.setText(file, output);
      const secondProgram = loaded.createProgram(host, program);
      const secondResult = analyzeAssertions({
        ts: loaded.ts,
        program: secondProgram,
        checker: secondProgram.getTypeChecker(),
        eligible: loaded.eligible,
        inScope: loaded.inScope,
        text: (f: string) =>
          toPosixPath(f) === file ? output : (secondProgram.getSourceFile(f)?.text ?? ""),
      });
      expect(secondResult.units).toEqual([]);
      expect(secondResult.findings).toEqual([]);
    } finally {
      proj.cleanup();
    }
  });

  it("ignores .tsx files silently and transforms .mts and .cts files", () => {
    const tsxInput = [
      "export function App() {",
      "  return <Foo>bar</Foo>;",
      "}",
      "export const other = <Comp />;",
      "",
    ].join("\n");
    const mtsInput = "export const a = <Foo>bar;\n";
    const ctsInput = "export const b = <number>x + 1;\n";

    const { units, findings, outputs } = transformFiles(
      {
        "src/app.tsx": tsxInput,
        "src/mod.mts": mtsInput,
        "src/cjs.cts": ctsInput,
      },
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          jsx: "preserve",
        },
      },
    );

    expect(findings).toEqual([]);
    expect(units).toHaveLength(2);
    expect(outputs["src/app.tsx"]).toBe(tsxInput);
    expect(outputs["src/mod.mts"]).toBe("export const a = bar as Foo;\n");
    expect(outputs["src/cjs.cts"]).toBe("export const b = (x as number) + 1;\n");

    assertIdempotent(outputs, {
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        jsx: "preserve",
      },
    });
  });

  it("exposes needsParens directly with undefined parent handling", () => {
    const sf = ts.createSourceFile("direct.ts", "const a = <Foo>bar;", ts.ScriptTarget.Latest, true);
    let assertion: ts.TypeAssertion | undefined;
    const visit = (node: ts.Node): void => {
      if (ts.isTypeAssertionExpression(node)) assertion = node;
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(assertion).toBeDefined();
    if (assertion === undefined) return;
    const tsApi = loadTs();
    expect(needsParens(assertion, undefined, "bar as Foo", tsApi)).toBe(false);
    expect(needsParens(assertion, assertion.parent, "bar as Foo", tsApi)).toBe(false);
  });

  it("passes the re-parse oracle across a comprehensive parent-kind matrix", () => {
    const matrix: Array<[string, string]> = [
      ["ExpressionStatement", "<Foo>expr;"],
      ["ExpressionStatement (obj)", "<Foo>{ a: 1 };"],
      ["ExpressionStatement (fn)", "<Foo>function () {};"],
      ["ExpressionStatement (async fn)", "<Foo>async function () {};"],
      ["ExpressionStatement (class)", "<Foo>class {};"],
      ["VariableDeclaration", "const v = <Foo>expr;"],
      ["PropertyDeclaration", "class C { v = <Foo>expr; }"],
      ["PropertyAssignment", "const o = { v: <Foo>expr };"],
      ["Parameter", "function f(v = <Foo>expr) { return v; }"],
      ["BindingElement", "const { v = <Foo>expr } = src;"],
      ["Assignment RHS", "v = <Foo>expr;"],
      ["CallExpression arg", "fn(<Foo>expr);"],
      ["NewExpression arg", "new C(<Foo>expr);"],
      ["ArrayLiteralExpression", "const a = [<Foo>expr];"],
      ["ReturnStatement", "function f() { return <Foo>expr; }"],
      ["ThrowStatement", "function f() { throw <Foo>expr; }"],
      ["ParenthesizedExpression", "const v = (<Foo>expr).prop;"],
      ["TemplateSpan", "const s = `${<Foo>expr}`;"],
      ["SpreadElement", "const a = [...<Foo>expr];"],
      ["SpreadAssignment", "const o = { ...<Foo>expr };"],
      ["ArrowFunction body", "const f = () => <Foo>expr;"],
      ["ArrowFunction body (obj)", "const f = () => <Foo>{ a: 1 };"],
      ["AsExpression operand", "const v = <Foo>expr as Bar;"],
      ["SatisfiesExpression operand", "const v = <Foo>expr satisfies Bar;"],
      ["NonNullExpression inside", "const v = <Foo>expr!;"],
      ["BinaryExpression +", "const v = <Foo>expr + 1;"],
      ["BinaryExpression &&", "const v = <Foo>expr && ok;"],
      ["PrefixUnaryExpression !", "const v = !<Foo>expr;"],
      ["TypeOfExpression", "const v = typeof <Foo>expr;"],
      ["VoidExpression", "const v = void <Foo>expr;"],
      ["AwaitExpression", "async function f() { return await <Foo>expr; }"],
      ["YieldExpression", "function* g() { yield <Foo>expr; }"],
      ["ConditionalExpression test", "const v = <Foo>expr ? a : b;"],
      ["ConditionalExpression whenTrue", "const v = c ? <Foo>expr : b;"],
      ["ConditionalExpression whenFalse", "const v = c ? a : <Foo>expr;"],
      ["ElementAccessExpression index", "const v = arr[<Foo>expr];"],
      ["ComputedPropertyName", "const o = { [<Foo>expr]: 1 };"],
      ["ExportAssignment", "export default <Foo>expr;"],
      ["Const assertion", 'const v = <const>["a", "b"];'],
      ["With comment", "const v = <Foo> /* c */ expr;"],
    ];

    const files: Record<string, string> = {};
    matrix.forEach(([, input], i) => {
      files[`src/oracle-${String(i).padStart(2, "0")}.ts`] = input;
    });
    const { units, findings, outputs, fileMap } = transformFiles(files);
    expect(findings).toEqual([]);
    expect(units).toHaveLength(matrix.length);
    matrix.forEach(([label, input], i) => {
      const rel = `src/oracle-${String(i).padStart(2, "0")}.ts`;
      const abs = fileMap.get(rel);
      const output = outputs[rel] ?? "";
      expect(units.filter((u) => u.primaryFile === abs), label).toHaveLength(1);
      expect(output, label).not.toBe(input);
      assertReparseOracle(input, output, rel);
    });
    assertIdempotent(outputs);
  });
});
