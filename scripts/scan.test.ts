import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { configEnvAdapter } from './adapters/config-env';
import { inHouseAdapter } from './adapters/in-house';
import { optimizelyAdapter } from './adapters/optimizely';
import { Adapter, SourceFile } from './adapters/types';
import { enrichWithGit } from './enrich';
import { InventoryEntry, reconcile, scanRepository, scanRepositoryJson } from './scan';

const source = (file: string, content: string): SourceFile => ({ file, content });

describe('config-env adapter', () => {
  it('detects literal TypeScript and Java environment references', () => {
    expect(configEnvAdapter.detect([
      source('flags.ts', 'process.env.FEATURE_ALPHA; FEATURE_FLAGS.checkout;'),
      source('Flags.java', 'System.getenv("FEATURE_JAVA");'),
    ])).toEqual([
      { flagName: 'FEATURE_ALPHA', file: 'flags.ts', line: 1 },
      { flagName: 'checkout', file: 'flags.ts', line: 1 },
      { flagName: 'FEATURE_JAVA', file: 'Flags.java', line: 1 },
    ]);
  });

  it('lists environment and flags-map declarations', () => {
    expect(configEnvAdapter.listDefined([
      source('.env', 'FEATURE_ALPHA=true\n'),
      source('config.json', '{\n  "flags": {\n    "checkout": true\n  }\n}\n'),
      source('config.yaml', 'flags:\n  yaml-checkout: false\n'),
    ])).toEqual(expect.arrayContaining([
      { flagName: 'FEATURE_ALPHA', file: '.env', line: 1 },
      { flagName: 'checkout', file: 'config.json', line: 3 },
      { flagName: 'yaml-checkout', file: 'config.yaml', line: 2 },
    ]));
  });

  it('ignores nested metadata keys inside JSON, code, and YAML flag maps', () => {
    const names = configEnvAdapter.listDefined([
      source('config.json', '{ "flags": { "a": { "enabled": true, "owner": "x, y: z" }, "b": false } }'),
      source('flags.ts', 'export const FEATURE_FLAGS = {\n  c: { owner: "p" },\n  d: true, // note: x\n};'),
      source('config.yaml', 'flags:\n  e:\n    enabled: true\n    owner: x\n  f: false\nother: 1\n'),
    ]).map(({ flagName }) => flagName);
    expect(names.sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('ignores map markers inside comments and strings', () => {
    const definitions = configEnvAdapter.listDefined([
      source('flags.ts', '// FEATURE_FLAGS = { commented: true }\n/* FEATURE_FLAGS = { blockCommented: true } */\nconst note = "FEATURE_FLAGS = { quoted: true }";\nconst FEATURE_FLAGS = {\n  /* real is documented, fake: true */\n  real: true\n};'),
    ]);
    expect(definitions).toEqual([{ flagName: 'real', file: 'flags.ts', line: 6 }]);
  });
});

describe('in-house adapter', () => {
  it('detects only the editable literal call shapes', () => {
    expect(inHouseAdapter.detect([
      source('flags.ts', "flags.isEnabled('alpha');\nfeatureGate(\"beta\");"),
    ])).toEqual([
      { flagName: 'alpha', file: 'flags.ts', line: 1 },
      { flagName: 'beta', file: 'flags.ts', line: 2 },
    ]);
  });

  it('lists explicit registration and map declarations', () => {
    expect(inHouseAdapter.listDefined([
      source('flags.ts', "registerFeatureFlag('alpha');\nconst IN_HOUSE_FLAGS = { beta: true };"),
    ])).toEqual(expect.arrayContaining([
      { flagName: 'alpha', file: 'flags.ts', line: 1 },
      { flagName: 'beta', file: 'flags.ts', line: 2 },
    ]));
  });

  it('ignores in-house map markers inside comments and strings', () => {
    const names = inHouseAdapter.listDefined([
      source('flags.ts', '// IN_HOUSE_FLAGS = { commented: true }\n/* IN_HOUSE_FLAGS = { blockCommented: true } */\nconst note = "IN_HOUSE_FLAGS = { quoted: true }";\nconst IN_HOUSE_FLAGS = { /* legitimate map comment */ real: true };'),
    ]).map(({ flagName }) => flagName);
    expect(names).toEqual(['real']);
  });

  it('lists only the flag key from the shipped definition template shape', () => {
    const template = fs.readFileSync(
      path.resolve(__dirname, '../templates/in-house/definition.ts.template'),
      'utf8',
    ).replace(/'\{\{FLAG_NAME\}\}'/g, "'new-flag'").replace(/\{\{[A-Z_]+\}\}/g, 'x');
    expect(inHouseAdapter.listDefined([source('flags.ts', template)])).toEqual([
      { flagName: 'new-flag', file: 'flags.ts', line: 3 },
    ]);
  });
});

describe('optimizely adapter', () => {
  it('detects the same literal SDK uses in TypeScript and Java', () => {
    expect(optimizelyAdapter.detect([
      source('client.ts', "client.isFeatureEnabled('ts-flag', user);"),
      source('Client.java', 'context.decide("java-flag");'),
    ])).toEqual([
      { flagName: 'ts-flag', file: 'client.ts', line: 1 },
      { flagName: 'java-flag', file: 'Client.java', line: 1 },
    ]);
  });

  it('resolves useFeatureFlag member references through FEATURES maps', () => {
    expect(optimizelyAdapter.detect([
      source('features.ts', "export const FEATURES: Record<string, string> = {\n  PRICE__ENABLED_200_PAGE_SIZE: 'PRICE__ENABLED_200_PAGE_SIZE',\n};"),
      source('gate.ts', 'useFeatureFlag(FEATURES.PRICE__ENABLED_200_PAGE_SIZE);'),
    ])).toEqual([
      { flagName: 'PRICE__ENABLED_200_PAGE_SIZE', file: 'gate.ts', line: 1 },
    ]);
  });

  it('resolves isFeatureEnabled member references through FEATURES maps', () => {
    expect(optimizelyAdapter.detect([
      source('features.ts', "export const FEATURES = { BERTIE_INTEGRATION: 'bertie-integration' };"),
      source('gate.ts', 'isFeatureEnabled(FEATURES.BERTIE_INTEGRATION);'),
    ])).toEqual([
      { flagName: 'bertie-integration', file: 'gate.ts', line: 1 },
    ]);
  });

  it('ignores decideAll calls', () => {
    expect(optimizelyAdapter.detect([
      source('gate.ts', "user.decideAll(['alpha']);\ncontext.decideAll('beta');\ngetOptimizelyUserContext().decideAll('gamma');"),
    ])).toEqual([]);
  });

  it('resolves only the FEATURES object, not other maps sharing a key', () => {
    expect(optimizelyAdapter.detect([
      source('features.ts', "const FEATURES = { CHECKOUT: 'checkout' };"),
      source('gate.ts', 'useFeatureFlag(BERTIE_FEATURES.CHECKOUT);\nisFeatureEnabled(props.CHECKOUT);'),
    ])).toEqual([]);
  });

  it('resolves quoted keys and identical duplicates but not computed values', () => {
    expect(optimizelyAdapter.detect([
      source('features-a.ts', "const FEATURES = {\n  'QUOTED': 'quoted-flag', // note\n  SHARED: 'shared',\n  JOINED: 'prefix-' + suffix,\n};"),
      source('features-b.ts', "const FEATURES = { SHARED: 'shared' };"),
      source('gate.ts', 'useFeatureFlag(FEATURES.QUOTED);\nuseFeatureFlag(FEATURES.SHARED);\nuseFeatureFlag(FEATURES.JOINED);'),
    ])).toEqual([
      { flagName: 'quoted-flag', file: 'gate.ts', line: 1 },
      { flagName: 'shared', file: 'gate.ts', line: 2 },
    ]);
  });

  it('ignores unresolved and non-literal FEATURES entries', () => {
    expect(optimizelyAdapter.detect([
      source('features.ts', 'const FEATURES = { THAT: getFeatureName() };'),
      source('gate.ts', 'useFeatureFlag(BERTIE_FEATURES.foo);\nuseFeatureFlag(FEATURES.THAT);'),
    ])).toEqual([]);
  });

  it('detects literal decide calls on method-call receivers', () => {
    expect(optimizelyAdapter.detect([
      source('gate.ts', "getOptimizelyUserContext().decide('some-literal');\nmakeDecisionUser().decide('another-literal');\ngetOptimizelyUserContext().decide(id);"),
    ])).toEqual([
      { flagName: 'some-literal', file: 'gate.ts', line: 1 },
      { flagName: 'another-literal', file: 'gate.ts', line: 2 },
    ]);
  });

  it('skips FEATURES keys with conflicting literal values across maps', () => {
    expect(optimizelyAdapter.detect([
      source('features-a.ts', "const FEATURES = { CHECKOUT: 'checkout-a' };"),
      source('features-b.ts', "const FEATURES = { CHECKOUT: 'checkout-b' };"),
      source('gate.ts', 'useFeatureFlag(FEATURES.CHECKOUT);'),
    ])).toEqual([]);
  });

  it('lists explicit local datafile declarations', () => {
    expect(optimizelyAdapter.listDefined([
      source('datafile.json', '{ "featureKey": "declared-flag" }'),
    ])).toEqual([
      { flagName: 'declared-flag', file: 'datafile.json', line: 1 },
    ]);
  });

  it('lists featureFlags[].key from a real-schema datafile, ignoring variable keys', () => {
    expect(optimizelyAdapter.listDefined([
      source('optimizely-datafile.json', [
        '{',
        '  "rollouts": [{ "experiments": [{ "key": "rule" }] }],',
        '  "featureFlags": [',
        '    { "id": "1", "key": "real_flag", "variables": [{ "key": "colour" }] }',
        '  ]',
        '}',
      ].join('\n')),
      source('optimizely-broken.json', '{ "featureFlags": ['),
    ])).toEqual([
      { flagName: 'real_flag', file: 'optimizely-datafile.json', line: 4 },
    ]);
  });
});

describe('reconciliation', () => {
  const adapter: Adapter = {
    id: 'test',
    introduceTemplate: 'templates/test',
    detect: () => [],
    listDefined: () => [],
    stateSource: () => 'unknown',
  };

  it('classifies active, orphan references, and dead definitions', () => {
    const result = reconcile(
      adapter,
      [
        { flagName: 'active', file: 'b.ts', line: 2 },
        { flagName: 'orphan', file: 'a.ts', line: 1 },
      ],
      [
        { flagName: 'active', file: 'flags.ts', line: 1 },
        { flagName: 'dead', file: 'flags.ts', line: 2 },
      ],
    );
    expect(result.map(({ name, classification }) => ({ name, classification }))).toEqual([
      { name: 'active', classification: 'active' },
      { name: 'dead', classification: 'dead-definition' },
      { name: 'orphan', classification: 'orphan-reference' },
    ]);
  });
});

describe('dynamic adapter discovery', () => {
  it('runs a newly added adapter without a scanner registry change', () => {
    const workspace = fs.mkdtempSync(path.join(__dirname, '.dynamic-adapter-test-'));
    const repoRoot = path.join(workspace, 'repo');
    const adaptersRoot = path.join(workspace, 'adapters');
    fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
    fs.mkdirSync(adaptersRoot, { recursive: true });

    try {
      fs.writeFileSync(
        path.join(repoRoot, 'feature-flags.config.json'),
        JSON.stringify({
          activeAdapters: ['test-dynamic'],
          // A non-default file type (.py) and a hidden, extension-less config
          // file are reachable through config alone - no scanner edit.
          adapters: { 'test-dynamic': { include: ['src/**'], configFiles: ['.flags/defs'] } },
        }),
      );
      fs.writeFileSync(path.join(repoRoot, 'src', 'flags.py'), "useFlag('dynamic-py')\n");
      fs.mkdirSync(path.join(repoRoot, '.flags'));
      fs.writeFileSync(path.join(repoRoot, '.flags', 'defs'), "defineFlag('dynamic-py')\n");
      fs.writeFileSync(
        path.join(repoRoot, 'src', 'flags.ts'),
        [
          "defineFlag('dynamic-active');",
          "defineFlag('dynamic-dead');",
          "useFlag('dynamic-active');",
          "useFlag('dynamic-orphan');",
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(adaptersRoot, 'test-dynamic.js'),
        `
function matches(files, expression) {
  const found = [];
  for (const source of files) {
    for (const match of source.content.matchAll(expression)) {
      found.push({
        flagName: match[1],
        file: source.file,
        line: source.content.slice(0, match.index).split('\\n').length,
      });
    }
  }
  return found;
}

module.exports.dynamicAdapter = {
  id: 'test-dynamic',
  introduceTemplate: 'templates/test-dynamic',
  detect(files) { return matches(files, /useFlag\\('([^']+)'\\)/g); },
  listDefined(files) { return matches(files, /defineFlag\\('([^']+)'\\)/g); },
  stateSource() { return 'unknown'; },
};
`,
      );

      expect(scanRepository(repoRoot, adaptersRoot)).toEqual([
        {
          name: 'dynamic-active',
          mechanism: 'test-dynamic',
          callSites: ['src/flags.ts:3'],
          definedIn: ['src/flags.ts:1'],
          state: 'unknown',
          classification: 'active',
        },
        {
          name: 'dynamic-dead',
          mechanism: 'test-dynamic',
          callSites: [],
          definedIn: ['src/flags.ts:2'],
          state: 'unknown',
          classification: 'dead-definition',
        },
        {
          name: 'dynamic-orphan',
          mechanism: 'test-dynamic',
          callSites: ['src/flags.ts:4'],
          definedIn: [],
          state: 'unknown',
          classification: 'orphan-reference',
        },
        {
          name: 'dynamic-py',
          mechanism: 'test-dynamic',
          callSites: ['src/flags.py:1'],
          definedIn: ['.flags/defs:1'],
          state: 'unknown',
          classification: 'active',
        },
      ]);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('fixture inventory', () => {
  it('is byte-identical to the deterministic golden inventory', () => {
    const fixtureRoot = path.resolve(__dirname, '../references/fixtures');
    const golden = fs.readFileSync(path.join(fixtureRoot, 'golden-inventory.json'), 'utf8');
    expect(scanRepositoryJson(fixtureRoot)).toBe(golden);
  });
});

describe('git enrichment (outside the deterministic core)', () => {
  const entry: InventoryEntry = {
    name: 'FEATURE_X',
    mechanism: 'config-env',
    callSites: ['src/a.ts:1'],
    definedIn: [],
    state: 'local-config',
    classification: 'orphan-reference',
  };

  it('returns entries unchanged when git history is unavailable', () => {
    const missingRoot = path.join(__dirname, '.enrich-missing-root-does-not-exist');
    expect(enrichWithGit(missingRoot, [entry])).toEqual([entry]);
  });

  it('adds first-seen date and owner from the introducing commit', () => {
    const workspace = fs.mkdtempSync(path.join(__dirname, '.enrich-git-test-'));
    const git = (...args: string[]) => {
      const result = spawnSync('git', [
        '-c', 'user.name=Fixture Owner', '-c', 'user.email=owner@example.com',
        '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args,
      ], {
        cwd: workspace,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_DATE: '2026-01-02T03:04:05+01:00',
          GIT_COMMITTER_DATE: '2026-01-02T03:04:05+01:00',
        },
      });
      if (result.status !== 0) throw new Error(result.stderr);
    };
    try {
      fs.mkdirSync(path.join(workspace, 'src'));
      fs.writeFileSync(path.join(workspace, 'src', 'a.ts'), 'process.env.FEATURE_X;\n');
      git('init', '-q');
      git('add', '.');
      git('commit', '-q', '-m', 'introduce FEATURE_X');
      expect(enrichWithGit(workspace, [entry])).toEqual([{
        ...entry,
        firstSeen: '2026-01-02T03:04:05+01:00',
        owner: 'Fixture Owner <owner@example.com>',
      }]);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
