import {
  BinaryExpression,
  BreakStatement,
  CallExpression,
  ContinueStatement,
  ConditionalExpression,
  Expression,
  IfStatement,
  ImportDeclaration,
  ImportSpecifier,
  Node,
  Project,
  SourceFile as MorphSourceFile,
  Statement,
  SyntaxKind,
  ts,
  VariableDeclarationKind,
} from 'ts-morph';
import type {
  BlockedSite,
  BranchForm,
  PlannedImportPrune,
  PlannedSite,
  RemovalRequest,
  SurvivingBranch,
} from './planner';
import type { RemovalMechanism } from './mechanisms/optimizely';

interface Analysis {
  callSites: PlannedSite[];
  importsToPrune: PlannedImportPrune[];
  blocked: BlockedSite[];
}

type Survival = PlannedSite['survivingBranch'];

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function fileOf(node: Node): string {
  return node.getSourceFile().getFilePath().replace(/^\/+/, '').replace(/\\/g, '/');
}

function contains(outer: Node, inner: Node): boolean {
  return outer === inner || (outer.getStart() <= inner.getStart() && outer.getEnd() >= inner.getEnd());
}

function hasJsxAncestor(node: Node): boolean {
  return node.getAncestors().some((ancestor) => Node.isJsxExpression(ancestor));
}

function callName(call: CallExpression): string {
  const expression = call.getExpression();
  if (Node.isIdentifier(expression)) return expression.getText();
  return Node.isPropertyAccessExpression(expression) ? expression.getName() : '';
}

function containsHook(node: Node | undefined): boolean {
  if (!node) return false;
  // Include the branch node itself: a ternary branch is often the hook call
  // directly (`gate ? a : useB()`), which getDescendants alone would miss.
  const calls = node.getDescendantsOfKind(SyntaxKind.CallExpression);
  if (Node.isCallExpression(node)) calls.unshift(node);
  return calls.some((call) => /^use[A-Z0-9]/.test(callName(call)) && callName(call) !== 'useFeatureFlag');
}

function hasSideEffects(node: Node, gate: Node): boolean {
  return node.getDescendants().some((descendant) => {
    if (Node.isCallExpression(descendant)) return descendant !== gate && !contains(descendant, gate);
    if (!Node.isBinaryExpression(descendant)) return false;
    return descendant.getOperatorToken().getKind() >= SyntaxKind.FirstAssignment
      && descendant.getOperatorToken().getKind() <= SyntaxKind.LastAssignment;
  });
}

type ConditionalStructure = IfStatement | ConditionalExpression | BinaryExpression;

function enclosingConditional(gate: Node): ConditionalStructure | undefined {
  for (const ancestor of gate.getAncestors()) {
    if (Node.isIfStatement(ancestor) && contains(ancestor.getExpression(), gate)) return ancestor;
    if (Node.isConditionalExpression(ancestor) && contains(ancestor.getCondition(), gate)) return ancestor;
    if (Node.isBinaryExpression(ancestor)) {
      const kind = ancestor.getOperatorToken().getKind();
      if (kind === SyntaxKind.AmpersandAmpersandToken || kind === SyntaxKind.BarBarToken) return ancestor;
    }
    if (Node.isStatement(ancestor) || Node.isVariableDeclaration(ancestor)) break;
  }
  return undefined;
}

function unwrapParentheses(expression: Expression): Expression {
  let current: Expression = expression;
  while (Node.isParenthesizedExpression(current)) current = current.getExpression();
  return current;
}

function isSimpleGateCondition(expression: Expression, gate: Node): boolean {
  return unwrapParentheses(expression) === gate;
}

/**
 * `gate && x` / `gate || x` only has a well-defined "removed" outcome when the
 * whole expression's value is discarded: an expression statement or a JSX child
 * (`{gate && <A />}`). In a condition, initializer, return, argument, chain or
 * attribute the collapsed value would be a literal boolean, so block instead.
 */
function isCollapsibleLogical(structure: BinaryExpression, gate: Node): boolean {
  if (unwrapParentheses(structure.getLeft()) !== gate) return false;
  let parent = structure.getParent();
  while (parent && Node.isParenthesizedExpression(parent)) parent = parent.getParent();
  if (!parent) return false;
  if (Node.isExpressionStatement(parent)) return true;
  if (!Node.isJsxExpression(parent)) return false;
  const container = parent.getParent();
  return container !== undefined && (Node.isJsxElement(container) || Node.isJsxFragment(container));
}

function discardedBranchHasHook(structure: ConditionalStructure, enabled: boolean): boolean {
  if (Node.isIfStatement(structure)) {
    return enabled ? containsHook(structure.getElseStatement()) : containsHook(structure.getThenStatement());
  }
  if (Node.isConditionalExpression(structure)) {
    return enabled ? containsHook(structure.getWhenFalse()) : containsHook(structure.getWhenTrue());
  }
  const kind = structure.getOperatorToken().getKind();
  if (kind === SyntaxKind.AmpersandAmpersandToken) return !enabled && containsHook(structure.getRight());
  return enabled && containsHook(structure.getRight());
}

type IfOnlyTermination = 'non-terminating' | 'terminating' | 'ambiguous';

function statementList(statement: Statement): readonly Statement[] | undefined {
  const parent = statement.getParent();
  if (!parent) return undefined;
  if (Node.isBlock(parent) || Node.isSourceFile(parent) || Node.isCaseClause(parent)
    || Node.isDefaultClause(parent) || Node.isModuleBlock(parent)) return parent.getStatements();
  return undefined;
}

function followingStatements(statement: Statement): readonly Statement[] {
  const statements = statementList(statement);
  if (!statements) return [];
  const index = statements.findIndex(candidate => candidate.getStart() === statement.getStart());
  return index < 0 ? [] : statements.slice(index + 1);
}

function isLoop(node: Node): boolean {
  return Node.isForStatement(node) || Node.isForInStatement(node) || Node.isForOfStatement(node)
    || Node.isWhileStatement(node) || Node.isDoStatement(node);
}

/** The statement a `break`/`continue` transfers control out of, or undefined when unresolvable. */
function jumpTarget(jump: BreakStatement | ContinueStatement): Node | undefined {
  const label = jump.getLabel()?.getText();
  const boundary = functionBoundary(jump);
  for (const ancestor of jump.getAncestors()) {
    if (ancestor === boundary) return undefined;
    if (label !== undefined) {
      if (Node.isLabeledStatement(ancestor) && ancestor.getLabel().getText() === label) return ancestor;
    } else if (isLoop(ancestor) || (Node.isBreakStatement(jump) && Node.isSwitchStatement(ancestor))) {
      return ancestor;
    }
  }
  return undefined;
}

