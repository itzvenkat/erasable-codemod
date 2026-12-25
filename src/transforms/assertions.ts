import type * as TS from "typescript";
import { applyEdits, type TextEdit } from "../edits.js";
import { toPosixPath } from "../project.js";
import type { AnalyzerResult, Edit, RawFinding, StageContext, Unit } from "../units.js";

function compareOrdinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isEligibleAssertionFile(file: string, sf: TS.SourceFile, ts: typeof TS): boolean {
  if (sf.languageVariant === ts.LanguageVariant.JSX) {
    return false;
  }
  const lower = file.toLowerCase();
  if (lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts")) {
    return false;
  }
  return lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts");
}

function isAssignmentOperator(kind: TS.SyntaxKind, ts: typeof TS): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

function startsWithStatementUnsafeToken(text: string, ts: typeof TS): boolean {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const first = scanner.scan();
  if (
    first === ts.SyntaxKind.OpenBraceToken ||
    first === ts.SyntaxKind.FunctionKeyword ||
    first === ts.SyntaxKind.ClassKeyword
  ) {
    return true;
  }
  if (first === ts.SyntaxKind.AsyncKeyword) {
    const second = scanner.scan();
    return second === ts.SyntaxKind.FunctionKeyword && !scanner.hasPrecedingLineBreak();
  }
  return false;
}

function hasLeadingLineBreakBeforeFirstToken(text: string, ts: typeof TS): boolean {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  scanner.scan();
  return scanner.hasPrecedingLineBreak();
}

function isAtStatementOrArrowStart(node: TS.Node, ts: typeof TS): boolean {
  let cur: TS.Node = node;
  while (cur.parent !== undefined) {
    const p = cur.parent;
    if (
      (ts.isAsExpression(p) ||
        ts.isSatisfiesExpression(p) ||
        ts.isNonNullExpression(p)) &&
      p.expression === cur
    ) {
      cur = p;
      continue;
    }
    return (
      (ts.isExpressionStatement(p) && p.expression === cur) ||
      (ts.isArrowFunction(p) && p.body === cur)
    );
  }
  return false;
}

function findGreaterThanEnd(node: TS.TypeAssertion, sf: TS.SourceFile, ts: typeof TS): number {
  const gt = node.getChildren(sf).find((child) => child.kind === ts.SyntaxKind.GreaterThanToken);
  return gt !== undefined ? gt.getEnd() : node.expression.getStart(sf);
}

/**
 * Returns `true` when replacing `node` (`<T>expr`) with `replacementText`
 * (`expr as T`) requires surrounding parentheses under `parent`.
 *
 * Implements the no-paren list from API_CONTRACT §4.3 and parenthesizes
 * everything else, plus statement-start / arrow-concise-body hazards and
 * ASI-breaking line breaks after `return` / `throw`.
 */
export function needsParens(
  node: TS.TypeAssertion,
  parent: TS.Node | undefined,
  replacementText: string,
  ts: typeof TS,
): boolean {
  if (parent === undefined) {
    return false;
  }

  // Direct nested assertion: outer assertion handles outer parenthesization
  // so `<A><B>x` becomes `x as B as A`.
  if (ts.isTypeAssertionExpression(parent) && parent.expression === node) {
    return false;
  }

  // Expression statement (unless starting with `{`, `function`, `class`, `async function`).
  if (ts.isExpressionStatement(parent) && parent.expression === node) {
    return startsWithStatementUnsafeToken(replacementText, ts);
  }

  // Arrow concise body (unless starting with `{`, `function`, `class`, `async function`).
  if (ts.isArrowFunction(parent) && parent.body === node) {
    return startsWithStatementUnsafeToken(replacementText, ts);
  }

  // Return / throw expression (wrap if leading comment + newline would trigger ASI).
  if (
    (ts.isReturnStatement(parent) || ts.isThrowStatement(parent)) &&
    parent.expression === node
  ) {
    return hasLeadingLineBreakBeforeFirstToken(replacementText, ts);
  }

  // Variable / property / parameter / binding initializers.
  if (
    (ts.isVariableDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent)) &&
    parent.initializer === node
  ) {
    return false;
  }

  // Assignment right-hand side.
  if (
    ts.isBinaryExpression(parent) &&
    isAssignmentOperator(parent.operatorToken.kind, ts) &&
    parent.right === node
  ) {
    return false;
  }

  // Call / `new` arguments.
  if (ts.isCallExpression(parent) && parent.arguments.includes(node)) {
    return false;
  }
  if (
    ts.isNewExpression(parent) &&
    parent.arguments !== undefined &&
    parent.arguments.includes(node)
  ) {
    return false;
  }

  // Array literal element.
  if (ts.isArrayLiteralExpression(parent)) {
    return false;
  }

  // Parenthesized expression.
  if (ts.isParenthesizedExpression(parent) && parent.expression === node) {
    return false;
  }

  // Template span.
  if (ts.isTemplateSpan(parent) && parent.expression === node) {
    return false;
  }

  // Spread element / object spread assignment.
  if (
    (ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent)) &&
    parent.expression === node
  ) {
    return false;
  }

  // `as` / `satisfies` / non-null operand.
  if (
    (ts.isAsExpression(parent) ||
      ts.isSatisfiesExpression(parent) ||
      ts.isNonNullExpression(parent)) &&
    parent.expression === node
  ) {
    return isAtStatementOrArrowStart(node, ts) && startsWithStatementUnsafeToken(replacementText, ts);
  }

  // Everything else (binary non-assignment, unary, conditional, member access,
  // export default, etc.) is parenthesized.
  return true;
}

