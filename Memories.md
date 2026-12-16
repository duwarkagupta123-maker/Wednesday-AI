# Wednesday — Project Memories & Context

> Persistent knowledge base for **Wednesday**. Store verified facts, environment context, conventions, and lessons learned here so every agent and session starts aligned.

---

## 1. Project Identity
- **Project Name**: Wednesday
- **Root Directory**: `/Users/duwarakagupta/Downloads/Wednesday`
- **Initialized**: 2026-12-15
- **VCS**: Git (local repository initialized)

---

## 2. Verified Environment & Tooling Baseline
Observed during initial project setup:
- **OS**: macOS (Darwin)
- **Node.js**: `v25.9.0` (`/opt/homebrew/bin/node`)
- **npm**: `11.12.1` (`/opt/homebrew/bin/npm`)
- **Python**: `3.15.0` (`/opt/homebrew/bin/python3`)
- **Git**: `2.54.0` (`/opt/homebrew/bin/git`)
- **Make**: `/usr/bin/make`

### Tooling Audit Findings (2026-12-15)
- **Installed & Ready**: `git`, `node`, `npm`, `npx`, `python3`, `pip3`, `make`.
- **Not Found on PATH**: `rtk`, `uv`, `ruff`, `mypy`, `eslint`, `tsc`, `gh`, `docker`, `cargo`, `go`.
- **Action Taken**: Configured zero-dependency Node.js validation scripts in `scripts/` (`lint.mjs`, `typecheck.mjs`, `security-check.mjs`, `validate-scaffold.mjs`) alongside standard configs (`tsconfig.json`, `eslint.config.mjs`, `.prettierrc.json`) so all quality gates run immediately offline and upgrade seamlessly when devDependencies are installed.

---

## 3. Antigravity Skills & MCP Audit Summary
- **Workspace Customizations**: Configured in `.agents/` (`rules/`, `skills/`, `skills.json`) and `mcp_config.json`.
- **RTK Skill**: Configured `.agents/skills/rtk-token-optimization/SKILL.md` with automatic fallback to concise native CLI flags when the `rtk` binary is not installed.
- **Plugin Accounts**: None connected (`list_plugin_accounts` returned no signed-in plugin accounts).
- **Built-in Antigravity Skills Available**: `agy-customizations`, `antigravity-guide`, `automation`, `conversations`, `generative_ui`, `mcp-app-development`, `migrate-agent-settings`, `migrate-workflows`, `plugin`, `run-workflow`, `swarm_monitor`, `swarm_pane`, `ui-plugin-navigation`.

---

## 4. Key Conventions & Lessons Learned
- Always run `make validate` (or `npm run validate`) before committing or handing off work.
- Keep `references/` stocked with verified technical references only—never unverified assumptions.
- Update this file whenever new infrastructure, external APIs, or domain constraints are introduced.
