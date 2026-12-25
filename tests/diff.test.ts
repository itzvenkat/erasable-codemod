import { describe, expect, it } from "vitest";
import { CodemodError, createUnifiedDiff } from "../src/index.js";

function splitRawLines(text: string): string[] {
  if (text.length === 0) return [];
  const raw = text.split("\n");
  const endsWithNewline = text.endsWith("\n");
  const count = endsWithNewline ? raw.length - 1 : raw.length;
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const part = raw[i] ?? "";
    out.push(i < count - 1 || endsWithNewline ? `${part}\n` : part);
  }
  return out;
}

function applyUnifiedDiff(before: string, diff: string): string {
  if (diff === "") return before;
  expect(diff.endsWith("\n")).toBe(true);

  const lines = diff.slice(0, -1).split("\n");
  expect(lines[0]?.startsWith("--- a/")).toBe(true);
  expect(lines[1]?.startsWith("+++ b/")).toBe(true);

  const source = splitRawLines(before);
  const result: string[] = [];
  let srcCursor = 0;
  let i = 2;

  while (i < lines.length) {
    const header = lines[i] ?? "";
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/.exec(header);
    expect(match, `invalid hunk header: ${header}`).not.toBeNull();
    const oldStart = Number(match?.[1]);
    const oldLen = match?.[2] === undefined ? 1 : Number(match[2]);
    const newLen = match?.[4] === undefined ? 1 : Number(match[4]);

    const hunkOldIndex = oldLen === 0 ? oldStart : oldStart - 1;
    while (srcCursor < hunkOldIndex) {
      result.push(source[srcCursor] ?? "");
      srcCursor++;
    }

    i++;
    let seenOld = 0;
    let seenNew = 0;
    while (i < lines.length && !(lines[i]?.startsWith("@@ ") ?? false)) {
      const entry = lines[i] ?? "";
      const next = lines[i + 1];
      const noNewline = next === "\\ No newline at end of file";
      const content = entry.slice(1) + (noNewline ? "" : "\n");
      const kind = entry[0];

      if (kind === " ") {
        expect(source[srcCursor]).toBe(content);
        result.push(content);
        srcCursor++;
        seenOld++;
        seenNew++;
      } else if (kind === "-") {
        expect(source[srcCursor]).toBe(content);
        srcCursor++;
        seenOld++;
      } else if (kind === "+") {
        result.push(content);
        seenNew++;
      } else {
        throw new Error(`unexpected diff line: ${entry}`);
      }

      i += noNewline ? 2 : 1;
    }

    expect(seenOld).toBe(oldLen);
    expect(seenNew).toBe(newLen);
  }

  while (srcCursor < source.length) {
    result.push(source[srcCursor] ?? "");
    srcCursor++;
  }

  return result.join("");
}