/** True when `target` is only a label wrapping `structure`, so jumping to it merely exits the `if`. */
function labelsOnly(target: Node, structure: IfStatement): boolean {
  let current: Node | undefined = structure.getParent();
  while (current && Node.isLabeledStatement(current)) {
    if (current === target) return true;
    current = current.getParent();
  }
  return false;
}

function ifOnlyTermination(structure: IfStatement): IfOnlyTermination {
  const branch = structure.getThenStatement();
  const statements = Node.isBlock(branch) ? branch.getStatements() : [branch];
  const last = statements.at(-1);
  if (last && (Node.isReturnStatement(last) || Node.isThrowStatement(last))) return 'terminating';
  if (last && (Node.isBreakStatement(last) || Node.isContinueStatement(last))) {
    // A trailing jump always leaves the consequent; it skips the following
    // siblings unless its target is a label on this very `if`.
    const target = jumpTarget(last);
    if (target && !labelsOnly(target, structure)) return 'terminating';
  }

  // Any other exit from the consequent (a partial return/throw, or a jump whose
  // target lies outside it) may end every path without a clean trailing
  // terminator; inlining would then strand unreachable code, so stay conservative.
  const boundary = functionBoundary(structure);
  const candidates = [branch, ...branch.getDescendants()];
  const containsPartialTerminator = candidates.some((candidate) => {
    if (functionBoundary(candidate) !== boundary) return false;
    if (Node.isReturnStatement(candidate) || Node.isThrowStatement(candidate)) return true;
    if (!Node.isBreakStatement(candidate) && !Node.isContinueStatement(candidate)) return false;
    const target = jumpTarget(candidate);
    return target === undefined || !contains(branch, target);
  });
  return containsPartialTerminator ? 'ambiguous' : 'non-terminating';
}

function bindingNames(name: Node): Node[] {
  if (Node.isIdentifier(name)) return [name];
  return name.getDescendantsOfKind(SyntaxKind.BindingElement).map(element => element.getNameNode())
    .filter(node => Node.isIdentifier(node));
}

/**
 * True when deleting `following` would remove something still reachable from
 * outside it: a module import/export, an exported or ambient declaration, or a
 * (possibly hoisted) declaration referenced from outside the removed range.
 */
function removalWouldDropLiveDeclaration(following: readonly Statement[]): boolean {
  const first = following[0];
  const last = following.at(-1);
  if (!first || !last) return false;
  const sourceFile = first.getSourceFile();
  const start = first.getStart();
  const end = last.getEnd();
  const inside = (node: Node) => node.getSourceFile() === sourceFile && node.getStart() >= start && node.getEnd() <= end;
  const names: Node[] = [];
  for (const statement of following) {
    if (Node.isImportDeclaration(statement) || Node.isImportEqualsDeclaration(statement)
      || Node.isExportDeclaration(statement) || Node.isExportAssignment(statement)
      || statement.getKind() === SyntaxKind.NamespaceExportDeclaration) return true;
    if (Node.isModifierable(statement) && (statement.hasModifier(SyntaxKind.ExportKeyword)
      || statement.hasModifier(SyntaxKind.DeclareKeyword))) return true;
    if (Node.isFunctionDeclaration(statement) || Node.isClassDeclaration(statement)
      || Node.isInterfaceDeclaration(statement) || Node.isTypeAliasDeclaration(statement)
      || Node.isEnumDeclaration(statement) || Node.isModuleDeclaration(statement)) {
      const name = statement.getNameNode();
      if (!name || !Node.isIdentifier(name)) return true;
      names.push(name);
    }
    // Every variable declared in the range, including nested function-scoped `var`s.
    for (const declaration of [statement, ...statement.getDescendants()]) {
      if (Node.isVariableDeclaration(declaration)) names.push(...bindingNames(declaration.getNameNode()));
    }
  }
  return names.some(name => Node.isIdentifier(name)
    && name.findReferencesAsNodes().some(reference => !inside(reference)));
}

function classify(
  gate: Expression,
  request: RemovalRequest,
  allowNegation = false,
): { form?: BranchForm; survival?: Survival; blocked?: BlockedSite } {
  const file = fileOf(gate);
  const line = gate.getStartLineNumber();
  let enabled = request.keep === 'enabled';
  let condition: Node = gate;
  const prefix = gate.getParentIfKind(SyntaxKind.PrefixUnaryExpression);
  if (prefix?.getOperatorToken() === SyntaxKind.ExclamationToken && allowNegation) {
    condition = prefix;
    enabled = !enabled;
  } else if (prefix && contains(prefix, gate)) {
    return { blocked: { file, line, reason: 'negated-or-complex-condition', detail: 'Negated gate conditions require manual review.' } };
  }

  const structure = enclosingConditional(condition);
  if (!structure) {
    return { blocked: { file, line, reason: 'unsupported-shape', detail: 'Gate call is not in a supported branch shape.' } };
  }

  if (Node.isIfStatement(structure) && !isSimpleGateCondition(structure.getExpression(), condition)) {
    return { blocked: { file, line, reason: 'negated-or-complex-condition', detail: 'Complex gate conditions require manual review.' } };
  }
  if (Node.isConditionalExpression(structure) && !isSimpleGateCondition(structure.getCondition(), condition)) {
    return { blocked: { file, line, reason: 'negated-or-complex-condition', detail: 'Complex gate conditions require manual review.' } };
  }
  if (Node.isBinaryExpression(structure) && !isCollapsibleLogical(structure, condition)) {
    return { blocked: { file, line, reason: 'negated-or-complex-condition', detail: 'Compound gate expression is not a standalone statement or JSX child; manual review required.' } };
  }

  if (discardedBranchHasHook(structure, enabled)) {
    return { blocked: { file, line, reason: 'hook-ordering', detail: 'Collapsing this branch would remove a React hook call.' } };
  }
  if (Node.isBinaryExpression(structure) && hasSideEffects(structure, condition)) {
    return { blocked: { file, line, reason: 'side-effect-condition', detail: 'Compound condition contains another call or assignment.' } };
  }

  if (Node.isIfStatement(structure)) {
    const hasElse = structure.getElseStatement() !== undefined;
    const following = !hasElse && enabled ? followingStatements(structure) : [];
    if (following.length > 0) {
      const termination = ifOnlyTermination(structure);
      if (termination === 'ambiguous') {
        return {
          blocked: {
            file,
            line,
            reason: 'unsupported-shape',
            detail: 'If-only consequent may terminate only some paths; following statements cannot be removed safely.',
          },
        };
      }
      if (termination === 'terminating' && removalWouldDropLiveDeclaration(following)) {
        return {
          blocked: {
            file,
            line,
            reason: 'unsupported-shape',
            detail: 'Statements after the terminating consequent declare bindings used elsewhere (or exports); they cannot be removed safely.',
          },
        };
      }
    }
    return {
      form: hasElse ? 'if-else' : 'if-only',
      survival: enabled ? 'consequent' : hasElse ? 'alternate' : 'removed',
    };
  }
  if (Node.isConditionalExpression(structure)) {
    return {
      form: hasJsxAncestor(structure) ? 'jsx-conditional' : 'ternary',
      survival: enabled ? 'consequent' : 'alternate',
    };
  }
  const isAnd = structure.getOperatorToken().getKind() === SyntaxKind.AmpersandAmpersandToken;
  return {
    form: isAnd ? 'logical-and' : 'logical-or',
    survival: isAnd ? (enabled ? 'element' : 'removed') : (enabled ? 'removed' : 'element'),
  };
}

