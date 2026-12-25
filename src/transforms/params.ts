import type * as TS from "typescript";
import { detectIndentUnit, detectNewline, hasBom, indentOf } from "../edits.js";
import { toPosixPath } from "../project.js";
import type { AnalyzerResult, Edit, RawFinding, StageContext, Unit } from "../units.js";

export interface FieldTypeTextOptions {
  readonly exactOptionalPropertyTypes?: boolean;
  readonly sourceText?: string;
}

function compareOrdinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isStaticMember(member: TS.ClassElement, ts: typeof TS): boolean {
  return (ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static) !== 0;
}

function isParameterProperty(param: TS.ParameterDeclaration, ts: typeof TS): boolean {
  return (ts.getCombinedModifierFlags(param) & ts.ModifierFlags.ParameterPropertyModifier) !== 0;
}

function isDerivedClass(cls: TS.ClassLikeDeclaration, ts: typeof TS): boolean {
  return cls.heritageClauses?.some((c) => c.token === ts.SyntaxKind.ExtendsKeyword) ?? false;
}

function lineStartOf(text: string, pos: number): number {
  const clamped = Math.max(0, Math.min(pos, text.length));
  let lineStart = clamped === 0 ? 0 : text.lastIndexOf("\n", clamped - 1) + 1;
  if (lineStart === 0 && hasBom(text)) {
    lineStart = 1;
  }
  return lineStart;
}

function lineEndOf(text: string, pos: number): number {
  const clamped = Math.max(0, Math.min(pos, text.length));
  const nl = text.indexOf("\n", clamped);
  if (nl === -1) return text.length;
  if (nl > 0 && text.charCodeAt(nl - 1) === 13) return nl - 1;
  return nl;
}

function isOnlyHorizontalWhitespace(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const ch = text.charCodeAt(i);
    if (ch !== 0x20 && ch !== 0x09) return false;
  }
  return true;
}

function countNewlines(text: string, start: number, end: number): number {
  let count = 0;
  for (let i = start; i < end; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      count++;
    } else if (ch === 13) {
      count++;
      if (i + 1 < end && text.charCodeAt(i + 1) === 10) {
        i++;
      }
    }
  }
  return count;
}

function ctorHeadEnd(ctor: TS.ConstructorDeclaration, sf: TS.SourceFile): number {
  const text = sf.text;
  let end = ctor.body !== undefined ? ctor.body.getStart(sf) : ctor.getEnd();
  const start = ctor.getStart(sf);
  while (end > start) {
    const ch = text.charCodeAt(end - 1);
    if (ch !== 0x20 && ch !== 0x09 && ch !== 0x0d && ch !== 0x0a) break;
    end--;
  }
  return end;
}

function makeFinding(
  code: RawFinding["code"],
  message: string,
  hint: string,
  symbol: string | undefined,
  file: string,
  start: number,
  end: number,
): RawFinding {
  const finding: RawFinding = {
    code,
    severity: "warning",
    message,
    hint,
    transform: "parameter-properties",
    file,
    start,
    end,
  };
  if (symbol !== undefined) {
    finding.symbol = symbol;
  }
  return finding;
}

