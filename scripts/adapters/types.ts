/** A source or configuration file supplied to an adapter by the scanner. */
export interface SourceFile {
  /** POSIX-style path relative to the target repository root. */
  file: string;
  content: string;
}

/** A literal flag use found in source code. */
export interface Reference {
  flagName: string;
  file: string;
  line: number;
}

/** A literal flag declaration found in source code or configuration. */
export interface Definition {
  flagName: string;
  file: string;
  line: number;
}

export type StateSource = 'local-config' | 'remote-unverified' | 'unknown';

/**
 * Minimal extension contract for a feature-flag mechanism.
 *
 * Adapters only inspect the supplied files; they must not mutate source or call
 * remote providers. New mechanisms can be added by implementing these four
 * operations and exporting the adapter from a module in scripts/adapters/.
 */
export interface Adapter {
  /** Stable mechanism identifier used in feature-flags.config.json. */
  readonly id: string;

  /** Find literal flag call-sites. Dynamic/computed names should be ignored. */
  detect(files: readonly SourceFile[]): Reference[];

  /** Find literal declarations owned by this mechanism. */
  listDefined(files: readonly SourceFile[]): Definition[];

  /** Describe where authoritative enabled/disabled state is held. */
  stateSource(): StateSource;

  /** Skill-relative template used by the later introduction workflow. */
  readonly introduceTemplate: string;
}
