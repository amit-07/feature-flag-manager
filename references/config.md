# `feature-flags.config.json`

Place this file at the root of the repository you are scanning. It is required by `scripts/scan.ts`.

```ts
interface FeatureFlagsConfig {
  activeAdapters: string[];
  adapters?: Record<string, {
    include?: string[];
    configFiles?: string[];
  }>;
}
```

`activeAdapters` is required and every item must be a string. The scanner deduplicates and sorts the enabled IDs before scanning. An ID must be discovered from an adapter module or the scan fails.

`adapters` is optional. For each adapter ID:

- `include` is an array of repository-relative POSIX glob patterns. `*`, `**`, and `?` are supported. Patterns match files of **any** extension found by the repository walk (which skips hidden directories and common build/dependency directories such as `node_modules`).
- `configFiles` is an array of exact repository-relative file paths. They are read directly, so hidden paths (for example `.env.local` or `.config/flags.json`) and any extension work. Missing files are skipped; paths outside the repository root are ignored.

If an adapter has no settings, or both arrays are empty/absent, it receives the **default set**: `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.java`, `.json`, `.yaml`, `.yml`, `.env`, and `.properties` files plus `.env` / `.env.*` files. Otherwise it receives **only** the files matching an `include` pattern or an exact `configFiles` entry. Settings therefore replace the default set rather than adding to it: list source globs as well as config files when both are needed. An adapter for another language (for example `.py` or `.kt`) needs `include` globs for those files; no scanner change is required.

## Example

```json
{
  "activeAdapters": ["config-env", "in-house", "optimizely"],
  "adapters": {
    "config-env": {
      "include": ["src/**/*.ts", "config/**/*.yaml"],
      "configFiles": ["flags.env"]
    },
    "optimizely": {
      "include": ["src/**/*.ts", "src/**/*.java"],
      "configFiles": ["config/optimizely-datafile.json"]
    }
  }
}
```

The configuration activates only locally discovered adapters; it does not configure or contact a remote feature-flag provider.
