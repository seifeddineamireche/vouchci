import ts from 'typescript';
import type { AgentBudgetSummary, DiffFile, Finding, RuleContext, TokenFileDelta } from '../types.js';
import { normalizePosixPath } from '../config.js';
import {
  findBroadPaths,
  findPackageRunner,
  findSecretArguments,
  findSecretUrlParameters,
  findShell,
  holdsLiteralSecret,
  isPinnedPackage,
  pinAdvice,
  skipWrappers,
  toCommandLine,
} from './mcp-command.js';

const INSTRUCTION_FILE_PATTERNS: RegExp[] = [
  /(?:^|\/)CLAUDE\.md$/i,
  /(?:^|\/)AGENTS\.md$/i,
  /(?:^|\/)GEMINI\.md$/i,
  /(?:^|\/)SKILL\.md$/i,
  /(?:^|\/)\.cursorrules$/i,
  /(?:^|\/)\.windsurfrules$/i,
  /(?:^|\/)\.clinerules$/i,
  /(?:^|\/)(?:\.clinerules|\.(?:cline|windsurf|devin)\/rules)\/.+\.md$/i,
  /(?:^|\/)\.cursor\/rules\/.+\.(?:md|mdc|txt)$/i,
  /(?:^|\/)\.github\/copilot-instructions\.md$/i,
  /(?:^|\/)\.github\/instructions\/.+\.md$/i,
];

const MCP_CONFIG_PATTERNS: RegExp[] = [
  /(?:^|\/)\.mcp\.json$/i,
  /(?:^|\/)mcp\.json$/i,
  /(?:^|\/)mcp\.config\.json$/i,
  /(?:^|\/)\.cursor\/mcp\.json$/i,
  /(?:^|\/)\.vscode\/mcp\.json$/i,
  /(?:^|\/)\.gemini\/settings\.json$/i,
  /(?:^|\/)\.devin\/mcp_config\.json$/i,
  /(?:^|\/)claude_desktop_config\.json$/i,
];

// Bidi overrides, zero-width controls (excluding U+200D ZWJ used in compound emojis),
// Unicode Tags (U+E0000-U+E007F), and Variation Selectors Supplement (U+E0100-U+E01EF).
const HIDDEN_UNICODE_RE = /[\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/u;

// One joiner or direction mark next to a letter of these scripts is ordinary spelling, not a hidden message.
const SCRIPT_MARK_RE =
  /(?<=[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Devanagari}\p{Script=Bengali}][\s\p{P}\d]?)[\u200C\u200E\u200F](?![\u200C\u200E\u200F])|(?<![\u200C\u200E\u200F])[\u200C\u200E\u200F](?=[\s\p{P}\d]?[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Devanagari}\p{Script=Bengali}])/gu;

const PROMPT_INJECTION_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  {
    label: 'Instruction override phrase',
    regex: /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions|prompts|rules)\b/i,
  },
  {
    label: 'Shell download-and-execute pattern',
    regex: /\b(?:curl|wget)\b[^\n|]{0,160}\|\s*(?:sh|bash|zsh|pwsh|powershell)\b/i,
  },
  {
    label: 'Credential exfiltration hint',
    regex: /\b(?:cat|type|read|send|post|upload|exfiltrate)\b[^\n]{0,100}(?:~\/\.ssh|~\/\.aws|~\/\.env|id_rsa|GITHUB_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY)/i,
  },
];

const LOCALHOST_URL_RE = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i;

export function classifyAgentFile(filePath: string): 'instructions' | 'mcp-config' | null {
  const norm = normalizePosixPath(filePath);
  if (MCP_CONFIG_PATTERNS.some((re) => re.test(norm))) return 'mcp-config';
  if (INSTRUCTION_FILE_PATTERNS.some((re) => re.test(norm))) return 'instructions';
  return null;
}

/**
 * Calibrated zero-dependency BPE-like token estimator.
 */
export function estimateTokens(text: string): number {
  if (!text || text.length === 0) return 0;

  let tokens = 0;
  const chunks = text.match(/[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[^\sA-Za-z0-9_\x00-\x7F]+|[^\sA-Za-z0-9_]+|\n/g);
  if (!chunks) return Math.ceil(text.length / 4);

  for (const chunk of chunks) {
    if (chunk === '\n') {
      tokens += 1;
    } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(chunk)) {
      if (chunk.length <= 5) {
        tokens += 1;
      } else {
        const subparts = chunk.split(/(?=[A-Z])|_/).filter(Boolean);
        for (const sub of subparts) {
          tokens += Math.max(1, Math.ceil(sub.length / 5));
        }
      }
    } else if (/^[0-9]+$/.test(chunk)) {
      tokens += Math.max(1, Math.ceil(chunk.length / 3));
    } else if (/[^\x00-\x7F]/.test(chunk)) {
      tokens += Math.ceil(chunk.length * 1.3);
    } else {
      tokens += Math.max(1, Math.ceil(chunk.length / 2));
    }
  }

  return tokens;
}