describe("createUnifiedDiff", () => {
  it("returns empty string for identical inputs", () => {
    expect(createUnifiedDiff("a.ts", "", "")).toBe("");
    expect(createUnifiedDiff("a.ts", "hello", "hello")).toBe("");
    expect(createUnifiedDiff("a.ts", "hello\n", "hello\n")).toBe("");
    expect(createUnifiedDiff("a.ts", "a\nb\nc\n", "a\nb\nc\n")).toBe("");
    expect(createUnifiedDiff("a.ts", "a\r\nb\r\n", "a\r\nb\r\n")).toBe("");
  });

  it("formats single additions with default context and context 0", () => {
    expect(createUnifiedDiff("f.ts", "a\nb\n", "x\na\nb\n", 0)).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -0,0 +1 @@\n+x\n",
    );
    expect(createUnifiedDiff("f.ts", "a\nb\n", "a\nx\nb\n", 0)).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1,0 +2 @@\n+x\n",
    );
    expect(createUnifiedDiff("f.ts", "a\nb\n", "a\nb\nx\n", 0)).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -2,0 +3 @@\n+x\n",
    );
    expect(createUnifiedDiff("f.ts", "a\nb\n", "a\nx\nb\n")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1,2 +1,3 @@\n a\n+x\n b\n",
    );
  });

  it("formats single deletions with default context and context 0", () => {
    expect(createUnifiedDiff("f.ts", "x\na\nb\n", "a\nb\n", 0)).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1 +0,0 @@\n-x\n",
    );
    expect(createUnifiedDiff("f.ts", "a\nx\nb\n", "a\nb\n", 0)).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -2 +1,0 @@\n-x\n",
    );
    expect(createUnifiedDiff("f.ts", "a\nb\nx\n", "a\nb\n", 0)).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -3 +2,0 @@\n-x\n",
    );
    expect(createUnifiedDiff("f.ts", "a\nx\nb\n", "a\nb\n")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1,3 +1,2 @@\n a\n-x\n b\n",
    );
  });

  it("formats single and multi-line replacements with deletes before inserts", () => {
    expect(createUnifiedDiff("f.ts", "old\n", "new\n")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1 +1 @@\n-old\n+new\n",
    );
    expect(createUnifiedDiff("f.ts", "a\nb\n", "c\nd\n")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1,2 +1,2 @@\n-a\n-b\n+c\n+d\n",
    );
  });

  it("formats multiple separate hunks", () => {
    const before = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";
    const after = "1\ntwo\n3\n4\n5\n6\n7\n8\nnine\n10\n";
    expect(createUnifiedDiff("f.ts", before, after, 1)).toBe(
      [
        "--- a/f.ts",
        "+++ b/f.ts",
        "@@ -1,3 +1,3 @@",
        " 1",
        "-2",
        "+two",
        " 3",
        "@@ -8,3 +8,3 @@",
        " 8",
        "-9",
        "+nine",
        " 10",
        "",
      ].join("\n"),
    );
  });

  it("merges or splits hunks at exact context boundaries", () => {
    const makeDoc = (unchangedBetween: number, edit: boolean): string => {
      const mid = Array.from({ length: unchangedBetween }, (_, i) => `m${i + 1}`);
      return ["head", edit ? "A" : "a", ...mid, edit ? "B" : "b", "tail", ""].join("\n");
    };

    const countHunks = (diff: string): number =>
      diff.split("\n").filter((line) => line.startsWith("@@ ")).length;

    // contextLines = 3: gap 6 merges, gap 7 splits
    expect(countHunks(createUnifiedDiff("f.ts", makeDoc(6, false), makeDoc(6, true), 3))).toBe(1);
    expect(countHunks(createUnifiedDiff("f.ts", makeDoc(7, false), makeDoc(7, true), 3))).toBe(2);

    // contextLines = 1: gap 2 merges, gap 3 splits
    expect(countHunks(createUnifiedDiff("f.ts", makeDoc(2, false), makeDoc(2, true), 1))).toBe(1);
    expect(countHunks(createUnifiedDiff("f.ts", makeDoc(3, false), makeDoc(3, true), 1))).toBe(2);

    // contextLines = 0: gap 1 splits with zero context lines
    const zeroDiff = createUnifiedDiff("f.ts", makeDoc(1, false), makeDoc(1, true), 0);
    expect(zeroDiff).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -2 +2 @@\n-a\n+A\n@@ -4 +4 @@\n-b\n+B\n",
    );

    // contextLines = 50 is the accepted maximum
    expect(countHunks(createUnifiedDiff("f.ts", makeDoc(20, false), makeDoc(20, true), 50))).toBe(
      1,
    );
  });

  it("emits EOF no-newline markers on the correct side", () => {
    // old side only
    expect(createUnifiedDiff("f.ts", "a", "a\n")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+a\n",
    );
    expect(createUnifiedDiff("f.ts", "a\nb", "a\nc\n")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n",
    );
    expect(createUnifiedDiff("f.ts", "a", "a\nb\n")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1 +1,2 @@\n-a\n\\ No newline at end of file\n+a\n+b\n",
    );

    // new side only
    expect(createUnifiedDiff("f.ts", "a\n", "a")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1 +1 @@\n-a\n+a\n\\ No newline at end of file\n",
    );
    expect(createUnifiedDiff("f.ts", "a\nb\n", "a")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1,2 +1 @@\n-a\n-b\n+a\n\\ No newline at end of file\n",
    );

    // both sides
    expect(createUnifiedDiff("f.ts", "a", "b")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file\n",
    );
    expect(createUnifiedDiff("f.ts", "a", "a\nb")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1 +1,2 @@\n-a\n\\ No newline at end of file\n+a\n+b\n\\ No newline at end of file\n",
    );

    // shared context line at EOF without newline
    expect(createUnifiedDiff("f.ts", "a\nb\nc", "x\nb\nc")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1,3 +1,3 @@\n-a\n+x\n b\n c\n\\ No newline at end of file\n",
    );
  });

  it("preserves trailing CR in CRLF content", () => {
    expect(createUnifiedDiff("f.ts", "a\r\nb\r\n", "a\r\nc\r\n")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1,2 +1,2 @@\n a\r\n-b\r\n+c\r\n",
    );
    expect(createUnifiedDiff("f.ts", "a\r\n", "a\n")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1 +1 @@\n-a\r\n+a\n",
    );
  });

  it("handles empty before and empty after", () => {
    expect(createUnifiedDiff("f.ts", "", "a\n")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -0,0 +1 @@\n+a\n",
    );
    expect(createUnifiedDiff("f.ts", "", "a")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -0,0 +1 @@\n+a\n\\ No newline at end of file\n",
    );
    expect(createUnifiedDiff("f.ts", "", "\n")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -0,0 +1 @@\n+\n",
    );
    expect(createUnifiedDiff("f.ts", "a\n", "")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1 +0,0 @@\n-a\n",
    );
    expect(createUnifiedDiff("f.ts", "a", "")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1 +0,0 @@\n-a\n\\ No newline at end of file\n",
    );
    expect(createUnifiedDiff("f.ts", "\n", "")).toBe(
      "--- a/f.ts\n+++ b/f.ts\n@@ -1 +0,0 @@\n-\n",
    );
  });

  it("rejects invalid contextLines with CodemodError USAGE", () => {
    const invalid: unknown[] = [-1, 51, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "3", null];
    for (const value of invalid) {
      const ctx = value as number;
      for (const [before, after] of [
        ["same", "same"],
        ["a\n", "b\n"],
      ] as const) {
        let caught: unknown;
        try {
          createUnifiedDiff("f.ts", before, after, ctx);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(CodemodError);
        const codemodErr = caught as CodemodError;
        expect(codemodErr.code).toBe("USAGE");
        expect(codemodErr.exitCode).toBe(2);
      }
    }
  });

  it("round-trips deterministically across diverse inputs and context sizes", () => {
    const pairs: readonly [string, string][] = [
      ["", "x\ny\nz\n"],
      ["x\ny\nz\n", ""],
      ["a", "a\n"],
      ["a\n", "a"],
      ["a\nb\nc", "a\nB\nc\nd"],
      ["a\r\nb\r\nc\r\n", "a\r\nx\r\ny\r\nc\r\n"],
      ["1\n2\n3\n4\n5\n", "0\n1\n3\n4\n4.5\n5\n6\n"],
      ["enum E { A, B }\nexport const x = E.A;\n", "const E = { A: 0, B: 1 } as const;\ntype E = (typeof E)[keyof typeof E];\nexport const x = E.A;\n"],
      ["a\nb\na\nb\na\nb\n", "b\na\nb\na\nc\nb\n"],
      ["x\n\n\ny\n", "x\nz\n\ny\n"],
      ["dup\ndup\ndup\n", "dup\nchanged\ndup\ndup\n"],
    ];

    for (const [before, after] of pairs) {
      for (const ctx of [0, 1, 2, 3, 5]) {
        const diff1 = createUnifiedDiff("src/sample.ts", before, after, ctx);
        const diff2 = createUnifiedDiff("src/sample.ts", before, after, ctx);
        expect(diff1).toBe(diff2);
        expect(diff1.endsWith("\n")).toBe(true);
        expect(applyUnifiedDiff(before, diff1)).toBe(after);
      }
    }
  });
});
