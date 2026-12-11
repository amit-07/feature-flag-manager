import { Adapter, Definition, SourceFile } from './types';
import {
  asDefinitions,
  collectLiteralMatches,
  findDelimitedBlock,
  isStructuralOffset,
  sourceLine,
  topLevelMapKeys,
} from './utils';

// Clone this adapter and edit these two small pattern lists for a team's API.
const REFERENCE_PATTERNS = [
  { expression: /\bflags\s*\.\s*isEnabled\s*\(\s*(['"])([^'"]+)\1/g, nameGroup: 2 },
  { expression: /\bfeatureGate\s*\(\s*(['"])([^'"]+)\1/g, nameGroup: 2 },
] as const;

const DEFINITION_PATTERNS = [
  { expression: /\b(?:registerFeatureFlag|defineFeatureFlag)\s*\(\s*(['"])([^'"]+)\1/g, nameGroup: 2 },
] as const;

const MAP_START = /\b(?:IN_HOUSE_FLAGS|FEATURE_GATES)\b\s*[:=]\s*\{/g;

function mapDefinitions(source: SourceFile): Definition[] {
  const definitions: Definition[] = [];
  let start: RegExpExecArray | null;
  const starts = new RegExp(MAP_START.source, MAP_START.flags);
  while ((start = starts.exec(source.content)) !== null) {
    const openingOffset = start.index + start[0].lastIndexOf('{');
    if (!isStructuralOffset(source.content, openingOffset)) continue;
    const block = findDelimitedBlock(source.content, start.index, '{', '}');
    if (!block) continue;
    for (const key of topLevelMapKeys(block.body)) {
      definitions.push({
        flagName: key.name,
        file: source.file,
        line: sourceLine(source.content, block.bodyOffset + key.offset),
      });
    }
  }
  return definitions;
}

export const inHouseAdapter: Adapter = {
  id: 'in-house',
  introduceTemplate: 'templates/in-house',

  detect(files) {
    return collectLiteralMatches(files, REFERENCE_PATTERNS);
  },

  listDefined(files) {
    return [
      ...asDefinitions(collectLiteralMatches(files, DEFINITION_PATTERNS)),
      ...files.flatMap(mapDefinitions),
    ];
  },

  stateSource() {
    return 'unknown';
  },
};