function functionBoundary(node: Node): Node | undefined {
  return node.getAncestors().find((ancestor) => Node.isFunctionDeclaration(ancestor)
    || Node.isFunctionExpression(ancestor)
    || Node.isArrowFunction(ancestor)
    || Node.isMethodDeclaration(ancestor)
    || Node.isConstructorDeclaration(ancestor)
    || Node.isGetAccessorDeclaration(ancestor)
    || Node.isSetAccessorDeclaration(ancestor));
}

function storedConstSite(
  gate: CallExpression,
  request: RemovalRequest,
): { site?: PlannedSite; blocked?: BlockedSite } | undefined {
  const declaration = gate.getParentIfKind(SyntaxKind.VariableDeclaration);
  if (!declaration || declaration.getInitializer() !== gate) return undefined;
  const file = fileOf(gate);
  const line = gate.getStartLineNumber();
  const block = (reason: BlockedSite['reason'], detail: string) => ({
    blocked: { file, line, reason, detail },
  });
  const statement = declaration.getVariableStatement();
  if (!statement || statement.getDeclarationKind() !== VariableDeclarationKind.Const) {
    return block('unsupported-shape', 'Stored gate bindings must be const and never reassigned.');
  }
  if (statement.isExported()) {
    return block('unsupported-shape', 'Exported stored gate bindings cannot be safely bounded to this file.');
  }
  const binding = declaration.getNameNode();
  if (!Node.isIdentifier(binding) || !Node.isReferenceFindable(binding)) {
    return block('unsupported-shape', 'Stored gate binding must be one local identifier.');
  }

  const references = binding.findReferencesAsNodes();
  const declarationBoundary = functionBoundary(declaration);
  if (references.some((reference) => functionBoundary(reference) !== declarationBoundary)) {
    return block('unsupported-shape', `Stored gate binding ${binding.getText()} is captured in a closure.`);
  }

  const usages: NonNullable<PlannedSite['storedConst']>['usages'] = [];
  for (const reference of references) {
    if (!Node.isIdentifier(reference)) {
      return block('unsupported-shape', `Stored gate binding ${binding.getText()} has an unbounded reference.`);
    }
    const result = classify(reference, request, true);
    if (result.blocked || !result.form || result.form === 'stored-const' || result.form === 'unknown' || !result.survival) {
      return block(
        result.blocked?.reason ?? 'unsupported-shape',
        `Stored gate binding ${binding.getText()} has an unsupported use at line ${reference.getStartLineNumber()}: ${result.blocked?.detail ?? reference.getParent()?.getText() ?? reference.getText()}`,
      );
    }
    usages.push({
      line: reference.getStartLineNumber(),
      form: result.form,
      survivingBranch: result.survival,
      summary: `${result.form}: keep the ${request.keep} outcome (${result.survival}).`,
    });
  }
  usages.sort((left, right) => left.line - right.line || compareText(left.summary, right.summary));

  return {
    site: {
      file,
      line,
      form: 'stored-const',
      survivingBranch: 'removed',
      summary: `stored-const: remove ${binding.getText()} and collapse ${usages.length} usage${usages.length === 1 ? '' : 's'} for the ${request.keep} outcome.`,
      storedConst: {
        binding: binding.getText(),
        declarationLine: declaration.getStartLineNumber(),
        removeDeclaration: true,
        usages,
      },
    },
  };
}

function importBindingNode(specifier: ImportSpecifier): Node {
  return specifier.getAliasNode() ?? specifier.getNameNode();
}

function hypotheticalImportPrunes(
  source: MorphSourceFile,
  plannedCalls: readonly CallExpression[],
): PlannedImportPrune[] {
  if (plannedCalls.length === 0) return [];
  const prunes: PlannedImportPrune[] = [];
  for (const declaration of source.getImportDeclarations()) {
    for (const specifier of declaration.getNamedImports()) {
      const binding = importBindingNode(specifier);
      // Conservative by name, not symbol: shorthand properties (`{ FEATURES }`) and
      // re-exports (`export { useFeatureFlag }`) carry different symbols, so a
      // symbol match would miss them and propose a breaking prune. A same-named
      // identifier anywhere outside the planned gates keeps the import.
      const references = source.getDescendantsOfKind(SyntaxKind.Identifier)
        .filter((identifier) => identifier !== binding && identifier !== specifier.getNameNode()
          && identifier.getText() === binding.getText());
      if (references.length === 0 || references.some((reference) =>
        !plannedCalls.some((call) => contains(call, reference)))) continue;
      const local = specifier.getAliasNode()?.getText() ?? specifier.getName();
      prunes.push({
        file: fileOf(specifier),
        line: specifier.getStartLineNumber(),
        specifier: local,
        detail: `Import binding ${local} would be unused after planned gate collapses.`,
      });
    }
  }
  return prunes;
}

function within(covered: readonly Node[], node: Node): boolean {
  return covered.some((outer) => outer.getSourceFile() === node.getSourceFile() && contains(outer, node));
}

/**
 * Default-deny whole-map detection: every value-position use of the canonical
 * `FEATURES` name is treated as an indirect reference (alias, destructure,
 * shorthand, `Object.*`, call argument, spread, `for…in`, export, assignment…)
 * EXCEPT the shapes known not to reach a specific entry indirectly:
 * - static member access `FEATURES.KEY` / `FEATURES['KEY']` (judged by the
 *   access scan); computed access can reach any key and is therefore blocked,
 * - the name slot of a declaration, property, parameter, or JSX attribute,
 * - import/export specifiers (the binding itself, not a use),
 * - type positions (`typeof FEATURES`), which have no runtime effect.
 */
