import { Adapter, Definition, SourceFile } from './types';
import {
  asDefinitions,
  collectLiteralMatches,
  findDelimitedBlock,
  isStructuralOffset,
  sourceLine,
  topLevelMapKeys,
} from './utils';

const REFERENCE_PATTERNS = [
  { expression: /\bprocess\s*\.\s*env\s*\.\s*(FEATURE_[A-Z0-9_]+)/g, nameGroup: 1 },
  { expression: /\bprocess\s*\.\s*env\s*\[\s*(['"])(FEATURE_[A-Z0-9_]+)\1\s*\]/g, nameGroup: 2 },
  { expression: /\bSystem\s*\.\s*getenv\s*\(\s*(['"])(FEATURE_[A-Z0-9_]+)\1\s*\)/g, nameGroup: 2 },
  { expression: /\bFEATURE_FLAGS\s*\.\s*([A-Za-z0-9_-]+)/g, nameGroup: 1 },
  { expression: /\bFEATURE_FLAGS\s*\[\s*(['"])([^'"]+)\1\s*\]/g, nameGroup: 2 },
] as const;

const ENV_DEFINITION = /^\s*(FEATURE_[A-Z0-9_]+)\s*[=:]/gm;
const JSON_FLAGS_MAP_START = /["']flags["']\s*:\s*\{/g;
const CODE_FLAGS_MAP_START = /\bFEATURE_FLAGS\b\s*[:=]\s*\{/g;
const YAML_FLAGS_START = /^(\s*)flags\s*:\s*(?:#.*)?$/gm;
const YAML_KEY = /^(\s+)([A-Za-z0-9_-]+)\s*:/;

function mapDefinitions(source: SourceFile): Definition[] {
  const definitions: Definition[] = [];
  const mapStart = /\.json$/i.test(source.file) ? JSON_FLAGS_MAP_START : CODE_FLAGS_MAP_START;
  let start: RegExpExecArray | null;
  const starts = new RegExp(mapStart.source, mapStart.flags);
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

function yamlDefinitions(source: SourceFile): Definition[] {
  if (!/\.ya?ml$/i.test(source.file)) return [];
  const definitions: Definition[] = [];
  const lines = source.content.split(/\r?\n/);
  let inFlags = false;
  let flagsIndent = 0;
  // Indent of the first child under `flags:`; deeper keys are flag metadata.
  let childIndent: number | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const start = new RegExp(YAML_FLAGS_START.source, YAML_FLAGS_START.flags.replace('g', '')).exec(line);
    if (start) {
      inFlags = true;
      flagsIndent = start[1].length;
      childIndent = undefined;
      continue;
    }
    if (!inFlags || /^\s*(?:#.*)?$/.test(line)) continue;
    const indent = /^\s*/.exec(line)?.[0].length ?? 0;
    if (indent <= flagsIndent) {
      inFlags = false;
      continue;
    }
    childIndent ??= indent;
    if (indent !== childIndent) continue;
    const key = YAML_KEY.exec(line);
    if (key) definitions.push({ flagName: key[2], file: source.file, line: index + 1 });
  }
  return definitions;
}

export const configEnvAdapter: Adapter = {
  id: 'config-env',
  introduceTemplate: 'templates/config-env',

  detect(files) {
    return collectLiteralMatches(files, REFERENCE_PATTERNS);
  },

  listDefined(files) {
    const envDefinitions = asDefinitions(
      collectLiteralMatches(files, [{ expression: ENV_DEFINITION, nameGroup: 1 }]),
    );
    return [
      ...envDefinitions,
      ...files.flatMap(mapDefinitions),
      ...files.flatMap(yamlDefinitions),
    ];
  },

  stateSource() {
    return 'local-config';
  },
};
