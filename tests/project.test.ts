import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CodemodError, EXIT_CODES } from "../src/errors.js";
import { loadProject, toRelativePosixPath } from "../src/project.js";
import { assertSupportedTsVersion, loadTs } from "../src/ts-loader.js";
import type { Analyzer } from "../src/units.js";
import { makeProject, stageHarness } from "./helpers.js";

function eligibleRel(project: ReturnType<typeof loadProject>): string[] {
  return [...project.eligible]
    .map((f) => toRelativePosixPath(project.cwd, f))
    .sort();
}

function captureCodemodError(fn: () => unknown): CodemodError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CodemodError);
    return error as CodemodError;
  }
  throw new Error("Expected CodemodError to be thrown");
}

describe("ts-loader", () => {
  it("memoizes loadTs() and returns TypeScript >= 5.8", () => {
    const first = loadTs();
    const second = loadTs();
    expect(second).toBe(first);
    const match = /^(\d+)\.(\d+)/.exec(first.version);
    const major = Number(match?.[1]);
    const minor = Number(match?.[2]);
    expect(major > 5 || (major === 5 && minor >= 8)).toBe(true);
  });

  it("assertSupportedTsVersion accepts >= 5.8 and rejects older/invalid versions", () => {
    expect(() => assertSupportedTsVersion("5.8.0")).not.toThrow();
    expect(() => assertSupportedTsVersion("5.9.3")).not.toThrow();
    expect(() => assertSupportedTsVersion("6.0.0-dev.1")).not.toThrow();

    for (const bad of ["5.7.9", "4.9.5", "not-a-version", ""]) {
      const err = captureCodemodError(() => assertSupportedTsVersion(bad));
      expect(err.code).toBe("INTERNAL");
      expect(err.exitCode).toBe(EXIT_CODES.INTERNAL);
    }
  });
});

