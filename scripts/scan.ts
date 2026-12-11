import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  Adapter,
  Definition,
  Reference,
  SourceFile,
  StateSource,
} from './adapters/types';
import {
  filesForAdapter,
  normalizePath,
  readConfig,
} from './shared/config';
export type { AdapterSettings, FeatureFlagsConfig } from './shared/config';

/**
 * feature-flags.config.json shape:
 * {
 *   "activeAdapters": ["config-env", "in-house", "optimizely"],
 *   "adapters": {
 *     "config-env": {
 *       "include": ["src/**\/*.ts", "config/**\/*.json"],
 *       "configFiles": [".env"]
 *     }
 *   }
 * }
 * `include` uses *, ** and ? wildcards over repository-relative POSIX paths
 * (any extension; hidden/skipped directories are not walked).
 * `configFiles` adds exact repository-relative files (any extension, hidden
 * paths allowed, missing files skipped) to that adapter's input.
 * With neither set, an adapter receives the default source/config extensions.
 */
export type Classification = 'active' | 'orphan-reference' | 'dead-definition';

export interface InventoryEntry {
  name: string;
  mechanism: string;
  callSites: string[];
  definedIn: string[];
  /** State provenance only; v1 never queries or mutates a remote provider. */
  state: StateSource;
  classification: Classification;
}

const SKIPPED_DIRECTORIES = new Set([
  '.git',
  'node_modules',
  'coverage',
  'dist',
  'build',
  'target',
]);
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isAdapter(value: unknown): value is Adapter {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<Adapter>;
  return typeof candidate.id === 'string'
    && candidate.id.length > 0
    && typeof candidate.detect === 'function'
    && typeof candidate.listDefined === 'function'
    && typeof candidate.stateSource === 'function'
    && typeof candidate.introduceTemplate === 'string';
}