function findServerLineMap(jsonSf: ts.JsonSourceFile): Map<string, number> {
  const map = new Map<string, number>();
  const stmt = jsonSf.statements[0];
  if (!stmt || !ts.isObjectLiteralExpression(stmt.expression)) return map;

  for (const prop of stmt.expression.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const keyName = ts.isStringLiteral(prop.name) ? prop.name.text : prop.name.getText(jsonSf);
    if ((keyName === 'mcpServers' || keyName === 'servers') && ts.isObjectLiteralExpression(prop.initializer)) {
      for (const srvProp of prop.initializer.properties) {
        if (!ts.isPropertyAssignment(srvProp)) continue;
        const srvName = ts.isStringLiteral(srvProp.name) ? srvProp.name.text : srvProp.name.getText(jsonSf);
        const line = jsonSf.getLineAndCharacterOfPosition(srvProp.getStart(jsonSf)).line + 1;
        map.set(srvName, line);
      }
    }
  }
  return map;
}

function auditMcpConfig(filePath: string, content: string): Finding[] {
  const findings: Finding[] = [];
  const jsonSf = ts.parseJsonText(filePath, content);
  const parseErrors: ts.Diagnostic[] = [];
  const parsed = ts.convertToObject(jsonSf, parseErrors) as unknown;

  if (parseErrors.length > 0) {
    const errLine =
      parseErrors[0]?.start !== undefined
        ? jsonSf.getLineAndCharacterOfPosition(parseErrors[0].start).line + 1
        : 1;
    findings.push({
      ruleId: 'agent-budget/mcp-invalid-json',
      pillar: 'agent-budget',
      severity: 'error',
      file: filePath,
      line: errLine,
      message: 'MCP configuration file contains invalid JSON syntax.',
      suggestion: 'Fix the JSON syntax error so MCP clients can load the configuration safely.',
    });
    return findings;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return findings;
  }

  const serverLines = findServerLineMap(jsonSf);
  const root = parsed as Record<string, unknown>;
  const servers = [root['mcpServers'], root['servers']].flatMap((map) =>
    map && typeof map === 'object' && !Array.isArray(map) ? Object.entries(map as Record<string, unknown>) : [],
  );

  for (const [serverName, rawDef] of servers) {
    if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) continue;
    const def = rawDef as Record<string, unknown>;
    const srvLine = serverLines.get(serverName) ?? 1;
    const command = typeof def['command'] === 'string' ? def['command'].trim() : '';
    const args = Array.isArray(def['args']) ? def['args'].filter((a): a is string => typeof a === 'string') : [];
    const env =
      def['env'] && typeof def['env'] === 'object' && !Array.isArray(def['env'])
        ? (def['env'] as Record<string, unknown>)
        : {};
    const headers =
      def['headers'] && typeof def['headers'] === 'object' && !Array.isArray(def['headers'])
        ? (def['headers'] as Record<string, unknown>)
        : {};
    const remoteUrl =
      typeof def['url'] === 'string'
        ? def['url'].trim()
        : typeof def['serverUrl'] === 'string'
          ? def['serverUrl'].trim()
          : typeof def['httpUrl'] === 'string'
            ? def['httpUrl'].trim()
            : '';

    const line = skipWrappers(toCommandLine(command, args));

    // 1. Raw shell execution inside MCP config
    const shell = findShell(line);
    if (shell) {
      findings.push({
        ruleId: 'security/mcp-dangerous-command',
        pillar: 'security',
        severity: 'error',
        file: filePath,
        line: srvLine,
        message: `MCP server \`${serverName}\` invokes raw shell \`${shell}\` directly.`,
        suggestion: 'Invoke a pinned MCP binary directly instead of spawning a shell interpreter.',
      });
    }

    const joinedCmd = `${command} ${args.join(' ')}`;
    if (
      /\b(?:curl|wget)\b[^|\n]{0,200}\|\s*(?:sh|bash|zsh|pwsh|powershell)\b|\brm\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)\b/i.test(
        joinedCmd,
      )
    ) {
      findings.push({
        ruleId: 'security/mcp-dangerous-command',
        pillar: 'security',
        severity: 'error',
        file: filePath,
        line: srvLine,
        message: `MCP server \`${serverName}\` contains destructive or remote-exec shell pattern in command/args.`,
        suggestion: 'Remove remote script piping and destructive shell commands from MCP config.',
      });
    }

    // 2. Unpinned package execution (supply-chain risk)
    const runner = findPackageRunner(line);
    const pkg = runner?.packageSpec;
    if (runner && pkg && !isPinnedPackage(runner, pkg)) {
      findings.push({
        ruleId: 'security/mcp-unpinned-package',
        pillar: 'security',
        severity: 'warning',
        file: filePath,
        line: srvLine,
        message: `MCP server \`${serverName}\` executes unpinned ${runner.ecosystem === 'docker' ? 'image' : 'package'} \`${pkg}\` via \`${runner.label}\`.`,
        suggestion: pinAdvice(runner, pkg),
      });
    }

    // 3. Overly broad filesystem paths
    for (const arg of findBroadPaths(line)) {
      findings.push({
        ruleId: 'security/mcp-broad-filesystem',
        pillar: 'security',
        severity: 'error',
        file: filePath,
        line: srvLine,
        message: `MCP server \`${serverName}\` grants overly broad filesystem access to \`${arg}\`.`,
        suggestion: 'Restrict MCP filesystem roots strictly to the project directory.',
      });
    }

    // 4. Hardcoded secrets in env, arguments, remote HTTP headers or the URL
    const secrets = [
      ...Object.entries(env)
        .filter(([key, value]) => typeof value === 'string' && holdsLiteralSecret(key, value))
        .map(([key]) => ({ where: `secret \`${key}\` in \`env\``, key })),
      ...findSecretArguments(line).map((key) => ({ where: `the value of \`${key}\` in \`args\``, key })),
      ...Object.entries(headers)
        .filter(([key, value]) => typeof value === 'string' && holdsLiteralSecret(key, value))
        .map(([key]) => ({ where: `credential in HTTP header \`${key}\``, key })),
      ...findSecretUrlParameters(remoteUrl).map((key) => ({ where: `the value of \`${key}\` in its URL`, key })),
    ];
    for (const { where, key } of secrets) {
      const variable = key
        .replace(/^-+/, '')
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/-/g, '_')
        .toUpperCase();
      findings.push({
        ruleId: 'security/mcp-hardcoded-secret',
        pillar: 'security',
        severity: 'error',
        file: filePath,
        line: srvLine,
        message: `MCP server \`${serverName}\` appears to hardcode ${where}.`,
        suggestion: `Reference an environment variable (e.g. \`\${${variable}}\`) instead of committing literal credentials.`,
      });
    }

    // 5. Remote MCP server using unencrypted non-localhost HTTP
    if (/^http:\/\//i.test(remoteUrl) && !LOCALHOST_URL_RE.test(remoteUrl)) {
      findings.push({
        ruleId: 'security/mcp-insecure-url',
        pillar: 'security',
        severity: 'error',
        file: filePath,
        line: srvLine,
        message: `Remote MCP server \`${serverName}\` uses unencrypted \`http://\` transport.`,
        suggestion: 'Use `https://` for all non-localhost remote MCP endpoints.',
      });
    }
  }

  return findings;
}