describe("loadProject", () => {
  it("discovers default tsconfig.json and marks .ts/.mts/.cts/.tsx eligible", () => {
    const proj = makeProject({
      "src/a.ts": "export const a = 1;\n",
      "src/b.mts": "export const b = 2;\n",
      "src/c.cts": "export const c = 3;\n",
      "src/d.tsx": "export const d = 4;\n",
    });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      expect(loaded.configPath).toBe(`${proj.dir.replace(/\\/g, "/")}/tsconfig.json`);
      expect(loaded.warnings).toEqual([]);
      expect(loaded.syntaxErrorFiles.size).toBe(0);
      expect(eligibleRel(loaded)).toEqual(["src/a.ts", "src/b.mts", "src/c.cts", "src/d.tsx"]);
    } finally {
      proj.cleanup();
    }
  });

  it("resolves extends chains and applies in-memory safety overrides", () => {
    const proj = makeProject({
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          incremental: true,
          composite: true,
          declaration: true,
          declarationMap: true,
          emitDeclarationOnly: true,
          emitBOM: true,
          sourceMap: true,
          inlineSourceMap: true,
          tsBuildInfoFile: "./build/cache.tsbuildinfo",
          erasableSyntaxOnly: false,
          noEmit: false,
        },
      }),
      "tsconfig.json": JSON.stringify({
        extends: "./tsconfig.base.json",
        include: ["src/**/*.ts"],
      }),
      "src/index.ts": "export const ok = true;\n",
    });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      expect(loaded.options.strict).toBe(true);
      expect(loaded.options.erasableSyntaxOnly).toBe(true);
      expect(loaded.options.noEmit).toBe(true);
      expect(loaded.options.incremental).toBe(false);
      expect(loaded.options.composite).toBe(false);
      expect(loaded.options.declaration).toBe(false);
      expect(loaded.options.declarationMap).toBe(false);
      expect(loaded.options.emitDeclarationOnly).toBe(false);
      expect(loaded.options.emitBOM).toBe(false);
      expect(loaded.options.sourceMap).toBe(false);
      expect(loaded.options.inlineSourceMap).toBe(false);
      expect(loaded.options.tsBuildInfoFile).toBeUndefined();
      expect(eligibleRel(loaded)).toEqual(["src/index.ts"]);
      expect(existsSync(path.join(proj.dir, "build"))).toBe(false);
      expect(existsSync(path.join(proj.dir, "src/index.js"))).toBe(false);
      expect(existsSync(path.join(proj.dir, "src/index.d.ts"))).toBe(false);
    } finally {
      proj.cleanup();
    }
  });

  it("supports project as directory and explicit file path", () => {
    const proj = makeProject(
      {
        "app/tsconfig.json": JSON.stringify({
          compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" },
        }),
        "app/main.ts": "export const m = 1;\n",
        "configs/tsconfig.custom.json": JSON.stringify({
          compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" },
          include: ["../app/*.ts"],
        }),
      },
      null,
    );
    try {
      const fromDir = loadProject({ cwd: proj.dir, project: "app" });
      expect(toRelativePosixPath(fromDir.cwd, fromDir.configPath ?? "")).toBe("app/tsconfig.json");
      expect(eligibleRel(fromDir)).toEqual(["app/main.ts"]);

      const fromFile = loadProject({ cwd: proj.dir, project: "configs/tsconfig.custom.json" });
      expect(toRelativePosixPath(fromFile.cwd, fromFile.configPath ?? "")).toBe(
        "configs/tsconfig.custom.json",
      );
      expect(eligibleRel(fromFile)).toEqual(["app/main.ts"]);
    } finally {
      proj.cleanup();
    }
  });

  it("throws PROJECT_NOT_FOUND when tsconfig is missing", () => {
    const proj = makeProject({ "a.ts": "export const a = 1;\n" }, null);
    try {
      const missingAuto = captureCodemodError(() => loadProject({ cwd: proj.dir }));
      expect(missingAuto.code).toBe("PROJECT_NOT_FOUND");
      expect(missingAuto.exitCode).toBe(EXIT_CODES.PROJECT);

      const missingExplicit = captureCodemodError(() =>
        loadProject({ cwd: proj.dir, project: "nope.json" }),
      );
      expect(missingExplicit.code).toBe("PROJECT_NOT_FOUND");
      expect(missingExplicit.exitCode).toBe(EXIT_CODES.PROJECT);

      mkdirSync(path.join(proj.dir, "empty-dir"));
      const missingInDir = captureCodemodError(() =>
        loadProject({ cwd: proj.dir, project: "empty-dir" }),
      );
      expect(missingInDir.code).toBe("PROJECT_NOT_FOUND");
      expect(missingInDir.exitCode).toBe(EXIT_CODES.PROJECT);
    } finally {
      proj.cleanup();
    }
  });

  it("throws USAGE for empty project option", () => {
    const proj = makeProject({ "a.ts": "export const a = 1;\n" });
    try {
      const err = captureCodemodError(() => loadProject({ cwd: proj.dir, project: "   " }));
      expect(err.code).toBe("USAGE");
      expect(err.exitCode).toBe(EXIT_CODES.USAGE);
    } finally {
      proj.cleanup();
    }
  });

  it("throws PROJECT_INVALID for malformed JSON, bad option, or broken extends", () => {
    const cases: Record<string, string>[] = [
      { "tsconfig.json": "{ invalid" },
      { "tsconfig.json": JSON.stringify({ compilerOptions: { target: "NOPE" } }) },
      { "tsconfig.json": JSON.stringify({ extends: "./missing.json" }) },
    ];
    for (const files of cases) {
      const proj = makeProject(files, null);
      try {
        const err = captureCodemodError(() => loadProject({ cwd: proj.dir }));
        expect(err.code).toBe("PROJECT_INVALID");
        expect(err.exitCode).toBe(EXIT_CODES.PROJECT);
      } finally {
        proj.cleanup();
      }
    }
  });

  it("throws PATH_NOT_FOUND when a positional path does not exist", () => {
    const proj = makeProject({ "a.ts": "export const a = 1;\n" });
    try {
      const err = captureCodemodError(() =>
        loadProject({ cwd: proj.dir, paths: ["does-not-exist.ts"] }),
      );
      expect(err.code).toBe("PATH_NOT_FOUND");
      expect(err.exitCode).toBe(EXIT_CODES.USAGE);
    } finally {
      proj.cleanup();
    }
  });

  it("infers project and warns NO_TSCONFIG_INFERRED when only paths are given", () => {
    const proj = makeProject(
      {
        "src/one.ts": "export const one = 1;\n",
        "src/sub/two.tsx": "export const two = 2;\n",
        "src/types.d.ts": "export declare const d: number;\n",
        "src/node_modules/pkg/index.ts": "export const ignored = true;\n",
        "other/skip.ts": "export const skip = true;\n",
      },
      null,
    );
    try {
      const loaded = loadProject({ cwd: proj.dir, paths: ["src"] });
      expect(loaded.configPath).toBeNull();
      expect(loaded.warnings).toHaveLength(1);
      expect(loaded.warnings[0]?.code).toBe("NO_TSCONFIG_INFERRED");
      expect(loaded.warnings[0]?.line).toBe(0);
      expect(loaded.warnings[0]?.column).toBe(0);
      expect(eligibleRel(loaded)).toEqual(["src/one.ts", "src/sub/two.tsx"]);
    } finally {
      proj.cleanup();
    }
  });

  it("warns PROJECT_REFERENCES_NOT_FOLLOWED for references-only tsconfig", () => {
    const proj = makeProject(
      {
        "tsconfig.json": JSON.stringify({
          files: [],
          references: [{ path: "./packages/a" }],
        }),
      },
      null,
    );
    try {
      const loaded = loadProject({ cwd: proj.dir });
      expect(loaded.eligible.size).toBe(0);
      expect(loaded.warnings).toHaveLength(1);
      expect(loaded.warnings[0]?.code).toBe("PROJECT_REFERENCES_NOT_FOLLOWED");
      expect(loaded.warnings[0]?.line).toBe(0);
      expect(loaded.warnings[0]?.column).toBe(0);
    } finally {
      proj.cleanup();
    }
  });

  it("filters eligible files by positional paths while keeping full program loaded", () => {
    const proj = makeProject({
      "src/a.ts": 'import { b } from "./b.js"; export const a = b;\n',
      "src/b.ts": "export const b = 42;\n",
      "src/sub/c.ts": "export const c = 3;\n",
    });
    try {
      const loaded = loadProject({ cwd: proj.dir, paths: ["src/a.ts", "src/sub"] });
      expect(eligibleRel(loaded)).toEqual(["src/a.ts", "src/sub/c.ts"]);
      const absB = path.join(proj.dir, "src/b.ts").replace(/\\/g, "/");
      expect(loaded.program.getSourceFile(absB)).toBeDefined();
      expect(loaded.inScope(absB)).toBe(false);
      expect(loaded.inScope(path.join(proj.dir, "src/a.ts"))).toBe(true);
      expect(loaded.inScope(path.join(proj.dir, "src/sub/c.ts"))).toBe(true);
    } finally {
      proj.cleanup();
    }
  });

  it("excludes .d.ts, node_modules, .js, and symlinks outside cwd", () => {
    const externalDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "erasable-ext-")));
    const externalFile = path.join(externalDir, "outside.ts");
    writeFileSync(externalFile, "export const outside = 1;\n", "utf8");

    const proj = makeProject(
      {
        "src/valid.ts": "export const v = 1;\n",
        "src/types.d.ts": "export declare const t: string;\n",
        "src/types.d.mts": "export declare const tm: string;\n",
        "src/types.d.cts": "export declare const tc: string;\n",
        "src/plain.js": "export const j = 1;\n",
        "node_modules/fake/index.ts": "export const nm = 1;\n",
      },
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          allowJs: true,
          noEmit: true,
        },
        include: ["src/**/*", "node_modules/fake/index.ts"],
      },
    );
    try {
      const linkPath = path.join(proj.dir, "src/link.ts");
      symlinkSync(externalFile, linkPath);

      const loaded = loadProject({ cwd: proj.dir });
      expect(eligibleRel(loaded)).toEqual(["src/valid.ts"]);
    } finally {
      proj.cleanup();
      rmSync(externalDir, { recursive: true, force: true });
    }
  });

  it("records syntax-error files and excludes them from eligible", () => {
    const proj = makeProject({
      "src/good.ts": "export const good = 1;\n",
      "src/bad.ts": "export const = ;;;\n",
    });
    try {
      const loaded = loadProject({ cwd: proj.dir });
      expect(eligibleRel(loaded)).toEqual(["src/good.ts"]);
      const badRel = [...loaded.syntaxErrorFiles.keys()].map((f) =>
        toRelativePosixPath(loaded.cwd, f),
      );
      expect(badRel).toEqual(["src/bad.ts"]);
      const diag = loaded.syntaxErrorFiles.values().next().value;
      expect(diag).toBeDefined();
    } finally {
      proj.cleanup();
    }
  });

  it("supports createProgram reuse with oldProgram and preserves file mtimes", () => {
    const proj = makeProject(
      {
        "src/a.ts": "export const a: number = 1;\n",
      },
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          incremental: true,
          declaration: true,
          tsBuildInfoFile: "./out.tsbuildinfo",
        },
      },
    );
    try {
      const tsPath = path.join(proj.dir, "src/a.ts");
      const cfgPath = path.join(proj.dir, "tsconfig.json");
      const tsMtimeBefore = statSync(tsPath).mtimeMs;
      const cfgMtimeBefore = statSync(cfgPath).mtimeMs;

      const loaded = loadProject({ cwd: proj.dir });
      const secondProgram = loaded.createProgram(undefined, loaded.program);
      expect(secondProgram.getSourceFile(tsPath)).toBeDefined();

      expect(statSync(tsPath).mtimeMs).toBe(tsMtimeBefore);
      expect(statSync(cfgPath).mtimeMs).toBe(cfgMtimeBefore);
      expect(existsSync(path.join(proj.dir, "out.tsbuildinfo"))).toBe(false);
    } finally {
      proj.cleanup();
    }
  });

  it("stageHarness runs an analyzer and applies unit edits", () => {
    const analyzer: Analyzer = (ctx) => {
      const units = [];
      const findings = [];
      for (const file of ctx.eligible) {
        const text = ctx.text(file);
        const idx = text.indexOf("OLD");
        if (idx !== -1) {
          units.push({
            transform: "enums" as const,
            primaryFile: file,
            primaryStart: idx,
            description: "replace OLD",
            edits: [{ file, start: idx, end: idx + 3, text: "NEW" }],
          });
          findings.push({
            code: "ENUM_AMBIENT" as const,
            severity: "info" as const,
            message: "found OLD",
            file,
            start: idx,
            end: idx + 3,
          });
        }
      }
      return { units, findings };
    };

    const res = stageHarness(
      {
        "src/a.ts": "export const value = 'OLD';\n",
        "src/b.ts": "export const untouched = true;\n",
      },
      analyzer,
    );

    expect(res.units).toHaveLength(1);
    expect(res.findings).toHaveLength(1);
    const out = res.applyUnits();
    expect(out["src/a.ts"]).toBe("export const value = 'NEW';\n");
    expect(out["src/b.ts"]).toBe("export const untouched = true;\n");
  });
});