function wholeMapUse(identifier: Node): Node | undefined {
  const parent = identifier.getParent();
  if (!parent) return undefined;
  if (Node.isPropertyAccessExpression(parent) && parent.getExpression() === identifier) return undefined;
  if (Node.isElementAccessExpression(parent) && parent.getExpression() === identifier) {
    const argument = parent.getArgumentExpression();
    if (argument && (Node.isStringLiteral(argument) || Node.isNoSubstitutionTemplateLiteral(argument))) {
      return undefined;
    }
    return parent;
  }
  if (Node.isImportSpecifier(parent) || Node.isExportSpecifier(parent)
    || Node.isImportClause(parent) || Node.isNamespaceImport(parent)) return undefined;
  if (Node.isBindingElement(parent) && parent.getPropertyNameNode() === identifier) return undefined;
  const nameNode = (parent as Node & { getNameNode?: () => Node | undefined }).getNameNode?.();
  if (nameNode === identifier && !Node.isShorthandPropertyAssignment(parent)) return undefined;
  if (identifier.getFirstAncestorByKind(SyntaxKind.TypeQuery)) return undefined;
  return parent;
}

function siteText(site: Node): string {
  const text = site.getText().split('\n')[0];
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

export function analyzeTypescript(
  project: Project,
  request: RemovalRequest,
  mechanism: RemovalMechanism,
  featureValueMap: ReadonlyMap<string, string>,
): Analysis {
  const callSites: PlannedSite[] = [];
  const blocked: BlockedSite[] = [];
  const importsToPrune: PlannedImportPrune[] = [];

  const program = project.getProgram();
  const flagKeys = mechanism.keysFor(request.flag, project, featureValueMap);
  const hasTextualDefinition = [...featureValueMap.values()].includes(request.flag);
  // Nodes already accounted for as a planned gate argument or a blocked site.
  const covered: Node[] = [];

  for (const source of project.getSourceFiles().sort((a, b) => compareText(fileOf(a), fileOf(b)))) {
    // Syntactic diagnostics only: checker-phase 1xxx codes (e.g. TS1192 "no default
    // export") are not parse failures and must not masquerade as one.
    const parseDiagnostic = program.getSyntacticDiagnostics(source)[0];
    if (parseDiagnostic) {
      const message = parseDiagnostic.getMessageText();
      blocked.push({
        file: fileOf(source),
        line: parseDiagnostic.getLineNumber() ?? 1,
        reason: 'parse-error',
        detail: `Source could not be parsed: ${typeof message === 'string' ? message : message.getMessageText()}`,
      });
      continue;
    }

    const gateArguments = new Set<Node>();
    const plannedInSource: CallExpression[] = [];
    for (const node of source.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      if (mechanism.rawStringGateFlag(node) === request.flag) {
        covered.push(node);
        blocked.push({
          file: fileOf(node),
          line: node.getStartLineNumber(),
          reason: 'unsupported-shape',
          detail: 'Raw-string gate arguments are not supported for planning in Phase 1.',
        });
        continue;
      }
      if (!mechanism.isGateCall(node)) continue;
      const firstArgument = node.getArguments()[0];
      if (firstArgument) gateArguments.add(firstArgument);
      const resolution = mechanism.resolveGate(node, project, featureValueMap);
      if (resolution.flag !== request.flag) {
        const member = firstArgument ? mechanism.memberName(firstArgument) : undefined;
        if (resolution.ambiguous && member !== undefined && flagKeys.has(member)) {
          covered.push(node);
          blocked.push({
            file: fileOf(node),
            line: node.getStartLineNumber(),
            reason: 'ambiguous-binding',
            detail: resolution.detail ?? 'Gate binding could not be resolved.',
          });
        }
        continue;
      }
      // Bracket-access gates (`FEATURES['KEY']`) are detected but their
      // transformation is Phase 2; reporting them keeps the definition in place.
      if (firstArgument && Node.isElementAccessExpression(firstArgument)) {
        covered.push(node);
        blocked.push({
          file: fileOf(node),
          line: node.getStartLineNumber(),
          reason: 'unsupported-shape',
          detail: `Bracket-access gate argument ${firstArgument.getText()} is not supported for planning.`,
        });
        continue;
      }
      const stored = storedConstSite(node, request);
      if (stored) {
        covered.push(node);
        if (stored.blocked) {
          blocked.push(stored.blocked);
          continue;
        }
        if (stored.site) {
          plannedInSource.push(node);
          callSites.push(stored.site);
        }
        continue;
      }
      const result = classify(node, request);
      covered.push(node);
      if (result.blocked) {
        blocked.push(result.blocked);
        continue;
      }
      if (!result.form || !result.survival) continue;
      plannedInSource.push(node);
      callSites.push({
        file: fileOf(node),
        line: node.getStartLineNumber(),
        form: result.form,
        survivingBranch: result.survival,
        summary: `${result.form}: keep the ${request.keep} outcome (${result.survival}).`,
      });
    }

    // Any other resolved `FEATURES.KEY` / `FEATURES['KEY']` use (e.g.
    // `client.decide(FEATURES.KEY)`, `flag === FEATURES['KEY']`) would break once
    // the definition is deleted. Computed `FEATURES[key]` is handled below as a
    // whole-map use because it can resolve to any flag at runtime.
    const accesses = [
      ...source.getDescendantsOfKind(SyntaxKind.PropertyAccessExpression),
      ...source.getDescendantsOfKind(SyntaxKind.ElementAccessExpression),
    ];
    for (const access of accesses) {
      const member = mechanism.memberName(access);
      if (gateArguments.has(access) || member === undefined || !flagKeys.has(member)) continue;
      const resolution = mechanism.resolveMember(access, project, featureValueMap);
      if (resolution.flag !== request.flag && !resolution.ambiguous) continue;
      covered.push(access);
      blocked.push({
        file: fileOf(access),
        line: access.getStartLineNumber(),
        reason: resolution.ambiguous ? 'ambiguous-binding' : 'unsupported-shape',
        detail: resolution.ambiguous
          ? resolution.detail ?? `${access.getText()} cannot be safely resolved.`
          : `${access.getText()} is referenced outside a supported gate; deleting the definition would break it.`,
      });
    }

    // Textual identity cannot safely follow whole-map aliases, destructuring,
    // shorthand properties, reflective Object.* calls, or the map escaping as a
    // value. Any unaccounted value use of the canonical name therefore
    // suppresses definition deletion (see wholeMapUse for the exemptions).
    if (hasTextualDefinition) {
      for (const identifier of source.getDescendantsOfKind(SyntaxKind.Identifier)) {
        if (identifier.getText() !== 'FEATURES' || within(covered, identifier)) continue;
        const site = wholeMapUse(identifier);
        if (!site) continue;
        // A direct downstream use may already have produced a stronger blocked
        // site (for example `const G = FEATURES; decide(G.KEY)`). One blocked
        // site is sufficient to suppress definition deletion.
        if (blocked.some((entry) => entry.file === fileOf(identifier))) continue;
        covered.push(site);
        blocked.push({
          file: fileOf(identifier),
          line: identifier.getStartLineNumber(),
          reason: 'unsupported-shape',
          detail: `${siteText(site)} uses the whole FEATURES map indirectly; deleting the definition may break it.`,
        });
      }
    }
    importsToPrune.push(...hypotheticalImportPrunes(source, plannedInSource));
  }
  return { callSites, importsToPrune, blocked };
}

function sourceFor(project: Project, file: string): MorphSourceFile | undefined {
  return project.getSourceFiles().find(source => fileOf(source) === file);
}

/**
 * Text for the surviving branch of a collapsed expression. `replaced` is the
 * node being substituted: an object literal that becomes an arrow body or the
 * start of an expression statement would re-parse as a block (`() => { a: 1 }`
 * silently returns undefined), and a function/class expression at statement
 * start would re-parse as a declaration, so those are parenthesised too.
 */
function replacementText(expression: Expression, replaced: Node): string {
  const text = expression.getText();
  const parent = replaced.getParent();
  const statementStart = parent !== undefined && Node.isExpressionStatement(parent);
  const arrowBody = parent !== undefined && Node.isArrowFunction(parent);
  return Node.isBinaryExpression(expression)
    || Node.isConditionalExpression(expression)
    || Node.isArrowFunction(expression)
    || Node.isAsExpression(expression)
    || Node.isSatisfiesExpression(expression)
    || ((statementStart || arrowBody) && Node.isObjectLiteralExpression(expression))
    || (statementStart && (Node.isFunctionExpression(expression) || Node.isClassExpression(expression)))
    ? `(${text})`
    : text;
}

/** True when `statement` sits in a statement list, so it may become 0..n statements. */
function inStatementList(statement: Statement): boolean {
  return statementList(statement) !== undefined;
}

/**
 * Shift the continuation lines of a moved statement from indent `from` to `to`.
 * Line breaks inside string and template literals are part of the runtime
 * value, so their following whitespace is left byte-for-byte untouched.
 */
function reindentMovedText(node: Node, from: string, to: string): string {
  const text = node.getText();
  if (from === to || from.length === 0) return text;
  const origin = node.getStart();
  const literals = [node, ...node.getDescendants()]
    .filter(candidate => Node.isStringLiteral(candidate) || Node.isNoSubstitutionTemplateLiteral(candidate)
      || Node.isTemplateHead(candidate) || Node.isTemplateMiddle(candidate) || Node.isTemplateTail(candidate))
    .map(literal => [literal.getStart() - origin, literal.getEnd() - origin] as const);
  return text.replace(/(\r?\n)([ \t]*)/g, (match, newline: string, indent: string, offset: number) => {
    if (literals.some(([start, end]) => offset > start && offset < end)) return match;
    return indent.startsWith(from) ? `${newline}${to}${indent.slice(from.length)}` : match;
  });
}

/**
 * Surviving if-branch text. A block is flattened only when the `if` sits in a
 * statement list and flattening cannot change scoping; as the sole body of an
 * `else`, loop or label the braces are kept so every statement stays governed.
 */
function inlineStatement(structure: IfStatement, statement: Statement): string | undefined {
  if (!Node.isBlock(statement) || !inStatementList(structure)) return statement.getText();
  const children = statement.getStatements();
  const preservesLexicalScope = children.some(child =>
    Node.isClassDeclaration(child)
      || Node.isFunctionDeclaration(child)
      || (Node.isVariableStatement(child) && child.getDeclarationKind() !== VariableDeclarationKind.Var));
  if (preservesLexicalScope) return statement.getText();
  if (children.length === 0) return undefined;
  // `replaceExact` writes `\n` as the file's newline (see applyPlannedSites).
  const outerIndent = lineIndentation(structure);
  return children.map(child => reindentMovedText(child, lineIndentation(child), outerIndent))
    .join(`\n${outerIndent}`);
}

/** The literal leading whitespace of the node's line (getIndentationText normalises to the project's indent unit). */
function lineIndentation(node: Node): string {
  const text = node.getSourceFile().getFullText();
  const lineStart = text.lastIndexOf('\n', node.getStart() - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))?.[0] ?? '';
}

