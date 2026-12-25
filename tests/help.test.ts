import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HELP_TEXT } from "../src/help.js";

describe("HELP_TEXT", () => {
  it("equals the fenced block under API_CONTRACT §3.5 byte for byte", () => {
    const doc = readFileSync(new URL("../docs/API_CONTRACT.md", import.meta.url), "utf8");
    const section = doc.slice(doc.indexOf("### 3.5"));
    const match = /```\n([\s\S]*?)\n```/.exec(section);
    expect(match).not.toBeNull();
    expect(HELP_TEXT).toBe(match?.[1]);
  });
});
