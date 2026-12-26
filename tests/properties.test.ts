import { describe, expect, it } from "vitest";
import { transformSource } from "../src/index.js";
import type { FindingCode } from "../src/types.js";
import { expectNoSyntaxErrors } from "./helpers.js";

/** Seeded mulberry32 PRNG (deterministic, zero external dependencies). */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  const index = Math.floor(rng() * items.length);
  const item = items[index];
  if (item === undefined) {
    throw new Error("pick() called on empty array");
  }
  return item;
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function chance(rng: () => number, probability: number): boolean {
  return rng() < probability;
}

function generateSafeEnum(rng: () => number, id: number): { code: string; usage: string } {
  const name = `GenEnum${id}`;
  const isExported = chance(rng, 0.5);
  const isConstEnum = chance(rng, 0.25);
  const prefix = `${isExported ? "export " : ""}${isConstEnum ? "const " : ""}`;
  const comment = chance(rng, 0.4) ? `/** Generated enum ${name}. */\n` : "";
  const kind = pick(rng, ["string", "numeric", "empty"] as const);

  if (kind === "empty") {
    return {
      code: `${comment}${prefix}enum ${name} {}`,
      usage: `type Ref${name} = ${name};`,
    };
  }

  if (kind === "string") {
    const count = randInt(rng, 1, 4);
    const members: string[] = [];
    for (let i = 0; i < count; i++) {
      const mName = `Key${i}`;
      const val = `"${name}_${i}"`;
      const mComment = chance(rng, 0.3) ? ` /* m${i} */` : "";
      members.push(`  ${mName} = ${val},${mComment}`);
    }
    const useTypeRef = chance(rng, 0.6);
    const usage = useTypeRef
      ? `const val${id}: ${name}.Key0 = ${name}.Key0; void val${id};`
      : `const val${id}: ${name} = ${name}.Key0; void val${id};`;
    return {
      code: `${comment}${prefix}enum ${name} {\n${members.join("\n")}\n}`,
      usage,
    };
  }

  const start = pick(rng, [-2, 0, 1, 5] as const);
  const count = randInt(rng, 2, 4);
  const members: string[] = [];
  for (let i = 0; i < count; i++) {
    const mName = `Num${i}`;
    if (i === 0) {
      members.push(`  ${mName} = ${start},`);
    } else if (i === 1 && chance(rng, 0.5)) {
      members.push(`  ${mName} = 1 << ${randInt(rng, 1, 3)},`);
    } else if (i === count - 1 && chance(rng, 0.5)) {
      members.push(`  ${mName} = Num0 + Num1,`);
    } else {
      members.push(`  ${mName},`);
    }
  }
  const usage = chance(rng, 0.5)
    ? `const val${id}: ${name}.Num0 = ${name}.Num0; void val${id};`
    : `const val${id}: ${name} = ${name}.Num1; void val${id};`;
  return {
    code: `${comment}${prefix}enum ${name} {\n${members.join("\n")}\n}`,
    usage,
  };
}

function generateSafeClass(rng: () => number, id: number): string {
  const name = `GenClass${id}`;
  const isDerived = chance(rng, 0.4);
  const paramCount = randInt(rng, 1, 3);
  const params: string[] = [];
  const superArgs: string[] = [];

  for (let i = 0; i < paramCount; i++) {
    const access = pick(rng, ["public", "private", "protected"] as const);
    const readonlyMod = chance(rng, 0.5) ? " readonly" : "";
    const pName = `p${i}`;
    const style = pick(rng, ["typed", "optional", "default"] as const);
    if (style === "typed") {
      const pType = pick(rng, ["number", "string", "boolean"] as const);
      params.push(`${access}${readonlyMod} ${pName}: ${pType}`);
    } else if (style === "optional") {
      const pType = pick(rng, ["number", "string", "boolean"] as const);
      params.push(`${access}${readonlyMod} ${pName}?: ${pType}`);
    } else {
      const def = pick(rng, ["0", `"x"`, "true"] as const);
      params.push(`${access}${readonlyMod} ${pName} = ${def}`);
    }
    if (i === 0 && isDerived) {
      superArgs.push(pName);
    }
  }

  const baseParam = isDerived ? "baseVal: string" : "";
  const allParams = isDerived ? [baseParam, ...params] : params;
  const emptyBody = !isDerived && chance(rng, 0.35);

  if (isDerived) {
    const baseName = `GenBase${id}`;
    return [
      `class ${baseName} {`,
      `  constructor(public baseProp: string) {}`,
      `}`,
      `class ${name} extends ${baseName} {`,
      `  constructor(${allParams.join(", ")}) {`,
      `    super(baseVal);`,
      `  }`,
      `}`,
      `void ${name}; void ${superArgs.length};`,
    ].join("\n");
  }

  if (emptyBody) {
    return `class ${name} {\n  constructor(${allParams.join(", ")}) {}\n}\nvoid ${name};`;
  }

  return [
    `class ${name} {`,
    `  constructor(${allParams.join(", ")}) {`,
    `    void this.p0;`,
    `  }`,
    `}`,
    `void ${name};`,
  ].join("\n");
}

