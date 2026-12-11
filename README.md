---
# Feature Flags Skill

A portable skill to **inventory**, **introduce**, and **retire** feature flags across a codebase. It supports multiple flag mechanisms through pluggable adapters, so one workflow covers repository config, in-house gates, and Optimizely.

This README is written for teams who receive the skill and want to **use it and extend it for their own flag usage** — with a focus on safely **retiring stale flags**.

---

## 1. What it does

| Capability | Summary | Extensible by a team? |
|---|---|---|
| **Inventory / scan** | Deterministic JSON list of flags, call sites, definitions, and state provenance | ✅ config or drop-in adapter |
| **Introduce** | Scaffold a new flag (definition + gate + both-branches test) | ✅ per-adapter templates |
| **Retire / remove** | AST codemod that deletes a flag gate and its dead branch | ⚠️ core feature — Optimizely + TS/JS only today |

---

## 2. Requirements & install

- Node.js + npm. Install the skill tooling once from the skill directory:

```bash
cd <skill-dir>/feature-flags
npm ci
```

The scripts are `ts-node` entry points (`scripts/scan.ts`, `scripts/enrich.ts`, `scripts/remove.ts`).

---

## 3. Quick start

The scanner and remover both take a **target-repo path**, so the skill is repo-agnostic — you do not need to copy it into every repo.

```bash
# Inventory
npm run scan           -- /path/to/your/repo

# Inventory + git first-seen date & owner (non-deterministic; needs git history)
npm run scan:enriched  -- /path/to/your/repo

# Retire a flag (DRY-RUN by default — no files changed)
npm run remove -- /path/to/your/repo --mechanism optimizely --flag FLAG_KEY --keep enabled
```

Each target repo needs a `feature-flags.config.json` at its root (see §5).

---

## 4. Inventory output

Each entry's `state` is the adapter's provenance: `local-config`, `remote-unverified`, or `unknown`. Each flag is classified:

- **active** — has ≥1 call site and ≥1 definition.
- **orphan-reference** — call sites but no local definition (cleanup-planning candidate).
- **dead-definition** — a definition but no call site (safest removal — nothing consumes it).

> Note: `remote-unverified` (e.g. Optimizely) means a local datafile/source declaration is **not** proof of current remote state. To confirm real on/off state, compare against the environment's datafile (`https://cdn.optimizely.com/datafiles/<SDK_KEY>.json`) or the provider API.

---

## 5. Configuration (`feature-flags.config.json`)

Full schema:

```ts
interface FeatureFlagsConfig {
  activeAdapters: string[];                 // required — which mechanisms run
  adapters?: Record<string, {
    include?: string[];                     // repo-relative globs (*, **, ?)
    configFiles?: string[];                 // exact repo-relative paths
  }>;
}
```

Example — enable an adapter and point it at your app's files (zero code):

```json
{
  "activeAdapters": ["config-env"],
  "adapters": {
    "config-env": {
      "include": ["apps/storefront/src/**/*.{ts,tsx}", "apps/storefront/config/**/*.yaml"],
      "configFiles": ["apps/storefront/.env.flags"]
    }
  }
}
```

Rules:
- `activeAdapters` is required; IDs must be discovered, and are de-duplicated/sorted.
- **`include` / `configFiles` REPLACE the default input set — they do not add to it.** If you need both source and config files, list both.
- Default inputs (when both are absent): `.ts .tsx .js .jsx .mjs .cjs .java .json .yaml .yml .env .properties` plus `.env.*`.
- Config changes **which files** an adapter sees — it cannot change an adapter's recognition patterns or contact a provider.

Built-in adapters and what they recognise:
- **config-env** — `process.env.FEATURE_*`, `System.getenv`, `FEATURE_FLAGS`, env assignments, JSON/code/YAML maps.
- **in-house** — `flags.isEnabled('...')`, `featureGate('...')`, registration/definition calls, `IN_HOUSE_FLAGS` / `FEATURE_GATES` maps.
- **optimizely** — literal Optimizely SDK gate shapes, selected `FEATURES` map references, datafile/metadata definitions.

