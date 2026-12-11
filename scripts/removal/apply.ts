import fs from 'node:fs';
import path from 'node:path';
import { CallExpression, Diagnostic, Node, Project } from 'ts-morph';
import type { SourceFile } from '../adapters/types';
import { featureValues } from '../shared/features-map';
import type { RemovalPlan } from './planner';
import { findDefinitions, optimizelyMechanism, removeDefinitions } from './mechanisms/optimizely';
import { applyPlannedSites, cleanupOrphans, findExistingOrphans } from './typescript';

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** ts-morph drops a leading BOM; keep the file's original encoding marker. */
function outputBytes(snapshot: Buffer, content: string): Buffer {
  const bytes = Buffer.from(content);
  return snapshot.subarray(0, 3).equals(UTF8_BOM) && !bytes.subarray(0, 3).equals(UTF8_BOM)
    ? Buffer.concat([UTF8_BOM, bytes])
    : bytes;
}

function withoutBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export type ApplyStatus = 'success' | 'partial' | 'blocked' | 'gate-failed' | 'error';

export interface ApplyOptions {
  repoRoot: string;
  files: readonly SourceFile[];
  plan: RemovalPlan;
  allowPartial?: boolean;
}

export interface ApplyResult {
  status: ApplyStatus;
  exitCode: 0 | 1;
  appliedSites: number;
  skippedSites: Array<{ file: string; line: number; reason: string }>;
  removedDefinitions: number;
  prunedImports: number;
  touchedFiles: string[];
  newDiagnostics: string[];
  message: string;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function projectPath(filePath: string): string {
  return filePath.replace(/^\/+/, '').replace(/\\/g, '/');
}

function diskPath(repoRoot: string, file: string): string {
  const root = path.resolve(repoRoot);
  const resolved = path.resolve(root, file);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Refusing to write path outside repository root: ${file}`);
  }
  return resolved;
}

function diagnosticMessage(diagnostic: Diagnostic): string {
  const message = diagnostic.getMessageText();
  return typeof message === 'string' ? message : message.getMessageText();
}

function diagnosticKey(diagnostic: Diagnostic): string {
  return `${projectPath(diagnostic.getSourceFile()?.getFilePath() ?? '<global>')}|${diagnostic.getCode()}|${diagnosticMessage(diagnostic)}`;
}

function newDiagnostics(before: readonly Diagnostic[], after: readonly Diagnostic[]): Diagnostic[] {
  const remaining = new Map<string, number>();
  for (const diagnostic of before) {
    const key = diagnosticKey(diagnostic);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const added: Diagnostic[] = [];
  for (const diagnostic of after) {
    const key = diagnosticKey(diagnostic);
    const count = remaining.get(key) ?? 0;
    if (count > 0) remaining.set(key, count - 1);
    else added.push(diagnostic);
  }
  return added;
}

function buildProject(files: readonly SourceFile[]): Project {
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
  return project;
}

function baseResult(status: ApplyStatus, message: string): ApplyResult {
  return {
    status,
    exitCode: status === 'success' ? 0 : 1,
    appliedSites: 0,
    skippedSites: [],
    removedDefinitions: 0,
    prunedImports: 0,
    touchedFiles: [],
    newDiagnostics: [],
    message,
  };
}

/**
 * Atomically consume a dry-run plan. All AST work and diagnostics happen in an
 * in-memory project; disk writes begin only after the typecheck gate passes.
 */
export function applyRemoval(options: ApplyOptions): ApplyResult {
  const { plan } = options;
  const allowPartial = options.allowPartial ?? false;
  const preBlocked = plan.blocked.length + plan.javaUnsupported.length;
  if (preBlocked > 0 && !allowPartial) {
    return baseResult('blocked', `Refusing to apply: ${preBlocked} blocked or unsupported site(s).`);
  }

  const project = buildProject(options.files);
  const originalText = new Map(project.getSourceFiles()
    .map(source => [projectPath(source.getFilePath()), source.getFullText()] as const));
  const definitionFiles = plan.mechanism === 'optimizely'
    ? findDefinitions(plan.flag, project).map(definition => definition.file)
    : [];
  const candidateFiles = new Set([
    ...plan.callSites.map(site => site.file),
    ...plan.importsToPrune.map(item => item.file),
    ...definitionFiles,
  ]);
  const snapshots = new Map<string, Buffer>();
  // Files whose write was attempted; only these can need restoring.
  const attempted: string[] = [];

  try {
    // Capture bytes before the first AST mutation, including candidates that
    // may ultimately remain unchanged because a binding is still referenced.
    for (const file of [...candidateFiles].sort(compareText)) {
      const bytes = fs.readFileSync(diskPath(options.repoRoot, file));
      // Edits are computed from the planned text; writing them over a file that
      // changed since planning would silently discard those newer changes.
      const planned = project.getSourceFiles()
        .find(source => projectPath(source.getFilePath()) === file)?.getFullText();
      if (planned === undefined || withoutBom(bytes.toString('utf8')) !== withoutBom(planned)) {
        throw new Error(`${file} changed on disk since it was planned; re-run the plan.`);
      }
      snapshots.set(file, bytes);
    }

    const values = featureValues(options.files);
    // The planner supports only dot-member gate arguments. Bracket access may
    // resolve to the same flag, but it is deliberately blocked for apply.
    const isPlannedGate = (call: CallExpression): boolean => plan.mechanism === 'optimizely'
      && optimizelyMechanism.isGateCall(call)
      && Node.isPropertyAccessExpression(call.getArguments()[0])
      && optimizelyMechanism.resolveGate(call, project, values).flag === plan.flag;

    const baseline = project.getPreEmitDiagnostics();
    const existingOrphans = findExistingOrphans(project, [...candidateFiles]);
    const siteResult = applyPlannedSites(project, plan.callSites, allowPartial, isPlannedGate);
    const skippedSites = siteResult.skipped.map(({ site, reason }) => ({ file: site.file, line: site.line, reason }));
    const partial = preBlocked > 0 || skippedSites.length > 0;
    const removedDefinitions = !partial && plan.mechanism === 'optimizely'
      ? removeDefinitions(plan.flag, project)
      : 0;
    const touchedByTransforms = new Set(siteResult.applied.map(site => site.file));
    if (removedDefinitions > 0) definitionFiles.forEach(file => touchedByTransforms.add(file));
    const prunedImports = cleanupOrphans(project, [...touchedByTransforms], existingOrphans);

    const addedDiagnostics = newDiagnostics(baseline, project.getPreEmitDiagnostics());
    if (addedDiagnostics.length > 0) {
      const messages = addedDiagnostics.map(diagnostic => {
        const file = projectPath(diagnostic.getSourceFile()?.getFilePath() ?? '<global>');
        const line = diagnostic.getLineNumber();
        return `${file}${line ? `:${line}` : ''} TS${diagnostic.getCode()}: ${diagnosticMessage(diagnostic)}`;
      });
      return {
        ...baseResult('gate-failed', `Typecheck gate failed with ${messages.length} new diagnostic(s); no files were written.`),
        appliedSites: siteResult.applied.length,
        skippedSites,
        removedDefinitions,
        prunedImports,
        newDiagnostics: messages,
      };
    }

    const changed: Array<{ file: string; bytes: Buffer }> = [];
    for (const source of project.getSourceFiles()) {
      const file = projectPath(source.getFilePath());
      const snapshot = snapshots.get(file);
      if (snapshot === undefined) {
        // Every edit must be covered by a snapshot, or it could not be rolled back.
        if (source.getFullText() !== originalText.get(file)) {
          throw new Error(`${file} was edited but has no rollback snapshot.`);
        }
        continue;
      }
      const bytes = outputBytes(snapshot, source.getFullText());
      if (!snapshot.equals(bytes)) changed.push({ file, bytes });
    }
    changed.sort((left, right) => compareText(left.file, right.file));

    for (const { file, bytes } of changed) {
      attempted.push(file);
      fs.writeFileSync(diskPath(options.repoRoot, file), bytes);
    }

    return {
      status: partial ? 'partial' : 'success',
      exitCode: partial ? 1 : 0,
      appliedSites: siteResult.applied.length,
      skippedSites,
      removedDefinitions,
      prunedImports,
      touchedFiles: changed.map(change => change.file),
      newDiagnostics: [],
      message: partial
        ? 'Applied safe edits, skipped blocked edits, and suppressed definition deletion.'
        : `Applied ${siteResult.applied.length} planned site(s).`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (attempted.length === 0) {
      return baseResult('error', `Apply failed before any file was written: ${message}`);
    }
    const unrestored: string[] = [];
    for (const file of attempted) {
      const bytes = snapshots.get(file);
      try {
        if (!bytes) throw new Error('missing snapshot');
        fs.writeFileSync(diskPath(options.repoRoot, file), bytes);
      } catch {
        unrestored.push(file);
      }
    }
    return unrestored.length === 0
      ? baseResult('error', `Apply failed mid-write and every written file was restored: ${message}`)
      : {
        ...baseResult('error', `Apply failed mid-write and ROLLBACK FAILED for ${unrestored.join(', ')}; restore them from version control: ${message}`),
        touchedFiles: unrestored,
      };
  }
}
