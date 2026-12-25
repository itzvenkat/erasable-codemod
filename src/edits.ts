import { CodemodError } from "./errors.js";
import type { Edit } from "./units.js";

/** Single-file text edit span; offsets refer to the input text. */
export type TextEdit = Pick<Edit, "start" | "end" | "text">;

interface IndexedEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly index: number;
}

interface OffsetSegment {
  readonly origStart: number;
  readonly origEnd: number;
  readonly newStart: number;
  readonly newEnd: number;
}

function sortEdits(edits: readonly TextEdit[]): IndexedEdit[] {
  const indexed: IndexedEdit[] = [];
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (edit === undefined) continue;
    if (
      !Number.isInteger(edit.start) ||
      !Number.isInteger(edit.end) ||
      edit.start < 0 ||
      edit.end < edit.start
    ) {
      throw new CodemodError(
        "INTERNAL",
        `Invalid edit range: [${edit.start}, ${edit.end})`,
      );
    }
    indexed.push({ start: edit.start, end: edit.end, text: edit.text, index: i });
  }
  indexed.sort((a, b) => a.start - b.start || a.end - b.end || a.index - b.index);
  return indexed;
}

function validateAndSortEdits(edits: readonly TextEdit[]): IndexedEdit[] {
  const sorted = sortEdits(edits);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    if (prev !== undefined && curr !== undefined && prev.end > curr.start) {
      throw new CodemodError(
        "INTERNAL",
        `Overlapping edits: [${prev.start}, ${prev.end}) and [${curr.start}, ${curr.end})`,
      );
    }
  }
  return sorted;
}

/**
 * Throws `CodemodError` (`INTERNAL`) if any edit range is invalid or if two
 * edits overlap. Adjacent edits and multiple zero-width inserts at the same
 * offset are allowed.
 */
export function assertNoOverlap(edits: readonly TextEdit[]): void {
  validateAndSortEdits(edits);
}

/**
 * Validates and applies edits to `text`. Equivalent to splicing in descending
 * `start` order; equal-position zero-width inserts preserve their input order.
 */
export function applyEdits(text: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) return text;
  const sorted = validateAndSortEdits(edits);
  for (const edit of sorted) {
    if (edit.end > text.length) {
      throw new CodemodError(
        "INTERNAL",
        `Edit range [${edit.start}, ${edit.end}) exceeds text length ${text.length}`,
      );
    }
  }

  const parts: string[] = [];
  let cursor = 0;
  for (const edit of sorted) {
    if (edit.start > cursor) {
      parts.push(text.slice(cursor, edit.start));
    }
    if (edit.text.length > 0) {
      parts.push(edit.text);
    }
    cursor = edit.end;
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts.join("");
}

/** Returns the first newline sequence in `text` (`"\r\n"` or `"\n"`), defaulting to `"\n"`. */
export function detectNewline(text: string): "\n" | "\r\n" {
  const idx = text.indexOf("\n");
  if (idx > 0 && text.charCodeAt(idx - 1) === 13) {
    return "\r\n";
  }
  return "\n";
}

/** Returns `true` if `text` starts with a UTF-8 BOM (`\uFEFF`). */
export function hasBom(text: string): boolean {
  return text.length > 0 && text.charCodeAt(0) === 0xfeff;
}

/** Returns the leading spaces/tabs of the line containing `pos` (BOM excluded). */
export function indentOf(text: string, pos: number): string {
  const clamped = Math.max(0, Math.min(pos, text.length));
  let lineStart = clamped === 0 ? 0 : text.lastIndexOf("\n", clamped - 1) + 1;
  if (lineStart === 0 && hasBom(text)) {
    lineStart = 1;
  }
  let end = lineStart;
  while (end < text.length) {
    const ch = text.charCodeAt(end);
    if (ch !== 0x20 && ch !== 0x09) break;
    end++;
  }
  return text.slice(lineStart, end);
}

function leadingWhitespace(line: string): string {
  let end = 0;
  while (end < line.length) {
    const ch = line.charCodeAt(end);
    if (ch !== 0x20 && ch !== 0x09) break;
    end++;
  }
  return line.slice(0, end);
}

function leadingSpaces(ws: string): string {
  let end = 0;
  while (end < ws.length && ws.charCodeAt(end) === 0x20) {
    end++;
  }
  return ws.slice(0, end);
}

function unitFromIndent(ws: string): string {
  if (ws.startsWith("\t")) return "\t";
  return leadingSpaces(ws);
}

function isJsDocContinuation(trimmed: string): boolean {
  return /^\*(?:\s|\/|$)/.test(trimmed);
}

