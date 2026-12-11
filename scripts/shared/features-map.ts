import type { SourceFile } from '../adapters/types';
import { findDelimitedBlock, isStructuralOffset, topLevelMapKeys } from '../adapters/utils';

export const FEATURES_MAP_START = /(?:^|[^\w$.])FEATURES\b\s*(?::[^=;{}]+)?=\s*\{/gm;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Resolves literal entries from textual `FEATURES` maps. Keys with conflicting
 * literal values across maps are omitted so callers do not resolve them
 * ambiguously.
 */
export function featureValues(files: readonly SourceFile[]): Map<string, string> {
  const values = new Map<string, string>();
  const ambiguous = new Set<string>();

  for (const source of files) {
    const starts = new RegExp(FEATURES_MAP_START.source, FEATURES_MAP_START.flags);
    let start: RegExpExecArray | null;
    while ((start = starts.exec(source.content)) !== null) {
      const openingOffset = start.index + start[0].lastIndexOf('{');
      if (!isStructuralOffset(source.content, openingOffset)) continue;
      // Start at the map's own `{`: the start match may consume a preceding `{`.
      const block = findDelimitedBlock(source.content, openingOffset, '{', '}');
      if (!block) continue;

      for (const key of topLevelMapKeys(block.body)) {
        if (!/^[A-Za-z_$][\w$]*$/.test(key.name)) continue;
        // The value must be a whole literal (`KEY: 'a' + suffix` is computed).
        const entry = new RegExp(
          `^${escapeRegExp(key.name)}['"]?\\s*:\\s*(['"])([^'"]+)\\1(?=\\s*(?:,|$|\\/[/*]|as\\b))`,
        ).exec(block.body.slice(key.offset));
        if (!entry) continue;

        const value = entry[2];
        const existing = values.get(key.name);
        if (existing === undefined && !ambiguous.has(key.name)) {
          values.set(key.name, value);
        } else if (existing !== value) {
          values.delete(key.name);
          ambiguous.add(key.name);
        }
      }
    }
  }
  return values;
}
