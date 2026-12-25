import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  OffsetMap,
  applyEdits,
  assertNoOverlap,
  detectIndentUnit,
  detectNewline,
  hasBom,
  indentOf,
  lineCol,
  type TextEdit,
} from "../src/edits.js";
import { CodemodError } from "../src/errors.js";
import { DEFAULT_TEST_TSCONFIG, expectNoSyntaxErrors, makeProject } from "./helpers.js";

function expectInternalError(fn: () => void): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(CodemodError);
  const err = caught as CodemodError;
  expect(err.code).toBe("INTERNAL");
  expect(err.exitCode).toBe(4);
}

describe("assertNoOverlap", () => {
  it("allows disjoint, adjacent, boundary zero-width, and duplicate zero-width edits", () => {
    expect(() => assertNoOverlap([])).not.toThrow();
    expect(() =>
      assertNoOverlap([
        { start: 0, end: 3, text: "a" },
        { start: 5, end: 8, text: "b" },
      ]),
    ).not.toThrow();
    expect(() =>
      assertNoOverlap([
        { start: 3, end: 5, text: "b" },
        { start: 0, end: 3, text: "a" },
      ]),
    ).not.toThrow();
    expect(() =>
      assertNoOverlap([
        { start: 0, end: 3, text: "a" },
        { start: 3, end: 3, text: "mid" },
        { start: 3, end: 5, text: "b" },
      ]),
    ).not.toThrow();
    expect(() =>
      assertNoOverlap([
        { start: 3, end: 3, text: "first" },
        { start: 3, end: 3, text: "second" },
      ]),
    ).not.toThrow();
  });

  it("throws INTERNAL on overlapping non-identical ranges and duplicate non-empty ranges", () => {
    // partial overlap
    expectInternalError(() =>
      assertNoOverlap([
        { start: 1, end: 5, text: "a" },
        { start: 4, end: 7, text: "b" },
      ]),
    );
    // containment
    expectInternalError(() =>
      assertNoOverlap([
        { start: 1, end: 10, text: "a" },
        { start: 3, end: 5, text: "b" },
      ]),
    );
    // zero-width insert strictly inside a replacement
    expectInternalError(() =>
      assertNoOverlap([
        { start: 2, end: 6, text: "a" },
        { start: 4, end: 4, text: "b" },
      ]),
    );
    // duplicate non-empty range
    expectInternalError(() =>
      assertNoOverlap([
        { start: 2, end: 5, text: "a" },
        { start: 2, end: 5, text: "b" },
      ]),
    );
  });

  it("throws INTERNAL on negative, inverted, or non-integer edit bounds", () => {
    expectInternalError(() => assertNoOverlap([{ start: -1, end: 0, text: "a" }]));
    expectInternalError(() => assertNoOverlap([{ start: 4, end: 2, text: "a" }]));
    expectInternalError(() => assertNoOverlap([{ start: 1.5, end: 2, text: "a" }]));
    expectInternalError(() => assertNoOverlap([{ start: 1, end: 2.5, text: "a" }]));
    expectInternalError(() => assertNoOverlap([{ start: Number.NaN, end: 2, text: "a" }]));
  });
});

