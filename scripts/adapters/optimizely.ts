import { Adapter, Definition, Reference, SourceFile } from './types';
import {
  asDefinitions,
  collectLiteralMatches,
  findDelimitedBlock,
  sourceLine,
} from './utils';
import { featureValues } from '../shared/features-map';

// These literal-call patterns intentionally work on text, not a language AST,
// so the same adapter covers JavaScript/TypeScript and Java SDK call-sites.
const REFERENCE_PATTERNS = [
  { expression: /\.\s*isFeatureEnabled\s*\(\s*(['"])([^'"]+)\1/g, nameGroup: 2 },
  { expression: /\b(?:client|context|[A-Za-z_$][\w$]*(?:Client|Context)|[A-Za-z_$][\w$]*\s*\([^)]*\))\s*\.\s*decide\s*\(\s*(['"])([^'"]+)\1/g, nameGroup: 2 },
] as const;

// Only the `FEATURES` object itself is resolved; `OTHER_FEATURES.KEY` stays
// unresolved even when KEY also appears in a FEATURES map.
const FEATURE_MEMBER_REFERENCE = /\b(?:useFeatureFlag|isFeatureEnabled)\s*\(\s*FEATURES\s*\.\s*([A-Za-z_$][\w$]*)\s*(?=,|\))/g;

const DATAFILE_DEFINITION_PATTERNS = [
  // Explicit local datafile metadata; generic "key" fields are deliberately ignored.
  { expression: /["']featureKey["']\s*:\s*(["'])([^"']+)\1/g, nameGroup: 2 },
] as const;

const CODE_DEFINITION_PATTERNS = [
  { expression: /\b(?:defineOptimizelyFlag|registerOptimizelyFlag)\s*\(\s*(['"])([^'"]+)\1/g, nameGroup: 2 },
] as const;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function featureMemberReferences(files: readonly SourceFile[], values: ReadonlyMap<string, string>): Reference[] {
  const references: Reference[] = [];
  for (const source of files) {
    const expression = new RegExp(FEATURE_MEMBER_REFERENCE.source, FEATURE_MEMBER_REFERENCE.flags);
    let match: RegExpExecArray | null;
    while ((match = expression.exec(source.content)) !== null) {
      const flagName = values.get(match[1]);
      if (flagName) {
        references.push({ flagName, file: source.file, line: sourceLine(source.content, match.index) });
      }
    }
  }
  return references;
}

/**
 * Flag keys from a real Optimizely datafile: `featureFlags[].key`. Parsed
 * structurally so nested `variables[].key` / experiment keys are not counted.
 * Unparseable JSON yields no definitions (deterministically).
 */
function datafileFlagKeys(source: SourceFile): Definition[] {
  if (!/\.json$/i.test(source.file)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(source.content);
  } catch {
    return [];
  }
  const featureFlags = (parsed as { featureFlags?: unknown } | null)?.featureFlags;
  if (!Array.isArray(featureFlags)) return [];

  const listStart = /["']featureFlags["']\s*:/.exec(source.content);
  const block = listStart ? findDelimitedBlock(source.content, listStart.index, '[', ']') : undefined;
  if (!block) return [];

  const definitions: Definition[] = [];
  for (const flag of featureFlags) {
    const key = (flag as { key?: unknown } | null)?.key;
    if (typeof key !== 'string' || key.length === 0) continue;
    const located = new RegExp(`"key"\\s*:\\s*${escapeRegExp(JSON.stringify(key))}`).exec(block.body);
    if (!located) continue;
    definitions.push({
      flagName: key,
      file: source.file,
      line: sourceLine(source.content, block.bodyOffset + located.index),
    });
  }
  return definitions;
}

export const optimizelyAdapter: Adapter = {
  id: 'optimizely',
  introduceTemplate: 'templates/optimizely',

  detect(files) {
    return [
      ...collectLiteralMatches(files, REFERENCE_PATTERNS),
      ...featureMemberReferences(files, featureValues(files)),
    ];
  },

  listDefined(files: readonly SourceFile[]): Definition[] {
    const datafiles = files.filter((source) => /(?:optimizely|datafile)/i.test(source.file));
    return asDefinitions([
      ...datafiles.flatMap(datafileFlagKeys),
      ...collectLiteralMatches(datafiles, DATAFILE_DEFINITION_PATTERNS),
      ...collectLiteralMatches(files, CODE_DEFINITION_PATTERNS),
    ]);
  },

  stateSource() {
    return 'remote-unverified';
  },
};
