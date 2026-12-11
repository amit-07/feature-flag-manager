import type { SourceFile } from '../adapters/types';
import type { JavaUnsupported } from './planner';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Java is report-only in Phase 1: no Java parser or transformation is attempted. */
export function reportJavaUnsupported(flag: string, files: readonly SourceFile[]): JavaUnsupported[] {
  const escaped = escapeRegExp(flag);
  const patterns = [
    new RegExp(`FeatureFlag\\s*\\.\\s*${escaped}\\s*\\.\\s*isEnabled\\s*\\(`),
    new RegExp(`(?:isFeatureEnabled|featureFlagEnabled)\\s*\\([^\\n]*\\b${escaped}\\b`),
  ];
  const results: JavaUnsupported[] = [];
  for (const source of files.filter(({ file }) => file.endsWith('.java'))) {
    source.content.split(/\r?\n/).forEach((line, index) => {
      if (!patterns.some((pattern) => pattern.test(line))) return;
      results.push({
        file: source.file.replace(/\\/g, '/'),
        line: index + 1,
        detail: `Java gate for ${flag} is unsupported in Phase 1 and will not be edited.`,
      });
    });
  }
  return results.sort((left, right) =>
    (left.file < right.file ? -1 : left.file > right.file ? 1 : 0) || left.line - right.line);
}
