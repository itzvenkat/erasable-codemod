import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const TSCONFIG_PATH = path.join(REPO_ROOT, "tsconfig.json");

function toPosix(filePath: string): string {
  return filePath.replaceAll(path.sep, "/");
}

function formatDiagnostics(diagnostics: readonly ts.Diagnostic[]): string[] {
  return diagnostics.map((diag) => {
    const message = ts.flattenDiagnosticMessageText(diag.messageText, "\n");
    if (diag.file && diag.start !== undefined) {
      const { line, character } = diag.file.getLineAndCharacterOfPosition(diag.start);
      const rel = toPosix(path.relative(REPO_ROOT, diag.file.fileName));
      return `${rel}:${line + 1}:${character + 1}: TS${diag.code} ${message}`;
    }
    return `TS${diag.code} ${message}`;
  });
}

describe("self-hosting erasableSyntaxOnly check", () => {
  it("compiles src/ and tests/ cleanly with erasableSyntaxOnly enabled", () => {
    const readResult = ts.readConfigFile(TSCONFIG_PATH, (file) => ts.sys.readFile(file));
    expect(
      readResult.error ? formatDiagnostics([readResult.error]) : [],
    ).toEqual([]);

    const parsed = ts.parseJsonConfigFileContent(
      readResult.config,
      ts.sys,
      REPO_ROOT,
      {
        erasableSyntaxOnly: true,
        noEmit: true,
      },
      TSCONFIG_PATH,
    );

    expect(formatDiagnostics(parsed.errors)).toEqual([]);
    expect(parsed.options.erasableSyntaxOnly).toBe(true);

    const relFiles = parsed.fileNames.map((fileName) => toPosix(path.relative(REPO_ROOT, fileName)));
    expect(relFiles.some((f) => f.startsWith("src/"))).toBe(true);
    expect(relFiles.some((f) => f.startsWith("tests/"))).toBe(true);
    expect(relFiles).toContain("vitest.config.ts");

    const program = ts.createProgram({
      rootNames: parsed.fileNames,
      options: parsed.options,
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    const formatted = formatDiagnostics(diagnostics);

    expect(formatted, formatted.join("\n")).toEqual([]);
  }, 30_000);
});