/**
 * Replace exactly the node's text. `Node.replaceWithText` re-indents every
 * continuation line with the project's default indentation, which reprints
 * surviving branches with extra indentation; a source-level range replacement
 * leaves the surviving text byte-for-byte as written.
 */
function replaceExact(node: Node, text: string): void {
  node.getSourceFile().replaceText([node.getStart(), node.getEnd()], text);
}

function removeIfStatement(structure: IfStatement): void {
  const parent = structure.getParent();
  if (inStatementList(structure) || (Node.isIfStatement(parent) && parent.getElseStatement() === structure)) {
    structure.remove();
    return;
  }
  // Sole body of a loop/label/then-branch: an empty block keeps the syntax valid.
  replaceExact(structure, '{}');
}

function removeLogicalExpression(expression: Expression): void {
  let removable: Node = expression;
  while (Node.isParenthesizedExpression(removable.getParent())) removable = removable.getParentOrThrow();
  const parent = removable.getParent();
  if (parent && Node.isExpressionStatement(parent)) {
    parent.remove();
    return;
  }
  if (parent && Node.isJsxExpression(parent)) {
    replaceExact(parent, '');
    return;
  }
  throw new Error(`Cannot safely remove ${expression.getText()} from ${parent?.getKindName() ?? 'unknown context'}.`);
}

function applyCollapse(gate: Node, form: BranchForm, survivingBranch: SurvivingBranch): void {
  const structure = enclosingConditional(gate);
  const actualForm: BranchForm | undefined = structure && (Node.isIfStatement(structure)
    ? (structure.getElseStatement() ? 'if-else' : 'if-only')
    : Node.isConditionalExpression(structure)
      ? (hasJsxAncestor(structure) ? 'jsx-conditional' : 'ternary')
      : structure.getOperatorToken().getKind() === SyntaxKind.AmpersandAmpersandToken
        ? 'logical-and'
        : 'logical-or');
  if (!structure || actualForm !== form) {
    throw new Error(`Planned ${form} structure no longer matches source.`);
  }

  if (Node.isIfStatement(structure)) {
    if (survivingBranch === 'removed') {
      removeIfStatement(structure);
      return;
    }
    const branch = survivingBranch === 'consequent'
      ? structure.getThenStatement()
      : structure.getElseStatement();
    if (!branch) throw new Error(`Planned ${survivingBranch} branch is absent.`);
    const text = inlineStatement(structure, branch);
    if (text === undefined) removeIfStatement(structure);
    else {
      const following = form === 'if-only' && survivingBranch === 'consequent'
        && ifOnlyTermination(structure) === 'terminating'
        ? followingStatements(structure)
        : [];
      const end = following.at(-1)?.getEnd() ?? structure.getEnd();
      structure.getSourceFile().replaceText([structure.getStart(), end], text);
    }
    return;
  }

  if (Node.isConditionalExpression(structure)) {
    const branch = survivingBranch === 'consequent'
      ? structure.getWhenTrue()
      : structure.getWhenFalse();
    replaceExact(structure, replacementText(branch, structure));
    return;
  }

  if (Node.isBinaryExpression(structure)) {
    if (survivingBranch === 'removed') {
      removeLogicalExpression(structure);
      return;
    }
    replaceExact(structure, replacementText(structure.getRight(), structure));
    return;
  }

  throw new Error(`Unsupported planned ${form} structure.`);
}

