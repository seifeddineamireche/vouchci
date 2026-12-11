import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import type { DiffFile, Finding, MutantRecord, MutationSummary, RuleContext } from '../types.js';
import { resolveSafeRepoPath } from '../security/redact.js';

const JS_TS_SOURCE_EXT = /\.[cm]?[jt]sx?$/i;
const TEST_FILE_PATTERN =
  /(?:^|\/)(?:__tests__|tests?|spec)\/|(?:^|\/)(?:test|spec)\.[cm]?[jt]sx?$|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

const SENSITIVE_ENV_VARS = [
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'ACTIONS_RUNTIME_TOKEN',
];

export interface MutantCandidate {
  file: string;
  line: number;
  start: number;
  end: number;
  operator: string;
  original: string;
  mutated: string;
}

const BINARY_MUTATIONS: Partial<Record<ts.SyntaxKind, { label: string; replacement: string }>> = {
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: { label: 'EqualityFlip', replacement: '!==' },
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: { label: 'EqualityFlip', replacement: '===' },
  [ts.SyntaxKind.EqualsEqualsToken]: { label: 'EqualityFlip', replacement: '!=' },
  [ts.SyntaxKind.ExclamationEqualsToken]: { label: 'EqualityFlip', replacement: '==' },
  [ts.SyntaxKind.GreaterThanToken]: { label: 'BoundaryShift', replacement: '>=' },
  [ts.SyntaxKind.LessThanToken]: { label: 'BoundaryShift', replacement: '<=' },
  [ts.SyntaxKind.GreaterThanEqualsToken]: { label: 'BoundaryShift', replacement: '>' },
  [ts.SyntaxKind.LessThanEqualsToken]: { label: 'BoundaryShift', replacement: '<' },
  [ts.SyntaxKind.AmpersandAmpersandToken]: { label: 'LogicalFlip', replacement: '||' },
  [ts.SyntaxKind.BarBarToken]: { label: 'LogicalFlip', replacement: '&&' },
};

function getScriptKind(filePath: string): ts.ScriptKind {
  if (/\.tsx$/i.test(filePath)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(filePath)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function isInsideTypeNode(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isTypeNode(cur) || ts.isTypeAliasDeclaration(cur) || ts.isInterfaceDeclaration(cur)) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

export function discoverDiffMutants(file: DiffFile, content: string): MutantCandidate[] {
  const candidates: MutantCandidate[] = [];
  if (file.status === 'deleted' || file.isBinary) return candidates;
  if (!JS_TS_SOURCE_EXT.test(file.path) || TEST_FILE_PATTERN.test(file.path)) return candidates;

  const sf = ts.createSourceFile(file.path, content, ts.ScriptTarget.Latest, true, getScriptKind(file.path));

  function visit(node: ts.Node): void {
    if (ts.isBinaryExpression(node)) {
      const opToken = node.operatorToken;
      const spec = BINARY_MUTATIONS[opToken.kind];
      if (spec) {
        const line = sf.getLineAndCharacterOfPosition(opToken.getStart(sf)).line + 1;
        if (file.addedLineNumbers.has(line)) {
          candidates.push({
            file: file.path,
            line,
            start: opToken.getStart(sf),
            end: opToken.getEnd(),
            operator: spec.label,
            original: opToken.getText(sf),
            mutated: spec.replacement,
          });
        }
      }
    } else if (
      (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) &&
      !isInsideTypeNode(node)
    ) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      if (file.addedLineNumbers.has(line)) {
        const isTrue = node.kind === ts.SyntaxKind.TrueKeyword;
        candidates.push({
          file: file.path,
          line,
          start: node.getStart(sf),
          end: node.getEnd(),
          operator: 'BooleanFlip',
          original: isTrue ? 'true' : 'false',
          mutated: isTrue ? 'false' : 'true',
        });
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return candidates;
}

function detectTestCommand(cwd: string, explicit?: string): string | null {
  if (explicit && explicit.trim().length > 0) return explicit.trim();

  const pkgPath = resolve(cwd, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
      const testScript = pkg.scripts?.['test'];
      if (testScript && !/no test specified/i.test(testScript)) {
        return 'npm test';
      }
    } catch {
      // Ignore malformed package.json
    }
  }
  return null;
}

function buildSanitizedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SENSITIVE_ENV_VARS) {
    delete env[key];
  }
  env['CI'] = 'true';
  env['VOUCHCI_MUTATION'] = '1';
  return env;
}

function killProcessTree(pid: number): void {
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 5000,
      });
    } catch {
      // Expected: process may have already exited before taskkill
    }
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Expected: child process already exited
      }
    }
  }
}

interface TestRunOutcome {
  passed: boolean;
  timedOut: boolean;
  spawnError?: string;
  stderrTail: string;
  durationMs: number;
}

