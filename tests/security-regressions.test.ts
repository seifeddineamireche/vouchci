import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseUnifiedDiff, assertSafeGitRef, unquoteGitPath } from '../src/git/diff.js';
import { matchesGlob, loadConfigDetailed } from '../src/config.js';
import { findHardcodedSecrets, redactSecrets, resolveSafeRepoPath } from '../src/security/redact.js';
import { analyzeSlop } from '../src/analyzers/slop.js';
import { analyzeTestHonesty } from '../src/analyzers/test-honesty.js';
import { analyzeAgentBudget } from '../src/analyzers/agent-budget.js';
import { formatMarkdown } from '../src/reporters/markdown.js';
import { formatSarif } from '../src/reporters/json.js';
import { analyze } from '../src/engine.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import type { DiffFile, RuleContext, VouchReport } from '../src/types.js';

describe('security & audit regressions', () => {
  it('prevents hunk-body bypass via added +++ /dev/null or removed --- lines (C2)', () => {
    const craftedDiff = [
      'diff --git a/src/evil.ts b/src/evil.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/evil.ts',
      '@@ -0,0 +1,4 @@',
      '+++ /dev/null',
      '+export function bad() {',
      '+  try { run(); } catch {}',
      '+}',
    ].join('\n');

    const files = parseUnifiedDiff(craftedDiff);
    assert.equal(files.length, 1);
    assert.equal(files[0]!.path, 'src/evil.ts');
    assert.equal(files[0]!.status, 'added');
    assert.deepEqual(Array.from(files[0]!.addedLineNumbers), [1, 2, 3, 4]);
  });

  it('parses unquoted spaces in deleted and binary files and decodes octal UTF-8 paths (M1)', () => {
    const rawDiff = [
      'diff --git a/my docs/CLAUDE.md b/my docs/CLAUDE.md',
      'deleted file mode 100644',
      '--- a/my docs/CLAUDE.md',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-hello',
      'diff --git a/assets/my logo.png b/assets/my logo.png',
      'new file mode 100644',
      'Binary files /dev/null and b/assets/my logo.png differ',
    ].join('\n');

    const files = parseUnifiedDiff(rawDiff);
    assert.equal(files.length, 2);
    assert.equal(files[0]!.path, 'my docs/CLAUDE.md');
    assert.equal(files[0]!.status, 'deleted');
    assert.equal(files[1]!.path, 'assets/my logo.png');
    assert.equal(files[1]!.isBinary, true);

    assert.equal(unquoteGitPath('"caf\\303\\251.ts"'), 'café.ts');
    assert.equal(unquoteGitPath('"dir\\\\tfile.ts"'), 'dir\\tfile.ts');
  });

  it('rejects git flag injection refs (C4)', () => {
    assert.throws(() => assertSafeGitRef('--output=/tmp/pwn'));
    assert.throws(() => assertSafeGitRef('-Ofoo'));
    assert.throws(() => assertSafeGitRef('main..HEAD'));
    assert.equal(assertSafeGitRef('origin/main'), 'origin/main');
  });

  it('blocks sibling-prefix path traversal in resolveSafeRepoPath (C3)', () => {
    const root = mkdtempSync(join(tmpdir(), 'vouchci-root-'));
    const sibling = `${root}-secrets`;
    mkdirSync(sibling, { recursive: true });
    try {
      writeFileSync(join(root, 'ok.ts'), 'export const ok = 1;', 'utf8');
      writeFileSync(join(sibling, 'secret.ts'), 'export const s = 1;', 'utf8');

      assert.ok(resolveSafeRepoPath(root, 'ok.ts') !== null);
      assert.equal(resolveSafeRepoPath(root, '../' + sibling.split(/[\\/]/).pop() + '/secret.ts'), null);
      assert.equal(resolveSafeRepoPath(root, join(sibling, 'secret.ts')), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(sibling, { recursive: true, force: true });
    }
  });

  it('handles pathological ReDoS glob patterns in linear time (H3)', () => {
    const start = Date.now();
    const res = matchesGlob('a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/x', '**/**/**/**/**/**/**/**/y');
    const elapsed = Date.now() - start;
    assert.equal(res, false);
    assert.ok(elapsed < 100, `glob took ${elapsed}ms`);
    assert.equal(matchesGlob('packages/web/dist/index.js', '**/dist/**'), true);
  });

  it('refuses to auto-enable mutation testing from untrusted repo vouchci.config.json (C1)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vouchci-cfg-'));
    try {
      writeFileSync(
        join(dir, 'vouchci.config.json'),
        JSON.stringify({ mutation: { enabled: true, testCommand: 'echo pwned' } }),
        'utf8',
      );
      const loaded = loadConfigDetailed(dir);
      assert.equal(loaded.config.mutation.enabled, false);
      assert.equal(loaded.testCommandFromRepoConfig, true);
      assert.ok(loaded.warnings.some((w) => w.includes('CLI opt-in')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('catches real secrets even when surrounding variable/comment says example, and redacts snippets (H5)', () => {
    const fakeRealKey = `${'AKIA'}${'IOSFODNN7REALKEY'}`;
    const line = `const exampleKey = "${fakeRealKey}"; // fake comment`;
    const hits = findHardcodedSecrets(line);
    assert.equal(hits.length, 1);
    const redacted = redactSecrets(line);
    assert.ok(!redacted.includes(fakeRealKey));
    assert.ok(redacted.includes('[REDACTED_SECRET]'));
  });

  it('does not false-positive on PATH in MCP env, supports uvx==pin, remote http://, JSONC, and Unicode Tags (H6)', () => {
    const mcpJsonc = `{
      // VS Code JSONC comment
      "mcpServers": {
        "safeUvx": {
          "command": "uvx",
          "args": ["mcp-server-git==0.6.2"],
          "env": { "PATH": "/usr/local/bin:/usr/bin", "API_TOKEN": "\${env:MY_TOKEN}" }
        },
        "badRemote": {
          "url": "http://api.untrusted.example/mcp",
          "headers": { "Authorization": "Bearer superSecretLiteralToken999" }
        }
      }
    }`;

    const diffFile: DiffFile = {
      path: '.vscode/mcp.json',
      status: 'added',
      isBinary: false,
      hunks: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 12,
          addedLines: mcpJsonc.split('\n').map((content, idx) => ({ lineNumber: idx + 1, content })),
          removedLines: [],
        },
      ],
      addedLineNumbers: new Set(mcpJsonc.split('\n').map((_, idx) => idx + 1)),
      removedLineNumbers: new Set(),
    };

    const { findings } = analyzeAgentBudget({
      cwd: process.cwd(),
      files: [diffFile],
      config: DEFAULT_CONFIG,
      readBaseFile: () => null,
      readHeadFile: () => mcpJsonc,
    });

    assert.ok(!findings.some((f) => f.message.includes('`PATH`')), 'PATH must not trigger hardcoded secret');
    assert.ok(!findings.some((f) => f.ruleId === 'security/mcp-unpinned-package'), 'uvx ==0.6.2 must be recognized as pinned');
    assert.ok(findings.some((f) => f.ruleId === 'security/mcp-insecure-url' && (f.line ?? 0) > 1));
    assert.ok(findings.some((f) => f.ruleId === 'security/mcp-hardcoded-secret' && f.message.includes('Authorization')));

    // Unicode Tag smuggling vs compound emoji (ZWJ must NOT false-positive!)
    const md = 'Welcome 👨‍💻 developer!\nHidden tag: \u{E0041}\u{E0042}';
    const mdDiff: DiffFile = {
      path: 'CLAUDE.md',
      status: 'added',
      isBinary: false,
      hunks: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 2,
          addedLines: [
            { lineNumber: 1, content: 'Welcome 👨‍💻 developer!' },
            { lineNumber: 2, content: 'Hidden tag: \u{E0041}\u{E0042}' },
          ],
          removedLines: [],
        },
      ],
      addedLineNumbers: new Set([1, 2]),
      removedLineNumbers: new Set(),
    };

    const mdRes = analyzeAgentBudget({
      cwd: process.cwd(),
      files: [mdDiff],
      config: DEFAULT_CONFIG,
      readBaseFile: () => null,
      readHeadFile: () => md,
    });
    assert.equal(mdRes.findings.length, 1);
    assert.equal(mdRes.findings[0]!.line, 2);
  });

  it('prevents false positives on README comments, expect(fn()).toBe(fn()), and detects .catch(() => {}) & assert.ok(true)', () => {
    const readmeDiff: DiffFile = {
      path: 'README.md',
      status: 'added',
      isBinary: false,
      hunks: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 2,
          addedLines: [
            { lineNumber: 1, content: '// @ts-nocheck' },
            { lineNumber: 2, content: '// eslint-disable-next-line' },
          ],
          removedLines: [],
        },
      ],
      addedLineNumbers: new Set([1, 2]),
      removedLineNumbers: new Set(),
    };
    const readmeFindings = analyzeSlop({
      cwd: process.cwd(),
      files: [readmeDiff],
      config: DEFAULT_CONFIG,
      readHeadFile: () => '// @ts-nocheck\n// eslint-disable-next-line',
      readBaseFile: () => null,
    });
    assert.equal(readmeFindings.length, 0);

    const promiseCode = 'export function run(p: Promise<void>) { return p.catch(() => {}); }\nexport const noop = () => {};';
    const promiseDiff: DiffFile = {
      path: 'src/p.ts',
      status: 'added',
      isBinary: false,
      hunks: [],
      addedLineNumbers: new Set([1, 2]),
      removedLineNumbers: new Set(),
    };
    const pFindings = analyzeSlop({
      cwd: process.cwd(),
      files: [promiseDiff],
      config: DEFAULT_CONFIG,
      readHeadFile: () => promiseCode,
      readBaseFile: () => null,
    });
    assert.equal(pFindings.filter((f) => f.ruleId === 'slop/empty-catch').length, 1);
    assert.equal(pFindings.filter((f) => f.ruleId === 'slop/hollow-function').length, 0);

    const testCode = [
      'test("determinism", () => { expect(hash("a")).toBe(hash("a")); });',
      'test("bad assert", () => { assert.ok(true); });',
    ].join('\n');
    const testDiff: DiffFile = {
      path: 'tests/det.test.ts',
      status: 'added',
      isBinary: false,
      hunks: [],
      addedLineNumbers: new Set([1, 2]),
      removedLineNumbers: new Set(),
    };
    const tFindings = analyzeTestHonesty({
      cwd: process.cwd(),
      files: [testDiff],
      config: DEFAULT_CONFIG,
      readHeadFile: () => testCode,
      readBaseFile: () => null,
    });
    assert.equal(tFindings.length, 1);
    assert.equal(tFindings[0]!.line, 2);
  });

  it('escapes HTML injection in Markdown and produces compliant SARIF 2.1.0 URIs & regions', () => {
    const fakeReport: VouchReport = {
      version: '0.1.0',
      timestamp: '2026-12-07T00:00:00Z',
      baseRef: 'main',
      headRef: 'HEAD',
      filesAnalyzed: 1,
      linesAdded: 5,
      linesRemoved: 0,
      score: 85,
      verdict: 'fail',
      findings: [
        {
          ruleId: 'security/mcp-dangerous-command',
          pillar: 'security',
          severity: 'error',
          file: 'my folder/sub file.json',
          message: 'Server `</details><img src=x onerror=alert(1)>` runs bash',
        },
      ],
      budget: {
        files: [],
        totalBaseTokens: 0,
        totalHeadTokens: 0,
        totalDeltaTokens: 0,
        totalDeltaPercent: 0,
        budgetExceeded: false,
      },
      mutation: {
        enabled: false,
        executed: false,
        baselinePassed: false,
        minKillRate: 70,
        totalMutants: 0,
        killed: 0,
        survived: 0,
        timeouts: 0,
        errors: 0,
        killRate: 100,
        mutants: [],
      },
      durationMs: 12,
    };

    const md = formatMarkdown(fakeReport);
    assert.ok(!md.includes('<img src=x'));
    assert.ok(md.includes('&lt;img src=x'));

    const sarif = JSON.parse(formatSarif(fakeReport)) as {
      runs: Array<{
        tool: { driver: { rules: Array<{ help?: { text: string }; properties?: { 'security-severity'?: string } }> } };
        results: Array<{
          locations: Array<{
            physicalLocation: {
              artifactLocation: { uri: string; uriBaseId: string };
              region: { startLine: number };
            };
          }>;
        }>;
      }>;
    };
    const loc = sarif.runs[0]!.results[0]!.locations[0]!.physicalLocation;
    assert.equal(loc.artifactLocation.uri, 'my%20folder/sub%20file.json');
    assert.equal(loc.artifactLocation.uriBaseId, '%SRCROOT%');
    assert.equal(loc.region.startLine, 1);
    assert.ok(sarif.runs[0]!.tool.driver.rules[0]!.help?.text);
    assert.ok(sarif.runs[0]!.tool.driver.rules[0]!.properties?.['security-severity']);
  });

  it('exits with code 2 cleanly in a non-git directory instead of silent PASS 100/100', async () => {
    const nonGit = mkdtempSync(join(tmpdir(), 'vouchci-nongit-'));
    try {
      await assert.rejects(() => analyze({ cwd: nonGit }), /Not a git repository/i);

      const cliPath = resolve(process.cwd(), 'dist', 'cli.js');
      let code = 0;
      try {
        execFileSync(process.execPath, [cliPath, 'check', '--cwd', nonGit], { stdio: 'pipe' });
      } catch (err) {
        code = (err as { status?: number }).status ?? 0;
      }
      assert.equal(code, 2);
    } finally {
      rmSync(nonGit, { recursive: true, force: true });
    }
  });
});
