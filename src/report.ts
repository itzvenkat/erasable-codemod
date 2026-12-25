import type {
  Change,
  CodemodReport,
  FileReport,
  Finding,
  Summary,
  TransformName,
} from "./types.js";
import { VERSION } from "./version.js";

/** Ordinal string comparator (locale-independent). */
export function compareOrdinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Builds a stable positional unit id: `${relPath}#${transform}@${line}:${column}`. */
export function makeUnitId(
  relPath: string,
  transform: TransformName,
  line: number,
  column: number,
): string {
  return `${relPath}#${transform}@${line}:${column}`;
}

export interface FileReportInput {
  readonly path: string;
  readonly changed: boolean;
  readonly written: boolean;
  readonly changes: readonly Change[];
  readonly skipped: readonly Finding[];
  readonly manual: readonly Finding[];
  readonly diff?: string;
}

export interface BuildReportInput {
  readonly mode: "dry-run" | "write";
  readonly typescriptVersion: string;
  readonly configPath: string | null;
  readonly fileCount: number;
  readonly filesScanned: number;
  readonly files: readonly FileReportInput[];
  readonly warnings: readonly Finding[];
  readonly verifyRollbacks: number;
  readonly remainingViolations: number;
}

export interface RenderHumanOptions {
  readonly write?: boolean;
}

export interface RenderHumanResult {
  readonly stdout: string;
  readonly stderr: string;
}

function compareChanges(a: Change, b: Change): number {
  return (
    a.line - b.line ||
    a.column - b.column ||
    compareOrdinal(a.transform, b.transform) ||
    compareOrdinal(a.unitId, b.unitId)
  );
}

function compareFindings(a: Finding, b: Finding): number {
  return (
    a.line - b.line ||
    a.column - b.column ||
    compareOrdinal(a.code, b.code) ||
    compareOrdinal(a.message, b.message)
  );
}

function cloneFinding(finding: Finding): Finding {
  const cloned: Finding = {
    code: finding.code,
    severity: finding.severity,
    message: finding.message,
    line: finding.line,
    column: finding.column,
    endLine: finding.endLine,
    endColumn: finding.endColumn,
  };
  const ordered: Finding = {
    code: cloned.code,
    severity: cloned.severity,
    message: cloned.message,
    ...(finding.hint !== undefined ? { hint: finding.hint } : {}),
    ...(finding.transform !== undefined ? { transform: finding.transform } : {}),
    ...(finding.symbol !== undefined ? { symbol: finding.symbol } : {}),
    line: cloned.line,
    column: cloned.column,
    endLine: cloned.endLine,
    endColumn: cloned.endColumn,
  };
  return ordered;
}

function cloneChange(change: Change): Change {
  const uniqueAlsoEdits = [...new Set(change.alsoEdits)].sort(compareOrdinal);
  return {
    transform: change.transform,
    unitId: change.unitId,
    ...(change.symbol !== undefined ? { symbol: change.symbol } : {}),
    description: change.description,
    line: change.line,
    column: change.column,
    alsoEdits: uniqueAlsoEdits,
  };
}

/** Assembles a deterministic `CodemodReport` with ordinal sorting and summary counts. */
export function buildReport(state: BuildReportInput): CodemodReport {
  const kept = state.files
    .filter(
      (f) =>
        f.changed || f.changes.length > 0 || f.skipped.length > 0 || f.manual.length > 0,
    )
    .slice()
    .sort((a, b) => compareOrdinal(a.path, b.path));

  const changeCounts: Record<TransformName, number> = {
    enums: 0,
    "parameter-properties": 0,
    "angle-bracket-assertions": 0,
  };
  let filesChanged = 0;
  let filesWritten = 0;
  let skippedCount = 0;
  let manualCount = 0;

  const files: FileReport[] = [];
  for (const input of kept) {
    const changes = input.changes.map(cloneChange).sort(compareChanges);
    const skipped = input.skipped.map(cloneFinding).sort(compareFindings);
    const manual = input.manual.map(cloneFinding).sort(compareFindings);
    const written = state.mode === "write" && input.written;

    if (input.changed) {
      filesChanged++;
    }
    if (written) {
      filesWritten++;
    }
    for (const change of changes) {
      changeCounts[change.transform]++;
    }
    for (const finding of skipped) {
      if (finding.severity !== "info") {
        skippedCount++;
      }
    }
    manualCount += manual.length;

    const fileReport: FileReport = {
      path: input.path,
      changed: input.changed,
      written,
      changes,
      skipped,
      manual,
      ...(input.changed && input.diff !== undefined ? { diff: input.diff } : {}),
    };
    files.push(fileReport);
  }

  const warnings = state.warnings.map(cloneFinding).sort(compareFindings);

  const summary: Summary = {
    filesScanned: state.filesScanned,
    filesChanged,
    filesWritten,
    changes: changeCounts,
    skipped: skippedCount,
    manual: manualCount,
    verifyRollbacks: state.verifyRollbacks,
  };

  return {
    schemaVersion: 1,
    tool: {
      name: "erasable-codemod",
      version: VERSION,
      typescriptVersion: state.typescriptVersion,
    },
    mode: state.mode,
    project: {
      configPath: state.configPath,
      fileCount: state.fileCount,
    },
    summary,
    files,
    warnings,
    remainingViolations: state.remainingViolations,
  };
}

