# Contributing to VouchCI

Thank you for helping make AI-assisted code reviews fast, honest, and deterministic!

## Local Development

Requirements: **Node.js >= 20** and **Git**.

```bash
git clone https://github.com/seifeddineamireche/vouchci.git
cd vouchci
npm install
npm run typecheck
npm test
npm run build
```

Run VouchCI against its own current git diff:

```bash
node dist/cli.js check
```

## Add a New Verification Rule in 10 Minutes

One of the highest-impact ways to contribute is adding a deterministic rule or language preset (Python, Go, Rust, Ruby, Java, C#, MCP security patterns):

1. **Choose the pillar:**
   - `src/analyzers/slop.ts` — AI-slop structural patterns & hardcoded secrets
   - `src/analyzers/test-honesty.ts` — Skipped/focused/empty/tautological tests & assertion removal
   - `src/analyzers/agent-budget.ts` — Agent instruction files, MCP configs & prompt-injection patterns
   - `src/analyzers/mutation.ts` — Diff-scoped AST mutation operators
2. **Register rule metadata** in `BUILTIN_RULES` inside `src/engine.ts`.
3. **Keep false positives near zero:** Only emit findings on lines present in `file.addedLineNumbers` (or diffs of agent config files) so legacy code is never flagged.
4. **Add unit tests** in `tests/` covering **both positive detection and negative (no false positive) cases**.
5. Run `npm run typecheck && npm run build && npm test` before opening a Pull Request.

## Pull Request Checklist

- [ ] Deterministic, zero-LLM-cost logic (no external network calls in analyzers).
- [ ] Positive + negative tests added in `tests/`.
- [ ] `npm run typecheck`, `npm run build`, and `npm test` all pass cleanly.
- [ ] New rules documented in `BUILTIN_RULES` and `README.md`.

## License & Contributions

All contributions to VouchCI are licensed under the **Apache License 2.0** (`LICENSE`).
