#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CodemodError, EXIT_CODES, toCodemodError } from "./errors.js";
import { HELP_TEXT } from "./help.js";
import type { CodemodReport, RunOptions, TransformName, TsconfigAudit } from "./types.js";
import { VERSION } from "./version.js";

export interface CliIo {
  stdout(chunk: string): void;
  stderr(chunk: string): void;
  cwd?: string;
}

const DEFAULT_IO: CliIo = {
  stdout(chunk: string): void {
    process.stdout.write(chunk);
  },
  stderr(chunk: string): void {
    process.stderr.write(chunk);
  },
};

const ALL_TRANSFORMS: readonly TransformName[] = [
  "enums",
  "parameter-properties",
  "angle-bracket-assertions",
];
const TRANSFORM_SET: ReadonlySet<string> = new Set<string>(ALL_TRANSFORMS);
const UNSIGNED_INT_RE = /^\d+$/;

function singleLineMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  const oneLine = raw.replace(/\s*[\r\n]+\s*/g, " ").trim();
  return oneLine.length > 0 ? oneLine : fallback;
}

function parseTransformFlags(rawTransforms: readonly string[]): TransformName[] {
  const selected = new Set<TransformName>();
  for (const entry of rawTransforms) {
    const parts = entry.split(",");
    for (const part of parts) {
      const name = part.trim();
      if (name.length === 0 || !TRANSFORM_SET.has(name)) {
        throw new CodemodError(
          "USAGE",
          `Unknown transform '${name}'; expected one of: ${ALL_TRANSFORMS.join(", ")}`,
        );
      }
      selected.add(name as TransformName);
    }
  }
  return ALL_TRANSFORMS.filter((name) => selected.has(name));
}

function parseContextFlag(rawContext: string): number {
  if (!UNSIGNED_INT_RE.test(rawContext)) {
    throw new CodemodError(
      "USAGE",
      `Invalid value '${rawContext}' for '--context'; expected an integer between 0 and 50`,
    );
  }
  const value = Number(rawContext);
  if (!Number.isSafeInteger(value) || value < 0 || value > 50) {
    throw new CodemodError(
      "USAGE",
      `Invalid value '${rawContext}' for '--context'; expected an integer between 0 and 50`,
    );
  }
  return value;
}

function formatAuditJson(
  audit: TsconfigAudit,
  exitCode: number,
): Record<string, unknown> {
  return {
    schemaVersion: audit.schemaVersion,
    ok: exitCode === EXIT_CODES.OK,
    exitCode,
    configPath: audit.configPath,
    ready: audit.ready,
    checks: audit.checks,
    advisories: audit.advisories,
  };
}

function formatReportJson(
  report: CodemodReport,
  exitCode: number,
): Record<string, unknown> {
  return {
    schemaVersion: report.schemaVersion,
    ok: exitCode === EXIT_CODES.OK,
    exitCode,
    tool: report.tool,
    mode: report.mode,
    project: report.project,
    summary: report.summary,
    files: report.files,
    warnings: report.warnings,
    remainingViolations: report.remainingViolations,
  };
}

function formatAuditHuman(audit: TsconfigAudit): string {
  const lines: string[] = [audit.configPath];
  let failedCount = 0;

  for (const check of audit.checks) {
    if (check.passed) {
      lines.push(`  [pass] ${check.id}`);
    } else {
      failedCount++;
      lines.push(`  [fail] ${check.id} \u2014 ${check.message}; ${check.fix}`);
    }
  }

  for (const advisory of audit.advisories) {
    lines.push(`  note: ${advisory}`);
  }

  if (audit.ready) {
    lines.push(`ready: all ${audit.checks.length} checks passed`);
  } else {
    lines.push(`not ready: ${failedCount} of ${audit.checks.length} checks failed`);
  }

  return `${lines.join("\n")}\n`;
}

