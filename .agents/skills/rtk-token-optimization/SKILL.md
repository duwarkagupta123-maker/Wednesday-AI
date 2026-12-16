---
name: rtk-token-optimization
description: >-
  Token-efficient CLI execution using RTK (Rust Token Killer) when installed,
  with automatic fallback to concise native CLI flags when rtk is absent.
---

# RTK Token Optimization Skill

## Purpose
Minimize LLM context bloat from verbose `git`, test, lint, and directory outputs.

## Audit Status (2026-12-15)
- `rtk` binary was **not found** on `PATH` during initial project audit.
- When `rtk` is installed (`brew install rtk` or `cargo install rtk-cli`), prefix supported commands with `rtk`.
- Until `rtk` is installed, use the **Native Concise Fallback** below.

## Usage Rules
1. Check availability once per session if needed: `command -v rtk`
2. If `rtk` is present:
   - `rtk git status` / `rtk git diff` / `rtk git log -n 10`
   - `rtk npm test`
3. Native Concise Fallback (when `rtk` is absent):
   - `git status --short --branch`
   - `git diff --stat`
   - `git log --oneline -n 10`
   - Prefer targeted `read_file` line ranges over dumping whole files.
