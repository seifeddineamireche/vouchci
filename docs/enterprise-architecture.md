# Open-Core Architecture & Optional Enterprise Roadmap

VouchCI follows a clean **Apache-2.0 Open-Core** model designed to guarantee two invariants:

1. **100% OSI-Approved Core Forever:** Every CLI command, AST analyzer, test-honesty check, diff-scoped mutation engine, MCP security audit, SARIF exporter, and GitHub Action lives in the Apache-2.0 core and runs locally or self-hosted with zero proprietary dependencies.
2. **Clean Extension Boundary for Optional Commercial Tiers:**
   - **Rule Plugin Interface (`RulePlugin` in `src/types.ts`):** Future enterprise policy packs (e.g., organization-wide compliance rules, custom secret scanners, IP/licensing gates) plug in cleanly without modifying core analyzers.
   - **Optional Hosted Cloud GitHub App (Future):** Zero-config parallel cloud mutation runners (<20s CI), cross-repo AI code-quality analytics dashboards, team token-budget leaderboards, SAML/SSO, and SOC 2 / EU AI Act audit exports — isolated in a separate repository or commercial `/ee` directory so the Apache-2.0 core remains cleanly buildable standalone.