function adapterModuleFiles(adaptersDirectory: string): string[] {
  const runtimeExtension = path.extname(__filename) === '.ts' ? '.ts' : '.js';
  const candidates = fs.readdirSync(adaptersDirectory, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((file) => /\.(?:c?js|ts)$/.test(file))
    .filter((file) => !/\.(?:d\.ts|(?:test|spec)\.(?:c?js|ts))$/.test(file))
    .filter((file) => !/^(?:types|utils|index)\.(?:c?js|ts)$/.test(file))
    .sort(compareText);

  // If source and emitted output coexist, load only the form matching this runtime.
  const byStem = new Map<string, string>();
  for (const file of candidates) {
    const stem = file.replace(/\.(?:c?js|ts)$/, '');
    const selected = byStem.get(stem);
    if (!selected || path.extname(file) === runtimeExtension) byStem.set(stem, file);
  }
  return [...byStem.values()].sort(compareText);
}

/** Discover adapter exports without a scanner-maintained registry. */
export function discoverAdapters(
  adaptersDirectory = path.join(__dirname, 'adapters'),
): ReadonlyMap<string, Adapter> {
  const found: Adapter[] = [];
  const seenObjects = new Set<Adapter>();

  for (const file of adapterModuleFiles(adaptersDirectory)) {
    const modulePath = path.join(adaptersDirectory, file);
    let loaded: unknown;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      loaded = require(modulePath) as unknown;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to load feature flag adapter module ${file}: ${detail}`);
    }
    const exports = loaded && typeof loaded === 'object'
      ? [loaded, ...Object.values(loaded)]
      : [loaded];
    for (const candidate of exports) {
      if (isAdapter(candidate) && !seenObjects.has(candidate)) {
        seenObjects.add(candidate);
        found.push(candidate);
      }
    }
  }

  const adapters = new Map<string, Adapter>();
  for (const adapter of found.sort((left, right) => compareText(left.id, right.id))) {
    if (adapters.has(adapter.id)) {
      throw new Error(`Duplicate feature flag adapter id: ${adapter.id}`);
    }
    adapters.set(adapter.id, adapter);
  }
  return adapters;
}

/**
 * Sorted repository-relative paths of every file outside skipped/hidden
 * directories. Extension filtering is deliberately NOT applied here: adapters
 * for other file types opt in through `include` globs with no scanner edit.
 */
export function walk(root: string, current = root): string[] {
  const files: string[] = [];
  const entries = fs.readdirSync(current, { withFileTypes: true })
    .sort((left, right) => compareText(left.name, right.name));

  for (const entry of entries) {
    const absolute = path.join(current, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || SKIPPED_DIRECTORIES.has(entry.name)) continue;
      files.push(...walk(root, absolute));
    } else if (entry.isFile()) {
      files.push(normalizePath(path.relative(root, absolute)));
    }
  }
  return files;
}

/** Lazily reads repository files once per scan. */
export function sourceReader(root: string): (file: string) => SourceFile | undefined {
  const cache = new Map<string, SourceFile | undefined>();
  return (file) => {
    if (!cache.has(file)) {
      const absolute = path.resolve(root, file);
      const relative = path.relative(root, absolute);
      const insideRoot = relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
      cache.set(file, insideRoot && fs.existsSync(absolute) && fs.statSync(absolute).isFile()
        ? { file, content: fs.readFileSync(absolute, 'utf8') }
        : undefined);
    }
    return cache.get(file);
  };
}

function locations(items: readonly (Reference | Definition)[]): string[] {
  return [...new Set(items.map((item) => `${item.file}:${item.line}`))]
    .sort(compareText);
}

export function reconcile(
  adapter: Adapter,
  references: readonly Reference[],
  definitions: readonly Definition[],
): InventoryEntry[] {
  const names = [...new Set([
    ...references.map((reference) => reference.flagName),
    ...definitions.map((definition) => definition.flagName),
  ])].sort(compareText);

  return names.map((name) => {
    const callSites = locations(references.filter((reference) => reference.flagName === name));
    const definedIn = locations(definitions.filter((definition) => definition.flagName === name));
    const classification: Classification = callSites.length === 0
      ? 'dead-definition'
      : definedIn.length === 0
        ? 'orphan-reference'
        : 'active';
    return {
      name,
      mechanism: adapter.id,
      callSites,
      definedIn,
      state: adapter.stateSource(),
      classification,
    };
  });
}

export function scanRepository(
  repoRoot: string,
  adaptersDirectory = path.join(__dirname, 'adapters'),
): InventoryEntry[] {
  const root = path.resolve(repoRoot);
  const config = readConfig(root);
  const files = walk(root);
  const read = sourceReader(root);
  const inventory: InventoryEntry[] = [];
  const adapters = discoverAdapters(adaptersDirectory);

  for (const adapterId of [...new Set(config.activeAdapters)].sort(compareText)) {
    const adapter = adapters.get(adapterId);
    if (!adapter) {
      const discovered = [...adapters.keys()].join(', ') || '(none)';
      throw new Error(`Unknown feature flag adapter: ${adapterId}. Discovered adapters: ${discovered}`);
    }
    const adapterFiles = filesForAdapter(files, config.adapters?.[adapterId], read);
    inventory.push(...reconcile(
      adapter,
      adapter.detect(adapterFiles),
      adapter.listDefined(adapterFiles),
    ));
  }

  return inventory.sort((left, right) =>
    compareText(left.name, right.name) || compareText(left.mechanism, right.mechanism));
}

/**
 * Deterministic core output. Git-derived owner/age metadata lives exclusively
 * in enrich.ts and is intentionally never imported here or compared by golden tests.
 */
export function scanRepositoryJson(
  repoRoot: string,
  adaptersDirectory = path.join(__dirname, 'adapters'),
): string {
  return `${JSON.stringify(scanRepository(repoRoot, adaptersDirectory), null, 2)}\n`;
}

if (require.main === module) {
  // `npm run` changes cwd to the skill directory; INIT_CWD is the caller's cwd.
  const root = path.resolve(process.env.INIT_CWD ?? process.cwd(), process.argv[2] ?? '.');
  process.stdout.write(scanRepositoryJson(root));
}
