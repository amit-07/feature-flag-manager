import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SourceFile } from '../adapters/types';

export interface AdapterSettings {
  include?: string[];
  configFiles?: string[];
}

export interface FeatureFlagsConfig {
  activeAdapters: string[];
  adapters?: Record<string, AdapterSettings>;
}

const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.java',
  '.json', '.yaml', '.yml', '.env', '.properties',
]);

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function normalizePath(file: string): string {
  return file.split(path.sep).join('/').replace(/^\.\//, '');
}

/** Default input set for adapters without `include`/`configFiles` settings. */
function isDefaultScannable(file: string): boolean {
  const fileName = path.posix.basename(file);
  return /^\.env(?:\..+)?$/.test(fileName)
    || SOURCE_EXTENSIONS.has(path.extname(fileName).toLowerCase());
}

function globExpression(pattern: string): RegExp {
  const normalized = normalizePath(pattern);
  let expression = '^';
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index];
    const next = normalized[index + 1];
    if (character === '*' && next === '*') {
      if (normalized[index + 2] === '/') {
        expression += '(?:.*/)?';
        index += 2;
      } else {
        expression += '.*';
        index += 1;
      }
    } else if (character === '*') {
      expression += '[^/]*';
    } else if (character === '?') {
      expression += '[^/]';
    } else {
      expression += character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`${expression}$`);
}

export function filesForAdapter(
  allFiles: readonly string[],
  settings: AdapterSettings | undefined,
  read: (file: string) => SourceFile | undefined,
): SourceFile[] {
  const includes = (settings?.include ?? []).map(globExpression);
  const exact = (settings?.configFiles ?? []).map(normalizePath);
  const selected = includes.length === 0 && exact.length === 0
    ? allFiles.filter(isDefaultScannable)
    : [
      ...allFiles.filter((file) => includes.some((include) => include.test(file))),
      // Exact config files are read directly, so hidden paths (e.g. `.env.local`,
      // `.config/flags.json`) and any extension work. Missing files are skipped.
      ...exact,
    ];
  return [...new Set(selected)]
    .sort(compareText)
    .map(read)
    .filter((source): source is SourceFile => source !== undefined);
}

export function readConfig(repoRoot: string): FeatureFlagsConfig {
  const configPath = path.join(repoRoot, 'feature-flags.config.json');
  if (!fs.existsSync(configPath)) {
    throw new Error(`Missing feature flag configuration: ${configPath}`);
  }
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as FeatureFlagsConfig;
  if (!Array.isArray(config.activeAdapters) || config.activeAdapters.some((id) => typeof id !== 'string')) {
    throw new Error('feature-flags.config.json must contain activeAdapters: string[]');
  }
  return config;
}