/** Re-checks that a candidate call is a gate for the flag being retired. */
export type PlannedGateMatcher = (call: CallExpression) => boolean;

/**
 * A node on `line` that `accept` identifies as the planned gate and that the
 * planner would classify with the planned form and surviving branch. Reusing
 * planner classification prevents an unsupported same-flag condition on the
 * same line from being mistaken for the planned site. The last match is used
 * so nested/sibling same-line gates are consumed inside-out/right-to-left.
 */
function gateAtLine(
  source: MorphSourceFile,
  line: number,
  form: BranchForm,
  survivingBranch: SurvivingBranch,
  accept: (node: Node) => boolean,
): Node {
  const gate = source.getDescendants().reverse().find(node =>
    node.getStartLineNumber() === line
      && (Node.isCallExpression(node) || Node.isIdentifier(node))
      && accept(node)
      && (() => {
        const allowNegation = Node.isIdentifier(node);
        return (['enabled', 'disabled'] as const).some(keep => {
          const result = classify(node, { mechanism: 'optimizely', flag: '', keep }, allowNegation);
          return !result.blocked && result.form === form && result.survival === survivingBranch;
        });
      })());
  if (!gate) throw new Error(`No ${form} gate found at ${fileOf(source)}:${line}.`);
  return gate;
}

type StoredPlan = NonNullable<PlannedSite['storedConst']>;

function storedDeclaration(source: MorphSourceFile, stored: StoredPlan) {
  const declaration = source.getDescendantsOfKind(SyntaxKind.VariableDeclaration).find(candidate =>
    candidate.getName() === stored.binding && candidate.getStartLineNumber() === stored.declarationLine);
  if (!declaration) throw new Error(`Stored gate ${stored.binding} declaration no longer exists.`);
  return declaration;
}

function referencesDeclaration(identifier: Node, declaration: Node, binding: string): boolean {
  return Node.isIdentifier(identifier)
    && identifier.getText() === binding
    && (identifier.getSymbol()?.getDeclarations().some(item => item === declaration) ?? false);
}

/** One line-anchored edit belonging to a planned site. */
interface SiteOperation {
  site: PlannedSite;
  line: number;
  kind: 'collapse' | 'declaration';
  run(source: MorphSourceFile): void;
}

