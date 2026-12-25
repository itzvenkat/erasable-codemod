import type * as TS from "typescript";
import { toPosixPath } from "./project.js";
import { loadTs } from "./ts-loader.js";
import type { RawFinding } from "./units.js";

const ERASABLE_SYNTAX_CODE = 1294;

export interface CollectManualFindingsOptions {
  /**
   * When `true` (default), omit TS1294 sites whose enclosing construct is an
   * enum or constructor parameter property from `findings` (they are still
   * counted in `count`, since transforms emit dedicated skip findings for them).
   * Pass `false` to include them as `OTHER_NON_ERASABLE` so callers can dedupe.
   */
  readonly nonDuplicated?: boolean;
}

export interface ManualFindingsResult {
  readonly findings: RawFinding[];
  readonly count: number;
  readonly nonDuplicated: boolean;
}

type Classification =
  | { readonly kind: "namespace"; readonly node: TS.ModuleDeclaration }
  | { readonly kind: "import-equals"; readonly node: TS.ImportEqualsDeclaration }
  | { readonly kind: "export-equals"; readonly node: TS.ExportAssignment }
  | { readonly kind: "enum"; readonly node: TS.EnumDeclaration }
  | { readonly kind: "param-prop"; readonly node: TS.ParameterDeclaration }
  | { readonly kind: "other" };

function compareOrdinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function ensureErasableProgram(
  ts: typeof TS,
  program: TS.Program,
  eligible: ReadonlySet<string>,
  textOf?: (file: string) => string,
): TS.Program {
  const existingOptions = program.getCompilerOptions();
  if (existingOptions.erasableSyntaxOnly === true) {
    return program;
  }

  const forcedOptions: TS.CompilerOptions = {
    ...existingOptions,
    erasableSyntaxOnly: true,
    noEmit: true,
  };

  const baseHost = ts.createCompilerHost(forcedOptions, true);
  const textMap = new Map<string, string>();
  for (const sf of program.getSourceFiles()) {
    const key = baseHost.getCanonicalFileName(toPosixPath(sf.fileName));
    textMap.set(key, sf.text);
  }

  const eligibleKeys = new Map<string, string>();
  if (textOf !== undefined) {
    for (const file of eligible) {
      const key = baseHost.getCanonicalFileName(toPosixPath(file));
      eligibleKeys.set(key, file);
    }
  }

  const lookupText = (fileName: string): string | undefined => {
    const key = baseHost.getCanonicalFileName(toPosixPath(fileName));
    const cached = textMap.get(key);
    if (cached !== undefined) {
      return cached;
    }
    if (textOf !== undefined) {
      const origFile = eligibleKeys.get(key);
      if (origFile !== undefined) {
        const text = textOf(origFile);
        textMap.set(key, text);
        return text;
      }
    }
    return undefined;
  };

  const host: TS.CompilerHost = {
    ...baseHost,
    fileExists(fileName: string): boolean {
      if (lookupText(fileName) !== undefined) {
        return true;
      }
      return baseHost.fileExists(fileName);
    },
    readFile(fileName: string): string | undefined {
      const text = lookupText(fileName);
      if (text !== undefined) {
        return text;
      }
      return baseHost.readFile(fileName);
    },
    getSourceFile(
      fileName: string,
      languageVersionOrOptions: TS.ScriptTarget | TS.CreateSourceFileOptions,
      onError?: (message: string) => void,
      shouldCreateNewSourceFile?: boolean,
    ): TS.SourceFile | undefined {
      const text = lookupText(fileName);
      if (text !== undefined) {
        return ts.createSourceFile(fileName, text, languageVersionOrOptions, true);
      }
      return baseHost.getSourceFile(
        fileName,
        languageVersionOrOptions,
        onError,
        shouldCreateNewSourceFile,
      );
    },
    writeFile(): void {
      // Never write to disk.
    },
  };

  return ts.createProgram({
    rootNames: [...program.getRootFileNames()],
    options: forcedOptions,
    host,
    oldProgram: program,
  });
}