describe("applyEdits", () => {
  it("returns original text unchanged when edits is empty", () => {
    expect(applyEdits("hello world", [])).toBe("hello world");
  });

  it("applies out-of-order and adjacent edits cleanly", () => {
    const text = "abcdef";
    const edits: TextEdit[] = [
      { start: 3, end: 6, text: "XYZ" },
      { start: 0, end: 3, text: "123" },
    ];
    expect(applyEdits(text, edits)).toBe("123XYZ");
  });

  it("preserves input order for multiple zero-width inserts at the same offset", () => {
    const text = "hello world";
    const edits: TextEdit[] = [
      { start: 5, end: 5, text: " [first]" },
      { start: 5, end: 5, text: " [second]" },
      { start: 5, end: 5, text: " [third]" },
    ];
    expect(applyEdits(text, edits)).toBe("hello [first] [second] [third] world");
  });

  it("handles boundary inserts alongside adjacent replacements and deletions", () => {
    const text = "0123456789";
    const edits: TextEdit[] = [
      { start: 2, end: 2, text: "(" },
      { start: 2, end: 5, text: "ABC" },
      { start: 5, end: 5, text: ")" },
      { start: 5, end: 8, text: "" },
    ];
    expect(applyEdits(text, edits)).toBe("01(ABC)89");
  });

  it("preserves CRLF and leading BOM outside edited spans", () => {
    const text = "\uFEFFenum E {\r\n  A = 1,\r\n}\r\n";
    const start = text.indexOf("enum");
    const end = start + "enum".length;
    expect(applyEdits(text, [{ start, end, text: "const" }])).toBe(
      "\uFEFFconst E {\r\n  A = 1,\r\n}\r\n",
    );
  });

  it("throws INTERNAL when edit overlaps or exceeds text length", () => {
    expectInternalError(() =>
      applyEdits("abcdef", [
        { start: 0, end: 4, text: "x" },
        { start: 2, end: 5, text: "y" },
      ]),
    );
    expectInternalError(() => applyEdits("abc", [{ start: 2, end: 4, text: "x" }]));
  });
});

describe("detectNewline and hasBom", () => {
  it("detects LF, CRLF, first-newline-wins mixed content, and default LF", () => {
    expect(detectNewline("")).toBe("\n");
    expect(detectNewline("single line")).toBe("\n");
    expect(detectNewline("a\nb\n")).toBe("\n");
    expect(detectNewline("a\r\nb\r\n")).toBe("\r\n");
    expect(detectNewline("first\r\nsecond\nthird\n")).toBe("\r\n");
    expect(detectNewline("first\nsecond\r\nthird\r\n")).toBe("\n");
  });

  it("detects UTF-8 BOM only at offset 0", () => {
    expect(hasBom("")).toBe(false);
    expect(hasBom("abc")).toBe(false);
    expect(hasBom("\uFEFFabc")).toBe(true);
    expect(hasBom("a\uFEFFb")).toBe(false);
  });
});

describe("indentOf", () => {
  it("returns leading whitespace for the line containing pos", () => {
    const text = "\uFEFF  line1\r\n\t\tline2\nline3";
    expect(indentOf(text, 0)).toBe("  ");
    expect(indentOf(text, 1)).toBe("  ");
    expect(indentOf(text, text.indexOf("line1"))).toBe("  ");
    expect(indentOf(text, text.indexOf("line2"))).toBe("\t\t");
    expect(indentOf(text, text.indexOf("line3"))).toBe("");
    expect(indentOf(text, text.length + 10)).toBe("");
  });

  it("handles leading newline at pos 0 safely", () => {
    expect(indentOf("\n  indented", 0)).toBe("");
    expect(indentOf("\n  indented", 1)).toBe("  ");
    expect(indentOf("\n  indented", 5)).toBe("  ");
  });
});

describe("detectIndentUnit", () => {
  it("detects tab and space indent units from enclosing string hints", () => {
    expect(detectIndentUnit("const x = 1;\n", "enum E {\n\tA = 1,\n}")).toBe("\t");
    expect(detectIndentUnit("const x = 1;\n", "enum E {\n    A = 1,\n}")).toBe("    ");
    expect(detectIndentUnit("const x = 1;\n", "  enum E {\n    A = 1,\n  }")).toBe("  ");
    // node.getText()-style snippet where line 0 starts at keyword and closing brace is indented
    expect(detectIndentUnit("const x = 1;\n", "enum E {\n      A = 1,\n  }")).toBe("    ");
    // member-only indented lines
    expect(detectIndentUnit("const x = 1;\n", "\tA = 1,\n\tB = 2,")).toBe("\t");
  });

  it("detects indent unit from enclosing { start, end } span hint", () => {
    const text = "class A {\n  constructor() {\n      const x = 1;\n  }\n}\n";
    const start = text.indexOf("constructor");
    const end = text.indexOf("\n}\n");
    expect(detectIndentUnit(text, { start, end })).toBe("    ");
  });

  it("falls back to first indented line in text and ignores JSDoc continuations", () => {
    expect(detectIndentUnit("/**\n * doc\n */\nfunction f() {\n\treturn 1;\n}\n")).toBe("\t");
    expect(detectIndentUnit("/**\n * doc\n */\nfunction f() {\n    return 1;\n}\n")).toBe("    ");
    // single-line hint has no inner indentation, so falls back to file
    expect(detectIndentUnit("function f() {\n\treturn 1;\n}\n", "enum E { A }")).toBe("\t");
  });

  it("defaults to two spaces when no indentation is found", () => {
    expect(detectIndentUnit("")).toBe("  ");
    expect(detectIndentUnit("const a = 1;\nconst b = 2;\n")).toBe("  ");
    expect(detectIndentUnit("/**\n * doc\n */\nconst a = 1;\n")).toBe("  ");
  });

  it("still considers generator method lines starting with '*'", () => {
    expect(detectIndentUnit("class G {\n    *items() {}\n}\n")).toBe("    ");
  });
});

