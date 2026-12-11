import {
  CallExpression,
  ElementAccessExpression,
  Expression,
  Node,
  ObjectLiteralExpression,
  Project,
  PropertyAccessExpression,
  VariableDeclarationKind,
} from 'ts-morph';
import type { PlannedDefinition } from '../planner';

export interface GateResolution {
  flag: string | null;
  ambiguous: boolean;
  detail?: string;
}

/** `FEATURES.KEY` or `FEATURES['KEY']`; computed `FEATURES[key]` never resolves. */
export type MemberAccess = PropertyAccessExpression | ElementAccessExpression;

export interface RemovalMechanism {
  isGateCall(node: Node): node is CallExpression;
  /** Literal flag value for a recognised raw-string gate, if present. */
  rawStringGateFlag(node: CallExpression): string | undefined;
  resolveGate(node: CallExpression, project: Project, values: ReadonlyMap<string, string>): GateResolution;
  /** Static key of a dot or string-literal bracket access; undefined for anything else. */
  memberName(node: Node): string | undefined;
  /** Resolve a `FEATURES.KEY` / `FEATURES['KEY']` access (any position) to its literal flag value. */
  resolveMember(node: MemberAccess, project: Project, values: ReadonlyMap<string, string>): GateResolution;
  /** Every FEATURES key whose literal value is `flag`, plus `flag` itself. */
  keysFor(flag: string, project: Project, values: ReadonlyMap<string, string>): ReadonlySet<string>;
}

