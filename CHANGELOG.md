# Changelog

## Unreleased

- `security/mcp-unpinned-package` also flags packages that Deno runs without an exact version (`npm:`, `jsr:` and URLs), and the
  images of `docker run`, `podman run` and `nerdctl run`. Images without a `/` in their name are left out, because most of them
  are built locally.
- `test-honesty/empty-test` no longer reports a test whose assertions are in a helper function, in the same file or in a
  file of the test folders that it imports.
- `slop/empty-catch` accepts any comment that says why the block is empty, not only one with a word like "ignore" or
  "expected". A `TODO` or code that was commented out is still reported. This works in JavaScript, Python and Go.
- `slop/empty-catch` finds `if err != nil {}` in Go with only a `TODO` inside.
- `slop/hollow-function` leaves out methods that subclasses have to write (`@abstractmethod`, `ABC`, "must override") and
  messages that something is not supported (`raise NotImplementedError("Windows has no fork")` under an `if`). It finds
  `throw new Error("Method not implemented.")`, which editors write for a missing method.
- `slop/lint-suppression` finds `# flake8: noqa`, `# ruff: noqa`, `# mypy: ignore-errors`, `# pyright: ignore` and
  `# pylint: disable`, and leaves out comments that only mention a directive. `slop/hollow-function` leaves out
  `raise NotImplementedError`, `todo!()` and `panic("not implemented")` in comments.
- `agent-budget/token-bloat` no longer fails a change because the files were over `maxTotalTokens` before it. Such a change
  gets an `info`, and only when the total grows. Moving text from one agent file to another is not reported.
- `test-honesty/assertion-removed` no longer reports the assertions of a test that moved to another file in the same change.
- The `slop/*` rules for JavaScript leave out minified lines, in any folder. Secrets in them are still found.
- The rule folders of Cline, Windsurf and Devin, `.gemini/settings.json` and `.devin/mcp_config.json` are checked too.

## 0.1.2 - 2026-12-25

Now found:

- Comments after a template string or a regular expression. Line numbers are also right in files with unusual line breaks.
- Code that `.gitattributes` hides from the diff with `-diff`.
- Changes when VouchCI runs in a subfolder. Before, it read none of the files there.
- A deleted test file whose assertions did not move elsewhere.
- A config change that makes VouchCI check less (new rule `security/gate-weakened`).
- More ways to skip a test or to swallow an error: `it.skip.each`, `skipIf`, `this.skip`, `pytest.skip`, `except*`,
  `if err := f(); err != nil {}`.
- MCP servers started through `env`, `npm exec`, `pnpm dlx`, `uv tool run` and others, broad disk access, and secrets in
  arguments or URLs.

No longer reported:

- Tests that use the assertions of supertest, AVA, tap, Chai, Sinon or Cypress.
- Comment-like text inside template strings and JSX.
- Arabic, Hebrew and Persian spelling marks in agent files.
- `uvx` packages pinned with `name@1.2.3`.

Changed:

- A test that is skipped under a condition is now a warning, not an error.
- Large diffs take far less time.

## 0.1.1 - 2026-12-24

- VouchCI is on npm: `npm install -g vouchci`. The checks are the same as in 0.1.0.

## 0.1.0 - 2026-12-23

First release. VouchCI checks the lines that a pull request changes, with fixed rules and without calling an AI model.

- Shortcuts in code: empty `catch` blocks, stubs, `any` casts and disabled lint rules.
- Tests that prove nothing: skipped tests, removed assertions and assertions that are always true, with optional mutation
  testing for JS and TS.
- Agent files that grow too much, unpinned MCP servers, hardcoded secrets and hidden characters.
- Reports for the terminal, Markdown, JSON, SARIF and one comment on the pull request.