class SiteApplyError extends Error {
  constructor(readonly site: PlannedSite, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

function siteOperations(site: PlannedSite, isPlannedGate: PlannedGateMatcher): SiteOperation[] {
  if (site.form !== 'stored-const') {
    return [{
      site,
      line: site.line,
      kind: 'collapse',
      run: source => applyCollapse(
        gateAtLine(source, site.line, site.form, site.survivingBranch,
          node => Node.isCallExpression(node) && isPlannedGate(node)),
        site.form,
        site.survivingBranch,
      ),
    }];
  }
  const stored = site.storedConst;
  if (!stored) {
    return [{ site, line: site.line, kind: 'declaration', run: () => { throw new Error('Stored-const plan is missing its usage metadata.'); } }];
  }
  const usages: SiteOperation[] = stored.usages.map(usage => ({
    site,
    line: usage.line,
    kind: 'collapse',
    run: (source) => {
      const declaration = storedDeclaration(source, stored);
      const identifier = gateAtLine(source, usage.line, usage.form, usage.survivingBranch,
        node => referencesDeclaration(node, declaration, stored.binding));
      applyCollapse(identifier, usage.form, usage.survivingBranch);
    },
  }));
  return [...usages, {
    site,
    line: stored.declarationLine,
    kind: 'declaration',
    run: (source) => {
      const declaration = storedDeclaration(source, stored);
      const initializer = declaration.getInitializer();
      if (!initializer || !Node.isCallExpression(initializer) || !isPlannedGate(initializer)) {
        throw new Error(`Stored gate ${stored.binding} is no longer initialised by the planned gate.`);
      }
      const nameNode = declaration.getNameNode();
      const remaining = source.getDescendantsOfKind(SyntaxKind.Identifier).some(identifier =>
        identifier !== nameNode && referencesDeclaration(identifier, declaration, stored.binding));
      if (remaining) throw new Error(`Stored gate ${stored.binding} still has unplanned references.`);
      declaration.remove();
    },
  }];
}

/**
 * Run every operation of `sites` in one bottom-up pass so each line anchor is
 * still valid when used: an edit only shifts lines at or below its own line.
 * Ties run collapses before declaration removals (`const x = g; if (x) …` on
 * one line), then in plan order.
 */
function runFileOperations(source: MorphSourceFile, sites: readonly PlannedSite[], isPlannedGate: PlannedGateMatcher): void {
  const operations = sites.flatMap(site => siteOperations(site, isPlannedGate))
    .map((operation, order) => ({ operation, order }))
    .sort((left, right) => right.operation.line - left.operation.line
      || (left.operation.kind === right.operation.kind ? 0 : left.operation.kind === 'collapse' ? -1 : 1)
      || left.order - right.order);
  for (const { operation } of operations) {
    try {
      operation.run(source);
    } catch (error) {
      throw new SiteApplyError(operation.site, error);
    }
  }
}

export interface AppliedSiteResult {
  applied: PlannedSite[];
  skipped: Array<{ site: PlannedSite; reason: string }>;
}

/**
 * Apply only planner-authorised sites; every gate is re-verified with
 * `isPlannedGate`. Sites are transactional: when one fails under
 * `allowPartial`, its file is restored to the original text and the remaining
 * sites are re-applied from the original line anchors without it.
 */
export function applyPlannedSites(
  project: Project,
  sites: readonly PlannedSite[],
  allowPartial: boolean,
  isPlannedGate: PlannedGateMatcher,
): AppliedSiteResult {
  const applied: PlannedSite[] = [];
  const skipped: Array<{ site: PlannedSite; reason: string }> = [];
  const byFile = new Map<string, PlannedSite[]>();
  for (const site of sites) byFile.set(site.file, [...(byFile.get(site.file) ?? []), site]);

  const previousNewLine = project.manipulationSettings.getNewLineKind();
  try {
    for (const file of [...byFile.keys()].sort(compareText)) {
      let active = byFile.get(file) ?? [];
      const source = sourceFor(project, file);
      if (!source) {
        const reason = `Planned source ${file} is not in the project.`;
        if (!allowPartial) throw new Error(reason);
        skipped.push(...active.map(site => ({ site, reason })));
        continue;
      }
      const original = source.getFullText();
      // Inserted text uses the manipulation newline; match the file's own style.
      project.manipulationSettings.set({
        newLineKind: original.includes('\r\n') ? ts.NewLineKind.CarriageReturnLineFeed : ts.NewLineKind.LineFeed,
      });
      while (active.length > 0) {
        try {
          runFileOperations(source, active, isPlannedGate);
          applied.push(...active);
          break;
        } catch (error) {
          // Recreate from the exact original text; replaceWithText would
          // normalise newlines through the code writer.
          project.createSourceFile(source.getFilePath(), original, { overwrite: true });
          if (!allowPartial) throw error;
          const failed = error instanceof SiteApplyError ? error.site : undefined;
          const reason = error instanceof Error ? error.message : String(error);
          if (!failed) {
            skipped.push(...active.map(site => ({ site, reason })));
            break;
          }
          skipped.push({ site: failed, reason });
          active = active.filter(site => site !== failed);
        }
      }
    }
  } finally {
    project.manipulationSettings.set({ newLineKind: previousNewLine });
  }
  return { applied, skipped };
  return { applied, skipped };
}

function isDeclarationName(reference: Node): boolean {
  // A shorthand property declares its object key but simultaneously reads the
  // in-scope value, so it is a live reference for orphan analysis.
  if (Node.isShorthandPropertyAssignment(reference.getParent())) return false;
  // `export { x }` declares an export alias with the same name node, but it
  // also reads (and publishes) the local binding, so it keeps that binding live.
  if (Node.isExportSpecifier(reference.getParent())) return false;
  return reference.getSymbol()?.getDeclarations().some(declaration => {
    const compilerDeclaration = declaration.compilerNode as ts.NamedDeclaration;
    return compilerDeclaration.name === reference.compilerNode;
  }) ?? false;
}

function hasSyntacticReference(binding: Node): boolean {
  if (!Node.isIdentifier(binding)) return false;
  const declarations = binding.getSymbol()?.getDeclarations() ?? [];
  const checker = binding.getProject().getTypeChecker();
  return binding.getSourceFile().getDescendantsOfKind(SyntaxKind.Identifier).some((reference) => {
    if (reference.getText() !== binding.getText() || isDeclarationName(reference)) return false;
    const parent = reference.getParent();
    const symbol = Node.isShorthandPropertyAssignment(parent)
      ? checker.getShorthandAssignmentValueSymbol(parent)
      : reference.getSymbol();
    if (!symbol) return true;
    if (declarations.length === 0) return true;
    return symbol.getDeclarations().some(referenceDeclaration => declarations.some(bindingDeclaration => (
      referenceDeclaration.compilerNode === bindingDeclaration.compilerNode
      || (referenceDeclaration.getSourceFile() === bindingDeclaration.getSourceFile()
        && referenceDeclaration.getKind() === bindingDeclaration.getKind()
        && referenceDeclaration.getStart() === bindingDeclaration.getStart()
        && referenceDeclaration.getEnd() === bindingDeclaration.getEnd())
    )));
  });
}

function hasNoReferences(binding: Node | undefined, sameFileOnly = false): boolean {
  return binding !== undefined
    && Node.isReferenceFindable(binding)
    // For imports ts-morph includes both the local binding and the declaration
    // exported by the source module. Neither is a live use of the binding.
    // Import bindings are module-scoped, so uses of the same export through
    // other files' imports (`sameFileOnly`) never keep this binding alive.
    && binding.findReferencesAsNodes()
      .filter(reference => !sameFileOnly || reference.getSourceFile() === binding.getSourceFile())
      .every(isDeclarationName)
    // Re-check syntax because repeated AST replacements can make language-service
    // reference results temporarily stale until the next project refresh.
    && !hasSyntacticReference(binding);
}

function isDeferredFunction(node: Node): boolean {
  return Node.isArrowFunction(node) || Node.isFunctionExpression(node);
}

function isInsideDeferredFunction(node: Node, initializer: Node): boolean {
  if (isDeferredFunction(initializer)) return true;
  for (let parent = node.getParent(); parent && parent !== initializer; parent = parent.getParent()) {
    if (isDeferredFunction(parent)) return true;
  }
  return false;
}

/** An initializer is removable only when evaluating it cannot perform observable work. */
function isSideEffectFreeInitializer(initializer: Expression | undefined): boolean {
  if (!initializer || isDeferredFunction(initializer)) return true;
  return ![initializer, ...initializer.getDescendants()].some((node) => {
    if (node !== initializer && isInsideDeferredFunction(node, initializer)) return false;
    if (Node.isCallExpression(node)
      || Node.isNewExpression(node)
      || Node.isAwaitExpression(node)
      || Node.isYieldExpression(node)
      || Node.isTaggedTemplateExpression(node)
      // Decorators are invoked when a class expression is evaluated.
      || Node.isDecorator(node)) return true;
    if (Node.isBinaryExpression(node)) {
      const operator = node.getOperatorToken().getKind();
      return operator >= SyntaxKind.FirstAssignment && operator <= SyntaxKind.LastAssignment;
    }
    if (Node.isPrefixUnaryExpression(node) || Node.isPostfixUnaryExpression(node)) {
      const operator = node.getOperatorToken();
      return operator === SyntaxKind.PlusPlusToken || operator === SyntaxKind.MinusMinusToken;
    }
    return Node.isDeleteExpression(node);
  });
}

function orphanKey(source: MorphSourceFile, kind: string, text: string): string {
  return `${fileOf(source)}\0${kind}\0${text}`;
}

function isAmbientDeclaration(node: Node): boolean {
  return node.getSourceFile().isDeclarationFile()
    || node.getAncestors().some(ancestor => Node.isModuleDeclaration(ancestor) && ancestor.hasDeclareKeyword());
}

/**
 * Classic-runtime JSX (`jsx: react`) implicitly reads `React`, which find
 * references does not report; pruning it would break every remaining tag.
 */
function isImplicitJsxFactory(binding: Node): boolean {
  return binding.getText() === 'React'
    && binding.getSourceFile().getFirstDescendant(node => Node.isJsxElement(node)
      || Node.isJsxSelfClosingElement(node)
      || Node.isJsxFragment(node)) !== undefined;
}

function isPrunableImportBinding(binding: Node | undefined): binding is Node {
  return binding !== undefined && hasNoReferences(binding, true) && !isImplicitJsxFactory(binding);
}

function pruneImports(source: MorphSourceFile, existingOrphans: ReadonlySet<string>): number {
  const candidates: Array<{ start: number; remove: () => void; declaration: ImportDeclaration }> = [];
  for (const declaration of source.getImportDeclarations()) {
    const defaultImport = declaration.getDefaultImport();
    const defaultKey = defaultImport && orphanKey(source, 'import-default', defaultImport.getText());
    if (isPrunableImportBinding(defaultImport) && defaultKey && !existingOrphans.has(defaultKey)) {
      candidates.push({ start: defaultImport.getStart(), remove: () => declaration.removeDefaultImport(), declaration });
    }
    const namespaceImport = declaration.getNamespaceImport();
    const namespaceKey = namespaceImport && orphanKey(source, 'import-namespace', namespaceImport.getText());
    if (isPrunableImportBinding(namespaceImport) && namespaceKey && !existingOrphans.has(namespaceKey)) {
      candidates.push({ start: namespaceImport.getStart(), remove: () => declaration.removeNamespaceImport(), declaration });
    }
    for (const specifier of declaration.getNamedImports()) {
      const binding = importBindingNode(specifier);
      const key = orphanKey(source, 'import-named', binding.getText());
      if (!isPrunableImportBinding(binding) || existingOrphans.has(key)) continue;
      candidates.push({ start: specifier.getStart(), remove: () => specifier.remove(), declaration });
    }
  }
  const changedDeclarations = new Set<ImportDeclaration>();
  for (const candidate of candidates.sort((left, right) => right.start - left.start)) {
    candidate.remove();
    changedDeclarations.add(candidate.declaration);
  }
  for (const declaration of changedDeclarations) {
    if (declaration.getNamedImports().length === 0
      && !declaration.getDefaultImport()
      && !declaration.getNamespaceImport()) declaration.remove();
  }
  return candidates.length;
}

function pruneLocalDeclarations(source: MorphSourceFile, existingOrphans: ReadonlySet<string>): number {
  if (source.isDeclarationFile()) return 0;
  const candidates: Array<{ start: number; remove: () => void }> = [];
  for (const declaration of [...source.getDescendantsOfKind(SyntaxKind.VariableDeclaration)]) {
    const statement = declaration.getVariableStatement();
    if (!statement) continue;
    if (statement.isExported() || statement.hasDeclareKeyword() || isAmbientDeclaration(declaration)) continue;
    // Only block-scoped `const`/`let`: `var` may be a script global and
    // `using` disposes its value on scope exit.
    const kind = statement.getDeclarationKind();
    if (kind !== VariableDeclarationKind.Const && kind !== VariableDeclarationKind.Let) continue;
    const binding = declaration.getNameNode();
    // Keyed by name, not text: a transformed initializer must not make a
    // pre-existing orphan look newly orphaned (name collisions only keep more).
    const key = orphanKey(source, 'variable', binding.getText());
    if (!Node.isIdentifier(binding)
      || !hasNoReferences(binding)
      || existingOrphans.has(key)
      || !isSideEffectFreeInitializer(declaration.getInitializer())) continue;
    candidates.push({ start: declaration.getStart(), remove: () => declaration.remove() });
  }
  for (const declaration of [...source.getDescendantsOfKind(SyntaxKind.FunctionDeclaration)]) {
    if (declaration.isExported() || declaration.hasDeclareKeyword() || isAmbientDeclaration(declaration)) continue;
    // Overload signatures share one symbol; removing them piecemeal would
    // operate on already-forgotten nodes, so overloaded functions are kept.
    if (declaration.isOverload() || declaration.getOverloads().length > 0) continue;
    const binding = declaration.getNameNode();
    const key = binding && orphanKey(source, 'function', binding.getText());
    if (!binding || !key || !hasNoReferences(binding) || existingOrphans.has(key)) continue;
    candidates.push({ start: declaration.getStart(), remove: () => declaration.remove() });
  }
  for (const candidate of candidates.sort((left, right) => right.start - left.start)) candidate.remove();
  return candidates.length;
}

/** Record pre-existing orphans so this pass only removes declarations orphaned by the retirement. */
export function findExistingOrphans(project: Project, files: readonly string[]): ReadonlySet<string> {
  const orphans = new Set<string>();
  for (const file of [...new Set(files)].sort(compareText)) {
    const source = sourceFor(project, file);
    if (!source) continue;
    for (const declaration of source.getImportDeclarations()) {
      const defaultImport = declaration.getDefaultImport();
      if (hasNoReferences(defaultImport, true) && defaultImport) {
        orphans.add(orphanKey(source, 'import-default', defaultImport.getText()));
      }
      const namespaceImport = declaration.getNamespaceImport();
      if (hasNoReferences(namespaceImport, true) && namespaceImport) {
        orphans.add(orphanKey(source, 'import-namespace', namespaceImport.getText()));
      }
      for (const specifier of declaration.getNamedImports()) {
        const binding = importBindingNode(specifier);
        if (hasNoReferences(binding, true)) {
          orphans.add(orphanKey(source, 'import-named', binding.getText()));
        }
      }
    }
    if (source.isDeclarationFile()) continue;
    for (const declaration of source.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
      const statement = declaration.getVariableStatement();
      const binding = declaration.getNameNode();
      if (statement && !statement.isExported() && !statement.hasDeclareKeyword()
        && !isAmbientDeclaration(declaration)
        && Node.isIdentifier(binding) && hasNoReferences(binding)) {
        orphans.add(orphanKey(source, 'variable', binding.getText()));
      }
    }
    for (const declaration of source.getDescendantsOfKind(SyntaxKind.FunctionDeclaration)) {
      const binding = declaration.getNameNode();
      if (!declaration.isExported() && !declaration.hasDeclareKeyword()
        && !isAmbientDeclaration(declaration)
        && binding && hasNoReferences(binding)) {
        orphans.add(orphanKey(source, 'function', binding.getText()));
      }
    }
  }
  return orphans;
}

/**
 * Remove imports and provably inert local declarations orphaned by applied edits.
 * Re-scanning reaches cascading orphans while the cap keeps malformed projects bounded.
 */
export function cleanupOrphans(
  project: Project,
  files: readonly string[],
  existingOrphans: ReadonlySet<string>,
): number {
  const sources = [...new Set(files)].sort(compareText)
    .map(file => sourceFor(project, file))
    .filter((source): source is MorphSourceFile => source !== undefined);
  let prunedImports = 0;
  const maxIterations = 100;
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    let removedThisRound = 0;
    for (const source of sources) {
      const imports = pruneImports(source, existingOrphans);
      const declarations = pruneLocalDeclarations(source, existingOrphans);
      prunedImports += imports;
      removedThisRound += imports + declarations;
    }
    if (removedThisRound === 0) break;
  }
  return prunedImports;
}