function findSmallestEnclosingNode(
  ts: typeof TS,
  sf: TS.SourceFile,
  start: number,
  end: number,
): TS.Node {
  let current: TS.Node = sf;
  while (true) {
    let next: TS.Node | undefined;
    let fallback: TS.Node | undefined;
    ts.forEachChild(current, (child) => {
      if (next !== undefined) return;
      const childStart = child.getStart(sf);
      const childEnd = child.getEnd();
      if (start === end) {
        if (childStart <= start && start < childEnd) {
          next = child;
        } else if (fallback === undefined && childStart <= start && start <= childEnd) {
          fallback = child;
        }
      } else if (childStart <= start && end <= childEnd) {
        next = child;
      }
    });
    const chosen = next ?? fallback;
    if (chosen === undefined) {
      return current;
    }
    current = chosen;
  }
}

function isParameterProperty(ts: typeof TS, node: TS.Node): node is TS.ParameterDeclaration {
  if (!ts.isParameter(node)) {
    return false;
  }
  if (ts.isParameterPropertyDeclaration(node, node.parent)) {
    return true;
  }
  return (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.ParameterPropertyModifier) !== 0;
}

function classifyNode(ts: typeof TS, smallest: TS.Node): Classification {
  let curr: TS.Node | undefined = smallest;
  while (curr !== undefined) {
    if (ts.isModuleDeclaration(curr)) {
      return { kind: "namespace", node: curr };
    }
    if (ts.isImportEqualsDeclaration(curr)) {
      return { kind: "import-equals", node: curr };
    }
    if (ts.isExportAssignment(curr) && curr.isExportEquals === true) {
      return { kind: "export-equals", node: curr };
    }
    if (ts.isEnumDeclaration(curr)) {
      return { kind: "enum", node: curr };
    }
    if (isParameterProperty(ts, curr)) {
      return { kind: "param-prop", node: curr };
    }
    if (ts.isTypeAssertionExpression(curr)) {
      return { kind: "other" };
    }
    if (
      ts.isSourceFile(curr) ||
      ts.isModuleBlock(curr) ||
      ts.isBlock(curr) ||
      ts.isClassLike(curr) ||
      ts.isFunctionLike(curr) ||
      ts.isStatement(curr)
    ) {
      return { kind: "other" };
    }
    curr = curr.parent;
  }
  return { kind: "other" };
}

function findDirectKeywordStart(
  node: TS.Node,
  kinds: readonly TS.SyntaxKind[],
  sf: TS.SourceFile,
): number {
  for (const child of node.getChildren(sf)) {
    if (kinds.includes(child.kind)) {
      return child.getStart(sf);
    }
  }
  return node.getStart(sf);
}

/**
 * Collects and classifies TS1294 (`erasableSyntaxOnly`) diagnostics across
 * `eligible` files. Forces `erasableSyntaxOnly: true` on the analyzed program
 * when the passed-in program does not already have it enabled.
 */
