import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FailOn, RuleLevel, RulePlugin, VouchConfig } from './types.js';

export const DEFAULT_CONFIG: VouchConfig = {
  ignore: [
    '**/node_modules/**',
    '**/dist/**',
    '**/build/**',
    '**/coverage/**',
    '**/.git/**',
    '**/*.lock',
    '**/package-lock.json',
    '**/pnpm-lock.yaml',
    '**/yarn.lock',
    '**/*.min.js',
    '**/*.min.css',
    '**/*.map',
  ],
  failOn: 'error',
  rules: {},
  budget: {
    maxAddedTokens: 2000,
    maxPercentIncrease: 50,
    maxTotalTokens: 16000,
  },
  mutation: {
    enabled: false,
    maxMutants: 15,
    timeoutMs: 15000,
    minKillRate: 70,
  },
  plugins: [],
};

export const CONFIG_FILENAMES = ['vouchci.config.json', '.vouchcirc.json', '.vouchci.json'];

function isValidFailOn(value: unknown): value is FailOn {
  return value === 'error' || value === 'warning' || value === 'never';
}

function isValidRuleLevel(value: unknown): value is RuleLevel {
  return value === 'off' || value === 'info' || value === 'warning' || value === 'error';
}

function isValidPlugin(value: unknown): value is RulePlugin {
  if (!value || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  return typeof p['id'] === 'string' && typeof p['run'] === 'function';
}

export interface LoadedConfigResult {
  config: VouchConfig;
  warnings: string[];
  testCommandFromRepoConfig: boolean;
}

function parseConfigText(name: string, raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in ${name}: ${msg}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid configuration in ${name}: root value must be a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function cloneDefaults(): VouchConfig {
  return {
    ignore: [...DEFAULT_CONFIG.ignore],
    failOn: DEFAULT_CONFIG.failOn,
    rules: { ...DEFAULT_CONFIG.rules },
    budget: { ...DEFAULT_CONFIG.budget },
    mutation: { ...DEFAULT_CONFIG.mutation },
    plugins: [],
  };
}

/** The settings that the first config file with a text gives; `texts` are in the order of `CONFIG_FILENAMES`. */
export function resolveRepoConfig(texts: Array<string | null>): VouchConfig {
  const config = cloneDefaults();
  const index = texts.findIndex((text) => text !== null);
  if (index !== -1) {
    applyPartialConfig(config, parseConfigText(CONFIG_FILENAMES[index]!, texts[index]!), [], true);
  }
  return config;
}

/**
 * The nearest folder with a config file, from `folder` up to the root of the repository.
 * Both `folder` and the result are relative to the root, and `''` is the root itself.
 */
export function findConfigFolder(repoRoot: string, folder: string): string {
  const parts = folder.split('/').filter(Boolean);
  for (; parts.length > 0; parts.pop()) {
    const dir = resolve(repoRoot, ...parts);
    if (CONFIG_FILENAMES.some((name) => existsSync(resolve(dir, name)))) break;
  }
  return parts.join('/');
}

export function loadConfigDetailed(
  cwd: string,
  overrides?: Partial<VouchConfig>,
): LoadedConfigResult {
  let fileConfig: Record<string, unknown> = {};
  const warnings: string[] = [];

  for (const name of CONFIG_FILENAMES) {
    const fullPath = resolve(cwd, name);
    if (existsSync(fullPath)) {
      fileConfig = parseConfigText(name, readFileSync(fullPath, 'utf8'));
      break;
    }
  }

  const merged = cloneDefaults();

  applyPartialConfig(merged, fileConfig, warnings, true);
  const testCommandFromRepoConfig = typeof merged.mutation.testCommand === 'string';

  if (overrides) {
    const prevCmd = merged.mutation.testCommand;
    applyPartialConfig(merged, overrides as Record<string, unknown>, warnings, false);
    const overriddenCmd =
      overrides.mutation &&
      typeof overrides.mutation.testCommand === 'string' &&
      overrides.mutation.testCommand.trim().length > 0;
    return {
      config: merged,
      warnings,
      testCommandFromRepoConfig: overriddenCmd ? false : testCommandFromRepoConfig && merged.mutation.testCommand === prevCmd,
    };
  }

  return { config: merged, warnings, testCommandFromRepoConfig };
}

export function loadConfig(cwd: string, overrides?: Partial<VouchConfig>): VouchConfig {
  return loadConfigDetailed(cwd, overrides).config;
}

function applyPartialConfig(
  target: VouchConfig,
  src: Record<string, unknown>,
  warnings: string[],
  isFromRepoFile: boolean,
): void {
  if (src['ignore'] !== undefined) {
    if (Array.isArray(src['ignore'])) {
      const validStrings = src['ignore'].filter((x): x is string => typeof x === 'string' && x.length <= 256);
      target.ignore = Array.from(new Set([...target.ignore, ...validStrings]));
    } else {
      warnings.push('Ignoring invalid config field "ignore" (expected string array).');
    }
  }

  if (src['failOn'] !== undefined) {
    if (isValidFailOn(src['failOn'])) {
      target.failOn = src['failOn'];
    } else {
      warnings.push(`Ignoring invalid "failOn" value "${String(src['failOn'])}" (expected error | warning | never).`);
    }
  }

  if (src['rules'] !== undefined) {
    if (src['rules'] && typeof src['rules'] === 'object' && !Array.isArray(src['rules'])) {
      for (const [ruleId, level] of Object.entries(src['rules'] as Record<string, unknown>)) {
        if (isValidRuleLevel(level)) {
          target.rules[ruleId] = level;
        } else {
          warnings.push(`Ignoring invalid severity "${String(level)}" for rule "${ruleId}".`);
        }
      }
    } else {
      warnings.push('Ignoring invalid config field "rules" (expected object).');
    }
  }

  if (src['budget'] !== undefined && src['budget'] && typeof src['budget'] === 'object' && !Array.isArray(src['budget'])) {
    const b = src['budget'] as Record<string, unknown>;
    if (typeof b['maxAddedTokens'] === 'number' && Number.isFinite(b['maxAddedTokens']) && b['maxAddedTokens'] >= 0) {
      target.budget.maxAddedTokens = Math.floor(b['maxAddedTokens']);
    }
    if (typeof b['maxPercentIncrease'] === 'number' && Number.isFinite(b['maxPercentIncrease']) && b['maxPercentIncrease'] >= 0) {
      target.budget.maxPercentIncrease = Math.floor(b['maxPercentIncrease']);
    }
    if (typeof b['maxTotalTokens'] === 'number' && Number.isFinite(b['maxTotalTokens']) && b['maxTotalTokens'] >= 0) {
      target.budget.maxTotalTokens = Math.floor(b['maxTotalTokens']);
    }
  }

  if (src['mutation'] !== undefined && src['mutation'] && typeof src['mutation'] === 'object' && !Array.isArray(src['mutation'])) {
    const m = src['mutation'] as Record<string, unknown>;
    if (typeof m['enabled'] === 'boolean') {
      // Security: never let an untrusted repo config file silently enable shell command execution
      if (!isFromRepoFile) {
        target.mutation.enabled = m['enabled'];
      } else if (m['enabled']) {
        warnings.push('Config sets "mutation.enabled: true", but mutation testing requires explicit CLI opt-in (--mutate) for safety.');
      }
    }
    if (typeof m['testCommand'] === 'string' && m['testCommand'].trim().length > 0) {
      target.mutation.testCommand = m['testCommand'].trim();
    }
    if (typeof m['maxMutants'] === 'number' && Number.isFinite(m['maxMutants']) && m['maxMutants'] > 0) {
      target.mutation.maxMutants = Math.min(Math.floor(m['maxMutants']), 200);
    }
    if (typeof m['timeoutMs'] === 'number' && Number.isFinite(m['timeoutMs'])) {
      if (m['timeoutMs'] >= 1000) {
        target.mutation.timeoutMs = Math.floor(m['timeoutMs']);
      } else {
        warnings.push(`Ignoring "mutation.timeoutMs" (${m['timeoutMs']}): minimum is 1000ms.`);
      }
    }
    if (typeof m['minKillRate'] === 'number' && Number.isFinite(m['minKillRate'])) {
      if (m['minKillRate'] >= 0 && m['minKillRate'] <= 100) {
        target.mutation.minKillRate = m['minKillRate'];
      } else {
        warnings.push(`Ignoring "mutation.minKillRate" (${m['minKillRate']}): must be between 0 and 100.`);
      }
    }
  }

  if (Array.isArray(src['plugins'])) {
    target.plugins = src['plugins'].filter(isValidPlugin);
  }
}

export function normalizePosixPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Matches a single path segment (no `/`) against a segment pattern containing `*` and `?`.
 * Runs in O(n * m) worst-case time — completely immune to ReDoS.
 */
function matchSegment(seg: string, pat: string): boolean {
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < seg.length) {
    if (pi < pat.length && (pat[pi] === '?' || pat[pi] === seg[si])) {
      si += 1;
      pi += 1;
    } else if (pi < pat.length && pat[pi] === '*') {
      starIdx = pi;
      matchIdx = si;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < pat.length && pat[pi] === '*') {
    pi += 1;
  }
  return pi === pat.length;
}

/**
 * Polynomial-time O(S * P) glob matcher supporting `*`, `?`, and `**` path segments.
 * Immune to exponential regex backtracking (ReDoS).
 */
export function matchesGlob(filePath: string, pattern: string): boolean {
  const fileSegs = normalizePosixPath(filePath).split('/').filter((s) => s.length > 0);
  const rawPatSegs = normalizePosixPath(pattern).split('/').filter((s) => s.length > 0);

  // Collapse consecutive `**` segments
  const patSegs: string[] = [];
  for (const seg of rawPatSegs) {
    if (seg === '**' && patSegs[patSegs.length - 1] === '**') continue;
    patSegs.push(seg);
  }

  const m = fileSegs.length;
  const n = patSegs.length;
  const dp: boolean[][] = Array.from({ length: m + 1 }, () => Array<boolean>(n + 1).fill(false));
  dp[0]![0] = true;

  for (let j = 1; j <= n; j++) {
    if (patSegs[j - 1] === '**') {
      dp[0]![j] = dp[0]![j - 1]!;
    }
  }

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const p = patSegs[j - 1]!;
      if (p === '**') {
        dp[i]![j] = dp[i]![j - 1]! || dp[i - 1]![j]!;
      } else if (matchSegment(fileSegs[i - 1]!, p)) {
        dp[i]![j] = dp[i - 1]![j - 1]!;
      }
    }
  }

  return dp[m]![n]!;
}

export function isIgnored(filePath: string, patterns: string[]): boolean {
  return patterns.some((pattern) => matchesGlob(filePath, pattern));
}