function detectIndentFromSnippet(snippet: string, knownBaseIndent?: string): string | undefined {
  const normalized = hasBom(snippet) ? snippet.slice(1) : snippet;
  const rawLines = normalized.split("\n");
  const candidates: string[] = [];

  for (const rawLine of rawLines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const indent = leadingWhitespace(line);
    const trimmed = line.slice(indent.length);
    if (trimmed.length === 0) continue;
    if (isJsDocContinuation(trimmed)) continue;
    candidates.push(indent);
  }

  if (candidates.length === 0) return undefined;

  let base: string;
  if (knownBaseIndent !== undefined) {
    base = knownBaseIndent;
  } else {
    const first = candidates[0] ?? "";
    const last = candidates[candidates.length - 1] ?? "";
    if (first.length > 0) {
      base = first;
    } else if (last.length > 0) {
      base = last;
    } else {
      base = "";
    }
  }

  for (const indent of candidates) {
    if (indent.length > base.length && indent.startsWith(base)) {
      const diff = indent.slice(base.length);
      const unit = unitFromIndent(diff);
      if (unit.length > 0) return unit;
    }
  }

  if (knownBaseIndent === undefined && base.length > 0) {
    const unit = unitFromIndent(base);
    if (unit.length > 0) return unit;
  }

  return undefined;
}

function detectFirstIndentedLineUnit(text: string): string | undefined {
  const normalized = hasBom(text) ? text.slice(1) : text;
  const rawLines = normalized.split("\n");
  for (const rawLine of rawLines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const indent = leadingWhitespace(line);
    if (indent.length === 0) continue;
    const trimmed = line.slice(indent.length);
    if (trimmed.length === 0) continue;
    if (isJsDocContinuation(trimmed)) continue;
    const unit = unitFromIndent(indent);
    if (unit.length > 0) return unit;
  }
  return undefined;
}

/**
 * Detects a single indentation unit (e.g. `"\t"`, `"  "`, `"    "`).
 * Checks `enclosingHint` first (string snippet or `{ start, end }` span in `text`),
 * then falls back to the first indented line in `text`, then two spaces.
 */
export function detectIndentUnit(
  text: string,
  enclosingHint?: string | { start: number; end: number },
): string {
  if (enclosingHint !== undefined) {
    const fromHint =
      typeof enclosingHint === "string"
        ? detectIndentFromSnippet(enclosingHint)
        : detectIndentFromSnippet(
            text.slice(enclosingHint.start, enclosingHint.end),
            indentOf(text, enclosingHint.start),
          );
    if (fromHint !== undefined) return fromHint;
  }
  return detectFirstIndentedLineUnit(text) ?? "  ";
}

/**
 * Converts a UTF-16 code-unit `offset` into 1-based `{ line, column }`.
 * A leading UTF-8 BOM is not counted toward line or column positions.
 */
export function lineCol(text: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  const startOffset = hasBom(text) ? 1 : 0;
  let line = 1;
  let lineStart = startOffset;

  for (let i = startOffset; i < clamped; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      line++;
      lineStart = i + 1;
    } else if (ch === 13) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
        continue;
      }
      line++;
      lineStart = i + 1;
    }
  }

  return {
    line,
    column: Math.max(0, clamped - lineStart) + 1,
  };
}

function mapStageOffset(segments: readonly OffsetSegment[], offset: number): number {
  let lo = 0;
  let hi = segments.length - 1;
  let idx = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = segments[mid];
    if (seg !== undefined && seg.newStart <= offset) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (idx === -1) return offset;
  const seg = segments[idx];
  if (seg === undefined) return offset;
  if (offset < seg.newEnd) return seg.origStart;
  return seg.origEnd + (offset - seg.newEnd);
}

/** Maps post-edit UTF-16 offsets back to original text coordinates across composed stages. */
export class OffsetMap {
  private readonly stages: readonly (readonly OffsetSegment[])[];

  private constructor(stages: readonly (readonly OffsetSegment[])[]) {
    this.stages = stages;
  }

  static identity(): OffsetMap {
    return new OffsetMap([]);
  }

  static fromEdits(edits: readonly TextEdit[]): OffsetMap {
    const sorted = validateAndSortEdits(edits);
    if (sorted.length === 0) return OffsetMap.identity();

    const segments: OffsetSegment[] = [];
    let delta = 0;
    for (const edit of sorted) {
      const newStart = edit.start + delta;
      const newEnd = newStart + edit.text.length;
      segments.push({
        origStart: edit.start,
        origEnd: edit.end,
        newStart,
        newEnd,
      });
      delta = newEnd - edit.end;
    }
    return new OffsetMap([segments]);
  }

  /** Returns a new `OffsetMap` representing `this` stage followed by `next`. */
  compose(next: OffsetMap): OffsetMap {
    if (this.stages.length === 0) return next;
    if (next.stages.length === 0) return this;
    return new OffsetMap([...this.stages, ...next.stages]);
  }

  /**
   * Maps an offset in the final (post-edit) text back to the original text.
   * Offsets inside inserted or replaced text snap to the edit start.
   */
  toOriginal(offset: number): number {
    if (offset < 0) return 0;
    let pos = offset;
    for (let i = this.stages.length - 1; i >= 0; i--) {
      const stage = this.stages[i];
      if (stage !== undefined) {
        pos = mapStageOffset(stage, pos);
      }
    }
    return pos;
  }
}