describe("lineCol", () => {
  it("computes 1-based line and column for LF, CRLF, and standalone CR", () => {
    const lf = "ab\ncd\nef";
    expect(lineCol(lf, 0)).toEqual({ line: 1, column: 1 });
    expect(lineCol(lf, 2)).toEqual({ line: 1, column: 3 });
    expect(lineCol(lf, 3)).toEqual({ line: 2, column: 1 });
    expect(lineCol(lf, 6)).toEqual({ line: 3, column: 1 });
    expect(lineCol(lf, 8)).toEqual({ line: 3, column: 3 });

    const crlf = "ab\r\ncd\r\n";
    expect(lineCol(crlf, 2)).toEqual({ line: 1, column: 3 });
    expect(lineCol(crlf, 4)).toEqual({ line: 2, column: 1 });
    expect(lineCol(crlf, 6)).toEqual({ line: 2, column: 3 });

    const cr = "ab\rcd";
    expect(lineCol(cr, 3)).toEqual({ line: 2, column: 1 });
  });

  it("does not count a leading UTF-8 BOM", () => {
    const text = "\uFEFFconst a = 1;\nconst b = 2;";
    expect(lineCol(text, 0)).toEqual({ line: 1, column: 1 });
    expect(lineCol(text, 1)).toEqual({ line: 1, column: 1 });
    expect(lineCol(text, 2)).toEqual({ line: 1, column: 2 });
    expect(lineCol(text, text.indexOf("const b"))).toEqual({ line: 2, column: 1 });
  });

  it("counts astral characters in UTF-16 code units", () => {
    const text = 'const s = "😀𝄞";\nconst y = 1;';
    expect(lineCol(text, text.indexOf("😀"))).toEqual({ line: 1, column: 12 });
    expect(lineCol(text, text.indexOf("𝄞"))).toEqual({ line: 1, column: 14 });
    expect(lineCol(text, text.indexOf('";'))).toEqual({ line: 1, column: 16 });
    expect(lineCol(text, text.indexOf("const y"))).toEqual({ line: 2, column: 1 });
  });

  it("handles empty strings and clamps out-of-bounds offsets", () => {
    expect(lineCol("", 0)).toEqual({ line: 1, column: 1 });
    expect(lineCol("abc", -5)).toEqual({ line: 1, column: 1 });
    expect(lineCol("abc", 99)).toEqual({ line: 1, column: 4 });
  });
});

