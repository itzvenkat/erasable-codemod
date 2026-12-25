import { describe, expect, it } from "vitest";
import { EXIT_CODES, CodemodError } from "../src/index.js";
import { toCodemodError } from "../src/errors.js";
import type { ErrorCode } from "../src/types.js";

describe("EXIT_CODES", () => {
  it("has the contract values and is frozen", () => {
    expect(EXIT_CODES).toEqual({ OK: 0, FINDINGS: 1, USAGE: 2, PROJECT: 3, INTERNAL: 4 });
    expect(Object.isFrozen(EXIT_CODES)).toBe(true);
  });
});

describe("CodemodError", () => {
  const table: [ErrorCode, 2 | 3 | 4][] = [
    ["USAGE", 2],
    ["PATH_NOT_FOUND", 2],
    ["PROJECT_NOT_FOUND", 3],
    ["PROJECT_INVALID", 3],
    ["IO_ERROR", 4],
    ["INTERNAL", 4],
  ];

  it.each(table)("derives exitCode for %s", (code, exitCode) => {
    const err = new CodemodError(code, "boom");
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(CodemodError);
    expect(err.name).toBe("CodemodError");
    expect(err.code).toBe(code);
    expect(err.exitCode).toBe(exitCode);
    expect(err.message).toBe("boom");
  });
});

describe("toCodemodError", () => {
  it("returns CodemodError instances unchanged", () => {
    const err = new CodemodError("USAGE", "bad");
    expect(toCodemodError(err)).toBe(err);
  });

  it("wraps Error as INTERNAL with a single-line message", () => {
    const wrapped = toCodemodError(new Error("line one\n  line two"));
    expect(wrapped.code).toBe("INTERNAL");
    expect(wrapped.exitCode).toBe(4);
    expect(wrapped.message).toBe("line one line two");
  });

  it("wraps non-Error values and empty messages", () => {
    expect(toCodemodError("oops").message).toBe("oops");
    expect(toCodemodError(new Error("")).message).toBe("Unknown internal error");
  });
});
