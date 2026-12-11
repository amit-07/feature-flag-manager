#!/usr/bin/env ts-node
import path from 'path';
import { filesForAdapter, readConfig } from './shared/config';
import { sourceReader, walk } from './scan';
import { planRemoval, RemovalPlan, RemovalRequest } from './removal/planner';
import { applyRemoval, ApplyResult } from './removal/apply';

interface CliOptions extends RemovalRequest { repoRoot: string; apply: boolean; allowPartial: boolean; }

/** Mechanisms with a removal codemod. Others are fast-follow (spec non-goal for Phase 1). */
const REMOVAL_MECHANISMS = ['optimizely'];

class UsageError extends Error {}

function usage(): string {
  return 'Usage: npm run remove -- <repoRoot> [--mechanism <id>] --flag <KEY> --keep enabled|disabled [--dry-run|--apply [--allow-partial]]';
}

function parseArgs(args: readonly string[]): CliOptions {
  let repoRoot: string | undefined;
  let mechanism = 'optimizely';
  let flag: string | undefined;
  let keep: string | undefined;
  let apply = false;
  let allowPartial = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--dry-run') continue;
    if (argument === '--apply') { apply = true; continue; }
    if (argument === '--allow-partial') { allowPartial = true; continue; }
    if (argument === '--mechanism' || argument === '--flag' || argument === '--keep') {
      const value = args[index + 1];
      if (!value || value.startsWith('--')) throw new UsageError(`${argument} requires a value.`);
      if (argument === '--mechanism') mechanism = value;
      if (argument === '--flag') flag = value;
      if (argument === '--keep') keep = value;
      index += 1;
      continue;
    }
    if (argument.startsWith('--')) throw new UsageError(`Unknown option: ${argument}`);
    if (repoRoot) throw new UsageError(`Unexpected positional argument: ${argument}`);
    // `npm run` changes cwd to the skill directory; INIT_CWD is the caller's cwd (same as scan.ts).
    repoRoot = path.resolve(process.env.INIT_CWD ?? process.cwd(), argument);
  }
  if (allowPartial && !apply) throw new UsageError('--allow-partial requires --apply.');
  if (!repoRoot) throw new UsageError('Missing required <repoRoot>.');
  if (!REMOVAL_MECHANISMS.includes(mechanism)) {
    throw new UsageError(`Unsupported removal mechanism: ${mechanism}. Supported: ${REMOVAL_MECHANISMS.join(', ')}.`);
  }
  if (!flag) throw new UsageError('Missing required --flag <KEY>.');
  if (keep !== 'enabled' && keep !== 'disabled') {
    throw new UsageError('Missing or invalid --keep; expected enabled or disabled.');
  }
  return { repoRoot, mechanism, flag, keep, apply, allowPartial };
}

function emptyPlan(options: CliOptions): RemovalPlan {
  return {
    flag: options.flag,
    mechanism: options.mechanism,
    keep: options.keep,
    callSites: [],
    definition: null,
    importsToPrune: [],
    blocked: [],
    javaUnsupported: [],
    summary: { total: 0, planned: 0, blocked: 0 },
  };
}

function report(plan: RemovalPlan, note?: string): void {
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n\n`);
  process.stdout.write(`Dry-run removal plan: ${plan.mechanism}/${plan.flag}, keep ${plan.keep}\n`);
  process.stdout.write(`Sites: ${plan.callSites.length} planned, ${plan.blocked.length} blocked, ${plan.javaUnsupported.length} Java unsupported\n`);
  process.stdout.write(`Definition: ${plan.definition ? `${plan.definition.file}:${plan.definition.line}` : 'not found'}; imports to prune: ${plan.importsToPrune.length}\n`);
  if (note) process.stdout.write(`${note}\n`);
}

function reportApply(plan: RemovalPlan, result: ApplyResult): void {
  process.stdout.write(`${JSON.stringify({ plan, apply: result }, null, 2)}\n\n`);
  process.stdout.write(`${result.message}\n`);
}

function main(): void {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }

  try {
    const config = readConfig(options.repoRoot);
    // Same file universe as the scanner: skipped/hidden directories (build, dist, …)
    // are excluded, and configFiles outside the repo root are never read.
    const files = filesForAdapter(
      walk(options.repoRoot),
      config.adapters?.[options.mechanism],
      sourceReader(options.repoRoot),
    );
    if (files.length === 0 && !options.apply) {
      report(emptyPlan(options), `No files matched mechanism ${options.mechanism}.`);
      return;
    }
    const plan = planRemoval(options, files);
    const found = plan.callSites.length + plan.blocked.length + plan.javaUnsupported.length > 0 || plan.definition !== null;
    if (options.apply) {
      const result = applyRemoval({
        repoRoot: options.repoRoot,
        files,
        plan,
        allowPartial: options.allowPartial,
      });
      reportApply(plan, result);
      process.exitCode = result.exitCode;
    } else {
      report(plan, found ? undefined : `Flag not found: ${options.flag}.`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Unable to build removal plan: ${message}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

export { main, parseArgs };
