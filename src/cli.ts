#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { FailOn } from './types.js';
import { analyze, BUILTIN_RULES, VERSION } from './engine.js';
import { formatTerminal } from './reporters/terminal.js';
import { formatMarkdown } from './reporters/markdown.js';
import { formatJson, formatSarif } from './reporters/json.js';
import {
  detectGitHubPrContext,
  GitHubApiError,
  upsertStickyPrComment,
  writeGitHubOutputs,
  writeGitHubStepSummary,
} from './github/comment.js';
import { runInit } from './commands/init.js';

type OutputFormat = 'terminal' | 'markdown' | 'json' | 'sarif';

interface ParsedCliArgs {
  command: 'check' | 'ci' | 'init' | 'rules' | 'help' | 'version';
  cwd: string;
  base?: string;
  head?: string;
  staged: boolean;
  mutate?: boolean;
  testCommand?: string;
  trustConfig: boolean;
  format: OutputFormat;
  sarifPath?: string;
  failOn?: FailOn;
  noComment: boolean;
  force: boolean;
}

const HELP_TEXT = `
VouchCI v${VERSION} — Deterministic, zero-LLM-cost PR verification gate for AI-authored code.

USAGE:
  vouchci [command] [options]

COMMANDS:
  check       Analyze git diff (default command)
  ci          Analyze diff, post/update sticky GitHub PR comment, and set CI outputs
  init        Scaffold vouchci.config.json and .github/workflows/vouchci.yml
  rules       List all built-in verification rules

OPTIONS:
  --base <ref>         Base git ref (e.g. origin/main, HEAD~1)
  --head <ref>         Head git ref (default: HEAD or working tree)
  --staged             Analyze staged git changes (--cached)
  --mutate             Enable JS/TS diff-scoped mutation testing on changed lines
  --no-mutate          Explicitly disable mutation testing (default in CI)
  --test-cmd <cmd>     Trusted test command for mutation testing (auto-detects npm test)
  --trust-config       Allow executing mutation.testCommand from repo vouchci.config.json
  --format <type>      Output format: terminal | markdown | json | sarif (default: terminal)
  --sarif <file>       Also write a SARIF 2.1.0 file for GitHub Code Scanning
  --fail-on <level>    Minimum severity to exit non-zero: error | warning | never
  --no-comment         Disable posting GitHub PR comment in ci mode
  --force              Overwrite existing config/workflow files in init mode
  --cwd <path>         Run in a specific working directory
  -v, --version        Print version
  -h, --help           Show this help message

EXAMPLES:
  npx vouchci
  npx vouchci check --base origin/main --mutate --test-cmd "npm test"
  npx vouchci ci --sarif vouchci.sarif
  npx vouchci init
`;

function expandEqualsArgs(rawArgv: string[]): string[] {
  const expanded: string[] = [];
  for (const token of rawArgv) {
    if (token.startsWith('--') && token.includes('=')) {
      const eqIdx = token.indexOf('=');
      expanded.push(token.slice(0, eqIdx), token.slice(eqIdx + 1));
    } else {
      expanded.push(token);
    }
  }
  return expanded;
}

