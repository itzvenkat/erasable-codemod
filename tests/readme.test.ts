import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../", import.meta.url);
const read = (rel: string): string => readFileSync(new URL(rel, root), "utf8");

const CONTRACTED_FINDING_CODES: readonly string[] = [
  // enum transform — skip reasons
  "ENUM_REVERSE_MAPPING",
  "ENUM_AMBIGUOUS_INDEX",
  "ENUM_NUMERIC_ESCAPE",
  "ENUM_COMPUTED_INITIALIZER",
  "ENUM_AMBIENT",
  "ENUM_MERGED",
  "ENUM_IN_NAMESPACE",
  "ENUM_UNSUPPORTED_REFERENCE",
  // parameter-properties transform — skip reasons
  "PARAM_PROP_DECORATED",
  "PARAM_PROP_SUPER_NOT_TOPLEVEL",
  "PARAM_PROP_INIT_ORDER",
  "PARAM_PROP_FIELD_CONFLICT",
  "PARAM_PROP_UNPRINTABLE_TYPE",
  // cross-cutting skip reasons
  "OUT_OF_SCOPE_REFERENCE",
  "VERIFY_FAILED",
  "FILE_SYNTAX_ERROR",
  // manual-action items
  "NAMESPACE_RUNTIME",
  "IMPORT_EQUALS",
  "EXPORT_EQUALS",
  "OTHER_NON_ERASABLE",
  // project-level warnings
  "PROJECT_REFERENCES_NOT_FOLLOWED",
  "NO_TSCONFIG_INFERRED",
  // transformSource only
  "EXTERNAL_REFERENCES_UNCHECKED",
];

const CLI_FLAGS: readonly string[] = [
  "--dry-run",
  "--write",
  "--check-tsconfig",
  "--project",
  "-p",
  "--transform",
  "-t",
  "--no-verify",
  "--context",
  "--fail-on-skip",
  "--fail-on-changes",
  "--json",
  "--help",
  "-h",
  "--version",
  "-v",
];

function extractFindingCodesFromTypes(typesSource: string): string[] {
  const match = /export type FindingCode =([\s\S]*?);/.exec(typesSource);
  expect(match, "Could not locate FindingCode union in src/types.ts").not.toBeNull();
  const body = match?.[1] ?? "";
  return [...body.matchAll(/"([A-Z0-9_]+)"/g)].map((entry) => entry[1] ?? "");
}

describe("README documentation completeness", () => {
  const readme = read("README.md");
  const typesSource = read("src/types.ts");

  it("matches the FindingCode union in src/types.ts against API_CONTRACT §2.2", () => {
    const fromTypes = extractFindingCodesFromTypes(typesSource);
    expect(fromTypes.length).toBe(23);
    expect([...fromTypes].sort()).toEqual([...CONTRACTED_FINDING_CODES].sort());
  });

  it("mentions every FindingCode in README.md", () => {
    const fromTypes = extractFindingCodesFromTypes(typesSource);
    for (const code of fromTypes) {
      expect(readme, `README.md missing FindingCode ${code}`).toContain(code);
    }
  });

  it("mentions every CLI flag and short alias in README.md", () => {
    for (const flag of CLI_FLAGS) {
      expect(readme, `README.md missing CLI flag ${flag}`).toContain(flag);
    }
  });

  it("documents transforms, programmatic API, behavior differences, requirements, and license", () => {
    for (const transform of ["enums", "parameter-properties", "angle-bracket-assertions"]) {
      expect(readme).toContain(transform);
    }
    for (const fn of ["runCodemod", "transformSource", "auditTsconfig", "createUnifiedDiff"]) {
      expect(readme).toContain(fn);
    }
    expect(readme).toContain("Behavior Differences");
    expect(readme).toContain("20.0.0");
    expect(readme).toContain("22.18");
    expect(readme).toContain("MIT");
  });
});
