import { Project } from 'ts-morph';
import type { SourceFile } from '../adapters/types';
import { analyzeTypescript } from './typescript';
import { findDefinition, optimizelyMechanism } from './mechanisms/optimizely';
import { reportJavaUnsupported } from './java';
import { featureValues } from '../shared/features-map';

export interface RemovalRequest {
  mechanism: string;
  flag: string;
  keep: 'enabled' | 'disabled';
}

export type BranchForm = 'if-else' | 'if-only' | 'ternary' | 'jsx-conditional'
  | 'logical-and' | 'logical-or' | 'stored-const' | 'unknown';
export type SurvivingBranch = 'consequent' | 'alternate' | 'element' | 'removed';

export interface PlannedSite {
  file: string;
  line: number;
  form: BranchForm;
  survivingBranch: SurvivingBranch;
  summary: string;
  storedConst?: {
    binding: string;
    declarationLine: number;
    removeDeclaration: true;
    usages: Array<{
      line: number;
      form: 'if-else' | 'if-only' | 'ternary' | 'jsx-conditional' | 'logical-and' | 'logical-or';
      survivingBranch: 'consequent' | 'alternate' | 'element' | 'removed';
      summary: string;
    }>;
  };
}

export type BlockReason = 'hook-ordering' | 'side-effect-condition' | 'ambiguous-binding'
  | 'negated-or-complex-condition' | 'parse-error' | 'unsupported-shape';

export interface BlockedSite {
  file: string;
  line: number;
  reason: BlockReason;
  detail: string;
}

export interface PlannedDefinition { file: string; line: number; detail: string; }
export interface PlannedImportPrune { file: string; line: number; specifier: string; detail: string; }
export interface JavaUnsupported { file: string; line: number; detail: string; }

export interface RemovalPlan {
  flag: string;
  mechanism: string;
  keep: 'enabled' | 'disabled';
  callSites: PlannedSite[];
  definition: PlannedDefinition | null;
  importsToPrune: PlannedImportPrune[];
  blocked: BlockedSite[];
  javaUnsupported: JavaUnsupported[];
  summary: { total: number; planned: number; blocked: number; };
}

/** Code-point ordering: `localeCompare` depends on the host ICU locale and is not deterministic across machines. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareLocation(left: { file: string; line: number }, right: { file: string; line: number }): number {
  return compareText(left.file, right.file) || left.line - right.line;
}

/** Build a deterministic, read-only retirement plan. Phase 2 will consume this plan to transform files. */
export function planRemoval(request: RemovalRequest, files: readonly SourceFile[]): RemovalPlan {
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: { allowJs: true, checkJs: false, jsx: 2 },
    skipAddingFilesFromTsConfig: true,
  });

  for (const source of files
    .filter(({ file }) => /\.[cm]?[jt]sx?$/.test(file) && !file.endsWith('.java'))
    .slice()
    .sort((left, right) => compareText(left.file, right.file))) {
    project.createSourceFile(source.file, source.content, { overwrite: true });
  }

  const values = featureValues(files);

  const analysis = request.mechanism === 'optimizely'
    ? analyzeTypescript(project, request, optimizelyMechanism, values)
    : { callSites: [], importsToPrune: [], blocked: [] };
  // A blocked reference remains in source, so deleting its definition would turn a
  // conservative partial plan into a breaking one. Propose definition removal only
  // after every relevant TypeScript reference was safely planned.
  const definition = request.mechanism === 'optimizely' && analysis.blocked.length === 0
    ? findDefinition(request.flag, project)
    : null;
  const javaUnsupported = request.mechanism === 'optimizely'
    ? reportJavaUnsupported(request.flag, files)
    : [];

  const callSites = analysis.callSites.sort(compareLocation);
  const importsToPrune = analysis.importsToPrune.sort(compareLocation);
  const blocked = analysis.blocked.sort(compareLocation);
  javaUnsupported.sort(compareLocation);

  return {
    flag: request.flag,
    mechanism: request.mechanism,
    keep: request.keep,
    callSites,
    definition,
    importsToPrune,
    blocked,
    javaUnsupported,
    summary: {
      total: callSites.length + blocked.length + javaUnsupported.length,
      planned: callSites.length,
      blocked: blocked.length,
    },
  };
}
