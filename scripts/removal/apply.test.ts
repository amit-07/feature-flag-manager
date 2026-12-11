import fs from 'fs';
import os from 'os';
import path from 'path';
import { applyRemoval } from './apply';
import { planRemoval } from './planner';
import { SourceFile } from '../adapters/types';

const fixtures = path.join(__dirname, '../../references/fixtures/removal');

function copyTree(source: string, destination: string): void {
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name.replace(/\.fixture$/, ''));
    if (entry.isDirectory()) copyTree(from, to);
    else fs.copyFileSync(from, to);
  }
}

function snapshot(root: string): Record<string, string> {
  const contents: Record<string, string> = {};
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else contents[path.relative(root, absolute).replace(/\.fixture$/, '')] = fs.readFileSync(absolute, 'base64');
    }
  };
  visit(root);
  return contents;
}

function sourceFiles(root: string): SourceFile[] {
  const result: SourceFile[] = [];
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (/\.[jt]sx?$/.test(entry.name)) {
        result.push({ file: path.relative(root, absolute), content: fs.readFileSync(absolute, 'utf8') });
      }
    }
  };
  visit(root);
  return result.sort((left, right) => left.file.localeCompare(right.file));
}

function request(keep: 'enabled' | 'disabled') {
  return { mechanism: 'optimizely' as const, flag: 'X', keep };
}

function fixtureRoot(name: string): string {
  return path.join(fixtures, name);
}

