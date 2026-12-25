import { CodemodError } from "./errors.js";

type OpKind = "equal" | "delete" | "insert";

interface DiffOp {
  readonly kind: OpKind;
  readonly oldIndex: number;
  readonly newIndex: number;
  readonly line: string;
}

interface Hunk {
  readonly start: number;
  readonly end: number;
}

function validateContextLines(contextLines: number): void {
  if (
    typeof contextLines !== "number" ||
    !Number.isInteger(contextLines) ||
    contextLines < 0 ||
    contextLines > 50
  ) {
    throw new CodemodError(
      "USAGE",
      `Invalid contextLines: ${String(contextLines)}; expected an integer between 0 and 50`,
    );
  }
}

/**
 * Splits `text` on `\n`, keeping any trailing `\r` inside line content and
 * retaining each line's terminating `\n` (so `lines.join("") === text`).
 */
function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const raw = text.split("\n");
  const endsWithNewline = text.endsWith("\n");
  const count = endsWithNewline ? raw.length - 1 : raw.length;
  const lines: string[] = [];
  for (let i = 0; i < count; i++) {
    const part = raw[i] ?? "";
    lines.push(i < count - 1 || endsWithNewline ? `${part}\n` : part);
  }
  return lines;
}

function myersMiddle(a: readonly string[], b: readonly string[]): OpKind[] {
  const an = a.length;
  const bm = b.length;

  if (an === 0) return Array.from({ length: bm }, () => "insert");
  if (bm === 0) return Array.from({ length: an }, () => "delete");

  const max = an + bm;
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];

  let foundD = max;
  let done = false;

  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (d === 0) {
        x = 0;
      } else if (k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))) {
        x = v[offset + k + 1] ?? 0;
      } else {
        x = (v[offset + k - 1] ?? 0) + 1;
      }

      let y = x - k;
      while (x < an && y < bm && a[x] === b[y]) {
        x++;
        y++;
      }

      v[offset + k] = x;

      if (x === an && y === bm) {
        foundD = d;
        done = true;
        break;
      }
    }

    if (done) break;

    const snap = new Int32Array(d + 1);
    for (let i = 0; i <= d; i++) {
      snap[i] = v[offset + (-d + 2 * i)] ?? 0;
    }
    trace.push(snap);
  }

  const rawMid: OpKind[] = [];
  let x = an;
  let y = bm;

  for (let d = foundD; d >= 1; d--) {
    const prev = trace[d - 1];
    const getPrev = (kp: number): number => prev?.[(kp + d - 1) >> 1] ?? 0;
    const k = x - y;
    const prevK =
      k === -d || (k !== d && getPrev(k - 1) < getPrev(k + 1)) ? k + 1 : k - 1;
    const prevX = getPrev(prevK);
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      rawMid.push("equal");
      x--;
      y--;
    }

    rawMid.push(x === prevX ? "insert" : "delete");
    x = prevX;
    y = prevY;
  }

  while (x > 0 && y > 0) {
    rawMid.push("equal");
    x--;
    y--;
  }

  rawMid.reverse();
  return rawMid;
}

function myersDiff(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  const n = oldLines.length;
  const m = newLines.length;

  let prefix = 0;
  while (prefix < n && prefix < m && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    oldLines[n - 1 - suffix] === newLines[m - 1 - suffix]
  ) {
    suffix++;
  }

  const mid = myersMiddle(
    oldLines.slice(prefix, n - suffix),
    newLines.slice(prefix, m - suffix),
  );

  // Normalize so deletes precede inserts within every contiguous change block.
  const ordered: OpKind[] = [];
  for (let i = 0; i < prefix; i++) ordered.push("equal");

  let pendingInserts = 0;
  for (const kind of mid) {
    if (kind === "equal") {
      for (let i = 0; i < pendingInserts; i++) ordered.push("insert");
      pendingInserts = 0;
      ordered.push("equal");
    } else if (kind === "delete") {
      ordered.push("delete");
    } else {
      pendingInserts++;
    }
  }
  for (let i = 0; i < pendingInserts; i++) ordered.push("insert");
  for (let i = 0; i < suffix; i++) ordered.push("equal");

  const ops: DiffOp[] = [];
  let oi = 0;
  let ni = 0;
  for (const kind of ordered) {
    if (kind === "equal") {
      ops.push({ kind, oldIndex: oi, newIndex: ni, line: oldLines[oi] ?? "" });
      oi++;
      ni++;
    } else if (kind === "delete") {
      ops.push({ kind, oldIndex: oi, newIndex: ni, line: oldLines[oi] ?? "" });
      oi++;
    } else {
      ops.push({ kind, oldIndex: oi, newIndex: ni, line: newLines[ni] ?? "" });
      ni++;
    }
  }

  return ops;
}

function buildHunks(ops: readonly DiffOp[], contextLines: number): Hunk[] {
  const hunks: Hunk[] = [];
  let i = 0;

  while (i < ops.length) {
    if (ops[i]?.kind === "equal") {
      i++;
      continue;
    }

    const changeStart = i;
    while (i < ops.length && ops[i]?.kind !== "equal") {
      i++;
    }
    const changeEnd = i;

    const start = Math.max(0, changeStart - contextLines);
    const end = Math.min(ops.length, changeEnd + contextLines);

    const last = hunks[hunks.length - 1];
    if (last !== undefined && start <= last.end) {
      hunks[hunks.length - 1] = { start: last.start, end };
    } else {
      hunks.push({ start, end });
    }
  }

  return hunks;
}

function formatRange(start0: number, count: number): string {
  if (count === 0) return `${start0},0`;
  if (count === 1) return `${start0 + 1}`;
  return `${start0 + 1},${count}`;
}

/**
 * Computes a deterministic GNU-style unified diff between `before` and `after`.
 * Returns `""` when `before === after`.
 */
export function createUnifiedDiff(
  path: string,
  before: string,
  after: string,
  contextLines = 3,
): string {
  validateContextLines(contextLines);
  if (before === after) return "";

  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  const ops = myersDiff(oldLines, newLines);
  const hunks = buildHunks(ops, contextLines);

  const out: string[] = [`--- a/${path}\n`, `+++ b/${path}\n`];

  for (const hunk of hunks) {
    const first = ops[hunk.start];
    if (first === undefined) continue;

    let oldCount = 0;
    let newCount = 0;
    for (let i = hunk.start; i < hunk.end; i++) {
      const op = ops[i];
      if (op === undefined) continue;
      if (op.kind !== "insert") oldCount++;
      if (op.kind !== "delete") newCount++;
    }

    out.push(
      `@@ -${formatRange(first.oldIndex, oldCount)} +${formatRange(first.newIndex, newCount)} @@\n`,
    );

    for (let i = hunk.start; i < hunk.end; i++) {
      const op = ops[i];
      if (op === undefined) continue;
      const prefix = op.kind === "equal" ? " " : op.kind === "delete" ? "-" : "+";
      if (op.line.endsWith("\n")) {
        out.push(`${prefix}${op.line}`);
      } else {
        out.push(`${prefix}${op.line}\n\\ No newline at end of file\n`);
      }
    }
  }

  return out.join("");
}
