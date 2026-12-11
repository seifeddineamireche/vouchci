import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverDiffMutants, runDiffScopedMutationTesting } from '../src/analyzers/mutation.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import type { DiffFile, RuleContext } from '../src/types.js';

describe('diff-scoped mutation testing', () => {
  it('discovers AST mutants strictly on added lines and skips type annotations', () => {
    const code = [
      'type Flag = true;',
      'export function isAdult(age: number): boolean {',
      '  return age >= 18 && age < 150;',
      '}',
    ].join('\n');

    const diffFile: DiffFile = {
      path: 'src/age.ts',
      status: 'added',
      isBinary: false,
      hunks: [],
      addedLineNumbers: new Set([1, 3]),
      removedLineNumbers: new Set(),
    };

    const mutants = discoverDiffMutants(diffFile, code);
    // Line 1 `true` is inside a TypeAliasDeclaration -> must be ignored!
    assert.ok(mutants.every((m) => m.line === 3));
    assert.equal(mutants.length, 3); // >=, &&, <
  });

  it('kills covered mutants, flags surviving mutants, and ALWAYS restores original source file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vouchci-mut-'));
    try {
      const srcContent = [
        'export function evaluate(score, bonus) {',
        '  if (score >= 50) {',
        '    return true;',
        '  }',
        '  if (bonus >= 100) {',
        '    return true;',
        '  }',
        '  return false;',
        '}',
      ].join('\n');

      // Tests exact boundary for score (50 vs 49 -> kills >= -> >),
      // but skips boundary for bonus (tests 200 and 0, missing 100 -> >= -> > SURVIVES!)
      const testContent = [
        'import assert from "node:assert/strict";',
        'import { evaluate } from "./logic.mjs";',
        'assert.equal(evaluate(50, 0), true);',
        'assert.equal(evaluate(49, 0), false);',
        'assert.equal(evaluate(10, 200), true);',
      ].join('\n');

      const srcPath = join(dir, 'logic.mjs');
      writeFileSync(srcPath, srcContent, 'utf8');
      writeFileSync(join(dir, 'run.test.mjs'), testContent, 'utf8');

      const diffFile: DiffFile = {
        path: 'logic.mjs',
        status: 'added',
        isBinary: false,
        hunks: [],
        addedLineNumbers: new Set([2, 5]),
        removedLineNumbers: new Set(),
      };

      const ctx: RuleContext = {
        cwd: dir,
        files: [diffFile],
        config: {
          ...DEFAULT_CONFIG,
          mutation: {
            enabled: true,
            testCommand: 'node run.test.mjs',
            maxMutants: 10,
            timeoutMs: 10000,
            minKillRate: 80,
          },
        },
        readHeadFile: () => srcContent,
        readBaseFile: () => null,
      };

      const { findings, summary } = await runDiffScopedMutationTesting(ctx);

      assert.equal(summary.executed, true);
      assert.equal(summary.baselinePassed, true);
      assert.ok(summary.killed >= 1, 'score >= 50 mutant should be killed');
      assert.ok(summary.survived >= 1, 'uncovered bonus boundary mutant should survive');
      assert.ok(findings.some((f) => f.ruleId === 'mutation/surviving-mutant'));

      // Critical safety invariant: original file on disk MUST be byte-for-byte identical
      const restored = readFileSync(srcPath, 'utf8');
      assert.equal(restored, srcContent);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
