import type * as TS from "typescript";
import { detectNewline, indentOf } from "../edits.js";
import { CodemodError } from "../errors.js";
import { toPosixPath } from "../project.js";
import type { AnalyzerResult, Edit, RawFinding, StageContext, Unit } from "../units.js";

export type EnumRefContext =
  | "type"
  | "qualifiedType"
  | "value"
  | "indexLiteral"
  | "indexNumber"
  | "indexString"
  | "export"
  | "import"
  | "escape"
  | "unsupported";

export interface EnumRef {
  readonly node: TS.Node;
  readonly file: string;
  readonly context: EnumRefContext;
}

export interface EnumMemberConstant {
  readonly member: TS.EnumMember;
  readonly value: string | number;
}

export interface EnumCandidate {
  readonly decl: TS.EnumDeclaration;
  readonly file: string;
  readonly symbol: TS.Symbol;
  readonly name: string;
  readonly isNumeric: boolean;
  readonly members: readonly EnumMemberConstant[];
  readonly refs: readonly EnumRef[];
  readonly qualifiedTypeRefs: readonly EnumRef[];
}

export type EnumClassification =
  | { readonly ok: true; readonly candidate: EnumCandidate }
  | { readonly ok: false; readonly finding: RawFinding };

export interface EnumAnalysisResult extends AnalyzerResult {
  readonly candidates: EnumCandidate[];
}

function compareOrdinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function resolveEnumSymbol(id: TS.Identifier, ctx: StageContext): TS.Symbol | undefined {
  const { ts, checker } = ctx;
  const parent = id.parent;
  let sym: TS.Symbol | undefined;
  if (ts.isShorthandPropertyAssignment(parent) && parent.name === id) {
    sym = checker.getShorthandAssignmentValueSymbol(parent);
  } else {
    sym = checker.getSymbolAtLocation(id);
  }
  if (sym === undefined) return undefined;
  if ((sym.flags & ts.SymbolFlags.Alias) !== 0) {
    sym = checker.getAliasedSymbol(sym);
  }
  return (sym.flags & ts.SymbolFlags.Enum) !== 0 ? sym : undefined;
}

function getEnumMemberNames(enumSym: TS.Symbol, ts: typeof TS): ReadonlySet<string> {
  const names = new Set<string>();
  const declarations = enumSym.declarations ?? [];
  for (const decl of declarations) {
    if (!ts.isEnumDeclaration(decl)) continue;
    for (const member of decl.members) {
      const name = member.name;
      if (ts.isIdentifier(name)) {
        names.add(name.text);
      } else if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
        names.add(name.text);
      } else if (
        ts.isComputedPropertyName(name) &&
        (ts.isStringLiteral(name.expression) ||
          ts.isNoSubstitutionTemplateLiteral(name.expression))
      ) {
        names.add(name.expression.text);
      }
    }
  }
  return names;
}

function isDeclarationName(id: TS.Identifier, ts: typeof TS): boolean {
  const parent = id.parent;
  if (parent === undefined) return false;

  if (
    ts.isEnumDeclaration(parent) ||
    ts.isModuleDeclaration(parent) ||
    ts.isClassLike(parent) ||
    ts.isFunctionDeclaration(parent) ||
    ts.isInterfaceDeclaration(parent) ||
    ts.isTypeAliasDeclaration(parent) ||
    ts.isVariableDeclaration(parent) ||
    ts.isPropertyAssignment(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isPropertySignature(parent) ||
    ts.isMethodDeclaration(parent) ||
    ts.isMethodSignature(parent) ||
    ts.isGetAccessorDeclaration(parent) ||
    ts.isSetAccessorDeclaration(parent) ||
    ts.isEnumMember(parent) ||
    ts.isParameter(parent) ||
    ts.isTypeParameterDeclaration(parent)
  ) {
    return parent.name === id;
  }

  if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) {
    return parent.label === id;
  }

  return false;
}