export async function main(
  argv: readonly string[],
  io: CliIo = DEFAULT_IO,
): Promise<number> {
  // Options end at `--`; --help / --version take precedence over everything else.
  const endOfOptions = argv.indexOf("--");
  const optionTokens = endOfOptions === -1 ? argv : argv.slice(0, endOfOptions);

  if (optionTokens.includes("--help") || optionTokens.includes("-h")) {
    io.stdout(`${HELP_TEXT}\n`);
    return EXIT_CODES.OK;
  }
  if (optionTokens.includes("--version") || optionTokens.includes("-v")) {
    io.stdout(`${VERSION}\n`);
    return EXIT_CODES.OK;
  }

  let jsonMode = optionTokens.includes("--json");

  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: [...argv],
        strict: true,
        allowPositionals: true,
        tokens: true,
        options: {
          "dry-run": { type: "boolean" },
          write: { type: "boolean" },
          "check-tsconfig": { type: "boolean" },
          project: { type: "string", short: "p" },
          transform: { type: "string", short: "t", multiple: true },
          "no-verify": { type: "boolean" },
          context: { type: "string" },
          "fail-on-skip": { type: "boolean" },
          "fail-on-changes": { type: "boolean" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
          version: { type: "boolean", short: "v" },
        },
      });
    } catch (error: unknown) {
      throw new CodemodError(
        "USAGE",
        singleLineMessage(error, "Invalid command-line arguments"),
      );
    }

    jsonMode = Boolean(parsed.values.json);

    // Reject repeated non-repeatable options (only --transform / -t is repeatable).
    const seen = new Set<string>();
    for (const token of parsed.tokens) {
      if (token.kind !== "option") continue;
      if (token.name === "transform") continue;
      if (seen.has(token.name)) {
        throw new CodemodError(
          "USAGE",
          `Option '--${token.name}' cannot be specified more than once`,
        );
      }
      seen.add(token.name);
    }

    const dryRun = Boolean(parsed.values["dry-run"]);
    const write = Boolean(parsed.values.write);
    const checkTsconfig = Boolean(parsed.values["check-tsconfig"]);
    const rawTransforms = parsed.values.transform;

    if (write && dryRun) {
      throw new CodemodError(
        "USAGE",
        "Options '--write' and '--dry-run' cannot be used together",
      );
    }
    if (checkTsconfig && write) {
      throw new CodemodError(
        "USAGE",
        "Options '--check-tsconfig' and '--write' cannot be used together",
      );
    }
    if (checkTsconfig && rawTransforms !== undefined) {
      throw new CodemodError(
        "USAGE",
        "Options '--check-tsconfig' and '--transform' cannot be used together",
      );
    }

    const project = parsed.values.project;
    if (project !== undefined && project.trim() === "") {
      throw new CodemodError("USAGE", "Option '--project' must be a non-empty path");
    }

    const contextLines =
      parsed.values.context !== undefined
        ? parseContextFlag(parsed.values.context)
        : undefined;

    const transforms =
      rawTransforms !== undefined ? parseTransformFlags(rawTransforms) : undefined;

    const cwd = io.cwd ?? process.cwd();
    const { auditTsconfig, runCodemod } = await import("./index.js");

    if (checkTsconfig) {
      const audit = auditTsconfig({
        cwd,
        ...(project !== undefined ? { project } : {}),
      });
      const exitCode = audit.ready ? EXIT_CODES.OK : EXIT_CODES.FINDINGS;
      if (jsonMode) {
        io.stdout(`${JSON.stringify(formatAuditJson(audit, exitCode), null, 2)}\n`);
      } else {
        io.stdout(formatAuditHuman(audit));
      }
      return exitCode;
    }

    const runOptions: RunOptions = {
      cwd,
      write,
      verify: !parsed.values["no-verify"],
      ...(project !== undefined ? { project } : {}),
      ...(parsed.positionals.length > 0 ? { paths: parsed.positionals } : {}),
      ...(transforms !== undefined ? { transforms } : {}),
      ...(contextLines !== undefined ? { contextLines } : {}),
    };

    const report = runCodemod(runOptions);
    const hasSkipsOrManual = report.summary.skipped > 0 || report.summary.manual > 0;
    const totalChanges =
      report.summary.changes.enums +
      report.summary.changes["parameter-properties"] +
      report.summary.changes["angle-bracket-assertions"];
    const hasChanges = report.summary.filesChanged > 0 || totalChanges > 0;

    const failFindings =
      (Boolean(parsed.values["fail-on-skip"]) && hasSkipsOrManual) ||
      (Boolean(parsed.values["fail-on-changes"]) && hasChanges);
    const exitCode = failFindings ? EXIT_CODES.FINDINGS : EXIT_CODES.OK;

    if (jsonMode) {
      io.stdout(`${JSON.stringify(formatReportJson(report, exitCode), null, 2)}\n`);
    } else {
      const { renderHuman } = await import("./report.js");
      const rendered = renderHuman(report, { write });
      if (rendered.stdout.length > 0) {
        io.stdout(rendered.stdout);
      }
      if (rendered.stderr.length > 0) {
        io.stderr(rendered.stderr);
      }
    }

    return exitCode;
  } catch (error: unknown) {
    const codemodError = toCodemodError(error);
    const exitCode = codemodError.exitCode;
    if (jsonMode) {
      io.stdout(
        `${JSON.stringify(
          {
            schemaVersion: 1,
            ok: false,
            exitCode,
            error: {
              code: codemodError.code,
              message: codemodError.message,
            },
          },
          null,
          2,
        )}\n`,
      );
    } else {
      io.stderr(`erasable-codemod: ${codemodError.message}\n`);
    }
    return exitCode;
  }
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      const codemodError = toCodemodError(err);
      process.stderr.write(`erasable-codemod: ${codemodError.message}\n`);
      process.exitCode = EXIT_CODES.INTERNAL;
    });
}
