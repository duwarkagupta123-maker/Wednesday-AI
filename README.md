# Wednesday

Structured engineering workspace with governance, specialized 5-role agent rules, audited skills/MCP configuration, verified technical references, and automated quality gates.

## Quickstart

```bash
# Run all quality gates (tests, lint, typecheck, security, scaffold check)
make validate
# or
npm run validate
```

## Core Files
- [agents.md](./agents.md) — Coding standards (SOLID, OOPS, WCAG 2.2 AA, Production Readiness) & 5 specialized agent roles
- [Memories.md](./Memories.md) — Persistent project context, environment baseline, and audit findings
- [Decisions.md](./Decisions.md) — Architecture Decision Records (ADRs) and iteration cycles
- [Workflows.md](./Workflows.md) — Development, testing, debugging, and deployment runbooks
- [references/](./references/README.md) — Verified technical documentation and checklists
- [.agents/](./.agents/skills.json) — Antigravity workspace rules and skills (including RTK token optimization)
- [mcp_config.json](./mcp_config.json) — Audited MCP server configuration