function runTestCommandAsync(
  cwd: string,
  command: string,
  timeoutMs: number,
  captureStderr = false,
): Promise<TestRunOutcome> {
  return new Promise((resolvePromise) => {
    const start = Date.now();
    const isWin = process.platform === 'win32';
    const shell = isWin ? (process.env['ComSpec'] || 'cmd.exe') : '/bin/sh';
    const args = isWin ? ['/d', '/s', '/c', command] : ['-c', command];

    const child = spawn(shell, args, {
      cwd,
      detached: !isWin,
      stdio: captureStderr ? ['ignore', 'ignore', 'pipe'] : 'ignore',
      env: buildSanitizedEnv(),
    });

    let settled = false;
    let timedOut = false;
    let stderrBuf = '';

    if (captureStderr && child.stderr) {
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrBuf.length < 2048) {
          stderrBuf += chunk.toString('utf8');
        }
      });
    }

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      if (child.pid !== undefined) {
        killProcessTree(child.pid);
      }
    }, timeoutMs);

    const finish = (outcome: TestRunOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(outcome);
    };

    child.on('error', (err) => {
      finish({
        passed: false,
        timedOut: false,
        spawnError: err.message,
        stderrTail: stderrBuf.slice(-400).trim(),
        durationMs: Date.now() - start,
      });
    });

    child.on('close', (code) => {
      finish({
        passed: !timedOut && code === 0,
        timedOut,
        stderrTail: stderrBuf.slice(-400).trim(),
        durationMs: Date.now() - start,
      });
    });
  });
}

