import ts from 'typescript';
import type { AgentBudgetSummary, DiffFile, Finding, RuleContext, TokenFileDelta } from '../types.js';
import { normalizePosixPath } from '../config.js';

const INSTRUCTION_FILE_PATTERNS: RegExp[] = [
  /(?:^|\/)CLAUDE\.md$/i,
  /(?:^|\/)AGENTS\.md$/i,
  /(?:^|\/)GEMINI\.md$/i,
  /(?:^|\/)SKILL\.md$/i,
  /(?:^|\/)\.cursorrules$/i,
  /(?:^|\/)\.windsurfrules$/i,
  /(?:^|\/)\.clinerules$/i,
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
  /(?:^|\/)claude_desktop_config\.json$/i,
];

// Bidi overrides, zero-width controls (excluding U+200D ZWJ used in compound emojis),
// Unicode Tags (U+E0000-U+E007F), and Variation Selectors Supplement (U+E0100-U+E01EF).
const HIDDEN_UNICODE_RE = /[\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/u;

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

// Segment-bounded sensitive key matcher — avoids false positives on `PATH`, `DB_PATH`, `PATTERN`
const SENSITIVE_ENV_KEY_RE =
  /(?:^|[_-])(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|PAT|PRIVATE|AUTHORIZATION|APIKEY)(?:$|[_-])/i;

const SAFE_ENV_REFERENCE_RE =
  /^\$\{?(?:env:|input:)?[A-Za-z_][A-Za-z0-9_.:-]*\}?$|^%[A-Za-z_][A-Za-z0-9_]*%$|^<[^>]+>$|^$|^(?:changeme|placeholder|example|dummy|your[_-])/i;

const BROAD_PATH_RE =
  /^(?:\/|~|~\/|\$HOME|\$\{(?:env:)?HOME\}|%USERPROFILE%|\/Users\/?|\/home\/?|\/etc\/?|\/root\/?|\.\.|[A-Za-z]:[\\/]?)$/i;

const RAW_SHELL_CMD_RE = /^(?:sh|bash|zsh|dash|fish|cmd|powershell|pwsh|wsl)(?:\.exe)?$/i;
const RUNNER_CMD_RE = /^(?:npx|bunx|pnpx|uvx)(?:\.cmd|\.exe)?$/i;
const SEMVER_PIN_RE = /^v?\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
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

function extractRunnerPackageArg(baseCmd: string, args: string[]): string | undefined {
  const isUvx = baseCmd.toLowerCase().startsWith('uvx');
  const flagsWithValues = isUvx
    ? new Set(['--from', '--with', '--python', '-p', '--index-url'])
    : new Set(['-p', '--package', '-c', '--call']);

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (flagsWithValues.has(arg)) {
      // For `--from pkg` / `-p pkg`, the next value IS the package specifier
      if ((arg === '--from' || arg === '-p' || arg === '--package') && args[i + 1]) {
        return args[i + 1];
      }
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return undefined;
}

function isPinnedPackageArg(baseCmd: string, arg: string): boolean {
  const isUvx = baseCmd.toLowerCase().startsWith('uvx');
  if (isUvx) {
    const eqIdx = arg.indexOf('==');
    if (eqIdx === -1) return false;
    return SEMVER_PIN_RE.test(arg.slice(eqIdx + 2).trim());
  }

  // A package file on the web, such as one of a GitHub release: its name must hold the exact version.
  if (/^https?:/i.test(arg)) {
    const fileName = arg.split('/').pop() ?? '';
    return /^https:/i.test(arg) && /\.(?:tgz|tar\.gz)$/i.test(fileName) && /(?:^|[-_@])v?\d+\.\d+\.\d+/.test(fileName);
  }

  if (arg.startsWith('@')) {
    const secondAt = arg.indexOf('@', 1);
    if (secondAt === -1) return false;
    return SEMVER_PIN_RE.test(arg.slice(secondAt + 1).trim());
  }
  const atIdx = arg.indexOf('@');
  if (atIdx === -1) return false;
  return SEMVER_PIN_RE.test(arg.slice(atIdx + 1).trim());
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
  const serverMap = (root['mcpServers'] ?? root['servers']) as Record<string, unknown> | undefined;
  if (!serverMap || typeof serverMap !== 'object' || Array.isArray(serverMap)) {
    return findings;
  }

  for (const [serverName, rawDef] of Object.entries(serverMap)) {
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

    const baseCmd = command.split(/[\\/]/).pop() ?? command;

    // 1. Raw shell execution inside MCP config
    if (baseCmd && RAW_SHELL_CMD_RE.test(baseCmd)) {
      findings.push({
        ruleId: 'security/mcp-dangerous-command',
        pillar: 'security',
        severity: 'error',
        file: filePath,
        line: srvLine,
        message: `MCP server \`${serverName}\` invokes raw shell \`${baseCmd}\` directly.`,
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

    // 2. Unpinned npx/uvx/bunx package execution (supply-chain risk)
    if (baseCmd && RUNNER_CMD_RE.test(baseCmd)) {
      const pkgArg = extractRunnerPackageArg(baseCmd, args);
      if (pkgArg && !isPinnedPackageArg(baseCmd, pkgArg)) {
        const isUvx = baseCmd.toLowerCase().startsWith('uvx');
        const cleaned = pkgArg.replace(/@(?:latest|next|canary|alpha|beta|main|\*)$/, '');
        const example = isUvx ? `${cleaned.split(/[=<>!~]/)[0]}==1.2.3` : `${cleaned}@1.2.3`;
        findings.push({
          ruleId: 'security/mcp-unpinned-package',
          pillar: 'security',
          severity: 'warning',
          file: filePath,
          line: srvLine,
          message: `MCP server \`${serverName}\` executes unpinned package \`${pkgArg}\` via \`${baseCmd}\`.`,
          suggestion: /^https?:/i.test(pkgArg)
            ? 'Use an https URL of a package file with the exact version in its name (e.g. `name-1.2.3.tgz`) to prevent silent supply-chain updates.'
            : `Pin an exact semver version (e.g. \`${example}\`) to prevent silent supply-chain updates.`,
        });
      }
    }

    // 3. Overly broad filesystem paths
    for (const arg of args) {
      if (BROAD_PATH_RE.test(arg.trim())) {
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
    }

    // 4. Hardcoded secrets inside env or remote HTTP headers
    for (const [envKey, envVal] of Object.entries(env)) {
      if (typeof envVal !== 'string') continue;
      const trimmedVal = envVal.trim();
      if (SENSITIVE_ENV_KEY_RE.test(envKey) && trimmedVal.length >= 8 && !SAFE_ENV_REFERENCE_RE.test(trimmedVal)) {
        findings.push({
          ruleId: 'security/mcp-hardcoded-secret',
          pillar: 'security',
          severity: 'error',
          file: filePath,
          line: srvLine,
          message: `MCP server \`${serverName}\` appears to hardcode secret \`${envKey}\` in \`env\`.`,
          suggestion: `Reference an environment variable (e.g. \`\${${envKey}}\`) instead of committing literal credentials.`,
        });
      }
    }

    for (const [hdrKey, hdrVal] of Object.entries(headers)) {
      if (typeof hdrVal !== 'string') continue;
      const trimmedVal = hdrVal.trim();
      const strippedBearer = trimmedVal.replace(/^Bearer\s+/i, '').trim();
      if (
        SENSITIVE_ENV_KEY_RE.test(hdrKey) &&
        strippedBearer.length >= 8 &&
        !SAFE_ENV_REFERENCE_RE.test(strippedBearer)
      ) {
        findings.push({
          ruleId: 'security/mcp-hardcoded-secret',
          pillar: 'security',
          severity: 'error',
          file: filePath,
          line: srvLine,
          message: `MCP server \`${serverName}\` appears to hardcode credential in HTTP header \`${hdrKey}\`.`,
          suggestion: 'Inject credentials from environment variables or an OAuth token broker instead of committing literals.',
        });
      }
    }

    // 5. Remote MCP server using unencrypted non-localhost HTTP
    if (remoteUrl.startsWith('http://') && !LOCALHOST_URL_RE.test(remoteUrl)) {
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

      if (HIDDEN_UNICODE_RE.test(checkStr)) {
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

    const anyFileGrew = deltas.some((d) => d.deltaTokens > 0);
    if (anyFileGrew && totalHeadTokens > maxTotalTokens) {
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
