# Adapter interface

An adapter is a local, read-only description of one feature-flag mechanism. It receives repository-relative `SourceFile` values (`file`, `content`) and returns literal locations; dynamic or computed names are intentionally not detected.

## Contract

Each exported adapter has a stable `id` plus these four contract operations:

1. **`detect(files): Reference[]`** — finds literal gate/call-site uses. Each result is `{ flagName, file, line }`.
2. **`listDefined(files): Definition[]`** — finds literal declarations owned by the mechanism. Each result is `{ flagName, file, line }`.
3. **`stateSource(): StateSource`** — returns one of `local-config`, `remote-unverified`, or `unknown`, describing where enabled/disabled state is authoritative.
4. **`introduceTemplate: string`** — a skill-relative directory for the introduction workflow. It describes definition, gate, and both-branches test scaffolds; it is a descriptor, not an `introduce()` method.

The `id` is the stable string used by `feature-flags.config.json.activeAdapters`. Adapters must inspect only the files passed to them: they must not mutate source or call remote providers.

Adapters remain strictly read-only. Flag retirement is implemented in a separate codemod layer, not as an adapter operation; the Phase-1 planner reports a dry-run plan without changing source.

## Add an adapter

1. Create `scripts/adapters/<name>.ts` and export an object implementing `Adapter`, including a unique stable `id`, the three methods, and an `introduceTemplate` path.
2. Create `references/adapters/<name>.md` documenting literal detection/definition patterns, state provenance, and the template location.
3. Create the directory named by `introduceTemplate` under `templates/`, with a definition scaffold, gate scaffold, and both-branches test stub.
4. Add the adapter ID to the target repository's `feature-flags.config.json` `activeAdapters` array (and optional settings under `adapters.<id>`). If the mechanism lives in files outside the scanner's default extension set (for example `.py`, `.kt`, `.go`, `.toml`), add `include` globs for them; see [config.md](config.md).
5. Run the scan and add focused adapter tests as appropriate.

No `scan.ts` edit is needed. The scanner `require`s every `.ts`/`.js`/`.cjs` module in `scripts/adapters/` (resolved from the scanner's own location, not the working directory) except `types`, `utils`, `index`, `*.d.ts`, and `*.test.*`/`*.spec.*`. Any exported object with a string `id`, `introduceTemplate`, and `detect`/`listDefined`/`stateSource` functions is treated as an adapter. Discovered adapters are sorted by ID, and only configured IDs run. Keep extra helper modules side-effect free, because they are loaded during discovery too. All adapter modules are loaded on every scan, so a broken inactive adapter still fails discovery.

### Discovery errors

- Duplicate exported adapter IDs fail discovery with `Duplicate feature flag adapter id: <id>`.
- An enabled but undiscovered ID fails with `Unknown feature flag adapter: <id>` and lists discovered IDs.
- A missing configuration file, or one without `activeAdapters: string[]`, also fails before scanning.