function withInput(name: string, run: (repo: string) => void): void {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `ff-apply-${name}-`));
  copyTree(path.join(fixtureRoot(name), 'input'), repo);
  try {
    run(repo);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

function expected(name: string, keep: 'enabled' | 'disabled'): Record<string, string> {
  return snapshot(path.join(fixtureRoot(name), `expected-${keep}`));
}

function assertAppliedFixture(
  name: string,
  keep: 'enabled' | 'disabled',
  expectedResult: Record<string, unknown> = {},
): void {
  withInput(name, (repo) => {
    const before = snapshot(repo);
    const plan = planRemoval(request(keep), sourceFiles(repo));

    // Planning is always dry-run, even when the caller will apply afterwards.
    expect(snapshot(repo)).toEqual(before);
    expect(plan.blocked).toEqual([]);

    const result = applyRemoval({ repoRoot: repo, files: sourceFiles(repo), plan });
    expect(result).toMatchObject({ status: 'success', exitCode: 0, ...expectedResult });
    expect(snapshot(repo)).toEqual(expected(name, keep));

    const afterFirst = snapshot(repo);
    const secondPlan = planRemoval(request(keep), sourceFiles(repo));
    expect(secondPlan.callSites).toEqual([]);
    expect(secondPlan.definition).toBeNull();
    expect(secondPlan.importsToPrune).toEqual([]);

    const secondResult = applyRemoval({ repoRoot: repo, files: sourceFiles(repo), plan: secondPlan });
    expect(secondResult).toMatchObject({ status: 'success', exitCode: 0, touchedFiles: [] });
    expect(snapshot(repo)).toEqual(afterFirst);
  });
}

describe('applyRemoval fixture suite', () => {
  describe.each(['enabled', 'disabled'] as const)('keep %s', (keep) => {
    it('collapses every supported inline form and removes the retired flag', () => {
      assertAppliedFixture('apply-inline', keep);
    });

    it('collapses every stored-const use, including negation, before retiring its declaration', () => {
      assertAppliedFixture('apply-stored', keep);
    });

    it('deletes matching definitions from every map while leaving last-entry maps valid', () => {
      assertAppliedFixture('apply-definitions', keep, { removedDefinitions: 3, prunedImports: 2 });
    });

    it('prunes retired bindings without pruning bindings still used by another flag', () => {
      assertAppliedFixture('apply-imports', keep, { prunedImports: 0 });
    });

    it('keeps unchanged formatting and comments byte-identical outside the changed nodes', () => {
      assertAppliedFixture('apply-minimal', keep);
      withInput('apply-minimal', (repo) => {
        const plan = planRemoval(request(keep), sourceFiles(repo));
        const result = applyRemoval({ repoRoot: repo, files: sourceFiles(repo), plan });

        expect(result).toMatchObject({ status: 'success', exitCode: 0 });
        expect(snapshot(repo)).toEqual(expected('apply-minimal', keep));
        const consumer = fs.readFileSync(path.join(repo, 'consumer.ts'), 'utf8');
        expect(consumer).toContain("const before = 'before';  // preserve two spaces");
        expect(consumer).toContain("const after = 'after';  // also preserve two spaces");
      });
    });

    it('collapses terminating inline if-only gates and removes now-unreachable statements', () => {
      assertAppliedFixture('apply-terminating-inline', keep);
    });

    it('collapses terminating stored-const if-only gates before deleting their declaration', () => {
      assertAppliedFixture('apply-terminating-stored', keep);
    });

    it('normalizes indentation after inlining a nested terminating consequent', () => {
      assertAppliedFixture('apply-terminating-indentation', keep);
    });

    it('treats a throw-ending consequent as terminating', () => {
      assertAppliedFixture('apply-terminating-throw', keep);
    });

    it('treats continue and break consequents as loop-local termination', () => {
      assertAppliedFixture('apply-terminating-loop', keep);
    });

    it('keeps following statements for a non-terminating if-only consequent', () => {
      assertAppliedFixture('apply-terminating-nonterminating', keep);
    });

    it('treats a trailing switch break outside any loop as terminating within its case only', () => {
      assertAppliedFixture('apply-terminating-switch', keep);
    });

    it('re-indents moved statements without altering multi-line template literal contents', () => {
      assertAppliedFixture('apply-terminating-template', keep);
    });
  });

  it('removes retirement-caused safe locals and named imports byte-for-byte', () => {
    assertAppliedFixture('apply-cleanup-safe', 'enabled');
  });

  it('keeps an orphaned hook initializer', () => {
    assertAppliedFixture('apply-cleanup-hook', 'enabled');
    withInput('apply-cleanup-hook', (repo) => {
      const plan = planRemoval(request('enabled'), sourceFiles(repo));
      expect(applyRemoval({ repoRoot: repo, files: sourceFiles(repo), plan }).status).toBe('success');
      expect(fs.readFileSync(path.join(repo, 'consumer.ts'), 'utf8')).toContain('const cb = useCallback');
    });
  });

  it('keeps an orphaned side-effecting initializer', () => {
    assertAppliedFixture('apply-cleanup-side-effect', 'enabled');
  });

  it('keeps an orphaned exported declaration', () => {
    assertAppliedFixture('apply-cleanup-exported', 'enabled');
  });

  it('removes cascading safe local orphans to a fixpoint', () => {
    assertAppliedFixture('apply-cleanup-cascade', 'enabled');
  });

  it('removes only the orphaned declarator from a multi-declarator statement', () => {
    assertAppliedFixture('apply-cleanup-multi', 'enabled');
  });

  it('keeps side-effect-only imports', () => {
    assertAppliedFixture('apply-cleanup-side-effect-import', 'enabled');
  });

  it('removes only unreferenced non-exported function declarations', () => {
    assertAppliedFixture('apply-cleanup-function', 'enabled');
  });

  it('keeps nested side effects, member hooks, decorators, var, overloads, export-later, type-position and JSX-factory bindings', () => {
    // Only the side-effect-free `propertyRead` local and the flag imports go.
    assertAppliedFixture('apply-cleanup-protected-keeps', 'enabled');
  });

  it('prunes imports that other files still use through their own imports', () => {
    assertAppliedFixture('apply-cleanup-cross-file', 'enabled');
  });

  it('keeps pre-existing orphans even when a transform rewrites their bodies', () => {
    assertAppliedFixture('apply-cleanup-preexisting', 'enabled');
  });

  it.each([
    ['apply-terminating-ambiguous', 1],
    ['apply-terminating-ambiguous-jump', 1],
    ['apply-terminating-try-finally', 1],
    ['apply-terminating-live-declaration', 1],
    ['apply-terminating-module-declarations', 6],
  ])('blocks %s without mutation when retaining the consequent', (name, blockedSites) => {
    withInput(name, (repo) => {
      const before = snapshot(repo);
      const plan = planRemoval(request('enabled'), sourceFiles(repo));

      expect(plan.blocked).toHaveLength(blockedSites);
      expect(plan.blocked).toEqual(expect.arrayContaining(
        Array.from({ length: blockedSites }, () => expect.objectContaining({ reason: 'unsupported-shape' })),
      ));
      if (name === 'apply-terminating-module-declarations') {
        expect(plan.blocked.map(site => site.file)).toEqual([
          'declared.ts',
          'default.ts',
          'import-equals.ts',
          'namespace.ts',
          're-export.ts',
          'stored.ts',
        ]);
      }
      expect(snapshot(repo)).toEqual(before);

      const result = applyRemoval({ repoRoot: repo, files: sourceFiles(repo), plan });
      expect(result).toMatchObject({ status: 'blocked', exitCode: 1, touchedFiles: [] });
      expect(snapshot(repo)).toEqual(before);
    });
  });

  it('rolls back the whole repository when the typecheck gate finds a newly introduced error', () => {
    withInput('apply-gate', (repo) => {
      const before = snapshot(repo);
      const plan = planRemoval(request('disabled'), sourceFiles(repo));
      expect(snapshot(repo)).toEqual(before);

      const result = applyRemoval({ repoRoot: repo, files: sourceFiles(repo), plan });
      expect(result).toMatchObject({ status: 'gate-failed', exitCode: 1 });
      expect(result.newDiagnostics.length).toBeGreaterThan(0);
      expect(snapshot(repo)).toEqual(before);
    });
  });

  it('rolls back cleanup with every transform when the post-cleanup typecheck gate fails', () => {
    withInput('apply-cleanup-gate', (repo) => {
      const before = snapshot(repo);
      const plan = planRemoval(request('disabled'), sourceFiles(repo));
      expect(snapshot(repo)).toEqual(before);

      const result = applyRemoval({ repoRoot: repo, files: sourceFiles(repo), plan });
      expect(result).toMatchObject({ status: 'gate-failed', exitCode: 1 });
      expect(result.newDiagnostics.length).toBeGreaterThan(0);
      expect(snapshot(repo)).toEqual(before);
    });
  });

  it('restores every written file byte-identically when a write fails mid-flush', () => {
    withInput('apply-definitions', (repo) => {
      const before = snapshot(repo);
      const plan = planRemoval(request('enabled'), sourceFiles(repo));
      const realWrite = fs.writeFileSync;
      let writes = 0;
      const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation(((...args: Parameters<typeof fs.writeFileSync>) => {
        writes += 1;
        // Let the first file land on disk, then fail the second one.
        if (writes === 2) throw new Error('disk full');
        return realWrite(...args);
      }) as typeof fs.writeFileSync);
      try {
        const result = applyRemoval({ repoRoot: repo, files: sourceFiles(repo), plan });
        expect(result).toMatchObject({ status: 'error', exitCode: 1 });
        expect(result.message).toContain('every written file was restored');
      } finally {
        spy.mockRestore();
      }
      expect(writes).toBeGreaterThan(2);
      expect(snapshot(repo)).toEqual(before);
    });
  });

  it('refuses without writing when a planned file changed on disk after planning', () => {
    withInput('apply-inline', (repo) => {
      const files = sourceFiles(repo);
      const plan = planRemoval(request('enabled'), files);
      fs.appendFileSync(path.join(repo, 'consumer.tsx'), '// edited after planning\n');
      const before = snapshot(repo);

      const result = applyRemoval({ repoRoot: repo, files, plan });
      expect(result).toMatchObject({ status: 'error', exitCode: 1, touchedFiles: [] });
      expect(result.message).toContain('changed on disk since it was planned');
      expect(snapshot(repo)).toEqual(before);
    });
  });

  it.each(['enabled', 'disabled'] as const)(
    'blocks all writes by default but applies only safe sites with --allow-partial (%s)',
    (keep) => {
      withInput('apply-blocked', (repo) => {
        const before = snapshot(repo);
        const plan = planRemoval(request(keep), sourceFiles(repo));
        expect(plan.blocked).toHaveLength(1);
        expect(snapshot(repo)).toEqual(before);

        const blocked = applyRemoval({ repoRoot: repo, files: sourceFiles(repo), plan });
        expect(blocked).toMatchObject({ status: 'blocked', exitCode: 1, touchedFiles: [] });
        expect(snapshot(repo)).toEqual(before);

        const partial = applyRemoval({ repoRoot: repo, files: sourceFiles(repo), plan, allowPartial: true });
        expect(partial).toMatchObject({ status: 'partial', exitCode: 1, removedDefinitions: 0 });
        expect(snapshot(repo)).toEqual(expected('apply-blocked', keep));
      });
    },
  );
});

const inlineFlags = [
  'export const FEATURES = {',
  "  X: 'X',",
  "  Y: 'Y',",
  '};',
  'export declare function useFeatureFlag(key: string): boolean;',
  '',
].join('\n');

function withFiles(files: Record<string, string>, run: (repo: string) => void): void {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-apply-inline-'));
  try {
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(repo, file), content);
    run(repo);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

function applyInline(consumer: string, keep: 'enabled' | 'disabled', allowPartial = false) {
  let output = '';
  let status = '';
  withFiles({ 'flags.ts': inlineFlags, 'consumer.ts': consumer }, (repo) => {
    const plan = planRemoval(request(keep), sourceFiles(repo));
    status = applyRemoval({ repoRoot: repo, files: sourceFiles(repo), plan, allowPartial }).status;
    output = fs.readFileSync(path.join(repo, 'consumer.ts'), 'utf8');
  });
  return { output, status };
}

describe('applyRemoval transform safety', () => {
  it('collapses only the planned gate, never an unrelated conditional on the same line', () => {
    const consumer = [
      "import { FEATURES, useFeatureFlag } from './flags';",
      'declare const isAdmin: boolean;',
      "export const pair = [isAdmin ? 'admin' : 'user', useFeatureFlag(FEATURES.X) ? 1 : 2];",
      // A whole-map use blocks definition deletion, so only the type gate would notice a mis-target.
      'export const map = FEATURES;',
      '',
    ].join('\n');
    const { output, status } = applyInline(consumer, 'enabled', true);
    expect(status).toBe('partial');
    expect(output).toContain("export const pair = [isAdmin ? 'admin' : 'user', 1];");
  });

  it('does not mistake a blocked same-flag condition for the planned site on the same line', () => {
    const consumer = [
      "import { FEATURES, useFeatureFlag } from './flags';",
      'declare const ready: boolean; declare function a(): void; declare function b(): void;',
      'if (useFeatureFlag(FEATURES.X) && ready) a(); if (useFeatureFlag(FEATURES.X)) b();',
      '',
    ].join('\n');
    const { output, status } = applyInline(consumer, 'enabled', true);
    expect(status).toBe('partial');
    expect(output).toContain('if (useFeatureFlag(FEATURES.X) && ready) a(); b();');
  });

  it('applies nested gates on the same line inside-out', () => {
    const consumer = "import { FEATURES, useFeatureFlag } from './flags';\ndeclare function a(): void;\nif (useFeatureFlag(FEATURES.X)) { if (useFeatureFlag(FEATURES.X)) a(); }\n";
    const { output, status } = applyInline(consumer, 'disabled');
    expect(status).toBe('success');
    expect(output).toBe('declare function a(): void;\n');
  });

  it.each([
    ['enabled', 'export const g = () => ({ a: 1 });'],
    ['disabled', 'export const g = () => ({ a: 2 });'],
  ] as const)('keeps an object-literal arrow body an expression (%s)', (keep, line) => {
    const consumer = "import { FEATURES, useFeatureFlag } from './flags';\nexport const g = () => useFeatureFlag(FEATURES.X) ? { a: 1 } : { a: 2 };\n";
    const { output, status } = applyInline(consumer, keep);
    expect(status).toBe('success');
    expect(output).toBe(`${line}\n`);
  });

  it.each([
    ['object', '{ a: 1 }', '({ a: 1 });'],
    ['function', 'function enabled() {}', '(function enabled() {});'],
    ['class', 'class Enabled {}', '(class Enabled {});'],
  ] as const)('parenthesizes a surviving %s expression at statement start', (_name, branch, expectedLine) => {
    const consumer = `import { FEATURES, useFeatureFlag } from './flags';\nuseFeatureFlag(FEATURES.X) ? ${branch} : null;\n`;
    const { output, status } = applyInline(consumer, 'enabled');
    expect(status).toBe('success');
    expect(output).toBe(`${expectedLine}\n`);
  });

  it.each(['enabled', 'disabled'] as const)('applies stored-const and inline gates interleaved in one file (%s)', (keep) => {
    const consumer = [
      "import { FEATURES, useFeatureFlag } from './flags';",
      'declare function a(): void; declare function b(): void;',
      'export function C() {',
      '  const x = useFeatureFlag(FEATURES.X);',
      '  const y = useFeatureFlag(FEATURES.X) ? 1 : 2;',
      '  if (x) {',
      '    a();',
      '  } else {',
      '    b();',
      '  }',
      '  return y;',
      '}',
      '',
    ].join('\n');
    const { output, status } = applyInline(consumer, keep);
    expect(status).toBe('success');
    expect(output).toBe([
      'declare function a(): void; declare function b(): void;',
      'export function C() {',
      `  const y = ${keep === 'enabled' ? 1 : 2};`,
      `  ${keep === 'enabled' ? 'a' : 'b'}();`,
      '  return y;',
      '}',
      '',
    ].join('\n'));
  });

  it('keeps braces when the collapsed if is the sole body of an else or a loop', () => {
    const consumer = [
      "import { FEATURES, useFeatureFlag } from './flags';",
      'declare const c: boolean; declare function a(): void; declare function b(): void;',
      'export function f() {',
      '  if (c) {',
      '    b();',
      '  } else if (useFeatureFlag(FEATURES.X)) {',
      '    a();',
      '    b();',
      '  }',
      '  for (let i = 0; i < 3; i++) if (useFeatureFlag(FEATURES.X)) {',
      '    a();',
      '    b();',
      '  }',
      '}',
      '',
    ].join('\n');
    const enabled = applyInline(consumer, 'enabled');
    expect(enabled.status).toBe('success');
    expect(enabled.output).toContain('} else {\n    a();\n    b();\n  }');
    expect(enabled.output).toContain('for (let i = 0; i < 3; i++) {\n    a();\n    b();\n  }');

    const disabled = applyInline(consumer, 'disabled');
    expect(disabled.status).toBe('success');
    expect(disabled.output).toContain('  if (c) {\n    b();\n  }\n');
    expect(disabled.output).toContain('for (let i = 0; i < 3; i++) {}');
  });

  it('flattens multi-statement blocks at the if statement indentation and newline style', () => {
    const consumer = "import { FEATURES, useFeatureFlag } from './flags';\r\ndeclare function a(): void; declare function b(): void;\r\nexport function f() {\r\n  if (useFeatureFlag(FEATURES.X)) {\r\n    a();\r\n    b();\r\n  }\r\n}\r\n";
    const { output, status } = applyInline(consumer, 'enabled');
    expect(status).toBe('success');
    expect(output).toBe('declare function a(): void; declare function b(): void;\r\nexport function f() {\r\n  a();\r\n  b();\r\n}\r\n');
  });

  it('preserves a UTF-8 byte-order mark on rewritten files', () => {
    withFiles({
      'flags.ts': inlineFlags,
      'consumer.ts': "\uFEFFimport { FEATURES, useFeatureFlag } from './flags';\ndeclare function go(): void;\nif (useFeatureFlag(FEATURES.X)) go();\n",
    }, (repo) => {
      const plan = planRemoval(request('enabled'), sourceFiles(repo));
      expect(applyRemoval({ repoRoot: repo, files: sourceFiles(repo), plan }).status).toBe('success');
      expect(fs.readFileSync(path.join(repo, 'consumer.ts'), 'utf8')).toBe('\uFEFFdeclare function go(): void;\ngo();\n');
    });
  });
});
