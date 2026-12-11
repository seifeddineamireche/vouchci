# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in VouchCI (such as command injection, path traversal, unsafe file mutation restoration, or secret exposure in logs), please **do not** open a public issue.

Instead, report it privately via **GitHub Security Advisories** (`Security -> Advisories -> Report a vulnerability`) in this repository. We aim to acknowledge reports within 48 hours and release a fix promptly.

## Security Design Principles

- **Zero External Code Exfiltration:** VouchCI analyzes diffs 100% locally with zero LLM calls.
- **Zero Execution on Untrusted PR Configs:** `vouchci.config.json` cannot enable mutation testing or run shell commands unless explicitly opted in via CLI (`--mutate` plus `--test-cmd` or `--trust-config`).
- **Sanitized Child Environments:** Mutation test runners strip sensitive CI tokens (`GITHUB_TOKEN`, `GH_TOKEN`, `NPM_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `AWS_SECRET_ACCESS_KEY`) before spawning tests.
- **No Shell Interpolation in Git Execution:** All `git` invocations validate ref names, use `execFileSync` with strict argument arrays, and pass `--end-of-options`, `--no-ext-diff`, and `--no-textconv`.
- **Safe Path & Symlink Boundaries:** Repository file reads and in-place mutations resolve real paths via `realpathSync` + `lstatSync` and reject symlinks or paths escaping the repository root.
- **In-Place Mutation Restoration & Process-Tree Cleanup:** Diff-scoped mutation runs restore original file contents in `finally` blocks and `SIGINT`/`SIGTERM`/`SIGBREAK` handlers, and terminate entire child process trees on timeout.
- **Central Secret Redaction:** High-confidence credentials are scrubbed from all rule snippets and messages before output.