function sourcePath(node: Node): string {
  return node.getSourceFile().getFilePath().replace(/^\/+/, '').replace(/\\/g, '/');
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function unwrapObjectLiteral(expression: Expression | undefined): ObjectLiteralExpression | undefined {
  let current = expression;
  while (current && (Node.isAsExpression(current) || Node.isSatisfiesExpression(current) || Node.isParenthesizedExpression(current))) {
    current = current.getExpression();
  }
  return current && Node.isObjectLiteralExpression(current) ? current : undefined;
}

function featureMaps(project: Project): ObjectLiteralExpression[] {
  const maps: ObjectLiteralExpression[] = [];
  for (const source of project.getSourceFiles()) {
    for (const declaration of source.getVariableDeclarations()) {
      if (declaration.getName() !== 'FEATURES') continue;
      const literal = unwrapObjectLiteral(declaration.getInitializer());
      if (literal) maps.push(literal);
    }
  }
  return maps;
}

function safeFeaturesBinding(binding: Node): boolean {
  if (!Node.isIdentifier(binding) || binding.getText() !== 'FEATURES') return false;
  const declarations = binding.getSymbol()?.getDeclarations() ?? [];
  if (declarations.length !== 1) return false;
  const declaration = declarations[0];
  if (Node.isImportSpecifier(declaration)) {
    const localName = declaration.getAliasNode()?.getText() ?? declaration.getName();
    return localName === 'FEATURES' && declaration.getName() === 'FEATURES';
  }
  if (!Node.isVariableDeclaration(declaration) || declaration.getName() !== 'FEATURES') return false;
  const statement = declaration.getVariableStatement();
  return statement?.getDeclarationKind() === VariableDeclarationKind.Const
    && Node.isSourceFile(statement.getParent())
    && unwrapObjectLiteral(declaration.getInitializer()) !== undefined;
}

export function isGateCall(node: Node): node is CallExpression {
  if (!Node.isCallExpression(node)) return false;
  const expression = node.getExpression();
  if (Node.isIdentifier(expression)) {
    return expression.getText() === 'useFeatureFlag' || expression.getText() === 'isFeatureEnabled';
  }
  return Node.isPropertyAccessExpression(expression)
    && (expression.getName() === 'useFeatureFlag'
      || expression.getName() === 'isFeatureEnabled');
}

export function rawStringGateFlag(node: CallExpression): string | undefined {
  const argument = node.getArguments()[0];
  if (!argument || !Node.isStringLiteral(argument)) return undefined;
  const expression = node.getExpression();
  const isRawStringGate = Node.isIdentifier(expression)
    ? expression.getText() === 'useFeatureFlag' || expression.getText() === 'isFeatureEnabled'
    : Node.isPropertyAccessExpression(expression)
      && (expression.getName() === 'decide' || expression.getName() === 'isFeatureEnabled');
  return isRawStringGate ? argument.getLiteralText() : undefined;
}

export function memberName(node: Node): string | undefined {
  if (Node.isPropertyAccessExpression(node)) return node.getName();
  if (!Node.isElementAccessExpression(node)) return undefined;
  const argument = node.getArgumentExpression();
  return argument && (Node.isStringLiteral(argument) || Node.isNoSubstitutionTemplateLiteral(argument))
    ? argument.getLiteralText()
    : undefined;
}

export function resolveGate(
  node: CallExpression,
  project: Project,
  values: ReadonlyMap<string, string>,
): GateResolution {
  const argument = node.getArguments()[0];
  if (!argument || (!Node.isPropertyAccessExpression(argument) && !Node.isElementAccessExpression(argument))) {
    return { flag: null, ambiguous: true, detail: 'Gate argument is not a FEATURES member access.' };
  }
  return resolveMember(argument, project, values);
}

export function resolveMember(
  argument: MemberAccess,
  _project: Project,
  values: ReadonlyMap<string, string>,
): GateResolution {
  const key = memberName(argument);
  if (key === undefined) {
    return { flag: null, ambiguous: true, detail: `${argument.getText()} uses a computed key.` };
  }
  const binding = argument.getExpression();
  if (!safeFeaturesBinding(binding)) {
    return { flag: null, ambiguous: true, detail: `Cannot safely bind ${binding.getText()} to FEATURES.` };
  }
  const value = values.get(key);
  if (value === undefined) {
    return { flag: null, ambiguous: true, detail: `FEATURES.${key} has no string-literal definition.` };
  }
  return { flag: value, ambiguous: false };
}

export function resolveFlagKey(
  node: CallExpression,
  project: Project,
  values: ReadonlyMap<string, string>,
): string | null {
  return resolveGate(node, project, values).flag;
}

export function keysFor(
  flag: string,
  project: Project,
  values: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  const keys = new Set<string>([flag]);
  for (const [key, value] of values) {
    if (value === flag) keys.add(key);
  }
  // Keep ambiguous textual keys visible to the planner so a conflicting map
  // suppresses deletion instead of silently looking unrelated.
  for (const map of featureMaps(project)) {
    for (const property of map.getProperties()) {
      if (!Node.isPropertyAssignment(property)) continue;
      const initializer = property.getInitializer();
      if (initializer && Node.isStringLiteral(initializer) && initializer.getLiteralText() === flag) {
        keys.add(property.getName().replace(/^['"]|['"]$/g, ''));
      }
    }
  }
  return keys;
}

/**
 * The FEATURES entry whose literal VALUE is `flag` — the same identity resolveGate
 * uses. Matching by key name alone would propose deleting an entry whose gates
 * resolve to a different flag value and were therefore never planned.
 */
export function findDefinitions(flag: string, project: Project): PlannedDefinition[] {
  const matches: PlannedDefinition[] = [];
  for (const map of featureMaps(project)) {
    for (const property of map.getProperties()) {
      if (!Node.isPropertyAssignment(property)) continue;
      const initializer = property.getInitializer();
      if (!initializer || !Node.isStringLiteral(initializer)) continue;
      const name = property.getName().replace(/^['"]|['"]$/g, '');
      if (initializer.getLiteralText() !== flag) continue;
      matches.push({
        file: sourcePath(property),
        line: property.getStartLineNumber(),
        detail: `Remove FEATURES.${name} (${JSON.stringify(initializer.getLiteralText())}).`,
      });
    }
  }
  return matches.sort((left, right) => compareText(left.file, right.file) || left.line - right.line);
}

export function findDefinition(flag: string, project: Project): PlannedDefinition | null {
  return findDefinitions(flag, project)[0] ?? null;
}

/** Remove every literal-valued FEATURES entry for the retired flag. */
export function removeDefinitions(flag: string, project: Project): number {
  let removed = 0;
  for (const map of featureMaps(project)) {
    for (const property of [...map.getProperties()]) {
      if (!Node.isPropertyAssignment(property)) continue;
      const initializer = property.getInitializer();
      if (!initializer || !Node.isStringLiteral(initializer) || initializer.getLiteralText() !== flag) continue;
      property.remove();
      removed += 1;
    }
  }
  return removed;
}

export const optimizelyMechanism: RemovalMechanism = {
  isGateCall,
  rawStringGateFlag,
  resolveGate,
  memberName,
  resolveMember,
  keysFor,
};
