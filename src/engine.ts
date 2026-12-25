import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AnalyzeOptions, Finding, RuleContext, RuleMeta, Verdict, VouchReport } from './types.js';
import { findConfigFolder, isIgnored, loadConfigDetailed } from './config.js';
import {
  listUntrackedFiles,
  locateInRepo,
  parseUnifiedDiff,
  readFileAtGitRef,
  readFilesAtGitRef,
  resolveGitDiff,
  revealHiddenTextFiles,
} from './git/diff.js';
import { analyzeSlop } from './analyzers/slop.js';
import { analyzeTestHonesty } from './analyzers/test-honesty.js';
import { analyzeAgentBudget, classifyAgentFile } from './analyzers/agent-budget.js';
import { analyzeGateConfig } from './analyzers/gate-config.js';
import { runDiffScopedMutationTesting } from './analyzers/mutation.js';
import { redactSecrets } from './security/redact.js';

function getPackageVersion(): string {
  try {
    const dir = dirname(fileURLToPath(import.meta.url));
    const pkgPath = resolve(dir, '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? '0.1.1';
  } catch {
    return '0.1.1';
  }
}

export const VERSION = getPackageVersion();

export const BUILTIN_RULES: RuleMeta[] = [
  { id: 'slop/empty-catch', pillar: 'slop', description: 'Detects empty catch/except blocks and swallowed Promise .catch(() => {}) handlers.' },
  { id: 'slop/hollow-function', pillar: 'slop', description: 'Detects empty stub functions, TODO returns, and NotImplemented throws.' },
  { id: 'slop/type-escape', pillar: 'slop', description: 'Detects added `any` casts/annotations, `@ts-ignore`, `@ts-nocheck`, and unexplained `@ts-expect-error`.' },
  { id: 'slop/lint-suppression', pillar: 'slop', description: 'Detects added eslint-disable, biome-ignore, noqa, or nolint suppressions.' },
  { id: 'slop/debugger', pillar: 'slop', description: 'Detects leftover `debugger` statements in added lines.' },
  { id: 'slop/console-log', pillar: 'slop', description: 'Detects stray `console.log()` calls added to application source files.' },
  { id: 'security/hardcoded-secret', pillar: 'security', description: 'Detects hardcoded AWS, GitHub, Anthropic, OpenAI, Google, Stripe, Slack, and private key secrets.' },
  { id: 'test-honesty/test-skipped', pillar: 'test-honesty', description: 'Detects newly skipped tests (`.skip`, `xit`, `t.skip()`, `@pytest.mark.skip`, `t.Skip`, `#[ignore]`).' },
  { id: 'test-honesty/test-focused', pillar: 'test-honesty', description: 'Detects focused tests (`.only`, `fit`, `fdescribe`) that disable sibling tests.' },
  { id: 'test-honesty/empty-test', pillar: 'test-honesty', description: 'Detects newly added test blocks with zero assertions.' },
  { id: 'test-honesty/tautological-assertion', pillar: 'test-honesty', description: 'Detects always-true assertions like `expect(true).toBe(true)`, `assert.ok(true)`, or `assert True`.' },
  { id: 'test-honesty/assertion-removed', pillar: 'test-honesty', description: 'Detects modified, renamed, or deleted test files that drop net assertions without replacement.' },
  { id: 'agent-budget/token-bloat', pillar: 'agent-budget', description: 'Flags excessive token growth in CLAUDE.md, AGENTS.md, rules, skills, and MCP configs.' },
  { id: 'agent-budget/mcp-invalid-json', pillar: 'agent-budget', description: 'Flags malformed JSON/JSONC in MCP configuration files.' },
  { id: 'security/mcp-dangerous-command', pillar: 'security', description: 'Flags MCP servers invoking raw shells or destructive/remote-exec commands.' },
  { id: 'security/mcp-unpinned-package', pillar: 'security', description: 'Flags unpinned npx/uvx/bunx packages in MCP configs.' },
  { id: 'security/mcp-broad-filesystem', pillar: 'security', description: 'Flags MCP servers granted root, home, or system directory filesystem access.' },
  { id: 'security/mcp-hardcoded-secret', pillar: 'security', description: 'Flags hardcoded credentials inside MCP `env` blocks or HTTP headers.' },
  { id: 'security/mcp-insecure-url', pillar: 'security', description: 'Flags non-localhost remote MCP endpoints using unencrypted `http://`.' },
  { id: 'security/gate-weakened', pillar: 'security', description: 'Flags changes to the VouchCI config that make it check less (new ignore patterns, rules off, lower `failOn`).' },
  { id: 'security/prompt-injection', pillar: 'security', description: 'Detects hidden Unicode control/bidi/Tag chars and prompt-injection directives in agent files.' },
  { id: 'mutation/surviving-mutant', pillar: 'mutation', description: 'Flags mutated expressions in changed JS/TS lines that failed to break unit tests.' },
  { id: 'mutation/low-kill-rate', pillar: 'mutation', description: 'Fails when diff-scoped mutation kill rate falls below configured minimum.' },
  { id: 'mutation/baseline-failed', pillar: 'mutation', description: 'Warns when the baseline test suite fails before mutation testing begins.' },
];

function applyRuleOverrides(
  findings: Finding[],
  ruleConfig: Record<string, 'off' | 'info' | 'warning' | 'error'>,
): Finding[] {
  const filtered: Finding[] = [];
  for (const f of findings) {
    const override = Object.hasOwn(ruleConfig, f.ruleId) ? ruleConfig[f.ruleId] : undefined;
    if (override === 'off') continue;
    filtered.push(override ? { ...f, severity: override } : f);
  }
  return filtered;
}

function sanitizeFindings(findings: Finding[]): Finding[] {
  return findings.map((f) => ({
    ...f,
    message: redactSecrets(f.message),
    ...(f.snippet !== undefined ? { snippet: redactSecrets(f.snippet) } : {}),
  }));
}

function computeScore(findings: Finding[]): number {
  let penalty = 0;
  for (const f of findings) {
    if (f.severity === 'error') penalty += 15;
    else if (f.severity === 'warning') penalty += 5;
    else penalty += 1;
  }
  return Math.max(0, 100 - penalty);
}

function computeVerdict(findings: Finding[], failOn: 'error' | 'warning' | 'never'): Verdict {
  const hasError = findings.some((f) => f.severity === 'error');
  const hasWarning = findings.some((f) => f.severity === 'warning');

  if (failOn === 'error' && hasError) return 'fail';
  if (failOn === 'warning' && (hasError || hasWarning)) return 'fail';
  if (hasError || hasWarning) return 'warn';
  return 'pass';
}

function nameFiles(paths: string[]): string {
  const shown = paths.slice(0, 5).join(', ');
  return paths.length > 5 ? `${shown} and ${paths.length - 5} more` : shown;
}

/** Tells whether a file is of a kind that the rules read. */
function isCheckedFile(path: string): boolean {
  return /\.(?:[cm]?[jt]sx?|py|go|rs)$/i.test(path) || classifyAgentFile(path) !== null;
}

function warnAboutUntrackedFiles(repoRoot: string, ignore: string[]): void {
  const untracked = listUntrackedFiles(repoRoot).filter(
    (p) => isCheckedFile(p) && !isIgnored(p, ignore),
  );
  if (untracked.length > 0) {
    console.error(
      `VouchCI warning: git does not follow ${nameFiles(untracked)} yet, so ${untracked.length === 1 ? 'it was' : 'they were'} not checked. Run \`git add\` first.`,
    );
  }
}

export async function analyze(options: AnalyzeOptions = {}): Promise<VouchReport> {
  const startTime = Date.now();
  const cwd = options.cwd ?? process.cwd();
  // Git names files from the root of the repository, whatever folder VouchCI runs in
  const place = locateInRepo(cwd);
  const repoRoot = place?.root ?? cwd;
  const configFolder = findConfigFolder(repoRoot, place?.folder ?? '');
  const loaded = loadConfigDetailed(resolve(repoRoot, configFolder), options.config);
  const config = loaded.config;

  for (const warn of loaded.warnings) {
    console.error(`VouchCI config warning: ${warn}`);
  }

  let testCommandFromRepoConfig = loaded.testCommandFromRepoConfig;

  if (options.mutate !== undefined) {
    config.mutation.enabled = options.mutate;
  }
  if (options.testCommand !== undefined) {
    config.mutation.testCommand = options.testCommand;
    testCommandFromRepoConfig = false;
  }
  if (options.failOn !== undefined) {
    config.failOn = options.failOn;
  }

  let rawDiff: string;
  let baseRef: string;
  let headRef: string;
  let resolvedBaseRef: string;
  let range: string[] | null = null;

  if (options.rawDiff !== undefined) {
    rawDiff = options.rawDiff;
    baseRef = options.base ?? 'base';
    headRef = options.head ?? 'head';
    resolvedBaseRef = baseRef;
  } else {
    const resolved = resolveGitDiff({
      cwd: repoRoot,
      base: options.base,
      head: options.head,
      staged: options.staged,
    });
    rawDiff = resolved.rawDiff;
    baseRef = resolved.baseRef;
    headRef = resolved.headRef;
    resolvedBaseRef = resolved.resolvedBaseRef;
    range = resolved.range;
  }

  const headCache = new Map<string, string | null>();
  const baseCache = new Map<string, string | null>();

  const readHeadFile = (filePath: string): string | null => {
    if (!headCache.has(filePath)) {
      headCache.set(filePath, readFileAtGitRef(repoRoot, headRef, filePath));
    }
    return headCache.get(filePath) ?? null;
  };

  const readBaseFile = (filePath: string): string | null => {
    if (!baseCache.has(filePath)) {
      baseCache.set(filePath, readFileAtGitRef(repoRoot, resolvedBaseRef, filePath));
    }
    return baseCache.get(filePath) ?? null;
  };

  let allDiffFiles = parseUnifiedDiff(rawDiff);
  if (range !== null) {
    allDiffFiles = revealHiddenTextFiles(repoRoot, range, allDiffFiles, (f) =>
      isIgnored(f.path, config.ignore)
        ? null
        : f.status === 'deleted'
          ? readBaseFile(f.path)
          : readHeadFile(f.path),
    );
  }
  const files = allDiffFiles.filter((f) => !isIgnored(f.path, config.ignore));

  const toRead = files.filter((f) => f.status !== 'deleted' && !f.isBinary && isCheckedFile(f.path)).map((f) => f.path);
  for (const [path, content] of readFilesAtGitRef(repoRoot, headRef, toRead)) headCache.set(path, content);

  const linesAdded = files.reduce((acc, f) => acc + f.addedLineNumbers.size, 0);
  const linesRemoved = files.reduce((acc, f) => acc + f.removedLineNumbers.size, 0);

  const comparesRefs = options.base !== undefined || options.head !== undefined || Boolean(process.env['GITHUB_BASE_REF']);
  if (range !== null && !comparesRefs && !options.staged) {
    warnAboutUntrackedFiles(repoRoot, config.ignore);
  }

  const ctx: RuleContext = {
    cwd,
    repoRoot,
    files,
    config,
    readHeadFile,
    readBaseFile,
  };

  // Run all 4 pillars + custom plugins
  const rawFindings: Finding[] = [];
  rawFindings.push(...analyzeSlop(ctx));
  rawFindings.push(...analyzeTestHonesty(ctx));

  const budgetResult = analyzeAgentBudget(ctx);
  rawFindings.push(...budgetResult.findings);

  const mutationResult = await runDiffScopedMutationTesting(ctx, {
    testCommandFromRepoConfig,
    trustConfig: options.trustConfig ?? false,
  });
  rawFindings.push(...mutationResult.findings);

  const customRules: RuleMeta[] = [];
  for (const plugin of config.plugins) {
    customRules.push({
      id: plugin.id,
      pillar: plugin.pillar ?? 'slop',
      description: plugin.description ?? plugin.id,
    });
    try {
      const pluginFindings = await plugin.run(ctx);
      if (Array.isArray(pluginFindings)) {
        rawFindings.push(...pluginFindings);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`VouchCI plugin "${plugin.id}" failed: ${msg}`);
    }
  }

  const unread = files.filter(
    (f) => f.status !== 'deleted' && !f.isBinary && headCache.has(f.path) && headCache.get(f.path) === null,
  );
  if (unread.length > 0) {
    console.error(
      `VouchCI warning: could not read ${nameFiles(unread.map((f) => f.path))} at "${headRef}", so only the lines of the diff were checked there.`,
    );
  }

  const overridden = applyRuleOverrides(rawFindings, config.rules);
  // Added after the overrides, because these findings are about them
  overridden.push(
    ...analyzeGateConfig(allDiffFiles, configFolder, readBaseFile, readHeadFile),
  );
  const findings = sanitizeFindings(overridden);

  // Populate accurate per-file securityIssues count AFTER applying rule overrides
  for (const delta of budgetResult.summary.files) {
    delta.securityIssues = findings.filter(
      (f) => f.file === delta.file && f.pillar === 'security',
    ).length;
  }

  // Deterministic ordering: errors first, then warnings, then info; then by file & line
  const sevOrder = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => {
    if (sevOrder[a.severity] !== sevOrder[b.severity]) {
      return sevOrder[a.severity] - sevOrder[b.severity];
    }
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    return (a.line ?? 0) - (b.line ?? 0);
  });

  const score = computeScore(findings);
  const verdict = computeVerdict(findings, config.failOn);

  return {
    version: VERSION,
    timestamp: new Date().toISOString(),
    baseRef,
    headRef,
    filesAnalyzed: files.length,
    linesAdded,
    linesRemoved,
    score,
    verdict,
    findings,
    budget: budgetResult.summary,
    mutation: mutationResult.summary,
    ...(customRules.length > 0 ? { customRules } : {}),
    durationMs: Date.now() - startTime,
  };
}
