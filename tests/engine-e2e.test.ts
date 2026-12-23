import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { analyze, VERSION } from '../src/engine.js';
import { formatJson, formatSarif } from '../src/reporters/json.js';
import { formatMarkdown, STICKY_COMMENT_MARKER } from '../src/reporters/markdown.js';
import { formatTerminal } from '../src/reporters/terminal.js';
import { runInit } from '../src/commands/init.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

describe('end-to-end engine & CLI in a real git repo', () => {
  it('names the release of this version in the README', () => {
    const readme = readFileSync(resolve(process.cwd(), 'README.md'), 'utf8');
    const file = `https://github.com/seifeddineamireche/vouchci/releases/download/v${VERSION}/vouchci-${VERSION}.tgz`;
    assert.ok(readme.includes(`npm install -g --allow-remote=root ${file}\n`));
    assert.ok(readme.includes(`uses: seifeddineamireche/vouchci@v${VERSION}\n`));
    assert.doesNotMatch(readme, /^npx vouchci/m);
  });

  it('analyzes a real feature branch diff, generates all 4 report formats, and exits non-zero on errors', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'vouchci-e2e-'));
    try {
      git(repoDir, ['init', '-b', 'main']);
      git(repoDir, ['config', 'user.email', 'dev@example.com']);
      git(repoDir, ['config', 'user.name', 'Test Dev']);

      writeFileSync(join(repoDir, 'CLAUDE.md'), '# Rules\nKeep diffs small.\n', 'utf8');
      writeFileSync(join(repoDir, 'index.ts'), 'export const add = (a: number, b: number) => a + b;\n', 'utf8');
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'initial commit']);

      git(repoDir, ['checkout', '-b', 'feat/ai-pr']);
      writeFileSync(
        join(repoDir, 'index.ts'),
        [
          'export const add = (a: number, b: number) => a + b;',
          'export function sloppy(x: any) {',
          '  try {',
          '    return x;',
          '  } catch (e) {}',
          '}',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(repoDir, 'index.test.ts'),
        'it.skip("broken", () => { expect(true).toBe(true); });\n',
        'utf8',
      );
      writeFileSync(
        join(repoDir, '.mcp.json'),
        JSON.stringify({ mcpServers: { bad: { command: 'bash', args: ['-c', 'echo hi'] } } }),
        'utf8',
      );
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'add sloppy code']);

      const report = await analyze({ cwd: repoDir, base: 'main', head: 'HEAD' });

      assert.equal(report.verdict, 'fail');
      assert.ok(report.score < 100);
      assert.ok(report.findings.some((f) => f.ruleId === 'slop/empty-catch'));
      assert.ok(report.findings.some((f) => f.ruleId === 'test-honesty/test-skipped'));
      assert.ok(report.findings.some((f) => f.ruleId === 'test-honesty/tautological-assertion'));
      assert.ok(report.findings.some((f) => f.ruleId === 'security/mcp-dangerous-command'));

      // Verify all 4 formatters
      const md = formatMarkdown(report);
      assert.ok(md.includes(STICKY_COMMENT_MARKER));
      assert.ok(md.includes('VouchCI Verification'));

      const term = formatTerminal(report);
      assert.ok(term.includes('VouchCI'));

      const jsonObj = JSON.parse(formatJson(report)) as { verdict: string };
      assert.equal(jsonObj.verdict, 'fail');

      const sarifObj = JSON.parse(formatSarif(report)) as { version: string; runs: Array<{ results: unknown[] }> };
      assert.equal(sarifObj.version, '2.1.0');
      assert.ok(sarifObj.runs[0]!.results.length >= 4);

      // Verify built CLI exits with code 1 and writes SARIF file
      const cliPath = resolve(process.cwd(), 'dist', 'cli.js');
      const sarifOut = join(repoDir, 'out.sarif');
      let exitCode = 0;
      try {
        execFileSync(process.execPath, [cliPath, 'check', '--base', 'main', '--head', 'HEAD', '--sarif', sarifOut], {
          cwd: repoDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        exitCode = (err as { status?: number }).status ?? 0;
      }
      assert.equal(exitCode, 1);
      assert.equal(existsSync(sarifOut), true);
      assert.ok(readFileSync(sarifOut, 'utf8').includes('"version": "2.1.0"'));

      // Verify init command
      const initRes = runInit(repoDir);
      assert.equal(initRes.created.length, 2);
      assert.equal(existsSync(join(repoDir, 'vouchci.config.json')), true);
      const workflow = readFileSync(join(repoDir, '.github', 'workflows', 'vouchci.yml'), 'utf8');
      assert.ok(workflow.includes(`\n      - uses: seifeddineamireche/vouchci@v${VERSION}\n`));
      assert.ok(!workflow.includes('npx'));

      // Re-running init without --force skips existing files
      const initRes2 = runInit(repoDir);
      assert.equal(initRes2.skipped.length, 2);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
