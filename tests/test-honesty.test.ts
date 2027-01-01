import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTestHonesty } from '../src/analyzers/test-honesty.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import type { DiffFile, RuleContext } from '../src/types.js';

function makeTestContext(
  filePath: string,
  content: string,
  options?: { status?: 'added' | 'modified'; removedLines?: string[] },
): RuleContext {
  const lines = content.split('\n');
  const lineNums = lines.map((_, idx) => idx + 1);
  const diffFile: DiffFile = {
    path: filePath,
    status: options?.status ?? 'added',
    isBinary: false,
    hunks: [
      {
        oldStart: 1,
        oldLines: options?.removedLines?.length ?? 0,
        newStart: 1,
        newLines: lines.length,
        addedLines: lineNums.map((n) => ({ lineNumber: n, content: lines[n - 1] ?? '' })),
        removedLines: (options?.removedLines ?? []).map((c, idx) => ({ lineNumber: idx + 1, content: c })),
      },
    ],
    addedLineNumbers: new Set(lineNums),
    removedLineNumbers: new Set((options?.removedLines ?? []).map((_, idx) => idx + 1)),
  };

  return {
    cwd: process.cwd(),
    files: [diffFile],
    config: DEFAULT_CONFIG,
    readHeadFile: (p) => (p === filePath ? content : null),
    readBaseFile: () => null,
  };
}

describe('analyzeTestHonesty', () => {
  it('detects skipped tests, focused tests, empty tests, and tautological assertions', () => {
    const testCode = [
      'describe("checkout", () => {',
      '  it.skip("handles refund", () => {',
      '    expect(1).toBe(2);',
      '  });',
      '  it.only("runs focused", () => {',
      '    expect(true).toBe(true);',
      '  });',
      '  test("empty test without assertions", () => {',
      '    const total = 10 + 5;',
      '  });',
      '});',
    ].join('\n');

    const findings = analyzeTestHonesty(makeTestContext('tests/checkout.test.ts', testCode));
    const ids = findings.map((f) => f.ruleId);

    assert.ok(ids.includes('test-honesty/test-skipped'));
    assert.ok(ids.includes('test-honesty/test-focused'));
    assert.ok(ids.includes('test-honesty/tautological-assertion'));
    assert.ok(ids.includes('test-honesty/empty-test'));
  });

  it('looks for the assertions of a test in the helpers that it calls', () => {
    const emptyTests = (path: string, content: string, others: Record<string, string> = {}): number => {
      const ctx = makeTestContext(path, content);
      const readHeadFile = (p: string): string | null => (p === path ? content : (others[p] ?? null));
      return analyzeTestHonesty({ ...ctx, readHeadFile }).filter((f) => f.ruleId === 'test-honesty/empty-test').length;
    };

    // In the same file, also declared inside a block or called through another helper
    const local = (helper: string, call: string): number => emptyTests('test/a.js', `${helper}\nit('works', (tc) => ${call});\n`);
    assert.equal(local('async function delivers(tc, cfg) { assert.ok(await run(cfg)) }', 'delivers(tc, {})'), 0);
    assert.equal(local('const check = (rows) => { for (const r of rows) expect(r.a).toBe(r.b) }', '{ check([]) }'), 0);
    assert.equal(local('function a() { b() }\nfunction b() { assert(x) }', 'a()'), 0);
    assert.equal(local('const check = (ctx, rows) => rows.forEach((r) => ctx.equal(r[0], r[1]))', '{ check(tc, []) }'), 0);

    // These ones check nothing
    assert.equal(local('const build = (cfg) => ({ ...cfg })', '{ build({}) }'), 1);
    assert.equal(local('function a() { b() }\nfunction b() { a() }', 'a()'), 1);
    assert.equal(local('const find = (text) => text.match(/a/)', "{ find('a') }"), 1);
    assert.equal(local('', '{ missing() }'), 1);

    // In a file of the test folder
    const helpers = {
      'tests/visual/helpers.ts': 'export function runDocTest(fn) { expect(render(fn)).toMatchImageSnapshot() }',
      'tests/lib/index.js': 'const check = (t, a, b) => t.equal(a, b)\nexport default check',
      'tests/other.js': 'export const load = () => 1',
      'src/parse.js': "export function parse(s) { if (!s) throw new Error('empty') }",
    };
    const imported = (line: string, call: string): number =>
      emptyTests('tests/visual/images.spec.js', `${line}\ntest('draws', function () { ${call} });\n`, helpers);
    assert.equal(imported("import { runDocTest } from './helpers';", 'return runDocTest(draw)'), 0);
    assert.equal(imported("import { runDocTest as run } from './helpers.js';", 'return run(draw)'), 0);
    assert.equal(imported("const { runDocTest } = require('./helpers');", 'runDocTest(draw)'), 0);
    assert.equal(imported("import check from '../lib';", 'check(t, 1, 1)'), 0);
    assert.equal(imported("import { load } from '../other.js';", 'load()'), 1);
    // The code under test is not a helper, even when it can throw
    assert.equal(imported("import { parse } from '../../src/parse.js';", "parse('a')"), 1);
    assert.equal(imported("import { parse } from '../../../../parse.js';", "parse('a')"), 1);
  });

  it('detects removed assertions in modified test files', () => {
    const newCode = [
      'it("validates user", () => {',
      '  expect(user.id).toBe("u1");',
      '});',
    ].join('\n');

    const removed = [
      '  expect(user.id).toBe("u1");',
      '  expect(user.role).toBe("admin");',
      '  expect(user.verified).toBe(true);',
    ];

    const findings = analyzeTestHonesty(
      makeTestContext('tests/user.spec.ts', newCode, { status: 'modified', removedLines: removed }),
    );
    assert.ok(findings.some((f) => f.ruleId === 'test-honesty/assertion-removed'));
  });

  it('passes honest tests with real assertions cleanly', () => {
    const honestCode = [
      'it("computes tax accurately", () => {',
      '  const result = computeTax(100, 0.15);',
      '  expect(result).toBe(15);',
      '});',
    ].join('\n');

    const findings = analyzeTestHonesty(makeTestContext('tests/tax.test.ts', honestCode));
    assert.equal(findings.length, 0);
  });

  it('detects Python skipped tests and tautological assert True', () => {
    const pyTest = [
      '@pytest.mark.skip(reason="flaky")',
      'def test_billing():',
      '    assert True',
    ].join('\n');

    const findings = analyzeTestHonesty(makeTestContext('tests/test_billing.py', pyTest));
    assert.ok(findings.some((f) => f.ruleId === 'test-honesty/test-skipped'));
    assert.ok(findings.some((f) => f.ruleId === 'test-honesty/tautological-assertion'));
  });
});