export function collectManualFindings(
  program: TS.Program,
  checker: TS.TypeChecker,
  eligible: ReadonlySet<string>,
  textOf?: (file: string) => string,
  options?: CollectManualFindingsOptions,
): ManualFindingsResult {
  void checker;
  const ts = loadTs();
  const nonDuplicated = options?.nonDuplicated ?? true;
  const activeProgram = ensureErasableProgram(ts, program, eligible, textOf);

  const byPosixPath = new Map<string, TS.SourceFile>();
  for (const sf of activeProgram.getSourceFiles()) {
    const norm = toPosixPath(sf.fileName);
    if (!byPosixPath.has(norm)) {
      byPosixPath.set(norm, sf);
    }
  }

  const eligibleSources = new Map<string, TS.SourceFile>();
  for (const file of eligible) {
    const norm = toPosixPath(file);
    const sf = activeProgram.getSourceFile(file) ?? byPosixPath.get(norm);
    if (sf === undefined) continue;
    const sfNorm = toPosixPath(sf.fileName);
    if (!eligibleSources.has(sfNorm)) {
      eligibleSources.set(sfNorm, sf);
    }
  }

  const orderedEntries = [...eligibleSources.entries()].sort((a, b) =>
    compareOrdinal(a[0], b[0]),
  );

  const findings: RawFinding[] = [];
  let count = 0;

  for (const [file, sf] of orderedEntries) {
    const syntactic = activeProgram.getSyntacticDiagnostics(sf);
    const semantic = activeProgram.getSemanticDiagnostics(sf);
    const seenSpans = new Set<string>();

    for (const diag of [...syntactic, ...semantic]) {
      if (diag.code !== ERASABLE_SYNTAX_CODE) continue;
      const diagStart = diag.start ?? 0;
      const diagLength = diag.length ?? 0;
      const spanKey = `${diagStart}:${diagLength}`;
      if (seenSpans.has(spanKey)) continue;
      seenSpans.add(spanKey);

      count++;

      const diagEnd = diagStart + diagLength;
      const smallest = findSmallestEnclosingNode(ts, sf, diagStart, diagEnd);
      const classification = classifyNode(ts, smallest);

      switch (classification.kind) {
        case "namespace": {
          const decl = classification.node;
          const start = findDirectKeywordStart(
            decl,
            [ts.SyntaxKind.NamespaceKeyword, ts.SyntaxKind.ModuleKeyword],
            sf,
          );
          const end = decl.name.getEnd();
          const name = decl.name.text;
          findings.push({
            code: "NAMESPACE_RUNTIME",
            severity: "error",
            message: `Runtime namespace '${name}' is not allowed with erasableSyntaxOnly`,
            hint: "Replace the runtime namespace with an ES module or a const object.",
            symbol: name,
            file,
            start,
            end,
          });
          break;
        }
        case "import-equals": {
          const decl = classification.node;
          const start = findDirectKeywordStart(decl, [ts.SyntaxKind.ImportKeyword], sf);
          const end = decl.name.getEnd();
          const name = decl.name.text;
          const hint = ts.isExternalModuleReference(decl.moduleReference)
            ? "Replace 'import = require(...)' with a standard ES import or createRequire()."
            : "Replace 'import = ...' alias with a 'const' binding or 'type' alias.";
          findings.push({
            code: "IMPORT_EQUALS",
            severity: "error",
            message: `'import ${name} = ...' is not allowed with erasableSyntaxOnly`,
            hint,
            symbol: name,
            file,
            start,
            end,
          });
          break;
        }
        case "export-equals": {
          const decl = classification.node;
          findings.push({
            code: "EXPORT_EQUALS",
            severity: "error",
            message: "'export =' assignment is not allowed with erasableSyntaxOnly",
            hint: "Replace 'export =' with standard ES 'export default' or named exports.",
            file,
            start: decl.getStart(sf),
            end: decl.getEnd(),
          });
          break;
        }
        case "enum": {
          if (nonDuplicated) break;
          const name = classification.node.name.text;
          findings.push({
            code: "OTHER_NON_ERASABLE",
            severity: "error",
            message: `Non-erasable enum '${name}' is not allowed with erasableSyntaxOnly`,
            hint: "Convert the enum to a const object and union type, or resolve the reported enum skip finding.",
            symbol: name,
            file,
            start: diagStart,
            end: diagEnd,
          });
          break;
        }
        case "param-prop": {
          if (nonDuplicated) break;
          const param = classification.node;
          const symbol = ts.isIdentifier(param.name) ? param.name.text : undefined;
          const label = symbol !== undefined ? `parameter property '${symbol}'` : "parameter property";
          const finding: RawFinding = {
            code: "OTHER_NON_ERASABLE",
            severity: "error",
            message: `Non-erasable ${label} is not allowed with erasableSyntaxOnly`,
            hint: "Declare an explicit class field and assign it in the constructor, or resolve the reported parameter-property skip finding.",
            file,
            start: diagStart,
            end: diagEnd,
          };
          if (symbol !== undefined) {
            finding.symbol = symbol;
          }
          findings.push(finding);
          break;
        }
        case "other": {
          findings.push({
            code: "OTHER_NON_ERASABLE",
            severity: "error",
            message: "Non-erasable syntax is not allowed with erasableSyntaxOnly",
            hint: "Rewrite this construct to erasable TypeScript syntax.",
            file,
            start: diagStart,
            end: diagEnd,
          });
          break;
        }
      }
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

  return { findings, count, nonDuplicated };
}