function selectRoundRobin(byFile: Map<string, MutantCandidate[]>, maxMutants: number): MutantCandidate[] {
  const queues = Array.from(byFile.values()).map((list) => [...list]);
  const selected: MutantCandidate[] = [];

  while (selected.length < maxMutants) {
    let progressed = false;
    for (const q of queues) {
      if (q.length > 0 && selected.length < maxMutants) {
        selected.push(q.shift()!);
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  return selected;
}

export async function runDiffScopedMutationTesting(
  ctx: RuleContext,
  options: { testCommandFromRepoConfig?: boolean; trustConfig?: boolean } = {},
): Promise<{
  findings: Finding[];
  summary: MutationSummary;
}> {
  const minKillRate = ctx.config.mutation.minKillRate;
  const emptySummary = (enabled: boolean, skippedReason?: string): MutationSummary => ({
    enabled,
    executed: false,
    skippedReason,
    baselinePassed: false,
    minKillRate,
    totalMutants: 0,
    killed: 0,
    survived: 0,
    timeouts: 0,
    errors: 0,
    killRate: 100,
    mutants: [],
  });

  if (!ctx.config.mutation.enabled) {
    return { findings: [], summary: emptySummary(false, 'Disabled (enable with --mutate).') };
  }

  // Prevent recursive mutation loops if user's `npm test` invokes VouchCI
  if (process.env['VOUCHCI_MUTATION'] === '1') {
    return { findings: [], summary: emptySummary(true, 'Skipped recursive run inside VOUCHCI_MUTATION.') };
  }

  // Security guard: do not execute shell commands sourced from untrusted repo config without explicit opt-in
  if (options.testCommandFromRepoConfig && !options.trustConfig) {
    return {
      findings: [],
      summary: emptySummary(
        true,
        'Skipped: "mutation.testCommand" from repo config is untrusted by default. Pass --test-cmd "<cmd>" or --trust-config.',
      ),
    };
  }

  const testCmd = detectTestCommand(ctx.cwd, ctx.config.mutation.testCommand);
  if (!testCmd) {
    return {
      findings: [],
      summary: emptySummary(true, 'No test command detected. Pass --test-cmd "<cmd>".'),
    };
  }

  const byFile = new Map<string, MutantCandidate[]>();
  const fileOriginals = new Map<string, string>();
  let skippedMismatchedFiles = 0;

  for (const file of ctx.files) {
    if (file.status === 'deleted' || file.isBinary) continue;
    if (!JS_TS_SOURCE_EXT.test(file.path) || TEST_FILE_PATTERN.test(file.path)) continue;

    const absPath = resolveSafeRepoPath(ctx.cwd, file.path);
    if (!absPath) continue;

    const diskContent = readFileSync(absPath, 'utf8');
    const headContent = ctx.readHeadFile(file.path);

    // Ensure disk matches analyzed head ref so we never mutate wrong lines on disk
    if (headContent !== null && headContent.replace(/\r\n/g, '\n') !== diskContent.replace(/\r\n/g, '\n')) {
      skippedMismatchedFiles += 1;
      continue;
    }

    const candidates = discoverDiffMutants(file, diskContent);
    if (candidates.length > 0) {
      fileOriginals.set(absPath, diskContent);
      byFile.set(file.path, candidates);
    }
  }

  const selected = selectRoundRobin(byFile, ctx.config.mutation.maxMutants);
  if (selected.length === 0) {
    const reason =
      skippedMismatchedFiles > 0
        ? 'Skipped: working tree files differ from analyzed git ref.'
        : 'No mutable executable expressions found in added/modified JS/TS lines.';
    return { findings: [], summary: emptySummary(true, reason) };
  }

  // Baseline test run must pass first
  const baseline = await runTestCommandAsync(ctx.cwd, testCmd, ctx.config.mutation.timeoutMs * 2, true);
  if (!baseline.passed) {
    const detail = baseline.stderrTail ? ` (${baseline.stderrTail.split(/\r?\n/).pop()})` : '';
    return {
      findings: [
        {
          ruleId: 'mutation/baseline-failed',
          pillar: 'mutation',
          severity: 'warning',
          file: selected[0]!.file,
          line: selected[0]!.line,
          message: `Baseline test command (\`${testCmd}\`) failed before mutation testing — skipping mutants.${detail}`,
          suggestion: 'Ensure tests pass cleanly before running diff-scoped mutation verification.',
        },
      ],
      summary: {
        enabled: true,
        executed: true,
        skippedReason: 'Baseline tests failed.',
        baselinePassed: false,
        minKillRate,
        totalMutants: 0,
        killed: 0,
        survived: 0,
        timeouts: 0,
        errors: 0,
        killRate: 0,
        mutants: [],
      },
    };
  }

  let activeFile: { absPath: string; original: string } | null = null;
  let abortedBySignal = false;

  const restoreActiveFile = (): void => {
    if (activeFile) {
      try {
        writeFileSync(activeFile.absPath, activeFile.original, 'utf8');
      } catch {
        // Best-effort emergency restore
      }
      activeFile = null;
    }
  };

  const onSignal = (): void => {
    abortedBySignal = true;
    restoreActiveFile();
    process.exit(130);
  };

  const signals: NodeJS.Signals[] = process.platform === 'win32' ? ['SIGINT', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const sig of signals) {
    process.once(sig, onSignal);
  }

  const records: MutantRecord[] = [];
  let killed = 0;
  let survived = 0;
  let timeouts = 0;
  let errors = 0;

  try {
    for (const candidate of selected) {
      if (abortedBySignal) break;
      const absPath = resolveSafeRepoPath(ctx.cwd, candidate.file);
      if (!absPath) continue;
      const original = fileOriginals.get(absPath);
      if (original === undefined) continue;

      const mutatedContent = original.slice(0, candidate.start) + candidate.mutated + original.slice(candidate.end);

      activeFile = { absPath, original };
      try {
        writeFileSync(absPath, mutatedContent, 'utf8');
        const res = await runTestCommandAsync(ctx.cwd, testCmd, ctx.config.mutation.timeoutMs, false);

        if (res.spawnError) {
          errors += 1;
          records.push({
            file: candidate.file,
            line: candidate.line,
            operator: candidate.operator,
            original: candidate.original,
            mutated: candidate.mutated,
            outcome: 'error',
            durationMs: res.durationMs,
          });
        } else if (res.timedOut) {
          timeouts += 1;
          killed += 1;
          records.push({
            file: candidate.file,
            line: candidate.line,
            operator: candidate.operator,
            original: candidate.original,
            mutated: candidate.mutated,
            outcome: 'timeout',
            durationMs: res.durationMs,
          });
        } else if (res.passed) {
          survived += 1;
          records.push({
            file: candidate.file,
            line: candidate.line,
            operator: candidate.operator,
            original: candidate.original,
            mutated: candidate.mutated,
            outcome: 'survived',
            durationMs: res.durationMs,
          });
        } else {
          killed += 1;
          records.push({
            file: candidate.file,
            line: candidate.line,
            operator: candidate.operator,
            original: candidate.original,
            mutated: candidate.mutated,
            outcome: 'killed',
            durationMs: res.durationMs,
          });
        }
      } finally {
        restoreActiveFile();
      }
    }
  } finally {
    for (const sig of signals) {
      process.removeListener(sig, onSignal);
    }
    restoreActiveFile();
  }

  const evaluated = killed + survived;
  const totalMutants = records.length;
  const killRate = evaluated > 0 ? Math.round((killed / evaluated) * 100) : 100;
  const findings: Finding[] = [];

  for (const rec of records) {
    if (rec.outcome === 'survived') {
      findings.push({
        ruleId: 'mutation/surviving-mutant',
        pillar: 'mutation',
        severity: 'warning',
        file: rec.file,
        line: rec.line,
        message: `Mutant survived (${rec.operator}: \`${rec.original}\` → \`${rec.mutated}\`) — tests still passed!`,
        suggestion: 'Add a unit test that asserts the exact behavioral boundary on this changed line.',
      });
    }
  }

  if (evaluated > 0 && killRate < minKillRate) {
    findings.push({
      ruleId: 'mutation/low-kill-rate',
      pillar: 'mutation',
      severity: 'error',
      file: records[0]!.file,
      line: records[0]!.line,
      message: `Diff mutation kill rate is ${killRate}% (${killed}/${evaluated} killed), below minimum threshold of ${minKillRate}%.`,
      suggestion: 'Strengthen tests covering modified branches to prevent false-green AI tests.',
    });
  }

  return {
    findings,
    summary: {
      enabled: true,
      executed: true,
      baselinePassed: true,
      minKillRate,
      totalMutants,
      killed,
      survived,
      timeouts,
      errors,
      killRate,
      mutants: records,
    },
  };
}
