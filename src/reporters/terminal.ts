import type { Finding, VouchReport } from '../types.js';

function useColor(): boolean {
  // Per https://no-color.org: non-empty NO_COLOR disables color
  if (Boolean(process.env['NO_COLOR'])) return false;
  if (process.env['FORCE_COLOR'] === '1') return true;
  return Boolean(process.stdout.isTTY);
}

function colorize(text: string, code: string, enabled: boolean): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function severityBadge(sev: Finding['severity'], color: boolean): string {
  if (sev === 'error') return colorize('ERROR', '1;31', color);
  if (sev === 'warning') return colorize('WARN ', '1;33', color);
  return colorize('INFO ', '1;36', color);
}

function verdictBadge(verdict: VouchReport['verdict'], color: boolean): string {
  if (verdict === 'pass') return colorize(' PASS ', '1;42;30', color);
  if (verdict === 'warn') return colorize(' WARN ', '1;43;30', color);
  return colorize(' FAIL ', '1;41;37', color);
}

export function formatTerminal(report: VouchReport): string {
  const c = useColor();
  const lines: string[] = [];

  const title = colorize(`VouchCI v${report.version}`, '1;34', c);
  const verdict = verdictBadge(report.verdict, c);
  const scoreColor = report.score >= 85 ? '1;32' : report.score >= 60 ? '1;33' : '1;31';
  const scoreStr = colorize(`${report.score}/100`, scoreColor, c);

  lines.push('');
  lines.push(`${title}  ${verdict}  Score: ${scoreStr}`);
  lines.push(
    colorize(
      `Diff: ${report.baseRef}..${report.headRef} | Files: ${report.filesAnalyzed} (+${report.linesAdded} / -${report.linesRemoved}) | ${report.durationMs}ms`,
      '2',
      c,
    ),
  );
  lines.push('');

  // Pillar 3: Agent Context & MCP Budget
  if (report.budget.files.length > 0) {
    lines.push(colorize('Agent Context & MCP Budget', '1', c));
    for (const f of report.budget.files) {
      const sign = f.deltaTokens >= 0 ? '+' : '';
      const pct = f.deltaTokens >= 0 ? `+${f.deltaPercent}%` : `${f.deltaPercent}%`;
      const secTag =
        f.securityIssues > 0
          ? colorize(` [${pluralize(f.securityIssues, 'security issue')}]`, '31', c)
          : '';
      lines.push(
        `  ${f.file} (${f.kind}): ${f.baseTokens} -> ${f.headTokens} tokens (${sign}${f.deltaTokens}, ${pct})${secTag}`,
      );
    }
    const totSign = report.budget.totalDeltaTokens >= 0 ? '+' : '';
    lines.push(
      colorize(
        `  Total: ${report.budget.totalBaseTokens} -> ${report.budget.totalHeadTokens} tokens (${totSign}${report.budget.totalDeltaTokens})`,
        report.budget.budgetExceeded ? '1;33' : '2',
        c,
      ),
    );
    lines.push('');
  }

  // Pillar 2b: Diff-Scoped Mutation Testing
  if (report.mutation.enabled) {
    lines.push(colorize('Diff-Scoped Mutation Testing', '1', c));
    if (!report.mutation.executed) {
      lines.push(colorize(`  ${report.mutation.skippedReason ?? 'Skipped.'}`, '33', c));
    } else if (!report.mutation.baselinePassed) {
      lines.push(colorize('  Baseline tests failed — mutation run skipped.', '33', c));
    } else {
      const rateColor = report.mutation.killRate >= report.mutation.minKillRate ? '32' : '31';
      lines.push(
        `  Kill Rate: ${colorize(`${report.mutation.killRate}%`, rateColor, c)} (${report.mutation.killed}/${report.mutation.totalMutants} killed, ${report.mutation.survived} survived, ${report.mutation.timeouts} timeouts)`,
      );
    }
    lines.push('');
  }

  // Findings list
  if (report.findings.length === 0) {
    lines.push(colorize('No AI slop, test-integrity issues, or agent-config risks detected.', '32', c));
    lines.push('');
    return lines.join('\n');
  }

  const errors = report.findings.filter((f) => f.severity === 'error').length;
  const warnings = report.findings.filter((f) => f.severity === 'warning').length;
  const infos = report.findings.filter((f) => f.severity === 'info').length;

  lines.push(
    colorize(
      `Findings (${pluralize(errors, 'error')}, ${pluralize(warnings, 'warning')}, ${infos} info)`,
      '1',
      c,
    ),
  );
  lines.push('');

  for (const f of report.findings) {
    const loc = f.line ? `${f.file}:${f.line}` : f.file;
    lines.push(`  ${severityBadge(f.severity, c)}  ${colorize(loc, '1', c)}  ${colorize(`[${f.ruleId}]`, '2', c)}`);
    lines.push(`         ${f.message}`);
    if (f.snippet) {
      lines.push(colorize(`         > ${f.snippet}`, '2', c));
    }
    if (f.suggestion) {
      lines.push(colorize(`         Tip: ${f.suggestion}`, '36', c));
    }
  }
  lines.push('');

  return lines.join('\n');
}