function classifyElementAccess(
  argExpr: TS.Expression,
  memberNames: ReadonlySet<string>,
  ctx: StageContext,
): "indexLiteral" | "indexNumber" | "indexString" {
  const { ts, checker } = ctx;
  const argType = checker.getTypeAtLocation(argExpr);
  const constituents: TS.Type[] = [];
  const seen = new Set<TS.Type>();
  let hasUnresolvable = false;

  const collect = (t: TS.Type): void => {
    if ((t.flags & ts.TypeFlags.TypeParameter) !== 0) {
      if (seen.has(t)) {
        hasUnresolvable = true;
        return;
      }
      seen.add(t);
      const constraint = checker.getBaseConstraintOfType(t);
      if (constraint === undefined) {
        hasUnresolvable = true;
        return;
      }
      collect(constraint);
      return;
    }
    if (t.isUnion()) {
      for (const part of t.types) {
        collect(part);
      }
      return;
    }
    constituents.push(t);
  };

  collect(argType);

  if (constituents.some((t) => (t.flags & ts.TypeFlags.NumberLike) !== 0)) {
    return "indexNumber";
  }

  if (
    !hasUnresolvable &&
    constituents.length > 0 &&
    constituents.every((t) => t.isStringLiteral() && memberNames.has(t.value))
  ) {
    return "indexLiteral";
  }

  return "indexString";
}

function isEntityNameContext(node: TS.Node, ts: typeof TS): boolean {
  let curr: TS.Node = node;
  if (ts.isQualifiedName(curr.parent) && curr.parent.right === curr) {
    curr = curr.parent;
  }
  const ep = curr.parent;
  if (ep === undefined) return false;
  if (ts.isQualifiedName(ep) && ep.left === curr) return true;
  if (ts.isTypeReferenceNode(ep) && ep.typeName === curr) return true;
  if (ts.isTypeQueryNode(ep) && ep.exprName === curr) return true;
  if (ts.isImportTypeNode(ep) && ep.qualifier === curr) return true;
  if (ts.isImportEqualsDeclaration(ep) && ep.moduleReference === curr) return true;
  return false;
}

function classifyReference(
  id: TS.Identifier,
  enumSym: TS.Symbol,
  file: string,
  memberNames: ReadonlySet<string>,
  ctx: StageContext,
): EnumRef | undefined {
  const { ts } = ctx;
  const parent = id.parent;

  // Import / export specifiers
  if (ts.isImportSpecifier(parent)) {
    if (parent.propertyName === id && resolveEnumSymbol(parent.name, ctx) === enumSym) {
      return undefined;
    }
    return { node: parent, file, context: "import" };
  }
  if (ts.isImportClause(parent) && parent.name === id) {
    return { node: parent, file, context: "import" };
  }
  if (ts.isExportSpecifier(parent)) {
    if (
      parent.propertyName === id &&
      ts.isIdentifier(parent.name) &&
      resolveEnumSymbol(parent.name, ctx) === enumSym
    ) {
      return undefined;
    }
    return { node: parent, file, context: "export" };
  }

  // Type / EntityName positions
  if (isEntityNameContext(id, ts)) {
    let entity: TS.EntityName = id;
    if (ts.isQualifiedName(entity.parent) && entity.parent.right === entity) {
      entity = entity.parent;
    }
    const ep = entity.parent;
    if (ts.isQualifiedName(ep) && ep.left === entity) {
      if (ts.isTypeQueryNode(ep.parent) && ep.parent.exprName === ep) {
        return { node: ep, file, context: "type" };
      }
      if (ts.isTypeReferenceNode(ep.parent) && ep.parent.typeName === ep) {
        if (ep.parent.typeArguments !== undefined && ep.parent.typeArguments.length > 0) {
          return { node: ep, file, context: "unsupported" };
        }
        return { node: ep, file, context: "qualifiedType" };
      }
      if (ts.isImportTypeNode(ep.parent) && ep.parent.qualifier === ep) {
        if (ep.parent.isTypeOf === true) {
          return { node: ep.parent, file, context: "type" };
        }
        return { node: ep.parent, file, context: "unsupported" };
      }
      return { node: ep, file, context: "unsupported" };
    }
    if (ts.isTypeReferenceNode(ep) && ep.typeName === entity) {
      return { node: entity, file, context: "type" };
    }
    if (ts.isTypeQueryNode(ep) && ep.exprName === entity) {
      return { node: entity, file, context: "type" };
    }
    if (ts.isImportTypeNode(ep) && ep.qualifier === entity) {
      return { node: entity, file, context: "type" };
    }
    if (ts.isImportEqualsDeclaration(ep)) {
      return { node: ep, file, context: "unsupported" };
    }
  }

  // Shorthand property ({ E })
  if (ts.isShorthandPropertyAssignment(parent) && parent.name === id) {
    return { node: id, file, context: "escape" };
  }

  // Direct `export default E;`
  if (ts.isExportAssignment(parent) && !parent.isExportEquals && parent.expression === id) {
    return { node: parent, file, context: "export" };
  }

  // Value / Expression positions
  let expr: TS.Expression = id;
  if (ts.isPropertyAccessExpression(expr.parent) && expr.parent.name === expr) {
    expr = expr.parent;
  }
  while (ts.isParenthesizedExpression(expr.parent)) {
    expr = expr.parent;
  }

  const exprParent = expr.parent;
  if (ts.isExpressionWithTypeArguments(exprParent) && exprParent.expression === expr) {
    return { node: exprParent, file, context: "unsupported" };
  }

  if (ts.isPropertyAccessExpression(exprParent) && exprParent.expression === expr) {
    if (
      ts.isExpressionWithTypeArguments(exprParent.parent) &&
      exprParent.parent.expression === exprParent
    ) {
      return { node: exprParent.parent, file, context: "unsupported" };
    }
    if (memberNames.has(exprParent.name.text)) {
      return { node: exprParent, file, context: "value" };
    }
    return { node: exprParent, file, context: "escape" };
  }

  if (ts.isElementAccessExpression(exprParent) && exprParent.expression === expr) {
    const context = classifyElementAccess(exprParent.argumentExpression, memberNames, ctx);
    return { node: exprParent, file, context };
  }

  return { node: expr, file, context: "escape" };
}