function parseArgs(rawArgv: string[]): ParsedCliArgs {
  const argv = expandEqualsArgs(rawArgv);
  const parsed: ParsedCliArgs = {
    command: 'check',
    cwd: process.cwd(),
    staged: false,
    trustConfig: false,
    format: 'terminal',
    noComment: false,
    force: false,
  };

  let i = 0;
  const first = argv[0];
  if (first === 'check' || first === 'ci' || first === 'init' || first === 'rules') {
    parsed.command = first;
    i = 1;
  }

  while (i < argv.length) {
    const arg = argv[i]!;
    switch (arg) {
      case '-h':
      case '--help':
        parsed.command = 'help';
        return parsed;
      case '-v':
      case '--version':
        parsed.command = 'version';
        return parsed;
      case '--staged':
        parsed.staged = true;
        i += 1;
        break;
      case '--mutate':
        parsed.mutate = true;
        i += 1;
        break;
      case '--no-mutate':
        parsed.mutate = false;
        i += 1;
        break;
      case '--trust-config':
        parsed.trustConfig = true;
        i += 1;
        break;
      case '--no-comment':
        parsed.noComment = true;
        i += 1;
        break;
      case '--force':
        parsed.force = true;
        i += 1;
        break;
      case '--base':
      case '--head':
      case '--test-cmd':
      case '--format':
      case '--sarif':
      case '--fail-on':
      case '--cwd': {
        const val = argv[i + 1];
        const rejectLeadingDash = arg !== '--test-cmd';
        if (val === undefined || val === '' || (rejectLeadingDash && val.startsWith('-'))) {
          throw new Error(`Missing value for option ${arg}`);
        }
        if (arg === '--base') parsed.base = val;
        else if (arg === '--head') parsed.head = val;
        else if (arg === '--test-cmd') parsed.testCommand = val;
        else if (arg === '--sarif') parsed.sarifPath = val;
        else if (arg === '--cwd') parsed.cwd = resolve(val);
        else if (arg === '--format') {
          if (val !== 'terminal' && val !== 'markdown' && val !== 'json' && val !== 'sarif') {
            throw new Error(`Invalid --format value "${val}". Expected terminal, markdown, json, or sarif.`);
          }
          parsed.format = val;
        } else if (arg === '--fail-on') {
          if (val !== 'error' && val !== 'warning' && val !== 'never') {
            throw new Error(`Invalid --fail-on value "${val}". Expected error, warning, or never.`);
          }
          parsed.failOn = val;
        }
        i += 2;
        break;
      }
      default:
        throw new Error(`Unknown argument: ${arg}. Run "vouchci --help" for usage.`);
    }
  }

  return parsed;
}

async function main(): Promise<void> {
  let args: ParsedCliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }

  if (args.command === 'help') {
    console.log(HELP_TEXT.trimStart());
    return;
  }

  if (args.command === 'version') {
    console.log(VERSION);
    return;
  }

  if (args.command === 'rules') {
    console.log(`VouchCI Built-in Rules (${BUILTIN_RULES.length}):\n`);
    for (const rule of BUILTIN_RULES) {
      console.log(`  ${rule.id.padEnd(36)} [${rule.pillar}] ${rule.description}`);
    }
    return;
  }

  if (args.command === 'init') {
    const res = runInit(args.cwd, { force: args.force });
    if (res.created.length > 0) {
      console.log(`Created:\n${res.created.map((f) => `  + ${f}`).join('\n')}`);
    }
    if (res.skipped.length > 0) {
      console.log(`Skipped (already exist, pass --force to overwrite):\n${res.skipped.map((f) => `  - ${f}`).join('\n')}`);
    }
    return;
  }

  try {
    const report = await analyze({
      cwd: args.cwd,
      base: args.base,
      head: args.head,
      staged: args.staged,
      mutate: args.mutate,
      testCommand: args.testCommand,
      trustConfig: args.trustConfig,
      failOn: args.failOn,
    });

    if (args.sarifPath) {
      const target = resolve(args.cwd, args.sarifPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, formatSarif(report), 'utf8');
    }

    if (args.format === 'json') {
      console.log(formatJson(report));
    } else if (args.format === 'markdown') {
      console.log(formatMarkdown(report));
    } else if (args.format === 'sarif') {
      console.log(formatSarif(report));
    } else {
      console.log(formatTerminal(report));
    }

    if (args.command === 'ci') {
      const md = formatMarkdown(report);
      writeGitHubOutputs(report);
      writeGitHubStepSummary(md);

      if (!args.noComment) {
        const ghCtx = detectGitHubPrContext();
        if (ghCtx) {
          try {
            const result = await upsertStickyPrComment(ghCtx, md);
            console.error(`VouchCI PR comment ${result.action}: ${result.url}`);
          } catch (commentErr) {
            // Forked PRs receive a read-only GITHUB_TOKEN (HTTP 403): degrade gracefully instead of crashing CI
            if (commentErr instanceof GitHubApiError && commentErr.status === 403) {
              console.error(
                '::warning::VouchCI could not post PR comment (HTTP 403 — expected on forked PRs with read-only GITHUB_TOKEN). Report was written to the Job Summary.',
              );
            } else {
              const msg = commentErr instanceof Error ? commentErr.message : String(commentErr);
              console.error(`::warning::VouchCI failed to post PR comment: ${msg}`);
            }
          }
        }
      }
    }

    if (report.verdict === 'fail') {
      process.exit(1);
    }
  } catch (err) {
    console.error(`VouchCI failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}

void main();
