import fs from 'fs';
import path from 'path';
import { planRemoval } from './planner';
import type { SourceFile } from '../adapters/types';

const fixtureRoot = path.join(__dirname, '../../references/fixtures/removal');
const request = (keep: 'enabled' | 'disabled' = 'enabled') => ({
  mechanism: 'optimizely',
  flag: 'X',
  keep,
});
const features = "const FEATURES = { X: 'X', OTHER: 'OTHER' };\n";
const source = (file: string, content: string): SourceFile => ({ file, content });

function basicFixture(): SourceFile[] {
  const root = path.join(fixtureRoot, 'basic');
  return [
    { file: 'src/consumer.ts', content: fs.readFileSync(path.join(root, 'consumer.ts.fixture'), 'utf8') },
    { file: 'src/flags.ts', content: fs.readFileSync(path.join(root, 'flags.ts.fixture'), 'utf8') },
  ];
}

describe('planRemoval', () => {
  it('produces a deterministic if/else plan from the frozen basic fixture', () => {
    const files = basicFixture();
    const expected = JSON.parse(fs.readFileSync(path.join(fixtureRoot, 'basic/expected-plan.json'), 'utf8'));

    const enabled = planRemoval(request('enabled'), files);
    const disabled = planRemoval(request('disabled'), files);

    expect(enabled).toEqual(expected);
    expect(planRemoval(request('enabled'), files)).toEqual(enabled);
    expect(enabled.callSites).toEqual([expect.objectContaining({
      file: 'src/consumer.ts', line: 3, form: 'if-else', survivingBranch: 'consequent',
    })]);
    expect(disabled.callSites).toEqual([expect.objectContaining({
      file: 'src/consumer.ts', line: 3, form: 'if-else', survivingBranch: 'alternate',
    })]);
  });

  it('does not mutate input source contents or write through Node fs', () => {
    const files = basicFixture();
    const original = files.map(({ content }) => content);
    const writeFileSync = jest.spyOn(fs, 'writeFileSync');

    planRemoval(request(), files);

    expect(files.map(({ content }) => content)).toEqual(original);
    expect(writeFileSync).not.toHaveBeenCalled();
    writeFileSync.mockRestore();
  });

  it.each([
    ['ternary', 'const result = useFeatureFlag(FEATURES.X) ? on() : off();', 'consequent', 'alternate'],
    ['jsx-conditional', 'const view = <>{useFeatureFlag(FEATURES.X) ? <On /> : <Off />}</>;', 'consequent', 'alternate'],
    ['logical-and', 'useFeatureFlag(FEATURES.X) && enabledElement;', 'element', 'removed'],
    ['logical-or', 'useFeatureFlag(FEATURES.X) || fallbackElement;', 'removed', 'element'],
  ] as const)('reports %s without transforming it', (form, expression, enabledSurvivor, disabledSurvivor) => {
    const extension = form === 'jsx-conditional' ? 'tsx' : 'ts';
    const files = [source(`src/${form}.${extension}`, `${features}${expression}\n`)];

    expect(planRemoval(request('enabled'), files).callSites).toEqual([expect.objectContaining({
      form,
      survivingBranch: enabledSurvivor,
    })]);
    expect(planRemoval(request('disabled'), files).callSites).toEqual([expect.objectContaining({
      form,
      survivingBranch: disabledSurvivor,
    })]);
  });

  it.each([
    ['hook ordering', `${features}if (useFeatureFlag(FEATURES.X)) {\n  enabled();\n} else {\n  useState(0);\n}`, 'hook-ordering'],
    ['side effects', `${features}useFeatureFlag(FEATURES.X) && doSomething();`, 'side-effect-condition'],
    ['ambiguous binding', `${features}if (useFeatureFlag(OTHER.X)) { enabled(); }`, 'ambiguous-binding'],
    ['parse errors', `${features}const = ;`, 'parse-error'],
    ['unsupported shapes', `${features}const entry = registry[useFeatureFlag(FEATURES.X)];`, 'unsupported-shape'],
  ] as const)('blocks %s rather than planning an edit', (_caseName, content, reason) => {
    const plan = planRemoval(request(), [source(`src/${reason}.ts`, content)]);

    expect(plan.callSites).toHaveLength(0);
    expect(plan.blocked).toEqual([expect.objectContaining({ reason })]);
    expect(plan.summary).toMatchObject({ planned: 0, blocked: 1 });
  });

  it.each([
    ['gate as right operand', 'const show = isMobile && useFeatureFlag(FEATURES.X);'],
    ['compound if condition', 'if (useFeatureFlag(FEATURES.X) && ready) { a(); } else { b(); }'],
    ['compound value stored', 'const show = useFeatureFlag(FEATURES.X) && ready;'],
    ['compound ternary condition', 'const v = useFeatureFlag(FEATURES.X) || ready ? a : b;'],
    ['logical chain', 'useFeatureFlag(FEATURES.X) && ready && go;'],
    ['logical in JSX attribute', 'const v = <C on={useFeatureFlag(FEATURES.X) && ready} />;'],
  ] as const)('blocks a %s instead of planning a logical collapse', (_caseName, expression) => {
    const plan = planRemoval(request('disabled'), [source('src/compound.tsx', `${features}${expression}\n`)]);

    expect(plan.callSites).toEqual([]);
    expect(plan.blocked).toEqual([expect.objectContaining({ reason: 'negated-or-complex-condition', line: 2 })]);
  });

  it('plans an unused stored boolean but blocks a bare gate use and keeps the definition', () => {
    const plan = planRemoval(request('disabled'), [
      source('src/flags.ts', "export const FEATURES = { X: 'X' };\n"),
      source('src/use.ts', "import { FEATURES, useFeatureFlag } from './flags';\nconst on = useFeatureFlag(FEATURES.X);\nuseFeatureFlag(FEATURES.X)();\n"),
    ]);

    expect(plan.callSites).toEqual([expect.objectContaining({
      file: 'src/use.ts', line: 2, form: 'stored-const', survivingBranch: 'removed',
      storedConst: expect.objectContaining({ binding: 'on', declarationLine: 2, removeDeclaration: true, usages: [] }),
    })]);
    expect(plan.blocked).toEqual([
      expect.objectContaining({ file: 'src/use.ts', line: 3, reason: 'unsupported-shape' }),
    ]);
    expect(plan.definition).toBeNull();
  });

  it.each([
    ['stored', 'const value = useFeatureFlag(FEATURES.X);', 'unsupported-shape'],
    ['returned', 'function read() { return useFeatureFlag(FEATURES.X); }', 'unsupported-shape'],
    ['negated', 'if (!useFeatureFlag(FEATURES.X)) { off(); }', 'negated-or-complex-condition'],
    ['right operand', 'const value = ready && useFeatureFlag(FEATURES.X);', 'negated-or-complex-condition'],
    ['call argument', 'consume(useFeatureFlag(FEATURES.X));', 'unsupported-shape'],
    ['template interpolation', 'const value = `${useFeatureFlag(FEATURES.X)}`;', 'unsupported-shape'],
    ['array literal', 'const value = [useFeatureFlag(FEATURES.X)];', 'unsupported-shape'],
    ['object literal', 'const value = { enabled: useFeatureFlag(FEATURES.X) };', 'unsupported-shape'],
    ['hook argument', 'useMemo(() => value, [useFeatureFlag(FEATURES.X)]);', 'unsupported-shape'],
    ['switch discriminant', 'switch (useFeatureFlag(FEATURES.X)) { case true: on(); }', 'unsupported-shape'],
    ['while condition', 'while (useFeatureFlag(FEATURES.X)) { tick(); }', 'unsupported-shape'],
    ['for condition', 'for (; useFeatureFlag(FEATURES.X);) { tick(); }', 'unsupported-shape'],
    ['arrow body', 'const read = () => useFeatureFlag(FEATURES.X);', 'unsupported-shape'],
    ['nested condition', 'if (Boolean(useFeatureFlag(FEATURES.X))) { on(); }', 'negated-or-complex-condition'],
  ] as const)('handles a gate in a %s conservatively', (_caseName, usage, reason) => {
    const plan = planRemoval(request(), [
      source('src/flags.ts', "export const FEATURES = { X: 'X' };\n"),
      source('src/use.ts', `import { FEATURES } from './flags';\n${usage}\n`),
    ]);

    if (_caseName === 'stored') {
      expect(plan.callSites).toEqual([expect.objectContaining({
        file: 'src/use.ts', line: 2, form: 'stored-const', survivingBranch: 'removed',
      })]);
      expect(plan.blocked).toEqual([]);
      expect(plan.definition).toEqual(expect.objectContaining({ file: 'src/flags.ts', line: 1 }));
    } else {
      expect(plan.callSites).toEqual([]);
      expect(plan.blocked).toEqual([
        expect.objectContaining({ file: 'src/use.ts', line: 2, reason }),
      ]);
      expect(plan.definition).toBeNull();
    }
  });

  it('blocks FEATURES references outside a gate because deleting the definition would break them', () => {
    const plan = planRemoval(request(), [
      source('src/flags.ts', "export const FEATURES = { X: 'X' };\n"),
      source('src/use.ts', "import { FEATURES, useFeatureFlag } from './flags';\nif (useFeatureFlag(FEATURES.X)) { on(); }\nclient.decide(FEATURES.X);\n"),
    ]);

    expect(plan.callSites).toEqual([expect.objectContaining({ file: 'src/use.ts', line: 2 })]);
    expect(plan.blocked).toEqual([expect.objectContaining({ file: 'src/use.ts', line: 3, reason: 'unsupported-shape' })]);
    expect(plan.importsToPrune).toEqual([expect.objectContaining({ specifier: 'useFeatureFlag' })]);
    expect(plan.definition).toBeNull();
  });

  it('matches the definition and ambiguous gates by flag value when the FEATURES key differs', () => {
    const files = [
      source('src/flags.ts', "export const FEATURES = { RENAMED: 'renamed_v2' };\n"),
      source('src/use.ts', "import { FEATURES, useFeatureFlag } from './flags';\nconst G = FEATURES;\nif (useFeatureFlag(G.RENAMED)) { on(); }\n"),
    ];

    const byKey = planRemoval({ ...request(), flag: 'RENAMED' }, files);
    const byValue = planRemoval({ ...request(), flag: 'renamed_v2' }, files);

    expect(byKey.definition).toBeNull();
    expect(byValue.definition).toBeNull();
    expect(byValue.callSites).toEqual([]);
    expect(byValue.blocked).toEqual([expect.objectContaining({ file: 'src/use.ts', line: 3, reason: 'ambiguous-binding' })]);

    const definitionOnly = planRemoval({ ...request(), flag: 'renamed_v2' }, [files[0]]);
    expect(definitionOnly.definition).toEqual(expect.objectContaining({ file: 'src/flags.ts', line: 1 }));
  });

  it('blocks a lexically shadowed FEATURES binding instead of resolving the import by name', () => {
    const plan = planRemoval(request(), [
      source('src/flags.ts', "export const FEATURES = { X: 'X' } as const;"),
      source('src/use.ts', [
        "import { FEATURES } from './flags';",
        'function render(FEATURES: { X: string }) {',
        "  if (useFeatureFlag(FEATURES.X)) return 'on';",
        "  return 'off';",
        '}',
      ].join('\n')),
    ]);

    expect(plan.callSites).toEqual([]);
    expect(plan.blocked).toEqual([
      expect.objectContaining({ file: 'src/use.ts', line: 3, reason: 'ambiguous-binding' }),
    ]);
    expect(plan.definition).toBeNull();
  });

  it('does not treat an arbitrary object-literal binding as the FEATURES map', () => {
    const plan = planRemoval(request(), [source('src/use.ts', [
      "const OTHER = { X: 'X' } as const;",
      "if (useFeatureFlag(OTHER.X)) return 'on';",
    ].join('\n'))]);

    expect(plan.callSites).toEqual([]);
    expect(plan.blocked).toEqual([
      expect.objectContaining({ line: 2, reason: 'ambiguous-binding' }),
    ]);
  });

  it.each([
    ['shorthand property', 'export const ctx = { FEATURES };', 'FEATURES'],
    ['re-export', 'export { useFeatureFlag };', 'useFeatureFlag'],
  ] as const)('keeps an import still used by a %s', (_caseName, usage, retained) => {
    const plan = planRemoval(request(), [
      source('src/flags.ts', "export const FEATURES = { X: 'X' };\n"),
      source('src/use.ts', `import { FEATURES, useFeatureFlag } from './flags';\nif (useFeatureFlag(FEATURES.X)) { on(); }\n${usage}\n`),
    ]);

    expect(plan.callSites).toHaveLength(1);
    expect(plan.importsToPrune.map(({ specifier }) => specifier)).not.toContain(retained);
    expect(plan.importsToPrune).toHaveLength(1);
  });

  describe('bracket and indirect references', () => {
    const flagsFile = source('src/flags.ts', "export const FEATURES = { PRICE_X: 'X', OTHER: 'OTHER' };\n");
    const plan = (usage: string) => planRemoval(request(), [
      flagsFile,
      source('src/use.ts', `import { FEATURES, useFeatureFlag } from './flags';\n${usage}\n`),
    ]);

    it('blocks a string-literal bracket-access gate and keeps the definition', () => {
      const result = plan("if (useFeatureFlag(FEATURES['PRICE_X'])) { on(); }");

      expect(result.callSites).toEqual([]);
      expect(result.blocked).toEqual([expect.objectContaining({ file: 'src/use.ts', line: 2, reason: 'unsupported-shape' })]);
      expect(result.definition).toBeNull();
    });

    it('suppresses the definition for a non-gate bracket-access reference', () => {
      const result = plan("if (useFeatureFlag(FEATURES.PRICE_X)) { on(); }\nclient.decide(FEATURES['PRICE_X']);");

      expect(result.callSites).toEqual([expect.objectContaining({ file: 'src/use.ts', line: 2 })]);
      expect(result.blocked).toEqual([expect.objectContaining({ file: 'src/use.ts', line: 3, reason: 'unsupported-shape' })]);
      expect(result.definition).toBeNull();
    });

    it('suppresses the definition for computed bracket access, which may name the target flag', () => {
      const result = plan("if (useFeatureFlag(FEATURES.PRICE_X)) { on(); }\nFEATURES[dynamicKey];");

      expect(result.callSites).toEqual([expect.objectContaining({ line: 2 })]);
      expect(result.blocked).toEqual([expect.objectContaining({ file: 'src/use.ts', line: 3, reason: 'unsupported-shape' })]);
      expect(result.definition).toBeNull();
    });

    it.each([
      ['an alias of the map', 'const G = FEATURES;\nclient.decide(G.PRICE_X);', 3, 'ambiguous-binding'],
      ['destructuring', 'const { PRICE_X } = FEATURES;\nclient.decide(PRICE_X);', 2, 'unsupported-shape'],
      ['a property of another object', 'const ctx = { FEATURES };\nclient.decide(ctx.FEATURES.PRICE_X);', 3, 'ambiguous-binding'],
    ] as const)('blocks a reference through %s and keeps the definition', (_name, usage, line, reason) => {
      const result = plan(usage);

      expect(result.callSites).toEqual([]);
      expect(result.blocked).toEqual([expect.objectContaining({ file: 'src/use.ts', line, reason })]);
      expect(result.definition).toBeNull();
    });
  });

  describe('raw-string gates', () => {
    const flagsFile = source('src/flags.ts', "export const FEATURES = { PRICE_KEY: 'PRICE_X' };\n");
    const priceRequest = { ...request(), flag: 'PRICE_X' };

    it.each([
      ['useFeatureFlag', "useFeatureFlag('PRICE_X');"],
      ['isFeatureEnabled', "isFeatureEnabled('PRICE_X');"],
      ['receiver isFeatureEnabled', "client.isFeatureEnabled('PRICE_X');"],
      ['receiver decide', "client.decide('PRICE_X');"],
    ])('blocks a %s gate and keeps the definition', (_name, usage) => {
      const result = planRemoval(priceRequest, [flagsFile, source('src/use.ts', usage)]);

      expect(result.callSites).toEqual([]);
      expect(result.blocked).toEqual([
        expect.objectContaining({ file: 'src/use.ts', line: 1, reason: 'unsupported-shape' }),
      ]);
      expect(result.definition).toBeNull();
    });

    it('ignores a matching string literal outside a gate position', () => {
      const result = planRemoval(priceRequest, [
        flagsFile,
        source('src/use.ts', "const label = 'PRICE_X';\n"),
      ]);

      expect(result.callSites).toEqual([]);
      expect(result.blocked).toEqual([]);
      expect(result.definition).toEqual(expect.objectContaining({ file: 'src/flags.ts', line: 1 }));
    });
  });

  it('finds the definition and only proposes import prunes that become unused', () => {
    const plan = planRemoval(request(), [
      source('src/flags.ts', "export const FEATURES = { X: 'X', OTHER: 'OTHER' };\n"),
      source('src/unused.ts', "import { FEATURES, useFeatureFlag } from './flags';\nif (useFeatureFlag(FEATURES.X)) { on(); }\n"),
      source('src/still-used.ts', "import { FEATURES, useFeatureFlag } from './flags';\nif (useFeatureFlag(FEATURES.X)) { on(); }\nif (useFeatureFlag(FEATURES.OTHER)) { other(); }\n"),
    ]);

    expect(plan.definition).toEqual(expect.objectContaining({ file: 'src/flags.ts', line: 1, detail: 'Remove FEATURES.X ("X").' }));
    expect(plan.importsToPrune).toEqual([
      expect.objectContaining({ file: 'src/unused.ts', line: 1, specifier: 'FEATURES' }),
      expect.objectContaining({ file: 'src/unused.ts', line: 1, specifier: 'useFeatureFlag' }),
    ]);
    expect(plan.importsToPrune).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'src/still-used.ts' }),
    ]));
  });

  it('sorts planned sites by file and line', () => {
    const plan = planRemoval(request(), [
      source('z.ts', `${features}if (useFeatureFlag(FEATURES.X)) { on(); }`),
      source('a.ts', `${features}\nif (useFeatureFlag(FEATURES.X)) { on(); }\nif (useFeatureFlag(FEATURES.X)) { again(); }`),
    ]);

    expect(plan.callSites.map(({ file, line }) => ({ file, line }))).toEqual([
      { file: 'a.ts', line: 3 },
      { file: 'a.ts', line: 4 },
      { file: 'z.ts', line: 2 },
    ]);
  });

  it('reports Java gates as unsupported and never as editable TypeScript call sites', () => {
    const plan = planRemoval(request(), [
      source('src/FlagConsumer.java', 'if (FeatureFlag.X.isEnabled()) { enabled(); }\n'),
    ]);

    expect(plan.javaUnsupported).toEqual([expect.objectContaining({ file: 'src/FlagConsumer.java', line: 1 })]);
    expect(plan.callSites).toEqual([]);
    expect(plan.summary).toEqual({ total: 1, planned: 0, blocked: 0 });
  });

  it('returns an empty plan when the requested flag cannot be found', () => {
    const plan = planRemoval({ ...request(), flag: 'MISSING' }, [source('src/example.ts', `${features}const value = 1;`)]);

    expect(plan.callSites).toEqual([]);
    expect(plan.definition).toBeNull();
    expect(plan.importsToPrune).toEqual([]);
    expect(plan.blocked).toEqual([]);
    expect(plan.javaUnsupported).toEqual([]);
    expect(plan.summary).toEqual({ total: 0, planned: 0, blocked: 0 });
  });

  describe('hybrid textual FEATURES identity', () => {
    const flagARequest = (keep: 'enabled' | 'disabled' = 'enabled') => ({
      mechanism: 'optimizely' as const,
      flag: 'FLAG_A',
      keep,
    });
    const fixtureFiles = (fixture: string, files: readonly string[]) => files.map((file) => source(
      `src/${file.replace(/\.fixture$/, '')}`,
      fs.readFileSync(path.join(fixtureRoot, fixture, file), 'utf8'),
    ));

    it.each([
      ['a bare import specifier', 'hybrid-bare', ['flags.ts.fixture', 'consumer.ts.fixture']],
      ['a relative import specifier', 'hybrid-relative', ['constants.ts.fixture', 'consumer.ts.fixture']],
      ['an import through a re-export', 'hybrid-reexport', [
        'price-util.ts.fixture', 'access-provider.ts.fixture', 'consumer.ts.fixture',
      ]],
    ] as const)('resolves %s from the textual FEATURES map', (_name, fixture, files) => {
      const plan = planRemoval(flagARequest(), fixtureFiles(fixture, files));

      expect(plan.callSites).toEqual([expect.objectContaining({
        file: 'src/consumer.ts', line: 3, form: 'if-else', survivingBranch: 'consequent',
      })]);
      expect(plan.blocked).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ file: 'src/consumer.ts', reason: 'ambiguous-binding' }),
      ]));
      expect(plan.summary).toEqual(expect.objectContaining({ planned: 1, blocked: 0 }));
    });

    it.each([
      ['a function parameter', 'function check(FEATURES: unknown) { if (useFeatureFlag(FEATURES.FLAG_A)) { on(); } }'],
      ['a non-canonical local constant', 'const FEATURES = somethingElse;\nif (useFeatureFlag(FEATURES.FLAG_A)) { on(); }'],
      ['a destructured binding', 'const { FEATURES } = values;\nif (useFeatureFlag(FEATURES.FLAG_A)) { on(); }'],
      ['a catch binding', 'try { work(); } catch (FEATURES) { if (useFeatureFlag(FEATURES.FLAG_A)) { on(); } }'],
      ['an import alias', "import { X as FEATURES } from './other';\nif (useFeatureFlag(FEATURES.FLAG_A)) { on(); }"],
    ] as const)('blocks %s instead of resolving it as the canonical map', (_name, consumer) => {
      const plan = planRemoval(flagARequest(), [
        source('src/flags.ts', "export const FEATURES = { FLAG_A: 'FLAG_A' };\n"),
        source('src/consumer.ts', consumer),
      ]);

      expect(plan.callSites).toEqual([]);
      expect(plan.blocked).toEqual([expect.objectContaining({
        file: 'src/consumer.ts', reason: 'ambiguous-binding',
      })]);
      expect(plan.definition).toBeNull();
    });
  });

  describe('stored gate bindings', () => {
    const flagARequest = (keep: 'enabled' | 'disabled' = 'enabled') => ({
      mechanism: 'optimizely' as const,
      flag: 'FLAG_A',
      keep,
    });
    const stored = (usage: string, extension = 'ts') => source(`src/stored.${extension}`, [
      "const FEATURES = { FLAG_A: 'FLAG_A' };",
      'const on = useFeatureFlag(FEATURES.FLAG_A);',
      usage,
    ].join('\n'));

    it.each([
      ['if/else', 'if (on) { enabled(); } else { disabled(); }', 'if-else', 'consequent', 'alternate', 'ts'],
      ['ternary', 'const value = on ? enabled() : disabled();', 'ternary', 'consequent', 'alternate', 'ts'],
      ['JSX conditional', 'const view = <>{on ? <Enabled /> : <Disabled />}</>;', 'jsx-conditional', 'consequent', 'alternate', 'tsx'],
      ['JSX logical-and', 'const view = <>{on && <Enabled />}</>;', 'logical-and', 'element', 'removed', 'tsx'],
      ['logical-or', 'on || fallbackElement;', 'logical-or', 'removed', 'element', 'ts'],
    ] as const)('plans a stored gate used by %s', (_name, usage, form, enabledSurvivor, disabledSurvivor, extension) => {
      const enabled = planRemoval(flagARequest('enabled'), [stored(usage, extension)]);
      const disabled = planRemoval(flagARequest('disabled'), [stored(usage, extension)]);

      for (const [plan, survivor] of [[enabled, enabledSurvivor], [disabled, disabledSurvivor]] as const) {
        expect(plan.callSites).toEqual([expect.objectContaining({
          file: `src/stored.${extension}`,
          line: 2,
          form: 'stored-const',
          storedConst: expect.objectContaining({
            binding: 'on',
            declarationLine: 2,
            removeDeclaration: true,
            usages: [expect.objectContaining({ line: 3, form, survivingBranch: survivor })],
          }),
        })]);
        expect(plan.blocked).toEqual([]);
      }
    });

    it('flips the surviving side for a negated stored gate', () => {
      const plan = planRemoval(flagARequest('enabled'), [stored('if (!on) { disabled(); } else { enabled(); }')]);

      expect(plan.callSites[0]).toEqual(expect.objectContaining({
        form: 'stored-const',
        storedConst: expect.objectContaining({
          declarationLine: 2,
          usages: [expect.objectContaining({ line: 3, form: 'if-else', survivingBranch: 'alternate' })],
        }),
      }));
    });

    it.each([
      ['a reassigned binding', 'let on = useFeatureFlag(FEATURES.FLAG_A);\non = false;\nif (on) { enabled(); }', 'unsupported-shape'],
      ['a function argument', 'const on = useFeatureFlag(FEATURES.FLAG_A);\nconsume(on);', 'unsupported-shape'],
      ['a returned binding', 'const on = useFeatureFlag(FEATURES.FLAG_A);\nreturn on;', 'unsupported-shape'],
      ['an exported binding', 'export const on = useFeatureFlag(FEATURES.FLAG_A);\nif (on) { enabled(); }', 'unsupported-shape'],
      ['a property assignment', 'const on = useFeatureFlag(FEATURES.FLAG_A);\ntarget.on = on;', 'unsupported-shape'],
      ['an object property', 'const on = useFeatureFlag(FEATURES.FLAG_A);\nconst snapshot = { on };', 'unsupported-shape'],
      ['a closure capture', 'const on = useFeatureFlag(FEATURES.FLAG_A);\nconst later = () => on;', 'unsupported-shape'],
      ['an unsupported expression', 'const on = useFeatureFlag(FEATURES.FLAG_A);\nconst result = on + value;', 'unsupported-shape'],
      ['a hook-ordering use', 'const on = useFeatureFlag(FEATURES.FLAG_A);\nif (on) { enabled(); } else { useState(0); }', 'hook-ordering'],
      ['a hook as a discarded ternary branch', 'const on = useFeatureFlag(FEATURES.FLAG_A);\nconst value = on ? 1 : useOther();', 'hook-ordering'],
      ['an alias of the binding', 'const on = useFeatureFlag(FEATURES.FLAG_A);\nconst alias = on;\nif (alias) { enabled(); }', 'unsupported-shape'],
      ['mixed safe and unsafe uses', 'const on = useFeatureFlag(FEATURES.FLAG_A);\nif (on) { enabled(); }\nconsume(on);', 'unsupported-shape'],
    ] as const)('blocks and suppresses deletion for %s', (_name, code, reason) => {
      const plan = planRemoval(flagARequest(), [source('src/unsafe.ts', `const FEATURES = { FLAG_A: 'FLAG_A' };\n${code}`)]);

      expect(plan.callSites).toEqual([]);
      expect(plan.blocked).toEqual([expect.objectContaining({
        file: 'src/unsafe.ts', line: 2, reason,
      })]);
      expect(plan.definition).toBeNull();
    });
  });

  describe('receiver gates and indirect map uses', () => {
    const flagARequest = { mechanism: 'optimizely' as const, flag: 'FLAG_A', keep: 'enabled' as const };
    const flags = "const FEATURES = { FLAG_A: 'FLAG_A' };\n";

    it('plans a receiver .isFeatureEnabled(FEATURES.FLAG_A) boolean gate', () => {
      const plan = planRemoval(flagARequest, [source('src/receiver.ts', `${flags}if (client.isFeatureEnabled(FEATURES.FLAG_A)) { enabled(); } else { disabled(); }`)]);

      expect(plan.callSites).toEqual([expect.objectContaining({
        file: 'src/receiver.ts', line: 2, form: 'if-else', survivingBranch: 'consequent',
      })]);
      expect(plan.blocked).toEqual([]);
    });

    it.each([
      ['inline', 'if (client.decide(FEATURES.FLAG_A)) { enabled(); } else { disabled(); }'],
      ['stored', 'const decision = client.decide(FEATURES.FLAG_A);\nif (decision) { enabled(); } else { disabled(); }'],
    ] as const)('blocks a bare receiver .decide gate used %s', (_form, usage) => {
      const plan = planRemoval(flagARequest, [source('src/receiver.ts', `${flags}${usage}`)]);

      expect(plan.callSites).toEqual([]);
      expect(plan.blocked).toEqual([expect.objectContaining({
        file: 'src/receiver.ts', line: 2, reason: 'unsupported-shape',
      })]);
      expect(plan.definition).toBeNull();
    });

    it.each(['useFeatureFlag', 'isFeatureEnabled'] as const)('still plans the app boolean wrapper %s', (wrapper) => {
      const plan = planRemoval(flagARequest, [source('src/wrapper.ts', `${flags}if (${wrapper}(FEATURES.FLAG_A)) { enabled(); } else { disabled(); }`)]);

      expect(plan.callSites).toEqual([expect.objectContaining({
        file: 'src/wrapper.ts', line: 2, form: 'if-else', survivingBranch: 'consequent',
      })]);
      expect(plan.blocked).toEqual([]);
    });

    it.each(['decide', 'isFeatureEnabled'] as const)('blocks an unstructured receiver .%s(FEATURES.FLAG_A) gate', (method) => {
      const plan = planRemoval(flagARequest, [source('src/receiver.ts', `${flags}client.${method}(FEATURES.FLAG_A);`)]);

      expect(plan.callSites).toEqual([]);
      expect(plan.blocked).toEqual([expect.objectContaining({
        file: 'src/receiver.ts', line: 2, reason: 'unsupported-shape',
      })]);
      expect(plan.definition).toBeNull();
    });

    it.each([
      ['an alias', 'const G = FEATURES;\nG.FLAG_A;'],
      ['destructuring', 'const { FLAG_A } = FEATURES;\nFLAG_A;'],
      ['a shorthand property', 'const wrapper = { FEATURES };\nwrapper.FEATURES.FLAG_A;'],
      ['Object.values', 'Object.values(FEATURES);'],
      ['a call argument', 'register(FEATURES);'],
      ['an object spread', 'const all = { ...FEATURES };'],
      ['a for-in loop', 'for (const key in FEATURES) { track(key); }'],
      ['a default export', 'export default FEATURES;'],
      ['a property value', 'const wrapper = { map: FEATURES };'],
      ['an assignment', 'target.map = FEATURES;'],
    ] as const)('blocks %s and suppresses definition deletion', (_name, indirectUse) => {
      const plan = planRemoval(flagARequest, [source('src/indirect.ts', [
        flags.trimEnd(),
        'if (useFeatureFlag(FEATURES.FLAG_A)) { enabled(); }',
        indirectUse,
      ].join('\n'))]);

      expect(plan.callSites).toEqual([expect.objectContaining({ file: 'src/indirect.ts', line: 2 })]);
      expect(plan.blocked).toEqual([expect.objectContaining({ file: 'src/indirect.ts' })]);
      expect(plan.definition).toBeNull();
    });

    it('blocks computed map access and suppresses definition deletion', () => {
      const plan = planRemoval(flagARequest, [source('src/computed.ts', [
        flags.trimEnd(),
        'if (useFeatureFlag(FEATURES.FLAG_A)) { enabled(); }',
        'const key = getKey();',
        'read(FEATURES[key]);',
      ].join('\n'))]);

      expect(plan.callSites).toEqual([expect.objectContaining({ file: 'src/computed.ts', line: 2 })]);
      expect(plan.blocked).toEqual([expect.objectContaining({
        file: 'src/computed.ts', line: 4, reason: 'unsupported-shape',
      })]);
      expect(plan.definition).toBeNull();
    });

    it.each([
      ['a type query', 'type Key = keyof typeof FEATURES;'],
      ['another static key', 'const other = FEATURES.OTHER;'],
    ] as const)('keeps the definition proposal for %s', (_name, use) => {
      const plan = planRemoval(flagARequest, [source('src/direct.ts', [
        "const FEATURES = { FLAG_A: 'FLAG_A', OTHER: 'OTHER' };",
        'if (useFeatureFlag(FEATURES.FLAG_A)) { enabled(); }',
        use,
      ].join('\n'))]);

      expect(plan.blocked).toEqual([]);
      expect(plan.definition).toEqual(expect.objectContaining({ file: 'src/direct.ts', line: 1 }));
    });

    it('blocks an inline ternary whose discarded branch is a hook call', () => {
      const plan = planRemoval(flagARequest, [source('src/hook.ts', `${flags}const value = useFeatureFlag(FEATURES.FLAG_A) ? 1 : useOther();`)]);

      expect(plan.callSites).toEqual([]);
      expect(plan.blocked).toEqual([expect.objectContaining({ file: 'src/hook.ts', line: 2, reason: 'hook-ordering' })]);
      expect(plan.definition).toBeNull();
    });
  });

  it('keeps all plan lists deterministic and sorted by file and line', () => {
    const requestA = { mechanism: 'optimizely' as const, flag: 'FLAG_A', keep: 'enabled' as const };
    const a = source('a.ts', "const FEATURES = { FLAG_A: 'FLAG_A' };\nif (useFeatureFlag(FEATURES.FLAG_A)) { a(); }\nclient.decide(G.FLAG_A);");
    const z = source('z.ts', "const FEATURES = { FLAG_A: 'FLAG_A' };\nif (useFeatureFlag(FEATURES.FLAG_A)) { z(); }\nclient.decide(G.FLAG_A);");

    const first = planRemoval(requestA, [z, a]);
    const second = planRemoval(requestA, [z, a]);

    expect(second).toEqual(first);
    expect(first.callSites.map(({ file, line }) => ({ file, line }))).toEqual([
      { file: 'a.ts', line: 2 },
      { file: 'z.ts', line: 2 },
    ]);
    expect(first.blocked.map(({ file, line }) => ({ file, line }))).toEqual([
      { file: 'a.ts', line: 3 },
      { file: 'z.ts', line: 3 },
    ]);
  });
});
