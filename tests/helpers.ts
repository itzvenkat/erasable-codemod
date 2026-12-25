import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { expect } from "vitest";
import { applyEdits } from "../src/edits.js";
import { loadProject, toPosixPath, toRelativePosixPath } from "../src/project.js";
import type { Analyzer, Edit, RawFinding, StageContext, Unit } from "../src/units.js";

export interface TempProject {
  readonly dir: string;
  cleanup(): void;
}

export const DEFAULT_TEST_TSCONFIG: Record<string, unknown> = {
  compilerOptions: {
    target: "ES2022",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  },
};

/**
 * Creates a temporary fixture project directory with the given files.
 * Writes `DEFAULT_TEST_TSCONFIG` unless `tsconfig` is `null` or `"tsconfig.json"` is in `files`.
 */
export function makeProject(
  files: Record<string, string>,
  tsconfig?: Record<string, unknown> | null,
): TempProject {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "erasable-codemod-test-")));

  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(dir, relPath);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
  }

  if (tsconfig !== undefined && tsconfig !== null) {
    writeFileSync(
      path.join(dir, "tsconfig.json"),
      `${JSON.stringify(tsconfig, null, 2)}\n`,
      "utf8",
    );
  } else if (tsconfig === undefined && !("tsconfig.json" in files)) {
    writeFileSync(
      path.join(dir, "tsconfig.json"),
      `${JSON.stringify(DEFAULT_TEST_TSCONFIG, null, 2)}\n`,
      "utf8",
    );
  }

  return {
    dir,
    cleanup(): void {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface SourceFileWithParseDiagnostics extends ts.SourceFile {
  parseDiagnostics?: readonly ts.DiagnosticWithLocation[];
}

/** Asserts that `text` parses as TypeScript with zero syntax (`parseDiagnostics`) errors. */
export function expectNoSyntaxErrors(text: string, fileName = "test.ts"): void {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const diagnostics = (sf as SourceFileWithParseDiagnostics).parseDiagnostics ?? [];
  const formatted = diagnostics.map((diag) => {
    const { line, character } = sf.getLineAndCharacterOfPosition(diag.start);
    const message = ts.flattenDiagnosticMessageText(diag.messageText, "\n");
    return `${fileName}:${line + 1}:${character + 1}: TS${diag.code} ${message}`;
  });
  expect(formatted, formatted.join("\n")).toEqual([]);
}

export interface StageHarnessOptions {
  tsconfig?: Record<string, unknown> | null;
  paths?: readonly string[];
}

export interface StageHarnessResult {
  readonly units: Unit[];
  readonly findings: RawFinding[];
  readonly cwd: string;
  readonly fileMap: ReadonlyMap<string, string>;
  applyUnits(): Record<string, string>;
}

/**
 * Builds a temp project and `StageContext`, runs `analyzer`, and returns raw
 * `units`/`findings` plus an `applyUnits()` helper returning post-edit texts
 * keyed by relative POSIX paths.
 */
export function stageHarness(
  files: Record<string, string>,
  analyzer: Analyzer,
  options?: StageHarnessOptions,
): StageHarnessResult {
  const proj = makeProject(files, options?.tsconfig);
  try {
    const loaded = loadProject({ cwd: proj.dir, paths: options?.paths });
    const texts = new Map<string, string>();
    const fileMap = new Map<string, string>();

    for (const sf of loaded.program.getSourceFiles()) {
      const normalized = toPosixPath(sf.fileName);
      texts.set(normalized, sf.text);
    }

    for (const [relPath, content] of Object.entries(files)) {
      const absPath = toPosixPath(path.resolve(loaded.cwd, relPath));
      const relPosix = toRelativePosixPath(loaded.cwd, absPath);
      fileMap.set(relPosix, absPath);
      if (!texts.has(absPath)) {
        texts.set(absPath, content);
      }
    }

    const ctx: StageContext = {
      ts: loaded.ts,
      program: loaded.program,
      checker: loaded.program.getTypeChecker(),
      eligible: loaded.eligible,
      inScope: loaded.inScope,
      text: (file: string): string => {
        const normalized = toPosixPath(file);
        const cached = texts.get(normalized);
        if (cached !== undefined) return cached;
        const disk = readFileSync(file, "utf8");
        texts.set(normalized, disk);
        return disk;
      },
    };

    const { units, findings } = analyzer(ctx);

    const applyUnits = (): Record<string, string> => {
      const editsByFile = new Map<string, Edit[]>();
      for (const unit of units) {
        for (const edit of unit.edits) {
          const normalized = toPosixPath(edit.file);
          const list = editsByFile.get(normalized);
          if (list !== undefined) {
            list.push(edit);
          } else {
            editsByFile.set(normalized, [edit]);
          }
        }
      }

      const result: Record<string, string> = {};
      for (const [relPosix, absPath] of fileMap.entries()) {
        const original = texts.get(absPath) ?? "";
        const fileEdits = editsByFile.get(absPath);
        result[relPosix] =
          fileEdits !== undefined && fileEdits.length > 0
            ? applyEdits(original, fileEdits)
            : original;
      }

      for (const [absPath, fileEdits] of editsByFile.entries()) {
        const relPosix = toRelativePosixPath(loaded.cwd, absPath);
        if (!(relPosix in result)) {
          const original = texts.get(absPath) ?? "";
          result[relPosix] = applyEdits(original, fileEdits);
        }
      }

      return result;
    };

    return {
      units,
      findings,
      cwd: loaded.cwd,
      fileMap,
      applyUnits,
    };
  } finally {
    proj.cleanup();
  }
}
