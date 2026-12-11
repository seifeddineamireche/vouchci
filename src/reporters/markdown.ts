import type { Finding, Pillar, VouchReport } from '../types.js';

export const STICKY_COMMENT_MARKER = '<!-- vouchci:report -->';
const MAX_COMMENT_LENGTH = 64_000;

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/**
 * Escapes untrusted PR strings for Markdown table cells and prevents HTML/link injection.
 */
function escapeMd(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/`/g, '\\`')
    .replace(/\*/g, '\\*')
    .replace(/_/g, '\\_')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\r?\n/g, ' ');
}

/**
 * Wraps untrusted text safely inside an inline Markdown code span.
 */
function inlineCode(text: string): string {
  const flat = text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
  const maxBackticks = Math.max(0, ...(flat.match(/`+/g) ?? []).map((m) => m.length));
  const fence = '`'.repeat(maxBackticks + 1);
  const pad = flat.startsWith('`') || flat.endsWith('`') || flat.startsWith(' ') || flat.endsWith(' ') ? ' ' : '';
  return `${fence}${pad}${flat}${pad}${fence}`;
}

function pillarStatus(findings: Finding[], pillar: Pillar): string {
  const matching = findings.filter((f) => f.pillar === pillar);
  const errors = matching.filter((f) => f.severity === 'error').length;
  const warnings = matching.filter((f) => f.severity === 'warning').length;
  if (errors > 0) {
    return `❌ ${pluralize(errors, 'error')}${warnings > 0 ? `, ${pluralize(warnings, 'warning')}` : ''}`;
  }
  if (warnings > 0) return `⚠️ ${pluralize(warnings, 'warning')}`;
  if (matching.length > 0) return `ℹ️ ${matching.length} info`;
  return '✅ Clean';
}

function verdictHeader(report: VouchReport): string {
  if (report.verdict === 'pass') return `### 🛡️ VouchCI Verification — ✅ PASS (${report.score}/100)`;
  if (report.verdict === 'warn') return `### 🛡️ VouchCI Verification — ⚠️ WARN (${report.score}/100)`;
  return `### 🛡️ VouchCI Verification — ❌ FAIL (${report.score}/100)`;
}

function formatMutationStatus(report: VouchReport): string {
  const hasMutationError = report.findings.some((f) => f.pillar === 'mutation' && f.severity === 'error');
  if (!report.mutation.enabled) {
    return '⏭️ Disabled (`--mutate`)';
  }
  if (!report.mutation.executed) {
    return `⏭️ Skipped (${escapeMd(report.mutation.skippedReason ?? 'no eligible changes')})`;
  }
  if (!report.mutation.baselinePassed) {
    return '⚠️ Baseline Failed';
  }
  if (hasMutationError) {
    return `❌ ${report.mutation.killRate}% killed (${report.mutation.survived} survived)`;
  }
  if (report.mutation.survived > 0) {
    return `⚠️ ${report.mutation.killRate}% killed (${report.mutation.survived} survived)`;
  }
  return `✅ ${report.mutation.killRate}% killed (${report.mutation.killed}/${report.mutation.totalMutants})`;
}

export function formatMarkdown(report: VouchReport): string {
  const lines: string[] = [];

  lines.push(STICKY_COMMENT_MARKER);
  lines.push(verdictHeader(report));
  lines.push('');
  lines.push(
    `> Analyzed **${report.filesAnalyzed}** file${report.filesAnalyzed === 1 ? '' : 's'} (\`+${report.linesAdded}\` / \`-${report.linesRemoved}\`) in **${report.durationMs}ms** — Zero LLM cost.`,
  );
  lines.push('');

  lines.push('| Verification Gate | Status |');
  lines.push('| :--- | :--- |');
  lines.push(`| **AI-Slop & Structural Checks** | ${pillarStatus(report.findings, 'slop')} |`);
  lines.push(`| **Test Honesty & Integrity** | ${pillarStatus(report.findings, 'test-honesty')} |`);
  lines.push(`| **Diff-Scoped Mutation Testing** | ${formatMutationStatus(report)} |`);
  lines.push(`| **Agent Context & MCP Budget** | ${pillarStatus(report.findings, 'agent-budget')} |`);
  lines.push(`| **Security & Prompt Injection** | ${pillarStatus(report.findings, 'security')} |`);
  lines.push('');

  // Agent Context & MCP Token Delta Table
  if (report.budget.files.length > 0) {
    lines.push('#### 📊 Agent Context & MCP Token Budget');
    lines.push('');
    lines.push('| File | Type | Base Tokens | Head Tokens | Delta | Security |');
    lines.push('| :--- | :--- | ---: | ---: | ---: | :---: |');
    for (const f of report.budget.files) {
      const sign = f.deltaTokens >= 0 ? '+' : '';
      const pct = f.deltaTokens >= 0 ? `+${f.deltaPercent}%` : `${f.deltaPercent}%`;
      const sec = f.securityIssues > 0 ? `❌ ${f.securityIssues}` : '✅';
      lines.push(
        `| ${inlineCode(f.file)} | ${f.kind} | ${f.baseTokens.toLocaleString('en-US')} | ${f.headTokens.toLocaleString('en-US')} | ${sign}${f.deltaTokens.toLocaleString('en-US')} (${pct}) | ${sec} |`,
      );
    }
    lines.push('');
  }

  // Findings Details
  if (report.findings.length > 0) {
    const errors = report.findings.filter((f) => f.severity === 'error').length;
    const warnings = report.findings.filter((f) => f.severity === 'warning').length;
    const infos = report.findings.filter((f) => f.severity === 'info').length;

    const openAttr = errors > 0 ? ' open' : '';
    lines.push(`<details${openAttr}>`);
    lines.push(
      `<summary><strong>Findings (${pluralize(errors, 'error')}, ${pluralize(warnings, 'warning')}, ${infos} info)</strong></summary>`,
    );
    lines.push('');
    lines.push('| Severity | Location | Rule | Details |');
    lines.push('| :---: | :--- | :--- | :--- |');

    const maxDisplay = 50;
    for (const f of report.findings.slice(0, maxDisplay)) {
      const icon = f.severity === 'error' ? '❌' : f.severity === 'warning' ? '⚠️' : 'ℹ️';
      const loc = f.line ? inlineCode(`${f.file}:${f.line}`) : inlineCode(f.file);
      const tip = f.suggestion ? ` — *${escapeMd(f.suggestion)}*` : '';
      lines.push(`| ${icon} | ${loc} | ${inlineCode(f.ruleId)} | ${escapeMd(f.message)}${tip} |`);
    }

    if (report.findings.length > maxDisplay) {
      lines.push('');
      lines.push(`*...and ${report.findings.length - maxDisplay} more findings omitted.*`);
    }
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }

  // Diff-Scoped Mutation Details
  if (report.mutation.executed && report.mutation.mutants.length > 0) {
    lines.push('<details>');
    lines.push(
      `<summary><strong>Mutation Testing Details (${report.mutation.killed}/${report.mutation.totalMutants} killed — ${report.mutation.killRate}%)</strong></summary>`,
    );
    lines.push('');
    lines.push('| Outcome | Location | Operator | Mutation | Time |');
    lines.push('| :---: | :--- | :--- | :--- | ---: |');
    for (const m of report.mutation.mutants) {
      const badge =
        m.outcome === 'killed'
          ? '✅ Killed'
          : m.outcome === 'timeout'
            ? '⏱️ Timeout (Killed)'
            : m.outcome === 'error'
              ? '⚠️ Runner Error'
              : '❌ Survived';
      lines.push(
        `| ${badge} | ${inlineCode(`${m.file}:${m.line}`)} | ${escapeMd(m.operator)} | ${inlineCode(m.original)} → ${inlineCode(m.mutated)} | ${m.durationMs}ms |`,
      );
    }
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }

  const footer = `\n---\n<sub>Verified by <a href="https://github.com/seifeddineamireche/vouchci">VouchCI</a> v${report.version} • Deterministic, Zero-LLM-Cost PR Gate</sub>`;
  let body = lines.join('\n') + footer;

  if (body.length > MAX_COMMENT_LENGTH) {
    const notice = '\n\n*(Report truncated to fit GitHub comment size limit. Run `npx vouchci` locally for full details.)*';
    body = body.slice(0, MAX_COMMENT_LENGTH - notice.length - footer.length) + notice + footer;
  }

  return body;
}
