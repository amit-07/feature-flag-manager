# `config-env` adapter

Use `config-env` for flags controlled by local environment/configuration values. Its state source is `local-config`: the scanner found only local configuration, not a remote provider.

## Detection

The adapter detects these literal gate forms:

- `process.env.FEATURE_NAME`
- `process.env['FEATURE_NAME']` or `process.env["FEATURE_NAME"]`
- `System.getenv("FEATURE_NAME")`
- `FEATURE_FLAGS.flagName` or `FEATURE_FLAGS['flagName']`

Environment-style names must start with `FEATURE_`. It detects definitions in `FEATURE_NAME=value` or `FEATURE_NAME: value` lines, `flags` maps in JSON, `FEATURE_FLAGS` maps in code, and indented `flags:` maps in YAML.

## Introduction

Use [`templates/config-env`](../../templates/config-env/):

- `definition.ts.template` — a `FEATURE_FLAGS` definition with owner/scope metadata.
- `gate.ts.template` — a TypeScript call-site condition.
- `test.ts.template` — a deterministic both-branches test shape.

Java gate templates are a planned fast-follow.
