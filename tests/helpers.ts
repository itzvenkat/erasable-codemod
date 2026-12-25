import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { expect } from "vitest";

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