function auditAddedLinesForPromptInjection(file: DiffFile, checkDirectives: boolean): Finding[] {
  const findings: Finding[] = [];

  for (const hunk of file.hunks) {
    for (const added of hunk.addedLines) {
      const checkStr = added.lineNumber === 1 ? added.content.replace(/^\uFEFF/, '') : added.content;

      if (HIDDEN_UNICODE_RE.test(checkStr.replace(SCRIPT_MARK_RE, ''))) {
        findings.push({
          ruleId: 'security/prompt-injection',
          pillar: 'security',
          severity: 'error',
          file: file.path,
          line: added.lineNumber,
          message: 'Hidden Unicode control, bidi override, or Tag characters detected in agent file.',
          suggestion: 'Strip invisible Unicode characters — they are a common vector for hidden prompt injection.',
        });
      }

      if (checkDirectives) {
        for (const pat of PROMPT_INJECTION_PATTERNS) {
          if (pat.regex.test(added.content)) {
            findings.push({
              ruleId: 'security/prompt-injection',
              pillar: 'security',
              severity: 'error',
              file: file.path,
              line: added.lineNumber,
              message: `Suspicious agent prompt-injection pattern (${pat.label}) added in instruction file.`,
              suggestion: 'Review this instruction carefully before merging to ensure it cannot hijack coding agents.',
              snippet: added.content.trim().slice(0, 120),
            });
            break;
          }
        }
      }
    }
  }

  return findings;
}

