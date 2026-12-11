# `optimizely` adapter

Use `optimizely` for Optimizely SDK gates and checked-in datafiles. Its state source is always `remote-unverified`: v1 makes no Optimizely API calls, so local source/datafile evidence cannot verify current remote state.

## Detection

The adapter detects literal SDK gates matching:

- `.isFeatureEnabled('flag-name', ...)`
- `client.decide('flag-name')`, `context.decide('flag-name')`, or a variable ending in `Client`/`Context` calling `decide`
- a method-call receiver such as `getOptimizelyUserContext().decide('flag-name')`
- `useFeatureFlag(FEATURES.FLAG_KEY)` and `isFeatureEnabled(FEATURES.FLAG_KEY)` when `FLAG_KEY` has an unambiguous literal value in a scanned `FEATURES = { ... }` map; the inventory records that literal value as written

It detects definitions only in files whose path contains `optimizely` or `datafile`:

- `featureFlags[].key` in a checked-in Optimizely datafile (`.json`, parsed structurally; nested `variables[].key`, rollout and experiment keys are ignored; unparseable JSON yields nothing)
- explicit `"featureKey": "flag-name"` metadata fields

It also detects `defineOptimizelyFlag('flag-name')` and `registerOptimizelyFlag('flag-name')` source declarations in any scanned file. These are local marker helpers, not Optimizely SDK APIs: the repository must provide a no-op helper if it uses them.

Detection is conservative. `useDecision(...)`, `getFeatureVariable*`, `decideAll(...)`, and `decide(id)` with a non-literal argument are not detected. Neither are unresolved `useFeatureFlag(OTHER_FLAGS.key)` / `isFeatureEnabled(OTHER_FLAGS.key)` calls, nor `decide()` on receivers not named `client`/`context`/`*Client`/`*Context` (for example `user.decide(...)`).

## Introduction

Use [`templates/optimizely`](../../templates/optimizely/):

- `definition.ts.template` — a local declaration/metadata scaffold.
- `gate.ts.template` — the `isFeatureEnabled()` call-site pattern.
- `test.ts.template` — an enabled/disabled client-mock test scaffold.

Java gate templates are a planned fast-follow. Creating or updating remote Optimizely state remains an explicit human/provider workflow outside v1.
