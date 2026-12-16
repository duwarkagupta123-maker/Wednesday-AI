# Antigravity Tooling, Skills & MCP Audit (Verified 2026-12-15)

This file records the exact tools, skills, subagents, and CLI binaries verified in the **Wednesday** workspace environment.

## 1. System CLI Binaries
| Binary | Status | Path / Version |
|---|---|---|
| `git` | Installed | `/opt/homebrew/bin/git` (`2.54.0`) |
| `node` | Installed | `/opt/homebrew/bin/node` (`v25.9.0`) |
| `npm` | Installed | `/opt/homebrew/bin/npm` (`11.12.1`) |
| `npx` | Installed | `/opt/homebrew/bin/npx` |
| `python3` | Installed | `/opt/homebrew/bin/python3` (`3.15.0`) |
| `pip3` | Installed | `/opt/homebrew/bin/pip3` |
| `make` | Installed | `/usr/bin/make` |
| `rtk` | Not on PATH | Fallback configured in `.agents/skills/rtk-token-optimization/SKILL.md` |
| `eslint` / `tsc` | Not on PATH | Offline fallback in `scripts/lint.mjs` & `scripts/typecheck.mjs` |
| `ruff` / `mypy` / `uv` / `gh` / `docker` | Not on PATH | — |

## 2. Built-in Antigravity Skills (13)
1. `agy-customizations` — Antigravity customization system guide (rules, skills, plugins, hooks, MCP)
2. `antigravity-guide` — Google Antigravity, `agy` CLI, IDE, and SDK reference
3. `automation` — Scheduled background automations
4. `conversations` — Programmatic conversation management
5. `generative_ui` — Interactive HTML widgets and artifacts
6. `mcp-app-development` — Build and debug MCP Apps
7. `migrate-agent-settings` — Migrate configs from Claude Code, Codex, Cursor, Gemini CLI
8. `migrate-workflows` — Migrate legacy workflows to skills
9. `plugin` — Manage and create plugins
10. `run-workflow` — Python multi-agent workflow orchestration (`run_workflow`)
11. `swarm_monitor` — Swarm stall monitor (swarm worker only)
12. `swarm_pane` — Swarm UI overview (swarm coordinator only)
13. `ui-plugin-navigation` — Open UI plugin panels in side pane

## 3. Built-in Subagents (4) & Agent Tools
- **Subagents**: `self`, `research`, `browser`, `image-generator`
- **Core Tools**: `run_command`, `read_file`, `write_file`, `edit_file`, `search_web`, `search_marketplace`, `list_plugin_accounts`, `invoke_subagent`, `define_subagent`, `manage_subagents`, `send_message`, `run_workflow`, `manage_task`, `schedule`, `swarm`, `update_focus`, `update_steps`, `ask_question`

## 4. Plugins & MCP Servers
- **Plugin Accounts**: None signed in (`list_plugin_accounts`: `No installed plugins declare account sign-ins.`)
- **Workspace MCP Config**: `mcp_config.json` configured with disabled templates for `filesystem-wednesday` and `git-wednesday` (ready to enable when needed).
