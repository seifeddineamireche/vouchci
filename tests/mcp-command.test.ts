import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeAgentBudget } from '../src/analyzers/agent-budget.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import type { DiffFile, Finding } from '../src/types.js';

/** The findings for files that a change adds. */
function audit(contents: Record<string, string>): Finding[] {
  const files = Object.entries(contents).map(([path, content]): DiffFile => {
    const lines = content.split('\n');
    return {
      path,
      status: 'added',
      isBinary: false,
      hunks: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: lines.length,
          addedLines: lines.map((line, i) => ({ lineNumber: i + 1, content: line })),
          removedLines: [],
        },
      ],
      addedLineNumbers: new Set(lines.map((_, i) => i + 1)),
      removedLineNumbers: new Set(),
    };
  });
  return analyzeAgentBudget({
    cwd: '.',
    files,
    config: DEFAULT_CONFIG,
    readHeadFile: (path) => contents[path] ?? null,
    readBaseFile: () => null,
  }).findings;
}

describe('MCP server definitions', () => {
  const KEY = 'aB3dE5fG7hJ9kL1mN3';
  const SHA = '0123456789abcdef0123456789abcdef01234567';
  /** A server, and the rules (without `security/mcp-`) that must report it. */
  const servers: Array<[definition: Record<string, unknown>, expected: string[]]> = [
    [{ command: 'env', args: ['A=1', 'bash', '-c', 'echo hi'] }, ['dangerous-command']],
    [{ command: 'env', args: ['-u', 'HOME', 'bash'] }, ['dangerous-command']],
    [{ command: 'npx -y some-mcp' }, ['unpinned-package']],
    [{ command: 'C:\\Program Files\\nodejs\\npx.cmd', args: ['-y', 'some-mcp@1.2.3'] }, []],
    [{ command: 'cmd', args: ['/c', 'npx', '-y', 'some-mcp'] }, ['dangerous-command', 'unpinned-package']],
    [{ command: 'npm', args: ['exec', '--', 'some-mcp'] }, ['unpinned-package']],
    [{ command: 'pnpm', args: ['dlx', 'some-mcp@1.2.3'] }, []],
    [{ command: 'pnpm', args: ['dlx', 'some-mcp'] }, ['unpinned-package']],
    [{ command: 'npx', args: ['--package=some-mcp@1.2.3', 'run'] }, []],
    [{ command: 'npx', args: ['-y', 'some-mcp@1.2'] }, ['unpinned-package']],
    [{ command: 'npx', args: ['-y', `github:owner/repo#${SHA}`] }, []],
    [{ command: 'npx', args: ['./tools/server'] }, []],
    [{ command: 'uvx', args: ['some-mcp@1.2.3'] }, []],
    [{ command: 'uvx', args: ['--from', 'some-mcp==1.2', 'serve'] }, []],
    [{ command: 'uvx', args: ['--from', 'git+https://example.com/x', 'serve'] }, ['unpinned-package']],
    [{ command: 'uvx', args: ['some-mcp==1.*'] }, ['unpinned-package']],
    [{ command: 'uv', args: ['tool', 'run', 'some-mcp'] }, ['unpinned-package']],
    [{ command: 'deno', args: ['run', '-A', 'npm:some-mcp'] }, ['unpinned-package']],
    [{ command: 'deno', args: ['run', '-N', '--config', 'deno.json', 'jsr:@scope/some-mcp@^1.2.3', 'stdio'] }, ['unpinned-package']],
    [{ command: 'deno', args: ['-A', 'npm:@scope/some-mcp@1'] }, ['unpinned-package']],
    [{ command: 'deno', args: ['run', '-A', 'https://deno.land/x/some_mcp/mod.ts'] }, ['unpinned-package']],
    [{ command: 'deno', args: ['run', '-A', 'npm:@scope/some-mcp@1.2.3'] }, []],
    [{ command: 'deno', args: ['run', '-A', 'jsr:@scope/some-mcp@1.2.3/cli', 'stdio'] }, []],
    [{ command: 'deno', args: ['run', '-A', 'https://deno.land/x/some_mcp@v1.2.3/mod.ts'] }, []],
    [{ command: 'deno', args: ['run', '-A', `https://raw.githubusercontent.com/o/r/${SHA}/mod.ts`] }, []],
    [{ command: 'deno', args: ['run', '-A', './server.ts', 'https://api.example.com/'] }, []],
    [{ command: 'node', args: ['server.js', '--root=/'] }, ['broad-filesystem']],
    [{ command: 'node', args: ['server.js', '/home/dev'] }, ['broad-filesystem']],
    [{ command: 'node', args: ['server.js', '/home/dev/project'] }, []],
    [{ command: 'docker', args: ['run', '-v', '/:/host', 'image'] }, ['broad-filesystem']],
    [{ command: 'docker', args: ['run', '--mount', 'type=bind,src=/etc,dst=/x', 'image'] }, ['broad-filesystem']],
    [{ command: 'docker', args: ['run', '-v', './data:/data', '-w', '/root', 'image'] }, []],
    [{ command: 'docker', args: ['run', '-i', '--rm', 'mcp/fetch'] }, ['unpinned-package']],
    [{ command: 'docker', args: ['run', '-i', '--rm', '-e', 'GITHUB_TOKEN', 'ghcr.io/o/some-mcp:latest'] }, ['unpinned-package']],
    [{ command: 'docker', args: ['container', 'run', '-ie', 'A', '--network', 'my/net', 'registry.example.com:5000/some-mcp'] }, ['unpinned-package']],
    [{ command: 'podman', args: ['run', '-it', '--pull=always', 'mcp/fetch:1.2', '--root', 'a/b:1.2.3'] }, ['unpinned-package']],
    [{ command: 'docker', args: ['run', '-i', '--rm', '-eA=b', '--name', 'x', 'ghcr.io/o/some-mcp:v1.2.3-alpine', 'a/b'] }, []],
    [{ command: 'docker', args: ['run', '--rm', `mcp/fetch@sha256:${'0a'.repeat(32)}`] }, []],
    [{ command: 'docker', args: ['run', '--rm', 'my-own-image'] }, []],
    [{ command: 'docker', args: ['run', '--rm', 'localhost:5000/some-mcp'] }, []],
    [{ command: 'docker', args: ['compose', 'run', 'o/r'] }, []],
    [{ url: 'HTTP://example.com/mcp' }, ['insecure-url']],
    [{ command: 'node', env: { githubToken: KEY } }, ['hardcoded-secret']],
    [{ command: 'node', env: { API_KEY: `example_${KEY}` } }, ['hardcoded-secret']],
    [{ command: 'node', args: ['s.js', '--api-key', KEY] }, ['hardcoded-secret']],
    [{ command: 'node', args: ['s.js', `--token=${KEY}`] }, ['hardcoded-secret']],
    [{ command: 'docker', args: ['run', '-e', `API_KEY=${KEY}`, 'image'] }, ['hardcoded-secret']],
    [{ url: `https://example.com/mcp?api_key=${KEY}` }, ['hardcoded-secret']],
    [
      {
        command: 'node',
        args: ['s.js', '--api-key', '${API_KEY}', '--auth', 'required', '--token-file', 'token.txt'],
        env: { AUTH_TYPE: 'api_token', PRIVATE_KEY_PATH: './keys/dev.pem', API_KEY: 'your-api-key', AUTH: 'Bearer ${TOKEN}' },
      },
      [],
    ],
  ];

  it('reports exactly the servers that it should', () => {
    const mcpServers = Object.fromEntries(servers.map(([definition], i) => [`server${i}x`, definition]));
    const findings = audit({ '.mcp.json': JSON.stringify({ mcpServers }, null, 2) });
    for (const [i, [definition, expected]] of servers.entries()) {
      const actual = findings
        .filter((f) => f.message.includes(`\`server${i}x\``))
        .map((f) => f.ruleId.replace('security/mcp-', ''));
      assert.deepEqual(actual.sort(), [...expected].sort(), JSON.stringify(definition));
    }
    assert.ok(findings.every((f) => !f.message.includes(KEY) && !f.suggestion?.includes(KEY)));
  });

  it('says how to pin a package', () => {
    const advice = (command: string, ...args: string[]) =>
      audit({ '.mcp.json': JSON.stringify({ mcpServers: { a: { command, args } } }) }).map((f) => /`([^`]+)`/.exec(f.suggestion ?? '')?.[1])[0];
    assert.equal(advice('npx', '-y', '@scope/some-mcp@latest'), '@scope/some-mcp@1.2.3');
    assert.equal(advice('uvx', 'some-mcp>=1'), 'some-mcp==1.2.3');
    assert.equal(advice('npx', 'https://example.com/some-mcp.tgz'), 'name-1.2.3.tgz');
    assert.equal(advice('npx', 'github:owner/repo'), '@<sha>');
    assert.equal(advice('deno', 'run', 'jsr:@scope/some-mcp@1/cli'), 'jsr:@scope/some-mcp@1.2.3/cli');
    assert.equal(advice('deno', 'run', 'npm:some-mcp'), 'npm:some-mcp@1.2.3');
    assert.equal(advice('docker', 'run', 'example.com:5000/o/some-mcp:latest'), 'example.com:5000/o/some-mcp:1.2.3');
  });

  it('reads both server lists, and takes Arabic and Persian spelling marks for text', () => {
    const findings = audit({
      '.mcp.json': JSON.stringify({ mcpServers: {}, servers: { shell: { command: 'bash' } } }),
      'CLAUDE.md': 'اكتب الشرح بالعربية\u200f.\nمی\u200cخواهم\n',
      'AGENTS.md': 'Be\u200b kind.\n',
    });
    assert.deepEqual(findings.map((f) => `${f.file} ${f.ruleId}`).sort(), [
      '.mcp.json security/mcp-dangerous-command',
      'AGENTS.md security/prompt-injection',
    ]);
  });
});
