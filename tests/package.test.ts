import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { VERSION } from "../src/index.js";

const root = new URL("../", import.meta.url);
const read = (rel: string): string => readFileSync(new URL(rel, root), "utf8");

interface Pkg {
  version: string;
  dependencies: Record<string, string>;
  exports: Record<string, unknown>;
}
const pkg = JSON.parse(read("package.json")) as Pkg;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

describe("package.json", () => {
  it("has exactly one runtime dependency: typescript", () => {
    expect(Object.keys(pkg.dependencies)).toEqual(["typescript"]);
  });

  it("exports ./package.json and the main entry", () => {
    expect(pkg.exports["./package.json"]).toBe("./package.json");
    expect(pkg.exports["."]).toEqual({ types: "./dist/index.d.ts", import: "./dist/index.js" });
  });

  it("VERSION matches package.json", () => {
    expect(VERSION).toBe(pkg.version);
  });
});

describe("supply-chain hygiene", () => {
  it("enforces a 7-day minimumReleaseAge", () => {
    expect(read("pnpm-workspace.yaml")).toMatch(/^minimumReleaseAge:\s*10080\s*$/m);
  });

  it("references no NPM_TOKEN secret under .github", () => {
    const dir = new URL(".github/", root).pathname;
    for (const file of walk(dir)) {
      // Comments may mention the name (e.g. to forbid it); executable lines may not.
      const code = readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("#"))
        .join("\n");
      expect(code, file).not.toContain("NPM_TOKEN");
    }
  });
});