function generateSafeAssertion(rng: () => number, id: number): string {
  const numVar = `rawN${id}`;
  const strVar = `rawS${id}`;
  const outVar = `out${id}`;
  const form = pick(rng, [
    "init",
    "binary",
    "unary",
    "member",
    "nested",
    "const-array",
    "arrow-obj",
  ] as const);

  switch (form) {
    case "init":
      return `const ${numVar}: unknown = ${id};\nconst ${outVar} = <number>${numVar};\nvoid ${outVar};`;
    case "binary":
      return `const ${numVar}: unknown = ${id};\nconst ${outVar} = <number>${numVar} + 1;\nvoid ${outVar};`;
    case "unary":
      return `const ${numVar}: unknown = true;\nconst ${outVar} = !<boolean>${numVar};\nvoid ${outVar};`;
    case "member":
      return `const ${strVar}: unknown = "abc";\nconst ${outVar} = (<string>${strVar}).length;\nvoid ${outVar};`;
    case "nested":
      return `const ${numVar}: unknown = ${id};\nconst ${outVar} = <number><unknown>${numVar};\nvoid ${outVar};`;
    case "const-array":
      return `const ${outVar} = <const>["a", "b", ${id}];\nvoid ${outVar};`;
    case "arrow-obj":
      return `const ${outVar} = () => <{ id: number }>{ id: ${id} };\nvoid ${outVar};`;
  }
}

function generateSafeProgram(rng: () => number, index: number): string {
  const sections: string[] = [];
  const enumCount = randInt(rng, 1, 2);
  for (let i = 0; i < enumCount; i++) {
    const generated = generateSafeEnum(rng, index * 10 + i);
    sections.push(generated.code, generated.usage);
  }
  const classCount = randInt(rng, 1, 2);
  for (let i = 0; i < classCount; i++) {
    sections.push(generateSafeClass(rng, index * 10 + i));
  }
  const assertionCount = randInt(rng, 1, 3);
  for (let i = 0; i < assertionCount; i++) {
    sections.push(generateSafeAssertion(rng, index * 10 + i));
  }
  const eol = chance(rng, 0.25) ? "\r\n" : "\n";
  return `${sections.join("\n\n")}\n`.replaceAll("\n", eol);
}

interface SkipCase {
  readonly name: string;
  readonly expectedCode: FindingCode;
  readonly skippedSnippet: string;
  readonly fullText: string;
  readonly expectSyntaxValid: boolean;
}

