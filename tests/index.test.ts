import { describe, expect, it } from "vitest";
import { runUtility } from "../src/index.js";

describe("runUtility", () => {
  it("trims whitespace cleanly", () => {
    expect(runUtility("  hello  ")).toBe("hello");
  });

  it("throws in strict mode on empty input", () => {
    expect(() => runUtility("   ", { strict: true })).toThrow(/must not be empty/);
  });
});