/** Renders a `CodemodReport` in human-readable format per API_CONTRACT §3.3. */
export function renderHuman(
  report: CodemodReport,
  options?: RenderHumanOptions,
): RenderHumanResult {
  const isWrite = options?.write ?? report.mode === "write";
  const header = isWrite
    ? `erasable-codemod: wrote ${report.summary.filesWritten} file(s)`
    : "erasable-codemod: dry-run (no files modified)";

  const summaryText = [
    header,
    `  files changed : ${report.summary.filesChanged}`,
    `  enums         : ${report.summary.changes.enums}`,
    `  param props   : ${report.summary.changes["parameter-properties"]}`,
    `  angle-brackets: ${report.summary.changes["angle-bracket-assertions"]}`,
    `  skipped       : ${report.summary.skipped}`,
    `  manual action : ${report.summary.manual}`,
  ].join("\n");

  const sortedFiles = report.files.slice().sort((a, b) => compareOrdinal(a.path, b.path));

  let stdout: string;
  if (!isWrite) {
    const diffs: string[] = [];
    for (const file of sortedFiles) {
      if (file.changed && file.diff !== undefined && file.diff.length > 0) {
        diffs.push(file.diff);
      }
    }
    stdout = diffs.length > 0 ? `${diffs.join("")}\n${summaryText}\n` : `${summaryText}\n`;
  } else {
    const updatedLines: string[] = [];
    for (const file of sortedFiles) {
      if (file.changed) {
        updatedLines.push(`updated ${file.path}`);
      }
    }
    stdout =
      updatedLines.length > 0
        ? `${updatedLines.join("\n")}\n\n${summaryText}\n`
        : `${summaryText}\n`;
  }

  const stderrLines: string[] = [];
  const warningLabel = report.project.configPath ?? "<project>";
  const sortedWarnings = report.warnings
    .slice()
    .sort((a, b) => compareOrdinal(a.code, b.code) || compareOrdinal(a.message, b.message));
  for (const warning of sortedWarnings) {
    stderrLines.push(
      `${warningLabel}:${warning.line}:${warning.column}: ${warning.severity} ${warning.code}: ${warning.message}`,
    );
  }

  const fileIssues: { readonly path: string; readonly finding: Finding }[] = [];
  for (const file of sortedFiles) {
    for (const finding of file.skipped) {
      fileIssues.push({ path: file.path, finding });
    }
    for (const finding of file.manual) {
      fileIssues.push({ path: file.path, finding });
    }
  }
  fileIssues.sort(
    (a, b) =>
      compareOrdinal(a.path, b.path) ||
      a.finding.line - b.finding.line ||
      a.finding.column - b.finding.column ||
      compareOrdinal(a.finding.code, b.finding.code) ||
      compareOrdinal(a.finding.message, b.finding.message),
  );
  for (const { path, finding } of fileIssues) {
    stderrLines.push(
      `${path}:${finding.line}:${finding.column}: ${finding.severity} ${finding.code}: ${finding.message}`,
    );
  }

  const stderr = stderrLines.length > 0 ? `${stderrLines.join("\n")}\n` : "";
  return { stdout, stderr };
}