const SKIP_CASES: readonly SkipCase[] = [
  {
    name: "ENUM_REVERSE_MAPPING",
    expectedCode: "ENUM_REVERSE_MAPPING",
    skippedSnippet: "enum RevE { A = 0, B = 1 }",
    fullText: "enum RevE { A = 0, B = 1 }\nconst rev = RevE[0];\nvoid rev;\n",
    expectSyntaxValid: true,
  },
  {
    name: "ENUM_NUMERIC_ESCAPE",
    expectedCode: "ENUM_NUMERIC_ESCAPE",
    skippedSnippet: "enum EscE { A = 1, B = 2 }",
    fullText: "enum EscE { A = 1, B = 2 }\nconst keys = Object.keys(EscE);\nvoid keys;\n",
    expectSyntaxValid: true,
  },
  {
    name: "ENUM_COMPUTED_INITIALIZER",
    expectedCode: "ENUM_COMPUTED_INITIALIZER",
    skippedSnippet: "enum CompE { A = getVal() }",
    fullText: "function getVal(): number { return 1; }\nenum CompE { A = getVal() }\nvoid CompE;\n",
    expectSyntaxValid: true,
  },
  {
    name: "ENUM_MERGED",
    expectedCode: "ENUM_MERGED",
    skippedSnippet: "enum MergedE { A = 1 }\nenum MergedE { B = 2 }",
    fullText: "enum MergedE { A = 1 }\nenum MergedE { B = 2 }\nvoid MergedE;\n",
    expectSyntaxValid: true,
  },
  {
    name: "ENUM_IN_NAMESPACE",
    expectedCode: "ENUM_IN_NAMESPACE",
    skippedSnippet: "namespace Ns {\n  export enum Inner { A = 1 }\n}",
    fullText: "namespace Ns {\n  export enum Inner { A = 1 }\n}\nvoid Ns;\n",
    expectSyntaxValid: true,
  },
  {
    name: "ENUM_AMBIENT",
    expectedCode: "ENUM_AMBIENT",
    skippedSnippet: "declare enum AmbE { A = 1 }",
    fullText: "declare enum AmbE { A = 1 }\nconst amb: AmbE = AmbE.A;\nvoid amb;\n",
    expectSyntaxValid: true,
  },
  {
    name: "PARAM_PROP_DECORATED",
    expectedCode: "PARAM_PROP_DECORATED",
    skippedSnippet: "class DecC {\n  constructor(@dec public x: number) {}\n}",
    fullText:
      "function dec(_target: object, _key: string | symbol | undefined, _idx: number): void {}\nclass DecC {\n  constructor(@dec public x: number) {}\n}\nvoid DecC;\n",
    expectSyntaxValid: true,
  },
  {
    name: "PARAM_PROP_SUPER_NOT_TOPLEVEL",
    expectedCode: "PARAM_PROP_SUPER_NOT_TOPLEVEL",
    skippedSnippet:
      "class SubSuper extends BaseSuper {\n  constructor(cond: boolean, public x: number) {\n    if (cond) {\n      super();\n    } else {\n      super();\n    }\n  }\n}",
    fullText:
      "class BaseSuper {}\nclass SubSuper extends BaseSuper {\n  constructor(cond: boolean, public x: number) {\n    if (cond) {\n      super();\n    } else {\n      super();\n    }\n  }\n}\nvoid SubSuper;\n",
    expectSyntaxValid: true,
  },
  {
    name: "PARAM_PROP_INIT_ORDER",
    expectedCode: "PARAM_PROP_INIT_ORDER",
    skippedSnippet: "class InitOrderC {\n  y = this.x;\n  constructor(public x: number) {}\n}",
    fullText:
      "class InitOrderC {\n  y = this.x;\n  constructor(public x: number) {}\n}\nvoid InitOrderC;\n",
    expectSyntaxValid: true,
  },
  {
    name: "PARAM_PROP_FIELD_CONFLICT",
    expectedCode: "PARAM_PROP_FIELD_CONFLICT",
    skippedSnippet: "class ConflictC {\n  x = 1;\n  constructor(public x: number) {}\n}",
    fullText:
      "class ConflictC {\n  x = 1;\n  constructor(public x: number) {}\n}\nvoid ConflictC;\n",
    expectSyntaxValid: true,
  },
  {
    name: "VERIFY_FAILED",
    expectedCode: "VERIFY_FAILED",
    skippedSnippet: "enum WideE { A = 0, B = 1 }",
    fullText: "enum WideE { A = 0, B = 1 }\nfunction acceptWide(n: number): WideE { return n; }\nvoid acceptWide;\n",
    expectSyntaxValid: true,
  },
  {
    name: "FILE_SYNTAX_ERROR",
    expectedCode: "FILE_SYNTAX_ERROR",
    skippedSnippet: "enum Broken {",
    fullText: "enum Broken {\nconst x = ;\n",
    expectSyntaxValid: false,
  },
];