describe("OffsetMap", () => {
  it("maps identity and single-stage edits accurately", () => {
    const id = OffsetMap.identity();
    expect(id.toOriginal(0)).toBe(0);
    expect(id.toOriginal(42)).toBe(42);
    expect(id.toOriginal(-3)).toBe(0);

    expect(OffsetMap.fromEdits([]).toOriginal(17)).toBe(17);

    // "0123456789" -> delete [2,4), replace [6,8) with "WXYZ"
    // result: "01" + "45" + "WXYZ" + "89" = "0145WXYZ89"
    const orig = "0123456789";
    const edits: TextEdit[] = [
      { start: 6, end: 8, text: "WXYZ" },
      { start: 2, end: 4, text: "" },
    ];
    const post = applyEdits(orig, edits);
    expect(post).toBe("0145WXYZ89");
    const map = OffsetMap.fromEdits(edits);

    // before deletion
    expect(map.toOriginal(0)).toBe(0);
    expect(map.toOriginal(1)).toBe(1);
    // at deletion boundary (newStart === newEnd === 2) maps to origEnd = 4
    expect(map.toOriginal(2)).toBe(4);
    expect(map.toOriginal(3)).toBe(5);
    // inside replacement [4, 8) snaps to origStart = 6
    expect(map.toOriginal(4)).toBe(6);
    expect(map.toOriginal(5)).toBe(6);
    expect(map.toOriginal(7)).toBe(6);
    // after replacement maps back through origEnd = 8
    expect(map.toOriginal(8)).toBe(8);
    expect(map.toOriginal(9)).toBe(9);
    expect(map.toOriginal(10)).toBe(10);
  });

  it("handles multiple zero-width inserts at the same position", () => {
    const orig = "ab";
    const edits: TextEdit[] = [
      { start: 1, end: 1, text: "XX" },
      { start: 1, end: 1, text: "YYY" },
    ];
    expect(applyEdits(orig, edits)).toBe("aXXYYYb");
    const map = OffsetMap.fromEdits(edits);
    expect(map.toOriginal(0)).toBe(0);
    expect(map.toOriginal(1)).toBe(1);
    expect(map.toOriginal(3)).toBe(1);
    expect(map.toOriginal(5)).toBe(1);
    expect(map.toOriginal(6)).toBe(1);
    expect(map.toOriginal(7)).toBe(2);
  });

  it("composes across two stages including offsets before, inside, between, and after edits", () => {
    const original = "enum E { A }\nclass C { constructor(private x: number) {} }\nconst v = <number>y;";

    // Stage 1: replace "enum E { A }" (12 chars) with a longer as-const + type block
    const s1Target = "enum E { A }";
    const s1Start = original.indexOf(s1Target);
    const s1Replacement = "const E = { A: 0 } as const;\ntype E = (typeof E)[keyof typeof E];";
    const stage1Edits: TextEdit[] = [
      { start: s1Start, end: s1Start + s1Target.length, text: s1Replacement },
    ];
    const afterStage1 = applyEdits(original, stage1Edits);
    const map1 = OffsetMap.fromEdits(stage1Edits);

    // Stage 2:
    //  (a) edit INSIDE stage 1's inserted text (e.g. tweak "A: 0" -> "A: 100")
    //  (b) edit AFTER stage 1 (e.g. "<number>y" -> "y as number")
    const innerStart = afterStage1.indexOf("A: 0");
    const assertTarget = "<number>y";
    const assertStart = afterStage1.indexOf(assertTarget);
    const stage2Edits: TextEdit[] = [
      { start: innerStart, end: innerStart + "A: 0".length, text: "A: 100" },
      { start: assertStart, end: assertStart + assertTarget.length, text: "y as number" },
    ];
    const afterStage2 = applyEdits(afterStage1, stage2Edits);
    const map2 = OffsetMap.fromEdits(stage2Edits);

    const composed = map1.compose(map2);

    // Offset inside stage 2's nested edit snaps to stage 2 edit start -> stage 1 edit start (0)
    expect(composed.toOriginal(afterStage2.indexOf("100"))).toBe(s1Start);
    // Offset inside stage 1's untouched inserted text snaps to stage 1 edit start (0)
    expect(composed.toOriginal(afterStage2.indexOf("typeof E"))).toBe(s1Start);
    // Offset between stage 1 and stage 2 maps cleanly to exact original position
    const classPosFinal = afterStage2.indexOf("class C");
    expect(composed.toOriginal(classPosFinal)).toBe(original.indexOf("class C"));
    // Offset inside stage 2's second edit snaps to original "<number>y" start
    const asPosFinal = afterStage2.indexOf("as number");
    expect(composed.toOriginal(asPosFinal)).toBe(original.indexOf("<number>y"));
    // Offset after both stages maps cleanly to trailing semicolon
    const tailFinal = afterStage2.lastIndexOf(";");
    expect(composed.toOriginal(tailFinal)).toBe(original.lastIndexOf(";"));
  });

  it("handles offsets before an edit in both stages and preserves immutability/associativity", () => {
    const orig = "0123456789abcdef";
    const e1: TextEdit[] = [{ start: 6, end: 8, text: "XXXX" }];
    const e2: TextEdit[] = [{ start: 2, end: 3, text: "YYYYY" }];
    const e3: TextEdit[] = [{ start: 18, end: 19, text: "" }];

    const s1 = applyEdits(orig, e1);
    const s2 = applyEdits(s1, e2);
    const s3 = applyEdits(s2, e3);

    const m1 = OffsetMap.fromEdits(e1);
    const m2 = OffsetMap.fromEdits(e2);
    const m3 = OffsetMap.fromEdits(e3);

    const m12 = m1.compose(m2);
    // m1 was not mutated by compose
    expect(m1.toOriginal(1)).toBe(1);
    expect(m1.toOriginal(10)).toBe(8);

    // Before both edits
    expect(m12.toOriginal(0)).toBe(0);
    expect(m12.toOriginal(1)).toBe(1);
    // Inside stage 2 edit
    expect(m12.toOriginal(4)).toBe(2);
    // Between stage 2 and stage 1 edits ("345" -> shifted by +4 in s2)
    expect(m12.toOriginal(s2.indexOf("345"))).toBe(orig.indexOf("345"));
    // Inside stage 1 edit
    expect(m12.toOriginal(s2.indexOf("XXXX") + 2)).toBe(6);
    // After both edits
    expect(m12.toOriginal(s2.indexOf("abcdef"))).toBe(orig.indexOf("abcdef"));

    // Associativity across 3 stages
    const leftAssoc = m1.compose(m2).compose(m3);
    const rightAssoc = m1.compose(m2.compose(m3));
    for (let i = 0; i <= s3.length; i++) {
      expect(leftAssoc.toOriginal(i)).toBe(rightAssoc.toOriginal(i));
    }
  });
});

