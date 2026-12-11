# Retirement workflow

The retirement workflow provides a deterministic planner and apply operation for Optimizely flags in TypeScript and JavaScript. Dry-run is the default: it reports the edits that would be made without changing source or contacting a remote provider. Use `--apply` to execute a retirement locally.

## Command

Run from this skill directory:

```bash
npm run remove -- <repoRoot> --mechanism optimizely --flag <KEY> --keep enabled
```

The supported arguments are:

- `<repoRoot>` — repository root to inspect. Like `scan`, a relative path resolves against the directory you invoked `npm` from (`INIT_CWD`); prefer an absolute path. Files are selected exactly as the scanner selects them for the mechanism.
- `--mechanism optimizely` — the only supported retirement mechanism; any other value is a usage error (exit 2).
- `--flag <KEY>` — the literal flag key (the `FEATURES` entry's string value, as reported by the inventory) to plan for.
- `--keep enabled|disabled` — the branch that should survive.
- `--apply` — apply the planned TypeScript/JavaScript edits. Without this flag, the command is a dry-run.
- `--allow-partial` — with `--apply`, apply safe sites when blocked or unsupported sites exist. Blocked sites are skipped, the definition is retained, and the command exits non-zero. It is invalid without `--apply`.

## Plan output

The plan reports, deterministically:

- call sites and their branch form: `if-else`, `if-only`, `ternary`, `jsx-conditional`, `logical-and`, or `logical-or`;
- the surviving branch implied by `--keep enabled` or `--keep disabled`. `logical-and`/`logical-or` are planned only when the gate is the left operand and the expression is a standalone statement or a JSX child; compound conditions elsewhere are blocked;
- the `FEATURES` definition entry that would be deleted;
- imports that would be pruned, using binding-aware analysis;
- blocked sites that are never edited, with a reason; and
- Java gates as unsupported.

Blocked reasons are `hook-ordering`, `side-effect-condition`, `ambiguous-binding`, `negated-or-complex-condition`, `parse-error`, and `unsupported-shape`. Every shape outside the supported forms is blocked, including a bare gate call or a gate whose result is returned, negated, passed on, or otherwise used outside a supported branch, plus any `FEATURES.KEY` reference outside a supported gate whose definition deletion would break it. Conservative blocking takes precedence over proposing an unsafe edit.

String-literal bracket access (`FEATURES['KEY']`) is resolved like dot access but is not supported for planning: as a gate argument or anywhere else it is reported as `unsupported-shape`. Raw-string gates such as `useFeatureFlag('KEY')`, `isFeatureEnabled('KEY')`, `client.isFeatureEnabled('KEY')`, and `client.decide('KEY')` are blocked as `unsupported-shape`; matching string literals outside a gate's first argument are ignored. Indirect references — an alias (`const G = FEATURES; G.KEY`), destructuring (`const { KEY } = FEATURES`) or `ctx.FEATURES.KEY` — are blocked (as `ambiguous-binding` or `unsupported-shape`). Computed access (`FEATURES[key]`) may resolve to the target flag at runtime, so it is treated as an unresolvable indirect reference and suppresses definition deletion. The definition entry is proposed for deletion only when no blocked site remains.

## Applying a retirement (`--apply`)

`--apply` consumes the plan and edits only supported TypeScript/JavaScript sites. It performs these transforms:

- Inline gates are collapsed for `if-else`, `if-only`, ternary, JSX conditional, logical-and, and logical-or forms according to `--keep`.
- Stored gate consts such as `const enabled = useFeatureFlag(FEATURES.FLAG)` are retired by collapsing each supported usage to the surviving branch, then removing the const declaration.
- For inline and stored-const `if-only` gates, the consequent is classified before collapsing. A non-terminating consequent is inlined as before. An unconditionally terminating consequent—its last statement is `return` or `throw`, or a trailing `continue` or `break` that leaves the `if` (to an enclosing loop, `switch`, or label)—is inlined for `--keep enabled`; the now-unreachable statements that followed the `if` in the same statement list (block or `case` clause, never an outer scope) are removed. For `--keep disabled`, the `if` and its consequent are removed and the following code is retained. Moved statements are re-indented to the new nesting level using the file's indent unit; line breaks inside string and template literals are left untouched. If a consequent contains `return`, `throw`, or a `break`/`continue` leaving the consequent without a cleanly detectable unconditional terminator (for example `if/else` that returns on both paths, or `try/finally`), and code follows the `if`, the site is blocked as `unsupported-shape` rather than emitting unreachable code or removing possibly reachable code. The site is also blocked when the statements that would be removed contain an import, export, ambient declaration, or a declaration (including hoisted `function` and `var`) referenced from outside the removed range.
- On a complete, unblocked apply, all `FEATURES` definition entries for the flag are deleted. A conservative orphan-cleanup pass then prunes every import that became unused as a result of the retirement, not only imports used by the gate; side-effect-only imports such as `import './x'` are never removed. The pass also removes unreferenced local `const`/`let` declarators (when not reassigned) and `function` declarations when their only uses were in removed code, but only when the declaration is non-exported, non-ambient, and its initializer is provably side-effect-free and not a hook. Multi-declarator statements lose only the specific orphaned declarator.
- Orphan cleanup repeats to a fixpoint because removing one safe orphan can make another declaration unreferenced. It intentionally keeps orphans whose liveness is uncertain, whose initializer has side effects or is a React hook (`use*(...)` or any call), exported (including later `export { x }`) or ambient declarations, `var`/`using` declarations, overloaded functions, a `React` import in a file that still contains JSX, and orphans that already existed before the retirement; these may remain as lint warnings for the developer to resolve. Cleanup runs in the same in-memory snapshot and atomic save/rollback flow, before the typecheck gate, so a new diagnostic rolls back the entire apply byte-identically.
- When cleanup removes every imported binding from a non-bare import, it removes the whole import statement, matching organize-imports conventions. Known limitation: if that import existed only to trigger module top-level side effects, those effects stop running; the common multi-specifier case removes only the unused specifier.
- Local `const`/`let` orphan checks use project-wide references; touched files are expected to be ES modules in normal use.

Before writing, the apply operation records ts-morph pre-emit diagnostics, performs the edits in memory, and compares the resulting diagnostics with that baseline. This check uses fixed compiler options and an in-memory project: it does not load the repository's `tsconfig`, resolve path aliases, or resolve dependencies from `node_modules`. Unresolved cross-module imports therefore appear as baseline diagnostics. The gate catches new syntax and local type regressions, but it is not a substitute for the repository's own build or typecheck. If a new diagnostic appears, the operation aborts before writing. Apply also re-verifies that every edited node is a gate for the retired flag (never another conditional on the same line), refuses without writing if a planned file changed on disk after planning, and, should a write itself fail part-way, restores every already-written file to its original bytes and reports any file it could not restore.

Run `--apply` on a clean Git working tree so an unexpected process termination during the write phase remains recoverable with Git. After apply, review the diff and run the repository's own build and tests.

Baseline matching uses diagnostic file, code, and message, without source position. A net-zero swap to the same diagnostic message elsewhere in one file could therefore be missed. This is a known minor limitation, mitigated by reviewing the diff and running the repository build/typecheck after apply.

By default, any blocked or unsupported site causes `--apply` to refuse the entire retirement and write nothing. With `--allow-partial`, safe sites are applied, blocked sites are skipped and reported, and definition deletion is suppressed. Partial application exits non-zero so it must be reviewed before being treated as complete.

Apply is idempotent: once a retirement has been applied, running the same command again makes no changes.

Exit codes are:

- `0` — a dry-run completed, or `--apply` completed without blocked sites.
- `1` — apply was refused because sites were blocked, a partial apply skipped sites, the typecheck gate failed, or another planning/apply error occurred.
- `2` — command-line usage error, such as a missing or invalid argument.

### Imported `FEATURES` and binding safety

The planner resolves `FEATURES.KEY` and `FEATURES['KEY']` against a textual `FEATURES` map built by scanning the supplied files. This recognises gates where `FEATURES` is imported, including imports from packages such as `price-util` and `price-util/dist`, or re-exports reached through paths such as `@common/...`. The planner deliberately does not rely on cross-module symbol resolution: consumed packages can expose built declarations without a literal map for the type checker to inspect.

This name-based resolution has a local shadowing guard. It is allowed only when the receiver binds to a named import called `FEATURES` or to the canonical top-level `const FEATURES = { ... }`. A parameter, non-canonical local, destructured binding, catch binding, or differently named import alias is `ambiguous-binding` and blocks the site. The planner does not verify cross-module provenance, so an unrelated same-named `FEATURES` map could in principle be conflated. Conservative default-deny planning and dry-run diff review are the primary safeguards; the apply-time diagnostic gate adds local protection, and the repository build/typecheck remains authoritative.

### Stored-gate data flow

The dominant stored-gate form is supported:

```ts
const enabled = useFeatureFlag(FEATURES.FLAG);
if (enabled) {
  // ...
}
```

The planner traces the stored `const` to its in-scope usages and classifies supported uses as `if-else`, `if-only`, `ternary`, `jsx-conditional`, `logical-and`, or `logical-or` (including `!enabled`). It reports the branch that survives for `--keep enabled` or `--keep disabled`, and marks the declaration for removal with `form: 'stored-const'`.

Stored-gate planning is default-deny. A stored const that is reassigned, passed to a function, returned, exported, captured in a closure, used in an unsupported form, or risks React hook-ordering blocks the whole stored site and suppresses definition deletion. Indirect or whole-map uses likewise suppress definition deletion: any value use of `FEATURES` other than a member access — for example `const G = FEATURES`, destructuring, `{ FEATURES }`, `Object.values(FEATURES)`, `register(FEATURES)`, `{ ...FEATURES }`, `for (k in FEATURES)`, or `export default FEATURES`. Type-only uses (`keyof typeof FEATURES`) and import/export specifiers do not. As with direct gates, conservative blocking takes precedence over proposing an unsafe edit.

Boolean app wrappers `useFeatureFlag(FEATURES.KEY)` and `isFeatureEnabled(FEATURES.KEY)`, including receiver `.isFeatureEnabled(...)` calls, are recognised. Bare `.decide(FEATURES.KEY)` calls are blocked as `unsupported-shape`, even in a condition or stored const: the Optimizely SDK returns an `OptimizelyDecision` object rather than a boolean. This does not make raw-string receiver calls supported.

## Supported scope and safety

The workflow uses an AST-based, ts-morph codemod layer in `scripts/remove.ts` and `scripts/removal/*`. It is separate from the `Adapter` interface and makes no Optimizely API calls. Dry-run is non-mutating; `--apply` writes only after the mandatory typecheck gate passes.

Optimizely TypeScript/JavaScript call sites matching the reported branch forms are supported for planning. Java gates, other mechanisms (`config-env` and `in-house`), parse failures, and shapes outside the supported forms are reported as unsupported or blocked rather than edited.

Static planning cannot always see references that TypeScript's find-references analysis misses. Rare examples include a string literal typed as `keyof typeof FEATURES` and index-signature access through a `Record`-typed alias of the map. The apply-time diagnostic gate catches these when they produce a new local diagnostic under its fixed compiler options; the post-apply repository build/typecheck is required for cases that depend on the repository's module resolution or compiler configuration.

Java gates remain report-only, and other mechanisms (`config-env` and `in-house`) are outside the retirement apply scope.