---

## 6. Extending the skill

### Tier 1 — Config only (no code)
Enable a built-in adapter and retarget its files via §5. Use when *your flags live in different files* but use a recognised access pattern.

### Tier 2 — New adapter (one drop-in file, no `scan.ts` edit)
Use when your app reads flags a different way (custom wrapper, different provider). Add one module under `scripts/adapters/` and enable its `id`. The scanner auto-discovers it.

The full adapter contract (4 members):

```ts
export interface Adapter {
  readonly id: string;                                      // unique; matches activeAdapters
  detect(files: readonly SourceFile[]): Reference[];        // find flag READS
  listDefined(files: readonly SourceFile[]): Definition[];  // find flag DEFINITIONS
  stateSource(): 'local-config' | 'remote-unverified' | 'unknown';
  readonly introduceTemplate: string;                       // path to scaffold templates
}
```

Minimal adapter:

```ts
import type { Adapter, Definition, Reference, SourceFile } from './types';

const lineOf = (c: string, o: number) => c.slice(0, o).split(/\r?\n/).length;
const find = (files: readonly SourceFile[], re: RegExp): Reference[] =>
  files.flatMap(s => [...s.content.matchAll(re)].map(m => ({
    flagName: m[1], file: s.file, line: lineOf(s.content, m.index ?? 0),
  })));

export const teamGatesAdapter: Adapter = {
  id: 'team-gates',
  introduceTemplate: 'templates/team-gates',
  detect:      files => find(files, /\bteamFlags\.enabled\('([^']+)'\)/g),
  listDefined: files => find(files, /\bdefineTeamFlag\('([^']+)'\)/g),
  stateSource: () => 'unknown',
};
```

Then in the target repo: `{ "activeAdapters": ["team-gates"] }`.

Discovery rules:
- The scanner loads every `.ts/.js/.cjs` in `scripts/adapters/` (excluding `types`, `utils`, `index`, `.d.ts`, and test/spec files).
- Any exported object with a non-empty string `id`, a string `introduceTemplate`, and callable `detect`/`listDefined`/`stateSource` is registered. IDs must be unique.
- No `scan.ts` edit is needed. ⚠️ A broken adapter module breaks ALL scans (every module in the folder is loaded) — keep it clean and tested.

### Tier 3 — Introduction templates (optional)
`introduceTemplate` is a string path to a template directory, e.g.:

```text
templates/team-gates/
  definition.ts.template
  gate.ts.template
  test.ts.template
```

Teams select the adapter during the introduce workflow, apply the scaffolds (definition + gate + both-branches test), then scan to confirm the new flag is `active`.

---

## 7. Retiring flags (in depth)

```bash
npm run remove -- /path/to/repo --mechanism optimizely --flag FLAG_KEY --keep enabled [--apply] [--allow-partial]
```

- **Dry-run is the default.** It prints a deterministic plan and changes nothing. Add `--apply` to execute.
- **`--keep enabled`** keeps the "on" branch (the usual choice once a flag is 100% rolled out); **`--keep disabled`** keeps the "off" branch.
- **`--allow-partial`** applies only the safe sites and leaves blocked sites + the definition in place.

### Branch logic
- `if/else`, `if`-only, ternary, JSX conditional: `enabled` keeps the consequent, `disabled` keeps the alternate / removes the guarded block.
- `&&`: enabled keeps the right element, disabled removes it. `||`: enabled removes it, disabled keeps the right element.

### Shapes it CAN rewrite
`if/else`, `if`-only, ternaries, JSX conditionals, standalone & JSX-child `&&`/`||`, and a local `const enabled = gate(...)` whose every use is itself a supported shape.

