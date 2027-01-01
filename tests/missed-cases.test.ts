import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describeWeakening } from '../src/analyzers/gate-config.js';
import { analyzeTestHonesty } from '../src/analyzers/test-honesty.js';
import { DEFAULT_CONFIG_TEMPLATE } from '../src/commands/init.js';
import { DEFAULT_CONFIG, resolveRepoConfig } from '../src/config.js';
import { analyze } from '../src/engine.js';
import { parseUnifiedDiff } from '../src/git/diff.js';
import type { Finding } from '../src/types.js';

type Files = Record<string, string | Buffer | null>;

const folders: string[] = [];

/** A repository with one commit for `base` and, on top of it, the files of `head` (`null` deletes one). */
function makeRepo(base: Files, head: Files, options: { commitHead?: boolean } = {}): { dir: string; git: (...args: string[]) => string } {
  const dir = mkdtempSync(join(tmpdir(), 'vouchci-cases-'));
  folders.push(dir);
  const git = (...args: string[]): string =>
    execFileSync(
      'git',
      ['-c', 'user.name=Test Dev', '-c', 'user.email=dev@example.com', '-c', 'core.autocrlf=false', ...args],
      { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  const write = (files: Files): void => {
    for (const [name, content] of Object.entries(files)) {
      const path = join(dir, name);
      if (content === null) {
        rmSync(path);
      } else {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
      }
    }
  };

  git('init', '-q', '-b', 'main');
  write({ 'README.md': '# Demo\n', ...base });
  git('add', '-A');
  git('commit', '-qm', 'base');
  write(head);
  if (options.commitHead !== false) {
    git('add', '-A');
    git('commit', '-qm', 'head');
  }
  return { dir, git };
}

/** Runs `action` and gives what it wrote to the error output. */
async function captureErrors(action: () => Promise<unknown>): Promise<string> {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.join(' '));
  };
  try {
    await action();
  } finally {
    console.error = original;
  }
  return lines.join('\n');
}

function rulesOf(findings: Finding[], file: string): string[] {
  return findings.filter((f) => f.file === file).map((f) => `${f.ruleId}:${f.severity}`);
}

const EMPTY_CATCH = 'export function f() {\n  try { g(); } catch {}\n}\ndeclare function g(): void;\n';

const savedBaseRef = process.env['GITHUB_BASE_REF'];

before(() => {
  delete process.env['GITHUB_BASE_REF'];
});

