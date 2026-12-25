import type { ErrorCode } from "./types.js";

export const EXIT_CODES: Readonly<{
  OK: 0;
  FINDINGS: 1;
  USAGE: 2;
  PROJECT: 3;
  INTERNAL: 4;
}> = Object.freeze({ OK: 0, FINDINGS: 1, USAGE: 2, PROJECT: 3, INTERNAL: 4 } as const);

function exitCodeFor(code: ErrorCode): 2 | 3 | 4 {
  switch (code) {
    case "USAGE":
    case "PATH_NOT_FOUND":
      return EXIT_CODES.USAGE;
    case "PROJECT_NOT_FOUND":
    case "PROJECT_INVALID":
      return EXIT_CODES.PROJECT;
    case "IO_ERROR":
    case "INTERNAL":
      return EXIT_CODES.INTERNAL;
  }
}

export class CodemodError extends Error {
  readonly code: ErrorCode;
  readonly exitCode: 2 | 3 | 4;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "CodemodError";
    this.code = code;
    this.exitCode = exitCodeFor(code);
  }
}

/** Wraps an arbitrary thrown value as a `CodemodError` (`INTERNAL` unless it already is one). */
export function toCodemodError(error: unknown): CodemodError {
  if (error instanceof CodemodError) return error;
  const raw = error instanceof Error ? error.message : String(error);
  const oneLine = raw.replace(/\s*[\r\n]+\s*/g, " ").trim();
  return new CodemodError("INTERNAL", oneLine.length > 0 ? oneLine : "Unknown internal error");
}