### Shapes it BLOCKS (reports, refuses to edit — by design)
Compound/negated conditions, logical gates that are not standalone statements/JSX children, React-hook removal, side-effecting conditions, parse failures, ambiguous `FEATURES` bindings, raw-string gate args, bracket access, whole-map alias/destructure, and any stored gate that is exported, reassigned, or captured by a closure.

### Safety model
- The "typecheck gate" compares `ts-morph` pre-emit diagnostics **before vs after** and rejects any **new** diagnostic — nothing is written on failure.
- Before writing: re-verifies planned text still equals disk text, snapshots exact bytes (preserves BOMs), constrains writes to the repo root, and restores on failure.
- Default `--apply` refuses if ANY blocked site exists; `--allow-partial` applies safe sites and suppresses definition deletion.

### Exit codes
- `0` — successful complete apply.
- `1` — planning error, non-successful apply status, or **partial** apply.
- `2` — invalid CLI usage.
- Dry-run never sets a nonzero status.

### Recommended retirement flow
1. Confirm the flag is **100% ON in production** (check the prod datafile / provider API), ideally **≥ 1 year old** (use `scan:enriched` for git first-seen).
2. `npm run remove ... --keep enabled` (dry-run) → review clean vs blocked sites.
3. If fully clean: re-run with `--apply`. If partially blocked: either `--allow-partial` or refactor the blocked sites manually first.
4. Run your project's build/tests, then commit (only the intended files).

> ⚠️ Retiring a flag keeping the enabled branch makes enabled behaviour the ONLY behaviour **everywhere, including non-prod environments**. If a flag is off in dev, confirm there is no deliberate reason before deleting.

---

## 8. Language & mechanism support

| | Scan / inventory | Introduce | Auto-retire (`--apply`) |
|---|---|---|---|
| **TypeScript / JavaScript** (`.ts/.tsx/.js/.jsx/.mjs/.cjs`) | ✅ | ✅ | ✅ (Optimizely mechanism) |
| **Java** | ✅ (regex, limited patterns) | — | ❌ report-only |
| **Other languages / frameworks** (Vue, Svelte, Angular templates, native) | depends on adapter | — | ❌ |

**Key limit:** retirement is **not adapter-pluggable**. `remove.ts` hard-codes the `optimizely` mechanism and the codemod is a `ts-morph` AST transform over TS/JS-family files only. Adapters extend **scanning and introduction**, not auto-removal.

### Adding auto-retirement for another language (e.g. Java)
This is core work, not a drop-in. It requires: (1) precise language discovery, (2) a dedicated AST planner/applier (e.g. JavaParser for Java), (3) semantics for non-boolean value flags, (4) a language-appropriate compile/typecheck gate (e.g. `./mvnw -DskipTests compile` run in a staged copy), and (5) fixtures. Design it as a language-transformer registry alongside the existing TS planner — do not bolt removal onto scan adapters (their contract is read-only).

---

## 9. Scope boundaries

- Adapters inspect supplied **local files only** — no provider API calls, no mutation of local/remote provider state.
- Optimizely entries report `remote-unverified`: a local datafile is not proof of current remote state.
- `scan:enriched` is non-deterministic (depends on git history) and is intentionally separate from the deterministic `scan`.

---

## 10. FAQ

**Q: Can I use it without copying it into my repo?**
Yes — `npm run scan -- /path/to/other/repo`. Copy it into `~/.config/opencode/skills/` for global availability, or into a repo's `.opencode/skills/` to vendor it.

**Q: The remover says "Flag not found" for my lowercase key.**
The remover keys on the **code literal** (often `UPPER_CASE` via a `FEATURES` constant), not the provider key. Use the identifier as written in the code.

**Q: It blocked most of my sites — why?**
The remover refuses anything it cannot rewrite with certainty (closures, compound conditions, dynamic keys). That is intentional: it never risks a bad edit. Refactor those sites to a supported shape, or use `--allow-partial`.
---
