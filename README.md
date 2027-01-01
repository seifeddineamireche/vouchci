<div align="center">

# 🛡️ VouchCI

**Deterministic, zero-LLM-cost PR verification gate for AI-authored code.**

Catch AI slop, expose fake/tautological tests via diff-scoped JS/TS mutation testing, and guard your `CLAUDE.md` & `.mcp.json` token budgets — with zero API keys and only 1 runtime dependency.

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)
[![Zero LLM Cost](https://img.shields.io/badge/LLM_Cost-%240-success.svg)](#why-vouchci)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](./CONTRIBUTING.md)

</div>

---

## The Problem

Coding agents (Claude Code, Cursor, Codex, Copilot) can open a 600-line Pull Request in 90 seconds. Reviewers and open-source maintainers now hit three silent failure modes daily:

1. **AI Slop & Hidden Shortcuts** — empty `catch {}` / `.catch(() => {})` blocks, `TODO`/`NotImplemented` stubs, `as any`, `@ts-ignore`, and `eslint-disable` slipped into diffs.
2. **Fake-Green Tests** — agents skipping tests (`.skip`, `t.skip()`, `@pytest.mark.skip`), deleting failing assertions, or writing tautological tests (`expect(true).toBe(true)`, `assert.ok(true)`) that pass even when the implementation is broken.
3. **Agent Config & MCP Bloat/Injection** — PRs bloating `CLAUDE.md` / `AGENTS.md` / `.mcp.json` by thousands of tokens per turn, adding unpinned `npx`/`uvx` MCP servers, hardcoding secrets in `env`/`headers`, using plain `http://`, or hiding invisible Unicode Tag / bidi prompt injections.

**VouchCI** runs deterministically on **only the lines changed in your diff** (and full security audits on touched MCP config files) — zero LLM API keys, zero code sent to external models, zero noise on untouched legacy code.

---

## Quickstart

Install the `vouchci` command (Node.js 20 or later):

```bash
npm install -g vouchci
```

Run it against your current git diff:

```bash
vouchci
```

Run with **JS/TS diff-scoped mutation testing** to verify your tests actually catch off-by-one and logic bugs in the lines you changed:

```bash
vouchci check --base origin/main --mutate --test-cmd "npm test"
```

Scaffold `vouchci.config.json` and `.github/workflows/vouchci.yml` in one command:

```bash
vouchci init
```

### Add to GitHub Actions

Use the composite action, which builds VouchCI from the version that you name. `vouchci init` writes a workflow like this one:

```yaml
name: VouchCI PR Gate

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - uses: seifeddineamireche/vouchci@v0.1.2
        with:
          sarif-file: vouchci.sarif
```

> **Forked PRs:** When external contributors open PRs from forks, GitHub provides a read-only `GITHUB_TOKEN`. VouchCI degrades gracefully on HTTP 403 and writes the full rendered report to the Actions **Job Summary** instead of failing CI.

#### Upload SARIF 2.1.0 to GitHub Code Scanning

```yaml
      - name: Upload SARIF
        if: always() && hashFiles('vouchci.sarif') != ''
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: vouchci.sarif
```

---

## Example PR Comment Output

VouchCI maintains a single **sticky PR comment** (`<!-- vouchci:report -->`) updated in place on every push so it never spams PR threads:

> ### 🛡️ VouchCI Verification — ❌ FAIL (35/100)
> Analyzed **4** files (`+142` / `-18`) in **48ms** — Zero LLM cost.
>
> | Verification Gate | Status |
> | :--- | :--- |
> | **AI-Slop & Structural Checks** | ❌ 1 error, 1 warning |
> | **Test Honesty & Integrity** | ❌ 1 error |
> | **Diff-Scoped Mutation Testing** | ❌ 67% killed (1 survived) |
> | **Agent Context & MCP Budget** | ⚠️ 1 warning |
> | **Security & Prompt Injection** | ❌ 1 error |
>
> #### 📊 Agent Context & MCP Token Budget
> | File | Type | Base Tokens | Head Tokens | Delta | Security |
> | :--- | :--- | ---: | ---: | ---: | :---: |
> | `CLAUDE.md` | instructions | 840 | 3,490 | +2,650 (+315%) | ✅ |
> | `.mcp.json` | mcp-config | 120 | 260 | +140 (+117%) | ❌ 1 |

*(Score formula: starts at 100, deducting `-15` per error, `-5` per warning, and `-1` per info. In the example above: 4 errors × 15 + 1 warning × 5 = 65 deducted → `35/100`.)*

---

## Why VouchCI?

| Capability | VouchCI | LLM PR Bots | ESLint / Biome | Full-Repo Stryker |
| :--- | :---: | :---: | :---: | :---: |
| **$0 LLM API cost & 100% deterministic** | ✅ | ❌ | ✅ | ✅ |
| **Diff-only scope (zero legacy noise)** | ✅ | ✅ | Manual | ❌ (Full repo) |
| **AST AI-slop & hollow-stub checks** | ✅ | Fuzzy | Partial | ❌ |
| **Test honesty (`.skip`, dropped assertions, tautologies)** | ✅ | Rare | Partial | ❌ |
| **Diff-scoped JS/TS mutation testing (opt-in)** | ✅ | ❌ | ❌ | ❌ (Full repo) |
| **`CLAUDE.md` / `AGENTS.md` / `.mcp.json` token budget** | ✅ | ❌ | ❌ | ❌ |
| **MCP config security + invisible Unicode Tag/bidi scan** | ✅ | ❌ | ❌ | ❌ |
| **Native GitHub SARIF 2.1.0 + Sticky PR Comment** | ✅ | Paid | Extra setup | ❌ |

---

## The 4 Verification Pillars (24 Built-in Rules)

### 1. AI-Slop & Structural Analysis (TypeScript AST + Multi-Language)
- `slop/empty-catch` — Empty `catch {}` / `.catch(() => {})` (JS/TS), `except: pass` / `except* E: ...` (Python), empty `if err != nil {}` / `if err := f(); err != nil {}` (Go).
- `slop/hollow-function` — Empty named functions, `throw new Error("Not implemented")`, `raise NotImplementedError`, Rust `todo!()`/`unimplemented!()`, and `TODO`-commented stub returns. A method that subclasses have to write is left out: in a class with `ABC`, with `@abstractmethod`, or with a message such as "subclasses must override this". So is a message that something is not supported.
- `slop/type-escape` — Added `as any`, `: any`, `@ts-nocheck`, `@ts-ignore`, and bare `@ts-expect-error` without justification (scanned via TS AST & comment scanner — never false-positives on Markdown or string literals).
- `slop/lint-suppression` — Newly introduced `eslint-disable`, `biome-ignore`, `oxlint-disable`, `# noqa`, `# type: ignore`, `# pyright: ignore`, `# mypy: ignore-errors`, `# pylint: disable`, or `//nolint`. A comment that only mentions one of them does not count.
- `slop/debugger` — Leftover `debugger;` statements (`error`).
- `slop/console-log` — Stray `console.log()` calls in non-CLI application source files (`info`).
- `security/hardcoded-secret` — AWS (`AKIA`/`ASIA`), GitHub (`gh*`/`github_pat_`), Anthropic (`sk-ant-`), OpenAI (`sk-proj-`), Google (`AIza`), Stripe (`sk_live_`), Slack, and private key blocks — with central redaction so snippets never leak real secrets.

### 2. Test Honesty & Diff-Scoped Mutation Testing
- `test-honesty/test-skipped` — Catches `.skip`, `.skip.each`, `.fixme`, `xit`, `t.skip()` / `this.skip()`, `{ skip: true }`, `@pytest.mark.skip`, `pytest.skip()`, `@unittest.skip`, `t.Skip`, and Rust `#[ignore]`. A skip under a condition (`it.skipIf(isWindows)`, `@pytest.mark.skipif(...)`, `if testing.Short() { t.Skip() }`) is a `warning`, not an `error`.
- `test-honesty/test-focused` — Catches `.only`, `fit`, `fdescribe`, and `{ only: true }`.
- `test-honesty/empty-test` — Flags newly added `it`/`test` blocks containing zero assertions. Knows the assertions of Jest, Vitest, `node:assert`, Chai, AVA, tap, Sinon, supertest, and Cypress.
- `test-honesty/tautological-assertion` — Catches `expect(true).toBe(true)`, `expect(x).toBe(x)` (excluding function calls like `expect(hash('a')).toBe(hash('a'))`), `assert.strictEqual(x, x)`, `assert.ok(true)`, and `assert True`.
- `test-honesty/assertion-removed` — Flags modified or renamed test files with net assertion loss across the file (the assertions of a test that moved to another file are not lost), and deleted test files whose assertions did not move to another one (unless the code that they tested is deleted too).
- `mutation/surviving-mutant`, `mutation/low-kill-rate`, `mutation/baseline-failed` — Opt-in (`--mutate`) **JS/TS** AST mutation runner scoped strictly to changed lines, mutating `===`/`!==`, `==`/`!=`, boundary shifts (`>`/`>=`, `<`/`<=`), logical ops (`&&`/`||`), and booleans. Mutates files in place with `try/finally` + signal cleanup (`SIGINT`/`SIGTERM`/`SIGBREAK`), strips CI secrets (`GITHUB_TOKEN`, `NPM_TOKEN`, etc.) from child env, kills entire child process trees on timeout, and skips cleanly if disk files don't match the analyzed ref. *(Note: runs `1 + maxMutants` sequential test invocations; runtime scales with your unit test suite speed.)*

### 3. Agent Context & MCP Token Budget Gate
- `agent-budget/token-bloat` — Tracks BPE-calibrated token deltas on `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `SKILL.md`, `.cursorrules`, `.cursor/rules/**`, `.github/copilot-instructions.md`, and `.mcp.json` / `.vscode/mcp.json` / `claude_desktop_config.json`.
  Also reads the rule folders of Cline, Windsurf and Devin (`.clinerules/`, `.cline/rules/`, `.windsurf/rules/`, `.devin/rules/`), `.gemini/settings.json` and `.devin/mcp_config.json`.
  Going over `maxTotalTokens` is an `error` for the change that does it. Files that were over it before get an `info` when they grow.
- `agent-budget/mcp-invalid-json` — Flags malformed JSON/JSONC in touched MCP configuration files.

### 4. Agent & MCP Static Security Audit
- `security/mcp-dangerous-command` — Flags raw shell invocation (`bash`, `sh`, `powershell`, `cmd`) or destructive/remote-exec commands (`curl | sh`, `rm -rf`).
- `security/mcp-unpinned-package` — Flags unpinned packages of `npx`, `bunx`, `pnpx`, `npm exec`, `pnpm dlx`, `yarn dlx`, `bun x` (pin with `@x.y.z`, or an https URL of a file such as `name-x.y.z.tgz`) of Python's `uvx`, `uv tool run`, `pipx run` (pin with `==x.y.z`), and what `deno run` gets from npm, JSR or a URL (pin with `@x.y.z`). Also flags the images of `docker run` and `podman run` without an exact version (pin with `:x.y.z` or `@sha256:...`), except those without a `/` in their name, which are most often built locally. A full commit hash and a local path count as pinned.
- `security/mcp-broad-filesystem` — Flags MCP servers granted `/`, `~`, `$HOME`, `/etc`, `/root`, `..`, or `C:\` filesystem access, also as `--root=/` or as a Docker mount (`-v /:/host`).
- `security/mcp-hardcoded-secret` — Flags literal credentials committed inside MCP `env` blocks, `args`, the server URL, or remote HTTP `headers` (supporting `${VAR}`, `${env:VAR}`, `${input:...}`, and `%VAR%` references).
- `security/mcp-insecure-url` — Flags non-localhost remote MCP endpoints using unencrypted `http://`.
- `security/prompt-injection` — Detects invisible Unicode control, bidi override, and Unicode Tag (`U+E0000–U+E007F`) smuggling plus prompt-hijack/exfiltration directives (without false-positiving on compound emojis, or on the joiners and direction marks of Arabic, Hebrew, Persian, and Indic text).
- `security/gate-weakened` — Flags a diff that makes VouchCI itself check less: new `ignore` patterns, rules turned off or lowered, a lower `failOn`, higher budgets. The config that was in force before the change decides about this rule, so the change cannot switch it off.

---

## CLI & GitHub Action Reference

```bash
vouchci [check|ci|init|rules] [options]
```

| Flag | Description |
| :--- | :--- |
| `--base <ref>` / `--head <ref>` | Explicit git refs to diff (auto-detects PR base ref / SHA in GitHub Actions) |
| `--staged` | Analyze staged changes (`git diff --cached`) |
| `--mutate` / `--no-mutate` | Explicitly enable or disable JS/TS diff-scoped mutation testing |
| `--test-cmd <cmd>` | Trusted test command for mutation runs (e.g. `"npm test"`) |
| `--trust-config` | Allow executing `mutation.testCommand` from repo `vouchci.config.json` |
| `--format <type>` | `terminal` (default), `markdown`, `json`, or `sarif` |
| `--sarif <file>` | Write SARIF 2.1.0 report alongside stdout |
| `--fail-on <level>` | Exit code `1` threshold: `error` (default), `warning`, or `never` |
| `--no-comment` | Skip PR comment upsert in `ci` mode (still writes Job Summary & outputs) |

> **Security default:** Untrusted PR changes to `vouchci.config.json` can **never** enable mutation testing or execute arbitrary shell commands unless you explicitly pass `--mutate` and either `--test-cmd` or `--trust-config`.

---

## Configuration (`vouchci.config.json`)

```json
{
  "$schema": "https://raw.githubusercontent.com/seifeddineamireche/vouchci/main/schema.json",
  "failOn": "error",
  "ignore": ["generated/**", "fixtures/**"],
  "budget": {
    "maxAddedTokens": 2000,
    "maxPercentIncrease": 50,
    "maxTotalTokens": 16000
  },
  "mutation": {
    "enabled": false,
    "maxMutants": 15,
    "timeoutMs": 15000,
    "minKillRate": 70
  },
  "rules": {
    "slop/console-log": "off",
    "slop/type-escape": "warning"
  }
}
```

VouchCI uses the nearest config file from the folder that it runs in up to the root of the repository.

**What it looks at:**
- Without `--base`, your uncommitted changes, or the last commit when there are none. A new file counts once git follows it (`git add`); VouchCI names the ones that it left out.
- A pull request is judged by the config that it brings. Review a `security/gate-weakened` finding with care, or protect `vouchci.config.json` with [CODEOWNERS](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners).
- Text files that `.gitattributes` marks as `-diff` or `binary` are checked like any other. Use `ignore` for generated files.

---

## Programmatic API & Custom Rule Plugins

Write custom deterministic verification rules in 10 lines of TypeScript. Install VouchCI in your project first with `npm install --save-dev vouchci`:

```ts
import { analyze, type RulePlugin } from 'vouchci';

const noTodoComment: RulePlugin = {
  id: 'custom/no-todo-comment',
  pillar: 'slop',
  description: 'Disallow new TODO comments in production code',
  defaultSeverity: 'warning',
  run(ctx) {
    return ctx.files.flatMap((file) =>
      file.hunks.flatMap((h) =>
        h.addedLines
          .filter((l) => /\/\/\s*TODO:/i.test(l.content))
          .map((l) => ({
            ruleId: 'custom/no-todo-comment',
            pillar: 'slop',
            severity: 'warning',
            file: file.path,
            line: l.lineNumber,
            message: 'Resolve TODO before merging.',
          })),
      ),
    );
  },
};

const report = await analyze({
  base: 'origin/main',
  config: { plugins: [noTodoComment] },
});
console.log(report.score, report.verdict);
```

---

## Contributing

VouchCI is **Apache-2.0** licensed and welcomes contributors! Adding a new language rule, MCP security check, or framework preset takes ~10 minutes — see [CONTRIBUTING.md](./CONTRIBUTING.md) and open `good first issue` rule requests.

## License

Licensed under the [Apache License 2.0](./LICENSE).
