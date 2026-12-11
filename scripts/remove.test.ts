import fs from 'fs';
import os from 'os';
import path from 'path';
import { main } from './remove';

const fixture = path.join(__dirname, '../references/fixtures/removal/basic');

function snapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else result[path.relative(root, absolute)] = fs.readFileSync(absolute, 'base64');
    }
  };
  visit(root);
  return result;
}

function runCli(args: string[]): { code: number | undefined; stdout: string; stderr: string } {
  const originalArgv = process.argv;
  const originalCode = process.exitCode;
  const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    process.argv = ['node', 'remove.ts', ...args];
    process.exitCode = undefined;
    main();
    return {
      code: process.exitCode,
      stdout: stdout.mock.calls.map(([chunk]) => String(chunk)).join(''),
      stderr: stderr.mock.calls.map(([chunk]) => String(chunk)).join(''),
    };
  } finally {
    process.argv = originalArgv;
    process.exitCode = originalCode;
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

describe('remove CLI (dry-run)', () => {
  let repo: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-remove-'));
    fs.mkdirSync(path.join(repo, 'src'));
    fs.copyFileSync(path.join(fixture, 'consumer.ts.fixture'), path.join(repo, 'src/consumer.ts'));
    fs.copyFileSync(path.join(fixture, 'flags.ts.fixture'), path.join(repo, 'src/flags.ts'));
    fs.writeFileSync(path.join(repo, 'feature-flags.config.json'), '{ "activeAdapters": ["optimizely"] }\n');
  });

  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  it('prints the deterministic plan and leaves the repository byte-identical', () => {
    const before = snapshot(repo);
    const expected = JSON.parse(fs.readFileSync(path.join(fixture, 'expected-plan.json'), 'utf8'));

    const result = runCli([repo, '--mechanism', 'optimizely', '--flag', 'X', '--keep', 'enabled']);

    expect(result.code).toBeUndefined();
    expect(JSON.parse(result.stdout.split('\n\n')[0])).toEqual(expected);
    expect(snapshot(repo)).toEqual(before);
  });

  it.each([
    [['--allow-partial', '--flag', 'X', '--keep', 'enabled'], /--allow-partial requires --apply/],
    [['--mechanism', 'config-env', '--flag', 'X', '--keep', 'enabled'], /Unsupported removal mechanism: config-env/],
    [['--flag', 'X'], /invalid --keep/],
    [['--keep', 'enabled'], /Missing required --flag/],
  ])('refuses %j with a usage error and writes nothing', (args, message) => {
    const before = snapshot(repo);

    const result = runCli([repo, ...args]);

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(message);
    expect(result.stdout).toBe('');
    expect(snapshot(repo)).toEqual(before);
  });

  it('applies a clean plan and is idempotent', () => {
    const first = runCli([repo, '--mechanism', 'optimizely', '--flag', 'X', '--keep', 'enabled', '--apply']);

    expect(first.code).toBe(0);
    expect(JSON.parse(first.stdout.split('\n\n')[0]).apply).toMatchObject({ status: 'success', exitCode: 0 });
    expect(fs.readFileSync(path.join(repo, 'src/consumer.ts'), 'utf8')).toContain('enabled();');
    expect(fs.readFileSync(path.join(repo, 'src/consumer.ts'), 'utf8')).not.toMatch(/useFeatureFlag|FEATURES\.X|disabled/);
    expect(fs.readFileSync(path.join(repo, 'src/flags.ts'), 'utf8')).not.toContain("X: 'X'");

    const afterFirst = snapshot(repo);
    const second = runCli([repo, '--mechanism', 'optimizely', '--flag', 'X', '--keep', 'enabled', '--apply']);
    expect(second.code).toBe(0);
    expect(JSON.parse(second.stdout.split('\n\n')[0]).apply.touchedFiles).toEqual([]);
    expect(snapshot(repo)).toEqual(afterFirst);
  });
});
