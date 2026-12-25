import type * as TS from "typescript";
import type { FindingCode, Severity, TransformName } from "./types.js";

/** Text edit; offsets are in the text analysed by the stage. */
export interface Edit {
  file: string;
  start: number;
  end: number;
  text: string;
}

export interface RawFinding {
  code: FindingCode;
  severity: Severity;
  message: string;
  hint?: string;
  transform?: TransformName;
  symbol?: string;
  file: string;
  /** Stage-local offsets; run.ts maps them to original line/column. */
  start: number;
  end: number;
}

export interface Unit {
  transform: TransformName;
  /** Anchor for unitId and Change.line/column. */
  primaryFile: string;
  primaryStart: number;
  symbol?: string;
  description: string;
  /** May span several files; all-or-none. */
  edits: Edit[];
}

/** Handed to every analyzer. */
export interface StageContext {
  ts: typeof TS;
  program: TS.Program;
  checker: TS.TypeChecker;
  /** Absolute normalized paths that may be edited. */
  eligible: ReadonlySet<string>;
  /** Positional path filter. */
  inScope(file: string): boolean;
  /** Current stage text. */
  text(file: string): string;
}

export interface AnalyzerResult {
  units: Unit[];
  findings: RawFinding[];
}

export type Analyzer = (ctx: StageContext) => AnalyzerResult;