/**
 * Single pass over all non-default-library program source files to index every
 * reference to an enum symbol (resolving imports, aliases, re-exports, and
 * namespace imports) with its syntactic context.
 */
export function buildReferenceIndex(ctx: StageContext): Map<TS.Symbol, EnumRef[]> {
  const { ts, program } = ctx;
  const index = new Map<TS.Symbol, EnumRef[]>();
  const memberNameCache = new Map<TS.Symbol, ReadonlySet<string>>();

  const sourceFiles = program
    .getSourceFiles()
    .filter((sf) => !program.isSourceFileDefaultLibrary(sf))
    .map((sf) => ({ file: toPosixPath(sf.fileName), sf }))
    .sort((a, b) => compareOrdinal(a.file, b.file));

  const getMemberNames = (sym: TS.Symbol): ReadonlySet<string> => {
    const cached = memberNameCache.get(sym);
    if (cached !== undefined) return cached;
    const names = getEnumMemberNames(sym, ts);
    memberNameCache.set(sym, names);
    return names;
  };

  for (const { file, sf } of sourceFiles) {
    const walk = (node: TS.Node): void => {
      if (ts.isIdentifier(node) && !isDeclarationName(node, ts)) {
        const sym = resolveEnumSymbol(node, ctx);
        if (sym !== undefined) {
          const ref = classifyReference(node, sym, file, getMemberNames(sym), ctx);
          if (ref !== undefined) {
            const list = index.get(sym);
            if (list !== undefined) {
              list.push(ref);
            } else {
              index.set(sym, [ref]);
            }
          }
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(sf);
  }

  return index;
}

/**
 * Evaluates all RFC §5.1 safety gates in order for a single enum declaration:
 * ambient -> placement -> merging -> constants -> reference safety -> scope.
 */
export function classifyEnum(
  decl: TS.EnumDeclaration,
  refs: readonly EnumRef[],
  ctx: StageContext,
): EnumClassification {
  const { ts, checker } = ctx;
  const sf = decl.getSourceFile();
  const declFile = toPosixPath(sf.fileName);
  const name = decl.name.text;

  const declFinding = (
    code: RawFinding["code"],
    severity: RawFinding["severity"],
    message: string,
    hint?: string,
  ): RawFinding => {
    const finding: RawFinding = {
      code,
      severity,
      message,
      transform: "enums",
      symbol: name,
      file: declFile,
      start: decl.getStart(sf),
      end: decl.name.getEnd(),
    };
    if (hint !== undefined) {
      finding.hint = hint;
    }
    return finding;
  };

  // Gate 1: Ambient (`declare enum`) — already erasable, informational only.
  // Check ModifierFlags.Ambient (not NodeFlags.Ambient) so `declare global { enum E {} }`
  // and `declare namespace N { enum E {} }` fall through to ENUM_IN_NAMESPACE.
  if ((ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Ambient) !== 0) {
    return {
      ok: false,
      finding: declFinding(
        "ENUM_AMBIENT",
        "info",
        `Ambient enum '${name}' is already erasable and was left unchanged`,
      ),
    };
  }

  // Gate 2: Placement (nested in namespace / module block / declare global).
  let ancestor: TS.Node | undefined = decl.parent;
  while (ancestor !== undefined) {
    if (ts.isModuleDeclaration(ancestor) || ts.isModuleBlock(ancestor)) {
      return {
        ok: false,
        finding: declFinding(
          "ENUM_IN_NAMESPACE",
          "warning",
          `Enum '${name}' is declared inside a namespace or module block and was skipped`,
          "Move the enum to module top level or replace it manually with a const object.",
        ),
      };
    }
    ancestor = ancestor.parent;
  }

  // Gate 3: Merging (multiple enum declarations or merged with namespace/class/function).
  const sym = checker.getSymbolAtLocation(decl.name);
  if (sym === undefined) {
    return {
      ok: false,
      finding: declFinding(
        "ENUM_UNSUPPORTED_REFERENCE",
        "warning",
        `Enum '${name}' symbol could not be resolved and was skipped`,
        "Refactor this enum manually to a const object and union type.",
      ),
    };
  }

  const mergedFlags =
    ts.SymbolFlags.ValueModule |
    ts.SymbolFlags.Class |
    ts.SymbolFlags.Function |
    ts.SymbolFlags.NamespaceModule;
  if (
    (sym.declarations !== undefined && sym.declarations.length > 1) ||
    (sym.flags & mergedFlags) !== 0
  ) {
    return {
      ok: false,
      finding: declFinding(
        "ENUM_MERGED",
        "warning",
        `Enum '${name}' is merged with another declaration and was skipped`,
        "Combine or rename the merged declarations before converting this enum.",
      ),
    };
  }

  // Gate 4: Constants (every member must evaluate to a finite string or number).
  const members: EnumMemberConstant[] = [];
  let isNumeric = false;
  for (const member of decl.members) {
    const value = checker.getConstantValue(member);
    if (typeof value === "number" && Number.isFinite(value)) {
      isNumeric = true;
      members.push({ member, value });
    } else if (typeof value === "string") {
      members.push({ member, value });
    } else {
      return {
        ok: false,
        finding: {
          code: "ENUM_COMPUTED_INITIALIZER",
          severity: "warning",
          message: `Enum '${name}' member has a non-constant initializer and was skipped`,
          hint: "Replace the computed initializer with a literal constant or convert manually.",
          transform: "enums",
          symbol: name,
          file: declFile,
          start: member.getStart(sf),
          end: member.getEnd(),
        },
      };
    }
  }

  // Gate 5: Reference safety.
  let hasIndexNumber = false;
  let hasIndexString = false;
  let hasEscape = false;
  let hasUnsupported = false;
  const qualifiedTypeRefs: EnumRef[] = [];

  for (const ref of refs) {
    switch (ref.context) {
      case "indexNumber":
        hasIndexNumber = true;
        break;
      case "indexString":
        hasIndexString = true;
        break;
      case "escape":
        hasEscape = true;
        break;
      case "unsupported":
        hasUnsupported = true;
        break;
      case "qualifiedType":
        qualifiedTypeRefs.push(ref);
        break;
      case "type":
      case "value":
      case "indexLiteral":
      case "export":
      case "import":
        break;
    }
  }

  if (isNumeric && hasIndexNumber) {
    return {
      ok: false,
      finding: declFinding(
        "ENUM_REVERSE_MAPPING",
        "warning",
        `Numeric enum '${name}' uses reverse mapping (numeric indexing) and was skipped`,
        "Avoid numeric indexing into the enum or keep a manual reverse-lookup map.",
      ),
    };
  }
  if (isNumeric && hasIndexString) {
    return {
      ok: false,
      finding: declFinding(
        "ENUM_AMBIGUOUS_INDEX",
        "warning",
        `Numeric enum '${name}' is indexed by a non-literal or unknown key and was skipped`,
        "Narrow the index type to keyof typeof enum or use a string enum.",
      ),
    };
  }
  if (isNumeric && hasEscape) {
    return {
      ok: false,
      finding: declFinding(
        "ENUM_NUMERIC_ESCAPE",
        "warning",
        `Numeric enum '${name}' escapes as a runtime object whose keys differ without reverse mapping`,
        "Avoid passing or enumerating the numeric enum object directly, or convert manually.",
      ),
    };
  }
  if (hasUnsupported) {
    return {
      ok: false,
      finding: declFinding(
        "ENUM_UNSUPPORTED_REFERENCE",
        "warning",
        `Enum '${name}' has a reference that cannot be rewritten safely and was skipped`,
        "Update the unsupported reference before converting this enum.",
      ),
    };
  }

  // Gate 6: Scope (every file requiring an edit must be eligible and in scope).
  if (!ctx.inScope(declFile) || !ctx.eligible.has(declFile)) {
    return {
      ok: false,
      finding: declFinding(
        "OUT_OF_SCOPE_REFERENCE",
        "warning",
        `Enum '${name}' requires edits outside the selected path scope and was skipped`,
        "Re-run including the referencing files or without a restricting path filter.",
      ),
    };
  }
  for (const ref of qualifiedTypeRefs) {
    if (!ctx.inScope(ref.file) || !ctx.eligible.has(ref.file)) {
      return {
        ok: false,
        finding: declFinding(
          "OUT_OF_SCOPE_REFERENCE",
          "warning",
          `Enum '${name}' has a qualified type reference outside the selected path scope`,
          "Re-run including the referencing files or without a restricting path filter.",
        ),
      };
    }
  }

  return {
    ok: true,
    candidate: {
      decl,
      file: declFile,
      symbol: sym,
      name,
      isNumeric,
      members,
      refs,
      qualifiedTypeRefs,
    },
  };
}

function findDirectChildToken(
  node: TS.Node,
  kind: TS.SyntaxKind,
  sf: TS.SourceFile,
): TS.Node | undefined {
  for (const child of node.getChildren(sf)) {
    if (child.kind === kind) {
      return child;
    }
  }
  return undefined;
}

function isSimpleLiteral(expr: TS.Expression, ts: typeof TS): boolean {
  if (
    ts.isStringLiteral(expr) ||
    ts.isNoSubstitutionTemplateLiteral(expr) ||
    ts.isNumericLiteral(expr)
  ) {
    return true;
  }
  return (
    ts.isPrefixUnaryExpression(expr) &&
    expr.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(expr.operand)
  );
}

function formatConstantValue(value: string | number): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

function isOnlyWhitespace(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const ch = text.charCodeAt(i);
    if (ch !== 0x20 && ch !== 0x09 && ch !== 0x0d && ch !== 0x0a) {
      return false;
    }
  }
  return true;
}

/**
 * Emits token-level edits converting a passing enum candidate into an
 * `as const` object literal plus a companion union type alias, rewriting any
 * qualified type references (`E.M`) to `typeof E.M` (RFC §5.1, API_CONTRACT §4.1).
 */
export function emitEnum(candidate: EnumCandidate, ctx: StageContext): Unit {
  const { ts } = ctx;
  const { decl, file, name, members, qualifiedTypeRefs } = candidate;
  const sf = decl.getSourceFile();
  const fileText = ctx.text(file);

  const enumKw = findDirectChildToken(decl, ts.SyntaxKind.EnumKeyword, sf);
  const openBrace = findDirectChildToken(decl, ts.SyntaxKind.OpenBraceToken, sf);
  const closeBrace = findDirectChildToken(decl, ts.SyntaxKind.CloseBraceToken, sf);
  if (enumKw === undefined || openBrace === undefined || closeBrace === undefined) {
    throw new CodemodError("INTERNAL", `Missing expected tokens for enum '${name}'`);
  }

  const constMod = ts
    .getModifiers(decl)
    ?.find((m) => m.kind === ts.SyntaxKind.ConstKeyword);

  const edits: Edit[] = [];

  // Header edit: replace from `const`/`enum` keyword through `{` with `const <Name> = {`.
  const headerStart = constMod !== undefined ? constMod.getStart(sf) : enumKw.getStart(sf);
  const headerEnd = openBrace.getEnd();
  edits.push({
    file,
    start: headerStart,
    end: headerEnd,
    text: `const ${name} = {`,
  });

  // Member edits.
  for (const { member, value } of members) {
    if (member.initializer === undefined) {
      const insertPos = member.name.getEnd();
      edits.push({
        file,
        start: insertPos,
        end: insertPos,
        text: `: ${formatConstantValue(value)}`,
      });
      continue;
    }

    const init = member.initializer;
    const eqToken = findDirectChildToken(member, ts.SyntaxKind.EqualsToken, sf);
    if (eqToken === undefined) {
      throw new CodemodError(
        "INTERNAL",
        `Missing '=' token for initialized member in enum '${name}'`,
      );
    }

    const nameEnd = member.name.getEnd();
    const eqStart = eqToken.getStart(sf);
    const eqEnd = eqToken.getEnd();
    const initStart = init.getStart(sf);

    let spanStart = eqStart;
    while (spanStart > nameEnd) {
      const ch = fileText.charCodeAt(spanStart - 1);
      if (ch !== 0x20 && ch !== 0x09) break;
      spanStart--;
    }

    let afterEqWs = eqEnd;
    while (afterEqWs < initStart) {
      const ch = fileText.charCodeAt(afterEqWs);
      if (ch !== 0x20 && ch !== 0x09) break;
      afterEqWs++;
    }

    const nextChar = afterEqWs < fileText.length ? fileText.charCodeAt(afterEqWs) : -1;
    const colonText = nextChar === 10 || nextChar === 13 ? ":" : ": ";

    if (isSimpleLiteral(init, ts)) {
      edits.push({
        file,
        start: spanStart,
        end: afterEqWs,
        text: colonText,
      });
    } else {
      const literal = formatConstantValue(value);
      if (isOnlyWhitespace(fileText, eqEnd, initStart)) {
        edits.push({
          file,
          start: spanStart,
          end: init.getEnd(),
          text: `: ${literal}`,
        });
      } else {
        edits.push({
          file,
          start: spanStart,
          end: afterEqWs,
          text: colonText,
        });
        edits.push({
          file,
          start: initStart,
          end: init.getEnd(),
          text: literal,
        });
      }
    }
  }

  // Closing brace edit: replace `}` with `} as const;` + newline + indent + `[export ]type ...`.
  const isExported = (ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Export) !== 0;
  const newline = detectNewline(fileText);
  const indent = indentOf(fileText, decl.getStart(sf));
  const exportPrefix = isExported ? "export " : "";
  edits.push({
    file,
    start: closeBrace.getStart(sf),
    end: closeBrace.getEnd(),
    text: `} as const;${newline}${indent}${exportPrefix}type ${name} = (typeof ${name})[keyof typeof ${name}];`,
  });

  // Qualified type reference edits (`E.M` -> `typeof E.M`).
  for (const ref of qualifiedTypeRefs) {
    const refSf = ref.node.getSourceFile();
    const refStart = ref.node.getStart(refSf);
    const refEnd = ref.node.getEnd();
    const refText = ctx.text(ref.file).slice(refStart, refEnd);
    edits.push({
      file: ref.file,
      start: refStart,
      end: refEnd,
      text: `typeof ${refText}`,
    });
  }

  edits.sort(
    (a, b) => compareOrdinal(a.file, b.file) || a.start - b.start || a.end - b.end,
  );

  return {
    transform: "enums",
    primaryFile: file,
    primaryStart: decl.getStart(sf),
    symbol: name,
    description: `enum ${name} -> const object + union type`,
    edits,
  };
}

/**
 * Analyzes enum declarations in eligible files, running the reference index and
 * all safety gates, and emits one `Unit` per passing enum candidate.
 */
export function analyzeEnums(ctx: StageContext): EnumAnalysisResult {
  const { ts, program, checker, eligible } = ctx;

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

  const enumDecls: TS.EnumDeclaration[] = [];
  for (const [, sf] of orderedSources) {
    const walk = (node: TS.Node): void => {
      if (ts.isEnumDeclaration(node)) {
        enumDecls.push(node);
      }
      ts.forEachChild(node, walk);
    };
    walk(sf);
  }

  if (enumDecls.length === 0) {
    return { units: [], findings: [], candidates: [] };
  }

  const refIndex = buildReferenceIndex(ctx);
  const candidates: EnumCandidate[] = [];
  const findings: RawFinding[] = [];

  for (const decl of enumDecls) {
    const sym = checker.getSymbolAtLocation(decl.name);
    const refs = sym !== undefined ? (refIndex.get(sym) ?? []) : [];
    const result = classifyEnum(decl, refs, ctx);
    if (result.ok) {
      candidates.push(result.candidate);
    } else {
      findings.push(result.finding);
    }
  }

  findings.sort(
    (a, b) =>
      compareOrdinal(a.file, b.file) ||
      a.start - b.start ||
      a.end - b.end ||
      compareOrdinal(a.code, b.code) ||
      compareOrdinal(a.message, b.message),
  );

  const units = candidates.map((candidate) => emitEnum(candidate, ctx));

  return { units, findings, candidates };
}
