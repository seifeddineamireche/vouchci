import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSlop } from '../src/analyzers/slop.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import type { DiffFile, RuleContext } from '../src/types.js';

function makeContext(filePath: string, content: string, addedLines?: number[]): RuleContext {
  const lines = content.split('\n');
  const lineNums = addedLines ?? lines.map((_, idx) => idx + 1);
  const diffFile: DiffFile = {
    path: filePath,
    status: 'added',
    isBinary: false,
    hunks: [
      {
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: lines.length,
        addedLines: lineNums.map((n) => ({ lineNumber: n, content: lines[n - 1] ?? '' })),
        removedLines: [],
      },
    ],
    addedLineNumbers: new Set(lineNums),
    removedLineNumbers: new Set(),
  };

  return {
    cwd: process.cwd(),
    files: [diffFile],
    config: DEFAULT_CONFIG,
    readHeadFile: (p) => (p === filePath ? content : null),
    readBaseFile: () => null,
  };
}

describe('analyzeSlop', () => {
  it('detects empty catch, hollow stub functions, type escapes, lint suppressions, and debugger', () => {
    const code = [
      '// @ts-ignore',
      '// eslint-disable-next-line no-console',
      'export function processOrder(payload: any) {',
      '  debugger;',
      '  try {',
      '    return payload as any;',
      '  } catch (err) {',
      '  }',
      '}',
      'export function unimplementedHelper() {',
      '  throw new Error("Not implemented");',
      '}',
      'export function emptyStub() {}',
    ].join('\n');

    const findings = analyzeSlop(makeContext('src/orders.ts', code));
    const ids = findings.map((f) => f.ruleId);

    assert.ok(ids.includes('slop/empty-catch'), 'expected slop/empty-catch');
    assert.ok(ids.includes('slop/hollow-function'), 'expected slop/hollow-function');
    assert.ok(ids.includes('slop/type-escape'), 'expected slop/type-escape');
    assert.ok(ids.includes('slop/lint-suppression'), 'expected slop/lint-suppression');
    assert.ok(ids.includes('slop/debugger'), 'expected slop/debugger');
  });

  it('does NOT trigger false positives on clean code or intentional catch comments', () => {
    const code = [
      'export function safeParse(raw: string): unknown {',
      '  try {',
      '    return JSON.parse(raw);',
      '  } catch {',
      '    // Intentional fallback for malformed user input',
      '  }',
      '  return null;',
      '}',
      '// @ts-expect-error legacy third-party declaration lacks symbol',
      'export const compat = 1;',
    ].join('\n');

    const findings = analyzeSlop(makeContext('src/safe.ts', code));
    assert.equal(findings.length, 0);
  });

  it('only flags newly added lines and ignores untouched legacy lines', () => {
    const code = [
      'export function legacy() {',
      '  try { doOld(); } catch {}',
      '}',
      'export function cleanNew(x: number): number {',
      '  return x * 2;',
      '}',
    ].join('\n');

    // Only lines 4..6 were added in the diff
    const findings = analyzeSlop(makeContext('src/mixed.ts', code, [4, 5, 6]));
    assert.equal(findings.length, 0);
  });

  it('detects Python, Go, and Rust slop patterns plus hardcoded secrets', () => {
    const pyCode = [
      'def fetch():',
      '    try:',
      '        return 1',
      '    except Exception:',
      '        pass',
      'def stub():',
      '    raise NotImplementedError()',
    ].join('\n');
    const pyFindings = analyzeSlop(makeContext('app/worker.py', pyCode));
    assert.ok(pyFindings.some((f) => f.ruleId === 'slop/empty-catch'));
    assert.ok(pyFindings.some((f) => f.ruleId === 'slop/hollow-function'));

    const rustCode = 'pub fn compute() { todo!() }';
    const rustFindings = analyzeSlop(makeContext('src/lib.rs', rustCode));
    assert.ok(rustFindings.some((f) => f.ruleId === 'slop/hollow-function'));

    const secretCode = `const awsKey = "${'AKIA'}${'IOSFODNN7REALKEY'}";`;
    const secretFindings = analyzeSlop(makeContext('src/config.ts', secretCode));
    assert.ok(secretFindings.some((f) => f.ruleId === 'security/hardcoded-secret'));

    const fakePlaceholder = `const awsKey = "${'AKIA'}${'IOSFODNN7EXAMPLE'}";`;
    const placeholderFindings = analyzeSlop(makeContext('src/config.ts', fakePlaceholder));
    assert.equal(placeholderFindings.filter((f) => f.ruleId === 'security/hardcoded-secret').length, 0);
  });
});