describe("tests/helpers", () => {
  it("makeProject writes files, handles default/custom/null tsconfig, and cleans up", () => {
    const pDefault = makeProject({ "src/index.ts": "export const x = 1;\n" });
    try {
      expect(existsSync(path.join(pDefault.dir, "src/index.ts"))).toBe(true);
      const parsed = JSON.parse(
        readFileSync(path.join(pDefault.dir, "tsconfig.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(parsed).toEqual(DEFAULT_TEST_TSCONFIG);
    } finally {
      pDefault.cleanup();
    }
    expect(existsSync(pDefault.dir)).toBe(false);

    const pCustom = makeProject({}, { compilerOptions: { strict: false } });
    try {
      const parsed = JSON.parse(
        readFileSync(path.join(pCustom.dir, "tsconfig.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(parsed).toEqual({ compilerOptions: { strict: false } });
    } finally {
      pCustom.cleanup();
    }

    const pNull = makeProject({ "a.ts": "export {};\n" }, null);
    try {
      expect(existsSync(path.join(pNull.dir, "tsconfig.json"))).toBe(false);
    } finally {
      pNull.cleanup();
    }

    const pExplicit = makeProject({
      "tsconfig.json": '{"extends":"./base.json"}\n',
    });
    try {
      expect(readFileSync(path.join(pExplicit.dir, "tsconfig.json"), "utf8")).toBe(
        '{"extends":"./base.json"}\n',
      );
    } finally {
      pExplicit.cleanup();
    }
  });

  it("expectNoSyntaxErrors passes valid TS/TSX and rejects syntax errors", () => {
    expect(() => expectNoSyntaxErrors("export const x: number = 1;\n")).not.toThrow();
    expect(() => expectNoSyntaxErrors("export const el = <div />;\n", "a.tsx")).not.toThrow();
    expect(() => expectNoSyntaxErrors("export const = ;\n", "bad.ts")).toThrow(/bad\.ts:1:/);
  });
});
