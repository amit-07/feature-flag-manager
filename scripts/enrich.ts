import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { InventoryEntry, scanRepository } from './scan';

export interface GitEnrichment {
  firstSeen?: string;
  owner?: string;
}

export type EnrichedInventoryEntry = InventoryEntry & GitEnrichment;

/**
 * Optional, best-effort enrichment. Its output is environment/repository-history
 * dependent and must never feed the deterministic scan or its golden tests.
 */
export function enrichWithGit(
  repoRoot: string,
  inventory: readonly InventoryEntry[],
): EnrichedInventoryEntry[] {
  return inventory.map((entry) => {
    const files = [...new Set([...entry.callSites, ...entry.definedIn]
      .map((location) => location.replace(/:\d+$/, '')))];
    if (files.length === 0) return { ...entry };

    const result = spawnSync(
      'git',
      ['log', '--all', '--reverse', `-S${entry.name}`, '--format=%aI%x09%an <%ae>', '--', ...files],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    if (result.status !== 0 || !result.stdout.trim()) return { ...entry };
    const [firstLine] = result.stdout.trim().split('\n');
    const [firstSeen, owner] = firstLine.split('\t');
    return {
      ...entry,
      ...(firstSeen ? { firstSeen } : {}),
      ...(owner ? { owner } : {}),
    };
  });
}

if (require.main === module) {
  // Same root resolution as scan.ts; output is NOT deterministic across history.
  const root = path.resolve(process.env.INIT_CWD ?? process.cwd(), process.argv[2] ?? '.');
  process.stdout.write(`${JSON.stringify(enrichWithGit(root, scanRepository(root)), null, 2)}\n`);
}