describe("property tests (seeded generator)", () => {
  it("satisfies idempotence and syntactic validity across 20 seeded safe/mixed programs", () => {
    const rng = createRng(0x20250401);

    for (let i = 0; i < 20; i++) {
      const text = generateSafeProgram(rng, i);
      expectNoSyntaxErrors(text, `gen-${i}.ts`);

      const first = transformSource({ fileName: `gen-${i}.ts`, text });
      expectNoSyntaxErrors(first.output, `gen-${i}.ts`);

      const second = transformSource({ fileName: `gen-${i}.ts`, text: first.output });
      expect(second.output, `program ${i} must be idempotent`).toBe(first.output);
      expect(second.changed, `program ${i} second pass must not change`).toBe(false);
      expect(second.changes, `program ${i} second pass must emit no changes`).toEqual([]);
    }
  }, 120_000);

  it("leaves skipped-unit bytes identical for skip-only programs and stays idempotent", () => {
    for (const skipCase of SKIP_CASES) {
      if (skipCase.expectSyntaxValid) {
        expectNoSyntaxErrors(skipCase.fullText, `${skipCase.name}.ts`);
      }

      const first = transformSource({
        fileName: `${skipCase.name}.ts`,
        text: skipCase.fullText,
      });

      expect(first.output, skipCase.name).toBe(skipCase.fullText);
      expect(first.changed, skipCase.name).toBe(false);
      expect(first.changes, skipCase.name).toEqual([]);
      expect(
        first.skipped.some((f) => f.code === skipCase.expectedCode),
        `${skipCase.name}: expected ${skipCase.expectedCode}, got ${JSON.stringify(first.skipped.map((f) => f.code))}`,
      ).toBe(true);

      const second = transformSource({
        fileName: `${skipCase.name}.ts`,
        text: first.output,
      });
      expect(second.output, `${skipCase.name} idempotence`).toBe(first.output);
    }
  }, 120_000);

  it("transforms safe units while preserving skipped-unit slices verbatim in mixed programs", () => {
    const rng = createRng(0x51a7b00d);
    const syntaxValidSkips = SKIP_CASES.filter((c) => c.expectSyntaxValid);

    for (let i = 0; i < syntaxValidSkips.length; i++) {
      const skipCase = syntaxValidSkips[i];
      if (!skipCase) continue;

      const safeEnumName = `SafeMixed${i}`;
      const useSafeEnum = skipCase.expectedCode !== "VERIFY_FAILED" && chance(rng, 0.5);
      const safeSnippet = useSafeEnum
        ? `enum ${safeEnumName} { A = "a", B = "b" }\nconst sm${i}: ${safeEnumName}.A = ${safeEnumName}.A;\nvoid sm${i};`
        : `class SafeBox${i} {\n  constructor(public v: number) {}\n}\nvoid SafeBox${i};`;

      const text = `${safeSnippet}\n\n/* --- skip boundary --- */\n${skipCase.fullText}`;
      expectNoSyntaxErrors(text, `mixed-${skipCase.name}.ts`);

      const first = transformSource({
        fileName: `mixed-${skipCase.name}.ts`,
        text,
      });

      expect(first.changed, skipCase.name).toBe(true);
      expect(first.output, skipCase.name).toContain(skipCase.skippedSnippet);
      expect(
        first.skipped.some((f) => f.code === skipCase.expectedCode),
        `${skipCase.name}: expected ${skipCase.expectedCode}`,
      ).toBe(true);
      expectNoSyntaxErrors(first.output, `mixed-${skipCase.name}.ts`);

      const second = transformSource({
        fileName: `mixed-${skipCase.name}.ts`,
        text: first.output,
      });
      expect(second.output, `${skipCase.name} mixed idempotence`).toBe(first.output);
      expect(second.changed, `${skipCase.name} mixed second pass`).toBe(false);
    }
  }, 120_000);

  it("preserves JSX while transforming safe constructs idempotently in .tsx files", () => {
    const rng = createRng(0x75a01234);
    const tags = ["div", "span", "section", "button"] as const;

    for (let i = 0; i < 6; i++) {
      const tag = pick(rng, tags);
      const label = `label_${i}`;
      const jsxLine = `export function View${i}(): unknown { return <${tag} className="${label}">ok</${tag}>; }`;
      const enumPart = generateSafeEnum(rng, 100 + i);
      const classPart = generateSafeClass(rng, 100 + i);
      const text = `${enumPart.code}\n${enumPart.usage}\n\n${classPart}\n\n${jsxLine}\n`;

      expectNoSyntaxErrors(text, `comp-${i}.tsx`);

      const first = transformSource({ fileName: `comp-${i}.tsx`, text });
      expect(first.output, `comp-${i}.tsx JSX preserved`).toContain(jsxLine);
      expectNoSyntaxErrors(first.output, `comp-${i}.tsx`);

      const second = transformSource({ fileName: `comp-${i}.tsx`, text: first.output });
      expect(second.output, `comp-${i}.tsx idempotence`).toBe(first.output);
      expect(second.changed, `comp-${i}.tsx second pass`).toBe(false);
    }
  }, 120_000);
});