after(() => {
  if (savedBaseRef !== undefined) process.env['GITHUB_BASE_REF'] = savedBaseRef;
  for (const dir of folders) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('cases that VouchCI used to miss or to report wrongly', () => {
  /** Content of a new file, and the rules that must report it (none when the list is empty). */
  const cases: Record<string, [content: string, expected: string[]]> = {
    // Comments behind a template or a regular expression, and text that only looks like a comment
    'src/after-template.ts': [
      'export const a = (b: string) => `x ${b} y`;\n// @ts-ignore\nexport const c: number = a;\n',
      ['slop/type-escape:warning'],
    ],
    'src/after-regex.ts': [
      'export const q = /[`\'"]/;\n// eslint-disable-next-line no-console\nexport const c = 1;\n',
      ['slop/lint-suppression:warning'],
    ],
    'src/in-template.ts': ['export const a = (b: string) => `x ${b} // eslint-disable-next-line`;\n', []],
    'src/in-jsx-text.tsx': ['export const A = () => <p>// eslint-disable-next-line</p>;\n', []],
    'src/in-jsx-comment.tsx': [
      'export const A = () => <p>{/* eslint-disable-next-line */}</p>;\n',
      ['slop/lint-suppression:warning'],
    ],
    'src/only-mentioned.ts': ['// This file no longer needs @ts-ignore or eslint-disable.\nexport const a = 1;\n', []],

    // Characters that end a line for TypeScript, but not for git
    'src/carriage-return.ts': [`// a\rlet z = 1;\r// b\rexport const y = 2;\n${EMPTY_CATCH}`, ['slop/empty-catch:error']],
    'src/line-separator.ts': [`export const s = "a\u2028b";\n${EMPTY_CATCH}`, ['slop/empty-catch:error']],

    // Python and Go
    'py/star.py': ['def f():\n    try:\n        g()\n    except* ValueError:\n        pass\n', ['slop/empty-catch:error']],
    'go/scoped.go': [
      'package a\n\nfunc f() {\n\tif err := g(); err != nil {\n\t}\n}\n',
      ['slop/empty-catch:error'],
    ],
    'go/named.go': ['package a\n\nfunc f() {\n\tif closeErr != nil {}\n}\n', ['slop/empty-catch:error']],

    'py/explained.py': [
      `def f():
    try:
        g()
    except TypeError:
        # Some callables don't support weak references.
        pass
    try:
        g()
    except OSError:  # noqa: S110
        pass  # the file may be gone by now
    try:
        g()
    except OSError: pass  # a second close does no harm
`,
      ['slop/lint-suppression:warning'],
    ],
    'py/not-explained.py': [
      `def f():
    try:
        g()
    except OSError:
        # TODO: decide what to do here
        pass
    try:
        g()
    except OSError:
        # log.warning("could not read the file %s", path)
        pass
    try:
        g()
    except Exception:  # noqa: BLE001, S110  # pylint: disable=broad-except,bare-except  # pragma: no cover
        pass
`,
      ['slop/empty-catch:error', 'slop/empty-catch:error', 'slop/lint-suppression:warning', 'slop/empty-catch:error'],
    ],
    'py/directives.py': [
      '# flake8: noqa\n# mypy: ignore-errors\n# The first `# type: ignore` on a line counts\nx = f()  # pyright: ignore[reportCallIssue]\n# raise NotImplementedError\n',
      ['slop/lint-suppression:warning', 'slop/lint-suppression:warning', 'slop/lint-suppression:warning'],
    ],
    'go/explained.go': [
      'package a\n\n// A panic("not implemented") or an //nolint is not wanted here\nfunc f() {\n\tif err != nil { // the cache is only there for speed\n\t}\n\tif err != nil {\n\t\t// A second close gives an error\n\t\t// that nobody needs.\n\t}\n}\n',
      [],
    ],
    'go/not-explained.go': [
      'package a\n\nfunc f() {\n\tif err != nil {\n\t\t// TODO\n\t}\n\tif err != nil { // handle it\n\n\t}\n}\n',
      ['slop/empty-catch:error', 'slop/empty-catch:error'],
    ],
    'src/mentioned.rs': ['/// Panics as `todo!()` does.\nfn f() {\n    // unimplemented!()\n    todo!()\n}\n', ['slop/hollow-function:error']],

    // Methods that subclasses write, and code that is still missing
    'py/abstract.py': [
      `class Shape(ABC):
    def area(self):
        raise NotImplementedError

class Reader:
    @abstractmethod
    def read(
        self,
        size: int,
    ) -> bytes:
        """Gives the next bytes."""
        raise NotImplementedError()

    def close(self):
        """Subclasses close their file here."""
        raise NotImplementedError

    def seek(self, offset):
        raise NotImplementedError(
            f"{type(self).__name__} must override seek()"
        )

    def path(self, name):
        raise NotImplementedError("This storage doesn't support absolute paths.")

    def update(self):
        raise NotImplementedError('update() must be implemented.')

class AbstractServer:
    def serve(self):
        raise NotImplementedError

def fork():
    if sys.platform == "win32":
        raise NotImplementedError("Windows has no fork")
    if sys.platform == "wasi":
        raise NotImplementedError("fork is not implemented for WASI")
    return os.fork()
`,
      [],
    ],
    'py/missing.py': [
      `class Shape(Base):
    """An abstract text that is far away from the method."""

    def area(self):
        raise NotImplementedError

    def name(self):
        """Gives the name."""
        raise NotImplementedError("TODO")

def load(kind):
    if kind == "a":
        raise NotImplementedError
    elif kind == "b":
        raise NotImplementedError("Not implemented for now")
    raise NotImplementedError("later")
`,
      Array<string>(5).fill('slop/hollow-function:error'),
    ],
    'src/abstract.ts': [
      `export class Shape {
  area(): number {
    throw new Error('Not implemented: a subclass has to write area()');
  }
  name(): string {
    throw new NotImplementedError(\`\${this.constructor.name} must override name()\`);
  }
}
`,
      [],
    ],
    'src/missing.ts': [
      `export class Shape {
  area(): number {
    throw new Error('Method not implemented.');
  }
  name(): string {
    throw new Error('Not yet implemented');
  }
  size(): number {
    throw new NotImplementedError('size');
  }
}
`,
      Array<string>(3).fill('slop/hollow-function:error'),
    ],

    // Assertions that compare two values which are not the same
    'test/iterator.test.ts': ["it('x', () => {\n  expect(g.next().value).toBe(g.next().value);\n});\n", []],
    'test/stable.test.ts': ["it('x', () => {\n  expect([hash('a')]).toEqual([hash('a')]);\n});\n", []],
    'test/long.test.ts': [
      "it('x', () => {\n  expect(configuration.settings.database.connection.primaryHostname.value).toBe(\n    configuration.settings.database.connection.primaryHostname.fallback,\n  );\n});\n",
      [],
    ],
    'test/spaces.test.ts': ["it('x', () => {\n  expect(row['a b']).toBe(row['ab']);\n});\n", []],
    'test/variables.test.ts': ["it('x', () => {\n  expect([x, y]).not.toEqual([1, 2]);\n  expect('a' + x + 'b').toBeTruthy();\n});\n", []],
    'test/same.test.ts': [
      "it('x', () => {\n  expect(user.name).toBe(\n    user.name,\n  );\n});\n",
      ['test-honesty/tautological-assertion:error'],
    ],
    'test/constants.test.ts': [
      "it('x', () => {\n  expect('yes').toBeTruthy();\n  expect(1).not.toBe(2);\n});\n",
      ['test-honesty/tautological-assertion:error', 'test-honesty/tautological-assertion:error'],
    ],

    // Tests with the assertions of other libraries
    'test/supertest.test.ts': ["it('x', async () => {\n  await request(app).get('/').expect(200);\n});\n", []],
    'test/ava.test.ts': ["test('x', (t) => {\n  t.is(add(1, 2), 3);\n});\n", []],
    'test/node.test.ts': ["test('x', (ctx) => {\n  ctx.assert.equal(add(1, 2), 3);\n});\n", []],
    'test/chai.test.ts': ["it('x', () => {\n  add(1, 2).should.equal(3);\n});\n", []],
    'test/sinon.test.ts': ["it('x', () => {\n  sinon.assert.calledOnce(spy);\n});\n", []],
    'test/throws.test.ts': ["it('x', () => {\n  if (add(1, 2) !== 3) throw new Error('wrong sum');\n});\n", []],
    'test/none.test.ts': ["it('x', () => {\n  add(1, 2);\n});\n", ['test-honesty/empty-test:warning']],

    // Skipped tests
    'test/this-skip.test.ts': ["it('x', function () {\n  this.skip();\n  expect(f()).toBe(1);\n});\n", ['test-honesty/test-skipped:error']],
    'test/context-skip.test.ts': ["it('x', (ctx) => {\n  ctx.skip();\n  expect(f()).toBe(1);\n});\n", ['test-honesty/test-skipped:error']],
    'test/if-skip.test.ts': [
      "it('x', (t) => {\n  if (process.platform === 'win32') t.skip();\n  expect(f()).toBe(1);\n});\n",
      ['test-honesty/test-skipped:warning'],
    ],
    'test/other-skip.test.ts': ["it('x', () => {\n  reader.skip();\n  expect(f()).toBe(1);\n});\n", []],
    'test/skip-each.test.ts': ["it.skip.each([1, 2])('x', () => {\n  expect(f()).toBe(1);\n});\n", ['test-honesty/test-skipped:error']],
    'test/skip-table.test.ts': [
      "describe.skip.each`a\n${1}`('x', () => {\n  it('y', () => {\n    expect(f()).toBe(1);\n  });\n});\n",
      ['test-honesty/test-skipped:error'],
    ],
    'test/each.test.ts': ["it.each([1, 2])('x', () => {\n  expect(f()).toBe(1);\n});\n", []],
    'test/skip-if-true.test.ts': ["it.skipIf(true)('x', () => {\n  expect(f()).toBe(1);\n});\n", ['test-honesty/test-skipped:error']],
    'test/skip-if.test.ts': ["it.skipIf(isWindows)('x', () => {\n  expect(f()).toBe(1);\n});\n", ['test-honesty/test-skipped:warning']],
    'test/retries.test.ts': ["it.skip('x', () => {\n  expect(f()).toBe(1);\n}).timeout(500);\n", ['test-honesty/test-skipped:error']],
    'tests/test_marks.py': [
      'import pytest\n\n# @pytest.mark.skip\n@pytest.mark.skipif(sys.platform == "win32", reason="x")\ndef test_a():\n    assert f() == 1\n',
      ['test-honesty/test-skipped:warning'],
    ],
    'tests/test_calls.py': [
      'import pytest\n\ndef test_a():\n    pytest.skip("later")\n\ndef test_b():\n    if not has_network():\n        pytest.skip("no network")\n    assert f() == 1\n',
      ['test-honesty/test-skipped:error', 'test-honesty/test-skipped:warning'],
    ],
    'go/skip_test.go': [
      'package a\n\nfunc TestA(t *testing.T) {\n\tif testing.Short() {\n\t\tt.Skip()\n\t}\n}\n\nfunc TestB(t *testing.T) {\n\tt.Skip()\n}\n',
      ['test-honesty/test-skipped:warning', 'test-honesty/test-skipped:error'],
    ],
  };

  it('gives every case the right findings', async () => {
    const { dir } = makeRepo({}, Object.fromEntries(Object.entries(cases).map(([name, [content]]) => [name, content])));
    const report = await analyze({ cwd: dir, base: 'HEAD~1' });
    const actual = Object.fromEntries(Object.keys(cases).map((name) => [name, rulesOf(report.findings, name).sort()]));
    const expected = Object.fromEntries(Object.entries(cases).map(([name, [, rules]]) => [name, [...rules].sort()]));
    assert.deepEqual(actual, expected);
  });

  it('survives a file whose expressions are nested very deep', async () => {
    const sum = Array.from({ length: 20000 }, (_, i) => `a${i}`).join(' + ');
    const { dir } = makeRepo({}, { 'src/deep.ts': `export const sum = ${sum};\n// @ts-ignore\nexport const b = 1;\n` });
    const report = await analyze({ cwd: dir, base: 'HEAD~1' });
    assert.deepEqual(rulesOf(report.findings, 'src/deep.ts'), ['slop/type-escape:warning']);
  });

  it('finds the same in a subfolder as in the root, and the config above it', async () => {
    const { dir, git } = makeRepo(
      { 'app/src/a.ts': 'export const a = 1;\n', 'vouchci.config.json': '{"rules":{"slop/debugger":"off"}}' },
      { 'app/src/b.ts': EMPTY_CATCH, 'app/src/c.ts': 'debugger;\n' },
      { commitHead: false },
    );
    git('add', '-A');
    for (const options of [{ cwd: dir }, { cwd: join(dir, 'app', 'src') }, { cwd: join(dir, 'app'), staged: true }]) {
      const report = await analyze(options);
      assert.deepEqual(
        report.findings.map((f) => `${f.file} ${f.ruleId}`),
        ['app/src/b.ts slop/empty-catch'],
        JSON.stringify(options),
      );
    }
  });

  it('reads code that .gitattributes hides from the diff, and leaves real binary files alone', async () => {
    const { dir } = makeRepo(
      {},
      {
        '.gitattributes': '*.ts -diff\n*.png binary\n',
        'src/b.ts': EMPTY_CATCH,
        'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13, 10, 255]),
      },
    );
    const report = await analyze({ cwd: dir, base: 'HEAD~1' });
    assert.deepEqual(rulesOf(report.findings, 'src/b.ts'), ['slop/empty-catch:error']);
    assert.equal(report.linesAdded, 6);
  });

  it('reports a deleted test file, unless its tests moved or its subject is gone', () => {
    const deleted = (path: string, lines: string[]): string =>
      `diff --git a/${path} b/${path}\ndeleted file mode 100644\n--- a/${path}\n+++ /dev/null\n@@ -1,${lines.length} +0,0 @@\n${lines.map((l) => `-${l}\n`).join('')}`;
    const added = (path: string, lines: string[]): string =>
      `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}\n`).join('')}`;
    const run = (rawDiff: string): string[] =>
      analyzeTestHonesty({
        cwd: '.',
        files: parseUnifiedDiff(rawDiff),
        config: DEFAULT_CONFIG,
        readHeadFile: () => null,
        readBaseFile: () => null,
      }).map((f) => `${f.file} ${f.ruleId}:${f.severity}`);

    const test = deleted('test/a.test.ts', ["it('a', () => {", '  expect(f()).toBe(1);', '  expect(f()).toBe(2);', '});']);
    const reported = ['test/a.test.ts test-honesty/assertion-removed:warning'];
    assert.deepEqual(run(test), reported);
    assert.deepEqual(run(test + added('test/b.test.ts', ['expect(f(1)).toBe(1);'])), reported);
    assert.deepEqual(run(test + added('test/b.test.ts', ['expect(f(1)).toBe(1);', 'expect(f(2)).toBe(2);'])), []);
    assert.deepEqual(run(test + deleted('src/a.ts', ['export const a = 1;'])), []);
    assert.deepEqual(run(deleted('test/helper.ts', ['export const a = 1;'])), []);
  });

  it('does not count the assertions of a test that moved to another file as removed', () => {
    const changed = (path: string, lines: string[]): string => {
      const count = (sign: string): number => lines.filter((l) => l.startsWith(sign)).length;
      return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,${count('-')} +1,${count('+')} @@\n${lines.join('\n')}\n`;
    };
    const run = (...diffs: string[]): string[] =>
      analyzeTestHonesty({
        cwd: '.',
        files: parseUnifiedDiff(diffs.join('')),
        config: DEFAULT_CONFIG,
        readHeadFile: () => null,
        readBaseFile: () => null,
      })
        .filter((f) => f.ruleId === 'test-honesty/assertion-removed')
        .map((f) => `${f.file}: ${f.message}`);

    const moves: Array<[from: string, to: string, test: string[]]> = [
      ['tests/test_main.py', 'tests/test_hash.py', ['def test_hash():', '    assert hash(a) == 1', '    assert hash(b) == 2']],
      ['main_test.go', 'hash_test.go', ['func TestHash(t *testing.T) {', '  assert.Equal(t, hash(a), 1)', '  assert.Equal(t, hash(b), 2)', '}']],
      ['tests/main.rs', 'src/hash.rs', ['async fn hashes() {', '  assert_eq!(hash(a), 1);', '  assert_eq!(hash(b), 2);', '}']],
      ['test/main.test.ts', 'test/hash.test.ts', ["it('hashes', () => {", '  expect(hash(a)).toBe(1);', '  expect(hash(b)).toBe(2);', '});']],
    ];
    for (const [from, to, test] of moves) {
      const removed = changed(from, test.map((l) => `-${l}`));
      const message = (count: string): string => `${from}: ${count}`;
      const reported = message('2 test assertions removed without replacement in this file (2 removed, 0 added).');
      assert.deepEqual(run(removed), [reported]);
      // The indentation may change on the way
      assert.deepEqual(run(removed, changed(to, test.map((l) => `+    ${l}`))), []);
      assert.deepEqual(run(removed, changed(to, test.filter((_, i) => i !== 2).map((l) => `+${l}`))), [
        message('1 test assertion removed without replacement in this file (2 removed, 0 added, 1 moved to another test file).'),
      ]);
      // The same line in another test, in a test that was there before, or in code which is no test
      assert.deepEqual(run(removed, changed(to, test.map((l) => `+${l.replace(/hash(?=\()|(?<=test_)hash|Hash|hashes/, 'other')}`))), [reported]);
      assert.deepEqual(run(removed, changed(to, test.slice(1).map((l) => `+${l}`))), [reported]);
      assert.deepEqual(run(removed, changed(to, test.flatMap((l) => [`-  ${l}`, `+${l}`]))), [reported]);
      assert.deepEqual(run(removed, changed('docs/hash.md', test.map((l) => `+${l}`))), [reported]);
      // The moved assertions do not make up for a deleted test file as well
      const gone = changed('test/old.test.ts', ['-expect(a).toBe(1);']).replace('+++ b/test/old.test.ts', '+++ /dev/null').replace('\n---', '\ndeleted file mode 100644\n---');
      assert.deepEqual(run(removed, gone, changed(to, test.map((l) => `+${l}`))), [
        'test/old.test.ts: Test file deleted with 1 assertion, and no other test file gained as many.',
      ]);
    }
  });

  it('reports a config change that makes it check less, whatever the new config says', async () => {
    const { dir } = makeRepo(
      { 'vouchci.config.json': '{"failOn":"warning"}' },
      {
        'vouchci.config.json': JSON.stringify({
          ignore: ['**'],
          failOn: 'never',
          rules: { 'slop/empty-catch': 'off', 'security/gate-weakened': 'off' },
          budget: { maxTotalTokens: 90000 },
        }),
        'src/b.ts': EMPTY_CATCH,
      },
    );
    const report = await analyze({ cwd: dir, base: 'HEAD~1' });
    assert.equal(report.verdict, 'warn');
    assert.deepEqual(rulesOf(report.findings, 'vouchci.config.json'), ['security/gate-weakened:warning']);
    for (const part of ['ignores `**`', 'from `warning` to `never`', 'turns `slop/empty-catch` off', 'maxTotalTokens']) {
      assert.ok(report.findings[0]!.message.includes(part), part);
    }

    const stricter = { ...DEFAULT_CONFIG, failOn: 'warning' as const, rules: { 'slop/type-escape': 'error' as const } };
    assert.deepEqual(describeWeakening(DEFAULT_CONFIG, stricter), []);
    assert.equal(describeWeakening(stricter, DEFAULT_CONFIG).length, 2);
    // The pull request that brings VouchCI into a project must not start with a warning
    assert.deepEqual(describeWeakening(DEFAULT_CONFIG, resolveRepoConfig([DEFAULT_CONFIG_TEMPLATE])), []);
  });

  it('says so when new files are not in git yet or cannot be read', async () => {
    const { dir } = makeRepo({ 'src/a.ts': 'export const a = 1;\n' }, { 'src/new.ts': EMPTY_CATCH, 'notes.txt': 'x\n' }, { commitHead: false });
    const untracked = await captureErrors(() => analyze({ cwd: dir }));
    assert.match(untracked, /does not follow src\/new\.ts yet/);
    assert.doesNotMatch(untracked, /notes\.txt/);

    const rawDiff = 'diff --git a/src/x.ts b/src/x.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/x.ts\n@@ -0,0 +1 @@\n+debugger;\n';
    assert.match(await captureErrors(() => analyze({ cwd: dir, rawDiff })), /could not read src\/x\.ts/);
  });

  it('keeps reading a hunk after an empty context line whose space was cut off', () => {
    const [file] = parseUnifiedDiff(
      'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,5 @@\n const a = 1;\n\n+const b = 2;\n const c = 3;\n+debugger;\n',
    );
    assert.deepEqual(
      file!.hunks[0]!.addedLines.map((l) => [l.lineNumber, l.content]),
      [
        [3, 'const b = 2;'],
        [5, 'debugger;'],
      ],
    );
  });

  it('gives a file in another encoding back byte for byte after mutation testing', async () => {
    const latin1 = Buffer.from("export const ok = (a) => a === 1; // caf\xe9\n", 'latin1');
    const { dir } = makeRepo({}, { 'src/latin.js': latin1, 'src/plain.js': 'export const ok = (a) => a === 1;\n' });
    const report = await analyze({ cwd: join(dir, 'src'), base: 'HEAD~1', mutate: true, testCommand: 'node --version' });
    assert.deepEqual(report.mutation.mutants.map((m) => m.file), ['src/plain.js']);
    assert.ok(readFileSync(join(dir, 'src/latin.js')).equals(latin1));
    assert.equal(readFileSync(join(dir, 'src/plain.js'), 'utf8'), 'export const ok = (a) => a === 1;\n');
  });
});