function renderSubtreeSlice(
  subtree: TS.Node,
  spanStart: number,
  spanEnd: number,
  sf: TS.SourceFile,
  sourceText: string,
  ts: typeof TS,
): string {
  const innerEdits: TextEdit[] = [];

  const walk = (child: TS.Node): void => {
    if (ts.isTypeAssertionExpression(child)) {
      const start = child.getStart(sf);
      const end = child.getEnd();
      if (start >= spanStart && end <= spanEnd) {
        innerEdits.push({
          start: start - spanStart,
          end: end - spanStart,
          text: buildReplacement(child, sf, sourceText, ts),
        });
        return;
      }
    }
    ts.forEachChild(child, walk);
  };

  walk(subtree);

  const slice = sourceText.slice(spanStart, spanEnd);
  return innerEdits.length > 0 ? applyEdits(slice, innerEdits) : slice;
}

function buildReplacement(
  node: TS.TypeAssertion,
  sf: TS.SourceFile,
  sourceText: string,
  ts: typeof TS,
): string {
  const gtEnd = findGreaterThanEnd(node, sf, ts);
  const operandText = renderSubtreeSlice(
    node.expression,
    gtEnd,
    node.getEnd(),
    sf,
    sourceText,
    ts,
  ).trim();
  const typeText = renderSubtreeSlice(
    node.type,
    node.type.getStart(sf),
    node.type.getEnd(),
    sf,
    sourceText,
    ts,
  );
  const raw = `${operandText} as ${typeText}`;
  return needsParens(node, node.parent, raw, ts) ? `(${raw})` : raw;
}

/**
 * Analyzes eligible `.ts`/`.mts`/`.cts` files for legacy angle-bracket
 * `TypeAssertion` expressions (`<T>expr`) and emits one `Unit` per outermost
 * assertion rewriting it to `expr as T`. `.tsx` files are silently skipped.
 */
export function analyzeAssertions(ctx: StageContext): AnalyzerResult {
  const { ts, program, eligible } = ctx;

  const byPosixPath = new Map<string, TS.SourceFile>();
  for (const sf of program.getSourceFiles()) {
    const norm = toPosixPath(sf.fileName);
    if (!byPosixPath.has(norm)) {
      byPosixPath.set(norm, sf);
    }
  }

  const eligibleSources = new Map<string, TS.SourceFile>();
  for (const file of eligible) {
    const norm = toPosixPath(file);
    const sf = program.getSourceFile(file) ?? byPosixPath.get(norm);
    if (sf === undefined) continue;
    const sfNorm = toPosixPath(sf.fileName);
    if (!eligibleSources.has(sfNorm)) {
      eligibleSources.set(sfNorm, sf);
    }
  }

  const orderedSources = [...eligibleSources.entries()].sort((a, b) =>
    compareOrdinal(a[0], b[0]),
  );

  const units: Unit[] = [];
  const findings: RawFinding[] = [];

  for (const [file, sf] of orderedSources) {
    if (!isEligibleAssertionFile(file, sf, ts)) {
      continue;
    }
    const sourceText = ctx.text(file);

    const walk = (node: TS.Node): void => {
      if (ts.isTypeAssertionExpression(node)) {
        const start = node.getStart(sf);
        const end = node.getEnd();
        const replacement = buildReplacement(node, sf, sourceText, ts);
        const descType = sourceText
          .slice(node.type.getStart(sf), node.type.getEnd())
          .replace(/\s+/g, " ")
          .trim();
        const edit: Edit = { file, start, end, text: replacement };
        units.push({
          transform: "angle-bracket-assertions",
          primaryFile: file,
          primaryStart: start,
          description: `<${descType}> -> as ${descType}`,
          edits: [edit],
        });
        return;
      }
      ts.forEachChild(node, walk);
    };

    walk(sf);
  }

  return { units, findings };
}
