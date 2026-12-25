import path from "node:path";
import { CodemodError } from "./errors.js";
import {
  parseTsconfig,
  resolveConfigPath,
  safeRealpath,
  toRelativePosixPath,
} from "./project.js";
import { loadTs } from "./ts-loader.js";
import type { AuditOptions, TsconfigAudit, TsconfigCheck } from "./types.js";

const REQUIRED_CHECKS = [
  "erasableSyntaxOnly",
  "verbatimModuleSyntax",
  "rewriteRelativeImportExtensions",
] as const;

/**
 * Audits a tsconfig file's effective compiler options (after `extends` resolution)
 * for erasable-syntax readiness without creating a `ts.Program` or modifying disk.
 */
export function auditTsconfig(options?: AuditOptions): TsconfigAudit {
  const ts = loadTs();
  const cwdReal = safeRealpath(path.resolve(options?.cwd ?? process.cwd()));
  const configPath = resolveConfigPath(ts, cwdReal, options?.project);

  if (configPath === null) {
    throw new CodemodError("PROJECT_NOT_FOUND", "No tsconfig.json found");
  }

  const parsed = parseTsconfig(ts, cwdReal, configPath, { ignoreNoInputs: true });

  const checks: TsconfigCheck[] = [];
  for (const id of REQUIRED_CHECKS) {
    const raw = parsed.options[id];
    const actual: boolean | null = typeof raw === "boolean" ? raw : null;
    const passed = actual === true;
    const message = passed ? "enabled" : actual === false ? "set to false" : "not set";
    checks.push({
      id,
      required: true,
      passed,
      actual,
      expected: true,
      message,
      fix: `Set "compilerOptions.${id}": true`,
    });
  }

  const advisories: string[] = [];
  if (parsed.options.allowImportingTsExtensions === true) {
    advisories.push(
      "allowImportingTsExtensions is set; rewriteRelativeImportExtensions is the recommended replacement",
    );
  }

  return {
    schemaVersion: 1,
    configPath: toRelativePosixPath(cwdReal, configPath),
    ready: checks.every((check) => check.passed),
    checks,
    advisories,
  };
}
