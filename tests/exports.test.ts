import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as api from "../src/index.js";

const EXPECTED_RUNTIME_EXPORTS = [
  "CodemodError",
  "EXIT_CODES",
  "VERSION",
  "auditTsconfig",
  "createUnifiedDiff",
  "runCodemod",
  "transformSource",
];

const root = new URL("../", import.meta.url);
const readRel = (rel: string): string => readFileSync(new URL(rel, root), "utf8");

describe("public API exports (API_CONTRACT §2.1)", () => {
  it("exports exactly the contracted runtime symbols", () => {
    expect(Object.keys(api).sort()).toEqual(EXPECTED_RUNTIME_EXPORTS);
  });

  it("exports valid runtime kinds and values", () => {
    expect(typeof api.VERSION).toBe("string");
    expect(api.VERSION.length).toBeGreaterThan(0);

    expect(Object.isFrozen(api.EXIT_CODES)).toBe(true);
    expect(api.EXIT_CODES).toEqual({
      OK: 0,
      FINDINGS: 1,
      USAGE: 2,
      PROJECT: 3,
      INTERNAL: 4,
    });

    expect(typeof api.CodemodError).toBe("function");
    expect(typeof api.runCodemod).toBe("function");
    expect(typeof api.transformSource).toBe("function");
    expect(typeof api.auditTsconfig).toBe("function");
    expect(typeof api.createUnifiedDiff).toBe("function");
  });

  it("keeps src/index.ts, src/types.ts, and dist/index.d.ts free of typescript imports", () => {
    const tsImportRe = /\bfrom\s+["']typescript["']|\bimport\s*\(\s*["']typescript["']\s*\)/;

    expect(readRel("src/index.ts")).not.toMatch(tsImportRe);
    expect(readRel("src/types.ts")).not.toMatch(tsImportRe);

    const dtsUrl = new URL("dist/index.d.ts", root);
    if (existsSync(dtsUrl)) {
      const dts = readFileSync(dtsUrl, "utf8");
      expect(dts).not.toMatch(tsImportRe);
    }
  });
});