function isSuperScopeBoundary(node: TS.Node, ts: typeof TS): boolean {
  return (
    ts.isClassDeclaration(node) ||
    ts.isClassExpression(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function findSingleTopLevelSuper(
  body: TS.Block,
  ts: typeof TS,
): TS.ExpressionStatement | undefined {
  const superCalls: TS.CallExpression[] = [];
  const visit = (node: TS.Node): void => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword) {
      superCalls.push(node);
    }
    if (isSuperScopeBoundary(node, ts)) {
      return;
    }
    ts.forEachChild(node, visit);
  };

  for (const stmt of body.statements) {
    visit(stmt);
  }

  if (superCalls.length !== 1) return undefined;
  const only = superCalls[0];
  if (only === undefined) return undefined;

  for (const stmt of body.statements) {
    if (ts.isExpressionStatement(stmt) && stmt.expression === only) {
      return stmt;
    }
  }
  return undefined;
}

function isDeferredThisBoundary(node: TS.Node, ts: typeof TS): boolean {
  return (
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isClassExpression(node)
  );
}

function readsThisOutsideDeferredBoundary(root: TS.Node, ts: typeof TS): boolean {
  let found = false;
  const visit = (node: TS.Node): void => {
    if (found) return;
    if (node.kind === ts.SyntaxKind.ThisKeyword) {
      found = true;
      return;
    }
    if (ts.isTypeNode(node)) return;
    if (isDeferredThisBoundary(node, ts)) return;
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

function staticMemberName(member: TS.ClassElement, ts: typeof TS): string | undefined {
  if (
    !ts.isPropertyDeclaration(member) &&
    !ts.isMethodDeclaration(member) &&
    !ts.isGetAccessorDeclaration(member) &&
    !ts.isSetAccessorDeclaration(member)
  ) {
    return undefined;
  }
  const name = member.name;
  if (ts.isIdentifier(name)) return name.text;
  if (
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name) ||
    ts.isNumericLiteral(name)
  ) {
    return name.text;
  }
  if (
    ts.isComputedPropertyName(name) &&
    (ts.isStringLiteral(name.expression) || ts.isNoSubstitutionTemplateLiteral(name.expression))
  ) {
    return name.expression.text;
  }
  return undefined;
}

function typeAllowsUndefined(type: TS.Type, ts: typeof TS): boolean {
  const allowed = ts.TypeFlags.Undefined | ts.TypeFlags.Any | ts.TypeFlags.Unknown;
  if ((type.flags & allowed) !== 0) return true;
  if (type.isUnion()) {
    return type.types.some((t) => (t.flags & allowed) !== 0);
  }
  return false;
}

/**
 * Returns the field type text for a constructor parameter property, or
 * `undefined` if an inferred type cannot be safely written as source text.
 */
export function fieldTypeText(
  param: TS.ParameterDeclaration,
  checker: TS.TypeChecker,
  ts: typeof TS,
  options?: FieldTypeTextOptions,
): string | undefined {
  const exactOptional = options?.exactOptionalPropertyTypes === true;
  const sf = param.getSourceFile();
  const sourceText = options?.sourceText ?? sf.text;

  if (param.type !== undefined) {
    let typeText = sourceText.slice(param.type.getStart(sf), param.type.getEnd());
    if (exactOptional && param.questionToken !== undefined) {
      const nodeType = checker.getTypeFromTypeNode(param.type);
      if (!typeAllowsUndefined(nodeType, ts)) {
        const needsParens =
          ts.isFunctionTypeNode(param.type) ||
          ts.isConstructorTypeNode(param.type) ||
          ts.isConditionalTypeNode(param.type);
        typeText = needsParens ? `(${typeText}) | undefined` : `${typeText} | undefined`;
      }
    }
    return typeText;
  }

  const widened = checker.getWidenedType(checker.getTypeAtLocation(param));
  if ((widened.flags & ts.TypeFlags.Any) !== 0) {
    return undefined;
  }
  if (checker.typeToTypeNode(widened, param, ts.NodeBuilderFlags.NoTruncation) === undefined) {
    return undefined;
  }

  const strictPrinted = checker.typeToString(widened, param, ts.TypeFormatFlags.NoTruncation);
  const printed = checker.typeToString(
    widened,
    param,
    ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope,
  );

  if (
    strictPrinted.trim() === "" ||
    printed.trim() === "" ||
    strictPrinted === "any" ||
    printed === "any" ||
    /\bimport\s*\(/.test(strictPrinted) ||
    /\bimport\s*\(/.test(printed)
  ) {
    return undefined;
  }

  if (exactOptional && param.questionToken !== undefined && !typeAllowsUndefined(widened, ts)) {
    return `${printed} | undefined`;
  }

  return printed;
}

function canonicalModifiers(param: TS.ParameterDeclaration, ts: typeof TS): string[] {
  const flags = ts.getCombinedModifierFlags(param);
  const result: string[] = [];
  if ((flags & ts.ModifierFlags.Public) !== 0) {
    result.push("public");
  } else if ((flags & ts.ModifierFlags.Protected) !== 0) {
    result.push("protected");
  } else if ((flags & ts.ModifierFlags.Private) !== 0) {
    result.push("private");
  }
  if ((flags & ts.ModifierFlags.Override) !== 0) {
    result.push("override");
  }
  if ((flags & ts.ModifierFlags.Readonly) !== 0) {
    result.push("readonly");
  }
  return result;
}

function findLeadingParamJsDoc(
  fileText: string,
  param: TS.ParameterDeclaration,
  ts: typeof TS,
): { readonly pos: number; readonly text: string } | undefined {
  const ranges = ts.getLeadingCommentRanges(fileText, param.getFullStart());
  if (ranges === undefined) return undefined;
  for (let i = ranges.length - 1; i >= 0; i--) {
    const range = ranges[i];
    if (range === undefined) continue;
    if (range.kind !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
    const raw = fileText.slice(range.pos, range.end);
    if (raw.startsWith("/**") && raw !== "/**/") {
      return { pos: range.pos, text: raw };
    }
  }
  return undefined;
}

function reindentJsDoc(
  raw: string,
  originalIndent: string,
  targetIndent: string,
  newline: "\n" | "\r\n",
): string {
  const lines = raw.split(/\r\n|\n/);
  if (lines.length <= 1) return raw;
  const result: string[] = [lines[0] ?? ""];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (originalIndent.length > 0 && line.startsWith(originalIndent)) {
      result.push(`${targetIndent}${line.slice(originalIndent.length)}`);
    } else {
      let strip = 0;
      while (strip < originalIndent.length && strip < line.length) {
        const ch = line.charCodeAt(strip);
        if (ch !== 0x20 && ch !== 0x09) break;
        strip++;
      }
      result.push(`${targetIndent}${line.slice(strip)}`);
    }
  }
  return result.join(newline);
}

function findFieldAnchorPos(
  fileText: string,
  anchorCtor: TS.ConstructorDeclaration,
  sf: TS.SourceFile,
  ts: typeof TS,
): number {
  let anchorPos = anchorCtor.getStart(sf);
  const ranges = ts.getLeadingCommentRanges(fileText, anchorCtor.getFullStart());
  if (ranges === undefined || ranges.length === 0) return anchorPos;

  for (let i = ranges.length - 1; i >= 0; i--) {
    const range = ranges[i];
    if (range === undefined) continue;
    if (range.end > anchorPos) continue;
    const gap = fileText.slice(range.end, anchorPos);
    if (!/^[\s]*$/.test(gap) || countNewlines(fileText, range.end, anchorPos) > 1) {
      break;
    }
    const commentLineStart = lineStartOf(fileText, range.pos);
    if (!isOnlyHorizontalWhitespace(fileText, commentLineStart, range.pos)) {
      break;
    }
    anchorPos = range.pos;
  }
  return anchorPos;
}

function isDirectivePrologue(stmt: TS.Statement, ts: typeof TS): boolean {
  return ts.isExpressionStatement(stmt) && ts.isStringLiteral(stmt.expression);
}

function hasOnlyTrailingCommentsOnLine(
  fileText: string,
  stmtEnd: number,
  endOfLine: number,
  ts: typeof TS,
): boolean {
  const ranges = ts.getTrailingCommentRanges(fileText, stmtEnd) ?? [];
  let cursor = stmtEnd;
  for (const range of ranges) {
    if (range.pos >= endOfLine) break;
    if (!isOnlyHorizontalWhitespace(fileText, cursor, range.pos)) {
      return false;
    }
    cursor = Math.min(range.end, endOfLine);
  }
  return isOnlyHorizontalWhitespace(fileText, cursor, endOfLine);
}

function analyzeClassConstructor(
  cls: TS.ClassLikeDeclaration,
  ctor: TS.ConstructorDeclaration,
  ctorIndex: number,
  file: string,
  sf: TS.SourceFile,
  ctx: StageContext,
  exactOptionalPropertyTypes: boolean,
): { readonly unit?: Unit; readonly finding?: RawFinding } | undefined {
  const { ts, checker } = ctx;
  const body = ctor.body;
  if (body === undefined) return undefined;

  const paramProps = ctor.parameters.filter((p) => isParameterProperty(p, ts));
  if (paramProps.length === 0) return undefined;

  const classSymbol = cls.name?.text;
  const classLabel = classSymbol !== undefined ? `class '${classSymbol}'` : "class expression";

  // Gate 1: PARAM_PROP_DECORATED
  for (const param of paramProps) {
    if ((ts.getDecorators(param)?.length ?? 0) > 0) {
      return {
        finding: makeFinding(
          "PARAM_PROP_DECORATED",
          `Decorated parameter property in ${classLabel} was skipped`,
          "Remove the decorator or convert the parameter property to an explicit field manually.",
          classSymbol,
          file,
          param.getStart(sf),
          param.getEnd(),
        ),
      };
    }
  }

  // Gate 2: PARAM_PROP_SUPER_NOT_TOPLEVEL (derived classes only)
  let superStmt: TS.ExpressionStatement | undefined;
  if (isDerivedClass(cls, ts)) {
    superStmt = findSingleTopLevelSuper(body, ts);
    if (superStmt === undefined) {
      return {
        finding: makeFinding(
          "PARAM_PROP_SUPER_NOT_TOPLEVEL",
          `Derived ${classLabel} constructor does not have a single top-level super(...) call`,
          "Move super(...) to a single top-level statement before converting parameter properties.",
          classSymbol,
          file,
          ctor.getStart(sf),
          ctorHeadEnd(ctor, sf),
        ),
      };
    }
  }

  // Gate 3: PARAM_PROP_INIT_ORDER
  for (const member of cls.members) {
    if (isStaticMember(member, ts)) continue;
    if (
      member.name !== undefined &&
      ts.isComputedPropertyName(member.name) &&
      readsThisOutsideDeferredBoundary(member.name.expression, ts)
    ) {
      return {
        finding: makeFinding(
          "PARAM_PROP_INIT_ORDER",
          `Non-static computed member name in ${classLabel} reads 'this' before constructor assignments`,
          "Move the initialization logic into the constructor body before converting parameter properties.",
          classSymbol,
          file,
          member.getStart(sf),
          member.getEnd(),
        ),
      };
    }
    if (
      ts.isPropertyDeclaration(member) &&
      member.initializer !== undefined &&
      readsThisOutsideDeferredBoundary(member.initializer, ts)
    ) {
      return {
        finding: makeFinding(
          "PARAM_PROP_INIT_ORDER",
          `Non-static field initializer in ${classLabel} reads 'this' before constructor assignments`,
          "Move the field initialization into the constructor body after parameter-property assignments.",
          classSymbol,
          file,
          member.getStart(sf),
          member.getEnd(),
        ),
      };
    }
  }

  // Gate 4: PARAM_PROP_FIELD_CONFLICT
  const memberNames = new Set<string>();
  for (const member of cls.members) {
    if (isStaticMember(member, ts)) continue;
    const name = staticMemberName(member, ts);
    if (name !== undefined) {
      memberNames.add(name);
    }
  }

  const seenParamNames = new Set<string>();
  const resolvedParams: {
    readonly param: TS.ParameterDeclaration;
    readonly name: string;
    readonly typeText: string;
  }[] = [];
  const fileText = ctx.text(file);

  for (const param of paramProps) {
    if (!ts.isIdentifier(param.name)) {
      return {
        finding: makeFinding(
          "PARAM_PROP_UNPRINTABLE_TYPE",
          `Parameter property in ${classLabel} does not have an identifier name`,
          "Convert this parameter property manually to an explicit class field.",
          classSymbol,
          file,
          param.getStart(sf),
          param.getEnd(),
        ),
      };
    }
    const paramName = param.name.text;
    if (memberNames.has(paramName) || seenParamNames.has(paramName)) {
      return {
        finding: makeFinding(
          "PARAM_PROP_FIELD_CONFLICT",
          `Parameter property '${paramName}' conflicts with an existing member in ${classLabel}`,
          "Rename or remove the conflicting member before converting parameter properties.",
          classSymbol,
          file,
          param.getStart(sf),
          param.getEnd(),
        ),
      };
    }
    seenParamNames.add(paramName);

    // Gate 5: PARAM_PROP_UNPRINTABLE_TYPE
    const typeText = fieldTypeText(param, checker, ts, {
      exactOptionalPropertyTypes,
      sourceText: fileText,
    });
    if (typeText === undefined) {
      return {
        finding: makeFinding(
          "PARAM_PROP_UNPRINTABLE_TYPE",
          `Parameter property '${paramName}' in ${classLabel} has a type that cannot be printed safely`,
          "Add an explicit type annotation to the parameter before converting it.",
          classSymbol,
          file,
          param.getStart(sf),
          param.getEnd(),
        ),
      };
    }

    resolvedParams.push({ param, name: paramName, typeText });
  }

  // Emit edits
  const newline = detectNewline(fileText);
  const edits: Edit[] = [];

  // 1. Insert explicit fields before the constructor (and any overload signatures).
  let anchorIndex = ctorIndex;
  while (anchorIndex > 0) {
    const prev = cls.members[anchorIndex - 1];
    if (prev !== undefined && ts.isConstructorDeclaration(prev) && prev.body === undefined) {
      anchorIndex--;
    } else {
      break;
    }
  }
  const anchorCtor = cls.members[anchorIndex] as TS.ConstructorDeclaration;
  const anchorPos = findFieldAnchorPos(fileText, anchorCtor, sf, ts);
  const anchorLineStart = lineStartOf(fileText, anchorPos);
  const isOwnLine =
    anchorLineStart > anchorCtor.getFullStart() &&
    isOnlyHorizontalWhitespace(fileText, anchorLineStart, anchorPos);
  const ctorIndent = indentOf(fileText, anchorCtor.getStart(sf));

  let fieldsText = "";
  for (const { param, name, typeText } of resolvedParams) {
    const mods = canonicalModifiers(param, ts);
    const optToken = param.questionToken !== undefined ? "?" : "";
    const declLine = `${mods.join(" ")} ${name}${optToken}: ${typeText};`;
    const jsdoc = findLeadingParamJsDoc(fileText, param, ts);

    if (isOwnLine) {
      if (jsdoc !== undefined) {
        const reindented = reindentJsDoc(
          jsdoc.text,
          indentOf(fileText, jsdoc.pos),
          ctorIndent,
          newline,
        );
        fieldsText += `${ctorIndent}${reindented}${newline}`;
      }
      fieldsText += `${ctorIndent}${declLine}${newline}`;
    } else {
      if (jsdoc !== undefined) {
        fieldsText += `${jsdoc.text} `;
      }
      fieldsText += `${declLine} `;
    }
  }

  const fieldInsertPos = isOwnLine ? anchorLineStart : anchorPos;
  edits.push({
    file,
    start: fieldInsertPos,
    end: fieldInsertPos,
    text: fieldsText,
  });

  // 2. Delete modifiers from each parameter property.
  for (const { param } of resolvedParams) {
    const mods = ts.getModifiers(param);
    const firstMod = mods?.[0];
    if (firstMod === undefined) continue;
    edits.push({
      file,
      start: firstMod.getStart(sf),
      end: param.name.getStart(sf),
      text: "",
    });
  }

  // 3. Insert `this.<name> = <name>;` assignments in constructor body.
  const assignments = resolvedParams.map((p) => `this.${p.name} = ${p.name};`);
  const bodyText = fileText.slice(body.getStart(sf), body.getEnd());
  const isMultiLineBody = bodyText.includes("\n");

  const insertAfterStatement = (stmt: TS.Statement): void => {
    const stmtEnd = stmt.getEnd();
    const endOfLine = lineEndOf(fileText, stmtEnd);
    if (isMultiLineBody && hasOnlyTrailingCommentsOnLine(fileText, stmtEnd, endOfLine, ts)) {
      const stmtIndent = indentOf(fileText, stmt.getStart(sf));
      const inserted = assignments.map((a) => `${newline}${stmtIndent}${a}`).join("");
      edits.push({ file, start: endOfLine, end: endOfLine, text: inserted });
    } else {
      const endsWithSemi = stmtEnd > 0 && fileText.charCodeAt(stmtEnd - 1) === 0x3b;
      const prefix = endsWithSemi ? " " : "; ";
      edits.push({
        file,
        start: stmtEnd,
        end: stmtEnd,
        text: `${prefix}${assignments.join(" ")}`,
      });
    }
  };

  if (superStmt !== undefined) {
    insertAfterStatement(superStmt);
  } else {
    const stmts = body.statements;
    let directiveCount = 0;
    while (directiveCount < stmts.length) {
      const stmt = stmts[directiveCount];
      if (stmt === undefined || !isDirectivePrologue(stmt, ts)) break;
      directiveCount++;
    }

    if (directiveCount > 0) {
      const lastDirective = stmts[directiveCount - 1];
      if (lastDirective !== undefined) {
        insertAfterStatement(lastDirective);
      }
    } else if (stmts.length === 0) {
      const openBraceEnd = body.getStart(sf) + 1;
      const closeBraceStart = body.getEnd() - 1;
      if (!isMultiLineBody) {
        if (fileText.slice(openBraceEnd, closeBraceStart).trim() === "") {
          edits.push({
            file,
            start: openBraceEnd,
            end: closeBraceStart,
            text: ` ${assignments.join(" ")} `,
          });
        } else {
          const prevChar = closeBraceStart > 0 ? fileText.charCodeAt(closeBraceStart - 1) : -1;
          const leading = prevChar === 0x20 || prevChar === 0x09 ? "" : " ";
          edits.push({
            file,
            start: closeBraceStart,
            end: closeBraceStart,
            text: `${leading}${assignments.join(" ")} `,
          });
        }
      } else {
        const implIndent = indentOf(fileText, ctor.getStart(sf));
        const indentUnit = detectIndentUnit(fileText, { start: cls.getStart(sf), end: cls.getEnd() });
        const bodyIndent = implIndent + indentUnit;
        const openLineEnd = lineEndOf(fileText, body.getStart(sf));
        const inserted = assignments.map((a) => `${newline}${bodyIndent}${a}`).join("");
        edits.push({ file, start: openLineEnd, end: openLineEnd, text: inserted });
      }
    } else {
      const firstStmt = stmts[0];
      if (firstStmt !== undefined) {
        const sameLineAsBrace = !fileText
          .slice(body.getStart(sf), firstStmt.getStart(sf))
          .includes("\n");
        if (sameLineAsBrace) {
          const pos = firstStmt.getStart(sf);
          edits.push({
            file,
            start: pos,
            end: pos,
            text: `${assignments.join(" ")} `,
          });
        } else {
          const stmtIndent = indentOf(fileText, firstStmt.getStart(sf));
          const openLineEnd = lineEndOf(fileText, body.getStart(sf));
          const inserted = assignments.map((a) => `${newline}${stmtIndent}${a}`).join("");
          edits.push({ file, start: openLineEnd, end: openLineEnd, text: inserted });
        }
      }
    }
  }

  edits.sort((a, b) => a.start - b.start || a.end - b.end);

  const count = resolvedParams.length;
  const noun = count === 1 ? "parameter property" : "parameter properties";
  const unit: Unit = {
    transform: "parameter-properties",
    primaryFile: file,
    primaryStart: ctor.getStart(sf),
    description: `${count} ${noun} in ${classLabel} -> explicit fields`,
    edits,
  };
  if (classSymbol !== undefined) {
    unit.symbol = classSymbol;
  }

  return { unit };
}

/**
 * Analyzes `ClassDeclaration` and `ClassExpression` constructor implementations
 * in eligible files for parameter properties, enforces RFC §5.2 skip gates, and
 * emits one `Unit` per passing constructor.
 */
export function analyzeParamProps(ctx: StageContext): AnalyzerResult {
  const { ts, program, eligible } = ctx;
  const exactOptionalPropertyTypes =
    program.getCompilerOptions().exactOptionalPropertyTypes === true;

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
    const walk = (node: TS.Node): void => {
      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        for (let i = 0; i < node.members.length; i++) {
          const member = node.members[i];
          if (
            member !== undefined &&
            ts.isConstructorDeclaration(member) &&
            member.body !== undefined
          ) {
            const outcome = analyzeClassConstructor(
              node,
              member,
              i,
              file,
              sf,
              ctx,
              exactOptionalPropertyTypes,
            );
            if (outcome?.unit !== undefined) {
              units.push(outcome.unit);
            }
            if (outcome?.finding !== undefined) {
              findings.push(outcome.finding);
            }
          }
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(sf);
  }

  findings.sort(
    (a, b) =>
      compareOrdinal(a.file, b.file) ||
      a.start - b.start ||
      a.end - b.end ||
      compareOrdinal(a.code, b.code) ||
      compareOrdinal(a.message, b.message),
  );

  return { units, findings };
}
