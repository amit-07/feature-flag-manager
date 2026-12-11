# `in-house` adapter

Use `in-house` for a team's local feature-gate API. Its state source is `unknown`: the scanner can find local definitions and uses but does not claim where the runtime decision is stored.

## Detection

The built-in pattern matches literal references through:

- `flags.isEnabled('flag-name')`
- `featureGate('flag-name')`

It matches definitions through `registerFeatureFlag('flag-name')`, `defineFeatureFlag('flag-name')`, or keys in `IN_HOUSE_FLAGS` and `FEATURE_GATES` object maps.

Teams should clone and edit this small pattern-based adapter when their API differs; do not force a different in-house convention into these patterns.

## Introduction

Use [`templates/in-house`](../../templates/in-house/):

- `definition.ts.template` — an `IN_HOUSE_FLAGS` declaration scaffold.
- `gate.ts.template` — the `flags.isEnabled()` call-site pattern.
- `test.ts.template` — a mockable enabled/disabled test scaffold.

Java gate templates are a planned fast-follow.