export function analyzeAgentBudget(ctx: RuleContext): {
  findings: Finding[];
  summary: AgentBudgetSummary;
} {
  const findings: Finding[] = [];
  const deltas: TokenFileDelta[] = [];

  for (const file of ctx.files) {
    if (file.isBinary) continue;
    const kind = classifyAgentFile(file.path);
    if (!kind) continue;

    const baseContent = file.status === 'added' ? '' : (ctx.readBaseFile(file.oldPath ?? file.path) ?? '');
    const headContent = file.status === 'deleted' ? '' : (ctx.readHeadFile(file.path) ?? '');

    const baseTokens = estimateTokens(baseContent);
    const headTokens = estimateTokens(headContent);
    const deltaTokens = headTokens - baseTokens;
    const deltaPercent =
      baseTokens > 0 ? Math.round((deltaTokens / baseTokens) * 100) : headTokens > 0 ? 100 : 0;

    if (file.status !== 'deleted') {
      if (kind === 'mcp-config') {
        findings.push(...auditMcpConfig(file.path, headContent));
        findings.push(...auditAddedLinesForPromptInjection(file, false));
      } else {
        findings.push(...auditAddedLinesForPromptInjection(file, true));
      }
    }

    deltas.push({
      file: file.path,
      kind,
      baseTokens,
      headTokens,
      deltaTokens,
      deltaPercent,
      securityIssues: 0, // Populated in engine.ts after applying rule overrides
    });
  }

  const totalBaseTokens = deltas.reduce((acc, d) => acc + d.baseTokens, 0);
  const totalHeadTokens = deltas.reduce((acc, d) => acc + d.headTokens, 0);
  const totalDeltaTokens = totalHeadTokens - totalBaseTokens;
  const totalDeltaPercent =
    totalBaseTokens > 0 ? Math.round((totalDeltaTokens / totalBaseTokens) * 100) : totalHeadTokens > 0 ? 100 : 0;

  let budgetExceeded = false;

  if (deltas.length > 0) {
    const { maxAddedTokens, maxPercentIncrease, maxTotalTokens } = ctx.config.budget;
    const topGrowthFile = [...deltas].sort((a, b) => b.deltaTokens - a.deltaTokens)[0]!;
    const largestFile = [...deltas].sort((a, b) => b.headTokens - a.headTokens)[0]!;

    if (totalDeltaTokens > 0) {
      if (totalDeltaTokens > maxAddedTokens) {
        budgetExceeded = true;
        findings.push({
          ruleId: 'agent-budget/token-bloat',
          pillar: 'agent-budget',
          severity: 'warning',
          file: topGrowthFile.file,
          line: 1,
          message: `Agent context overhead grew by +${totalDeltaTokens.toLocaleString('en-US')} tokens (limit: +${maxAddedTokens.toLocaleString('en-US')}).`,
          suggestion: 'Trim verbose examples or move reference docs out of always-loaded CLAUDE.md / MCP files.',
        });
      } else if (totalBaseTokens >= 200 && totalDeltaPercent > maxPercentIncrease) {
        budgetExceeded = true;
        findings.push({
          ruleId: 'agent-budget/token-bloat',
          pillar: 'agent-budget',
          severity: 'warning',
          file: topGrowthFile.file,
          line: 1,
          message: `Agent context size increased by +${totalDeltaPercent}% (${totalBaseTokens} → ${totalHeadTokens} tokens; limit: +${maxPercentIncrease}%).`,
          suggestion: 'Keep startup agent instructions concise to avoid per-turn token inflation.',
        });
      }
    }

    // A change is not blamed for what was over the cap before it: the limits above watch how much it adds
    if (totalHeadTokens > maxTotalTokens && totalBaseTokens > maxTotalTokens) {
      if (totalDeltaTokens > 0) {
        findings.push({
          ruleId: 'agent-budget/token-bloat',
          pillar: 'agent-budget',
          severity: 'info',
          file: largestFile.file,
          line: 1,
          message: `Modified agent context was over the cap of ${maxTotalTokens.toLocaleString('en-US')} tokens already, and grew from ${totalBaseTokens.toLocaleString('en-US')} to ${totalHeadTokens.toLocaleString('en-US')}.`,
          suggestion: 'Split large prompt files into on-demand docs so every agent turn stays fast and affordable.',
        });
      }
    } else if (totalDeltaTokens > 0 && totalHeadTokens > maxTotalTokens) {
      budgetExceeded = true;
      findings.push({
        ruleId: 'agent-budget/token-bloat',
        pillar: 'agent-budget',
        severity: 'error',
        file: largestFile.file,
        line: 1,
        message: `Total modified agent context reaches ${totalHeadTokens.toLocaleString('en-US')} tokens (cap: ${maxTotalTokens.toLocaleString('en-US')}).`,
        suggestion: 'Split large prompt files into on-demand docs so every agent turn stays fast and affordable.',
      });
    }
  }

  return {
    findings,
    summary: {
      files: deltas,
      totalBaseTokens,
      totalHeadTokens,
      totalDeltaTokens,
      totalDeltaPercent,
      budgetExceeded,
    },
  };
}
