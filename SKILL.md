---
name: feature-flags
description: Inventory feature flags across config-env, in-house, and Optimizely; scaffold new flags with adapter-driven templates; and plan or apply Optimizely flag retirement in TypeScript/JavaScript. Dry-run is the default; `--apply` executes with a typecheck-gate safety net.
---

# Feature Flags

Use this skill to inventory literal feature-flag references and definitions in a repository, or to introduce a flag using an established mechanism. It supports several mechanisms through adapters, so one workflow can cover repository configuration, an in-house gate, and Optimizely.

## When to use

- You need a deterministic inventory of flags, their call sites, definitions, and state provenance.
- You are adding a flag and need a definition, a gate, both-branches coverage, and a verified inventory record.
- A repository uses more than one feature-flag mechanism and needs one scan command.

Use the retirement workflow for Optimizely flag and dead-branch removal in TypeScript/JavaScript. It produces a deterministic dry-run plan by default and can apply supported edits with `--apply`; the planner resolves imported `FEATURES` access and supported stored-const gate usage, while the apply-time typecheck gate provides the safety net. Java retirement remains report-only.

## Inventory workflow

1. At the repository root being scanned, create `feature-flags.config.json` and select the mechanisms to scan. See [references/config.md](references/config.md).
2. From this skill directory, install its tooling once (`npm ci`), then run the scanner against that repository:

   ```bash
   npm run scan -- /path/to/repository
   ```

   The script is `ts-node scripts/scan.ts`; its optional argument is the target repository root. A relative path (or no argument) resolves against the directory you invoked `npm` from (`INIT_CWD`), not the skill directory; prefer an absolute path. It writes a deterministic JSON array to standard output.
3. Optionally add first-seen age and owner from git history:

   ```bash
   npm run scan:enriched -- /path/to/repository
   ```

   This runs `scripts/enrich.ts`, which adds `firstSeen` (ISO author date) and `owner` (`name <email>`) from the earliest `git log -S<name>` commit touching the flag's files. It depends on repository history, so it is **not** deterministic and is kept out of `scan.ts` and the golden test. Entries without history are left unenriched.
4. Read each inventory entry (`state` is the adapter's state provenance: `local-config`, `unknown`, or `remote-unverified`):
   - `active` has at least one literal call site and at least one definition.
   - `orphan-reference` has call sites but no matching definition. It is a cleanup-planning candidate.
   - `dead-definition` has a definition but no call site. It is a cleanup-planning candidate.

The latter two labels are inventory findings only. Retirement planning can report removal candidates for Optimizely flags, and the retirement command can apply supported TypeScript/JavaScript removals when explicitly requested with `--apply`.

## Retirement workflow (dry-run by default; apply available)

For an Optimizely flag in TypeScript or JavaScript, generate a deterministic retirement plan without changing source:

```bash
npm run remove -- /path/to/repository --mechanism optimizely --flag FLAG_KEY --keep enabled
```

See [references/removal.md](references/removal.md) for the complete command, supported shapes, blocked sites, apply safety model, and exit codes. Dry-run is the default; pass `--apply` to execute the edits, or add `--allow-partial` to apply safe sites while retaining blocked sites and the definition.

## Introduction workflow

1. Pick the mechanism that owns the flag: `config-env`, `in-house`, or `optimizely` (or an enabled custom adapter).
2. Gather the literal flag name, safe default, owner, scope/targeting, target files, and the behaviour expected when the flag is enabled and disabled.
3. Open that adapter's `introduceTemplate` directory and apply its definition, gate, and test scaffolds. The built-in templates are TypeScript-first; Java gate scaffolds are a documented fast-follow.
4. Add the definition and the call-site gate, then write a deterministic test that asserts both enabled and disabled behaviour.
5. Re-run the scanner. Its JSON output is the inventory entry: confirm the new flag is `active`, has the intended definition and call site, and reports the adapter's expected state source.

## Adapter activation

`feature-flags.config.json` is the one-skill/many-mechanisms lever. `activeAdapters` chooses which discovered adapter IDs participate in a scan. The scanner discovers adapter modules from `scripts/adapters/`, sorts IDs deterministically, and only invokes IDs selected in the target repository's config. Adapter-specific `include` globs and exact `configFiles` paths replace an adapter's default input set (and can reach file types outside the defaults).

See [references/adapter-interface.md](references/adapter-interface.md) to add a mechanism without changing `scan.ts`, and [references/adapters](references/adapters/) for the built-in mechanisms.

## Scope boundaries

- Optimizely TypeScript/JavaScript retirement supports deterministic dry-run planning by default and explicit application with `--apply`; the mandatory typecheck gate aborts unsafe changes. Java gates remain report-only.
- Adapters inspect supplied local files only. They do not call provider APIs and do not mutate local or remote provider state.
- Optimizely entries report `remote-unverified`: a local datafile or source declaration is not proof of current remote provider state.
