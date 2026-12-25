import { statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { auditTsconfig, CodemodError, EXIT_CODES } from "../src/index.js";
import { makeProject } from "./helpers.js";

function captureCodemodError(fn: () => unknown): CodemodError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CodemodError);
    return error as CodemodError;
  }
  throw new Error("Expected CodemodError to be thrown");
}

describe("auditTsconfig", () => {
  it("reports all checks passing in fixed order when configured", () => {
    const proj = makeProject(
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            erasableSyntaxOnly: true,
            verbatimModuleSyntax: true,
            rewriteRelativeImportExtensions: true,
          },
        }),
      },
      null,
    );
    try {
      const audit = auditTsconfig({ cwd: proj.dir });
      expect(audit.schemaVersion).toBe(1);
      expect(audit.configPath).toBe("tsconfig.json");
      expect(audit.ready).toBe(true);
      expect(audit.advisories).toEqual([]);
      expect(audit.checks.map((c) => c.id)).toEqual([
        "erasableSyntaxOnly",
        "verbatimModuleSyntax",
        "rewriteRelativeImportExtensions",
      ]);
      for (const check of audit.checks) {
        expect(check.required).toBe(true);
        expect(check.passed).toBe(true);
        expect(check.actual).toBe(true);
        expect(check.expected).toBe(true);
        expect(check.fix).toBe(`Set "compilerOptions.${check.id}": true`);
      }
    } finally {
      proj.cleanup();
    }
  });

  it("distinguishes unset (null) from explicit false", () => {
    const proj = makeProject(
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            erasableSyntaxOnly: false,
          },
        }),
      },
      null,
    );
    try {
      const audit = auditTsconfig({ cwd: proj.dir });
      expect(audit.ready).toBe(false);
      expect(audit.checks[0]).toMatchObject({
        id: "erasableSyntaxOnly",
        passed: false,
        actual: false,
        message: "set to false",
      });
      expect(audit.checks[1]).toMatchObject({
        id: "verbatimModuleSyntax",
        passed: false,
        actual: null,
        message: "not set",
      });
      expect(audit.checks[2]).toMatchObject({
        id: "rewriteRelativeImportExtensions",
        passed: false,
        actual: null,
        message: "not set",
      });
    } finally {
      proj.cleanup();
    }
  });

  it("resolves effective options through multi-level extends chains", () => {
    const proj = makeProject(
      {
        "configs/grandparent.json": JSON.stringify({
          compilerOptions: {
            erasableSyntaxOnly: true,
            verbatimModuleSyntax: false,
          },
        }),
        "configs/parent.json": JSON.stringify({
          extends: "./grandparent.json",
          compilerOptions: {
            verbatimModuleSyntax: true,
          },
        }),
        "tsconfig.json": JSON.stringify({
          extends: "./configs/parent.json",
          compilerOptions: {
            rewriteRelativeImportExtensions: true,
          },
        }),
      },
      null,
    );
    try {
      const audit = auditTsconfig({ cwd: proj.dir });
      expect(audit.ready).toBe(true);
      expect(audit.checks.every((c) => c.actual === true && c.passed)).toBe(true);
    } finally {
      proj.cleanup();
    }
  });

  it("does not satisfy rewriteRelativeImportExtensions with allowImportingTsExtensions and adds advisory", () => {
    const proj = makeProject(
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            erasableSyntaxOnly: true,
            verbatimModuleSyntax: true,
            allowImportingTsExtensions: true,
            noEmit: true,
          },
        }),
      },
      null,
    );
    try {
      const audit = auditTsconfig({ cwd: proj.dir });
      expect(audit.ready).toBe(false);
      expect(audit.checks[2]).toMatchObject({
        id: "rewriteRelativeImportExtensions",
        passed: false,
        actual: null,
      });
      expect(audit.advisories).toEqual([
        "allowImportingTsExtensions is set; rewriteRelativeImportExtensions is the recommended replacement",
      ]);
    } finally {
      proj.cleanup();
    }
  });

  it("supports project as directory, explicit file, and parent discovery with relative POSIX configPath", () => {
    const proj = makeProject(
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            erasableSyntaxOnly: true,
            verbatimModuleSyntax: true,
            rewriteRelativeImportExtensions: true,
          },
        }),
        "sub/index.ts": "export const broken = ;\n",
        "alt/tsconfig.json": JSON.stringify({
          compilerOptions: {
            erasableSyntaxOnly: true,
          },
        }),
      },
      null,
    );
    try {
      const fromParent = auditTsconfig({ cwd: path.join(proj.dir, "sub") });
      expect(fromParent.configPath).toBe("../tsconfig.json");
      expect(fromParent.ready).toBe(true);

      const fromDir = auditTsconfig({ cwd: proj.dir, project: "alt" });
      expect(fromDir.configPath).toBe("alt/tsconfig.json");
      expect(fromDir.ready).toBe(false);

      const fromFile = auditTsconfig({ cwd: proj.dir, project: "alt/tsconfig.json" });
      expect(fromFile.configPath).toBe("alt/tsconfig.json");
      expect(fromFile.ready).toBe(false);
    } finally {
      proj.cleanup();
    }
  });

  it("succeeds with zero source files and broken source files (no Program created)", () => {
    const proj = makeProject(
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            erasableSyntaxOnly: true,
            verbatimModuleSyntax: true,
            rewriteRelativeImportExtensions: true,
          },
        }),
        "broken.ts": "export const = {{{;\n",
      },
      null,
    );
    try {
      const cfgPath = path.join(proj.dir, "tsconfig.json");
      const mtimeBefore = statSync(cfgPath).mtimeMs;
      const audit = auditTsconfig({ cwd: proj.dir });
      expect(audit.ready).toBe(true);
      expect(statSync(cfgPath).mtimeMs).toBe(mtimeBefore);
    } finally {
      proj.cleanup();
    }
  });

  it("throws PROJECT_NOT_FOUND when missing and PROJECT_INVALID when invalid", () => {
    const missingProj = makeProject({}, null);
    try {
      const err = captureCodemodError(() => auditTsconfig({ cwd: missingProj.dir }));
      expect(err.code).toBe("PROJECT_NOT_FOUND");
      expect(err.exitCode).toBe(EXIT_CODES.PROJECT);
    } finally {
      missingProj.cleanup();
    }

    const invalidProj = makeProject(
      {
        "tsconfig.json": "{ bad json",
      },
      null,
    );
    try {
      const err = captureCodemodError(() => auditTsconfig({ cwd: invalidProj.dir }));
      expect(err.code).toBe("PROJECT_INVALID");
      expect(err.exitCode).toBe(EXIT_CODES.PROJECT);
    } finally {
      invalidProj.cleanup();
    }

    const badExtendsProj = makeProject(
      {
        "tsconfig.json": JSON.stringify({ extends: "./no-such-base.json" }),
      },
      null,
    );
    try {
      const err = captureCodemodError(() => auditTsconfig({ cwd: badExtendsProj.dir }));
      expect(err.code).toBe("PROJECT_INVALID");
      expect(err.exitCode).toBe(EXIT_CODES.PROJECT);
    } finally {
      badExtendsProj.cleanup();
    }
  });
});
