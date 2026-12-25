import { CONFIG_FILENAMES, resolveRepoConfig } from '../config.js';
import type { DiffFile, Finding, RuleLevel, VouchConfig } from '../types.js';

const STRICTNESS: Record<RuleLevel, number> = { off: 0, info: 1, warning: 2, error: 3 };

/** Rules that report errors when no config says otherwise, so that `warning` lowers them. */
const ERROR_BY_DEFAULT = new Set([
  'slop/empty-catch',
  'slop/debugger',
  'security/hardcoded-secret',
  'test-honesty/test-skipped',
  'test-honesty/test-focused',
  'test-honesty/tautological-assertion',
  'agent-budget/mcp-invalid-json',
  'security/mcp-dangerous-command',
  'security/mcp-broad-filesystem',
  'security/mcp-hardcoded-secret',
  'security/mcp-insecure-url',
  'security/prompt-injection',
  'mutation/low-kill-rate',
]);

function ruleStrictness(ruleId: string, level: RuleLevel | undefined): number {
  if (level !== undefined) return STRICTNESS[level];
  if (ruleId === 'slop/console-log') return STRICTNESS.info;
  return ERROR_BY_DEFAULT.has(ruleId) ? STRICTNESS.error : STRICTNESS.warning;
}

/** Lists, in words, each way in which `after` checks less than `before`. */
export function describeWeakening(before: VouchConfig, after: VouchConfig): string[] {
  const changes: string[] = [];

  const newlyIgnored = after.ignore.filter((p) => !before.ignore.includes(p));
  if (newlyIgnored.length > 0) {
    const shown = newlyIgnored.slice(0, 5).map((p) => `\`${p}\``);
    changes.push(`ignores ${shown.join(', ')}${newlyIgnored.length > 5 ? ` and ${newlyIgnored.length - 5} more` : ''}`);
  }

  const failOnStrictness = { never: 0, error: 1, warning: 2 };
  if (failOnStrictness[after.failOn] < failOnStrictness[before.failOn]) {
    changes.push(`lowers \`failOn\` from \`${before.failOn}\` to \`${after.failOn}\``);
  }

  for (const ruleId of new Set([...Object.keys(before.rules), ...Object.keys(after.rules)])) {
    const level = after.rules[ruleId];
    if (ruleStrictness(ruleId, level) < ruleStrictness(ruleId, before.rules[ruleId])) {
      changes.push(level === 'off' ? `turns \`${ruleId}\` off` : `lowers \`${ruleId}\` to \`${level ?? 'its default'}\``);
    }
  }

  for (const key of ['maxAddedTokens', 'maxPercentIncrease', 'maxTotalTokens'] as const) {
    if (after.budget[key] > before.budget[key]) {
      changes.push(`raises \`budget.${key}\` from ${before.budget[key]} to ${after.budget[key]}`);
    }
  }
  if (after.mutation.minKillRate < before.mutation.minKillRate) {
    changes.push(
      `lowers \`mutation.minKillRate\` from ${before.mutation.minKillRate} to ${after.mutation.minKillRate}`,
    );
  }

  return changes;
}

/**
 * The config is part of the diff that it judges, so a change to it can switch off the checks that would have failed.
 * That may be right, but a reviewer must see it.
 *
 * @param files all files of the diff, also those that the new config ignores
 * @param configFolder folder of the config inside the repository, `''` for its root
 */
export function analyzeGateConfig(
  files: DiffFile[],
  configFolder: string,
  readBaseFile: (path: string) => string | null,
  readHeadFile: (path: string) => string | null,
): Finding[] {
  const paths = CONFIG_FILENAMES.map((name) => (configFolder ? `${configFolder}/${name}` : name));
  const changed = files.find((f) => paths.includes(f.path) || (f.oldPath !== undefined && paths.includes(f.oldPath)));
  if (!changed) return [];

  let before: VouchConfig;
  let after: VouchConfig;
  try {
    before = resolveRepoConfig(paths.map(readBaseFile));
    after = resolveRepoConfig(paths.map(readHeadFile));
  } catch {
    // A config that is not JSON stops the run where it is loaded
    return [];
  }

  // The config that was in force decides whether this may be reported, not the one under review
  if (before.rules['security/gate-weakened'] === 'off') return [];

  const changes = describeWeakening(before, after);
  if (changes.length === 0) return [];
  return [
    {
      ruleId: 'security/gate-weakened',
      pillar: 'security',
      severity: before.rules['security/gate-weakened'] ?? 'warning',
      file: changed.path,
      message: `This change makes VouchCI check less: it ${changes.join('; ')}.`,
      suggestion: 'Confirm that a person wants this, and look at the rest of the diff as if the old config still applied.',
    },
  ];
}
