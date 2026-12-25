export { VERSION } from "./version.js";
export { EXIT_CODES, CodemodError } from "./errors.js";
export { runCodemod } from "./run.js";
export { transformSource } from "./transform-source.js";
export { createUnifiedDiff } from "./diff.js";
export { auditTsconfig } from "./audit.js";

export type {
  TransformName,
  Severity,
  FindingCode,
  ErrorCode,
  RunOptions,
  CodemodReport,
  FileReport,
  Change,
  Finding,
  Summary,
  TransformSourceInput,
  TransformSourceOptions,
  TransformSourceResult,
  AuditOptions,
  TsconfigAudit,
  TsconfigCheck,
} from "./types.js";
