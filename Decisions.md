# Wednesday — Technical Decisions & Iteration Cycles

> Record all Architecture Decision Records (ADRs) and iteration cycles here. Never delete historical decisions—mark superseded ones as `Superseded by ADR-XXX`.

---

## Architecture Decision Records (ADRs)

### ADR-001: Zero-Dependency Quality Gates with Standard Config Parity
- **Date**: 2026-12-15
- **Status**: Accepted
- **Context**: `node` (v25.9.0), `npm` (11.12.1), `python3` (3.15.0), and `git` (2.54.0) are installed locally, while `eslint`, `tsc`, `ruff`, `mypy`, and `rtk` are not yet installed on PATH.
- **Decision**: Implement `scripts/lint.mjs`, `scripts/typecheck.mjs`, `scripts/security-check.mjs`, and `scripts/validate-scaffold.mjs` using built-in Node.js APIs (`node:test`, `node:assert`, `node:fs`, `node:child_process`) while also shipping standard `tsconfig.json`, `eslint.config.mjs`, and `.prettierrc.json`.
- **Consequences**:
  - `make validate` and `npm run validate` work immediately out of the box with zero network calls.
  - When `eslint` or `typescript` (`tsc`) are installed via `npm install`, the scripts automatically detect and invoke them.

### ADR-002: Five-Role Specialized Agent Pipeline
- **Date**: 2026-12-15
- **Status**: Accepted
- **Context**: Complex software delivery benefits from clear separation of concerns across design, backend, frontend/a11y, QA/security, and deployment.
- **Decision**: Define 5 specialized roles in `agents.md` and `.agents/rules/agent-roles.md`:
  1. Design & UX Architect
  2. Core Backend & Domain Engineer
  3. Frontend & Accessibility Engineer
  4. QA, Security & Automation Engineer
  5. DevOps & Deployment Engineer
- **Consequences**: Clear ownership, enforced handoff gates, and consistent adherence to SOLID, OOPS, WCAG 2.2 AA, and production readiness.

### ADR-003: Local Workspace Configuration for RTK & MCP
- **Date**: 2026-12-15
- **Status**: Accepted
- **Context**: The user uses RTK-style token optimization workflows and MCP tools. Auditing the environment showed `rtk` is not on PATH and no plugin accounts are signed in.
- **Decision**: Configure `.agents/skills/rtk-token-optimization/SKILL.md` with binary detection + fallback rules, and provide a clean `mcp_config.json` template in the project root.
- **Consequences**: Agents automatically use `rtk` when available and fall back cleanly to concise CLI flags otherwise.

### ADR-004: Step 1 macOS Action Engine, Safety Guard & Switchable Brain
- **Date**: 2026-12-16
- **Status**: Accepted
- **Context**: Wednesday is evolving into a Voice + Text macOS AI assistant (better than Siri) that can control apps, system settings, routines, and shell actions in natural English/Hinglish.
- **Decision**:
  - **Polymorphic Action Registry (OCP/ISP)**: Every macOS capability implements `ActionHandler` (`name`, `description`, `riskLevel`, `execute(params, context)`), dispatched via `ActionRegistry` without `switch` branching.
  - **Injectable Ports (DIP)**: `CommandRunner` (`execFile`-based, no shell injection) and `ConfirmationPrompt` are injected into handlers and `SafetyGuard` for deterministic offline testing.
  - **Safety Guard**: `safe` actions run immediately; `moderate` and `destructive` actions require explicit user confirmation and emit structured audit entries.
  - **Switchable `BrainProvider` Strategy**: Define `BrainProvider.parse(input)` returning `ActionIntent[]`. Step 1 ships `LocalRuleBrain` (supports Hinglish + multi-step splitting on `aur`/`and`/`,`), with `BrainFactory` ready for Step 2 (`gemini` / `ollama`) adapters.
- **Consequences**:
  - Step 1 runs immediately offline with zero API keys or `node_modules` dependencies.
  - All macOS commands are testable via mocked `CommandRunner` and `ConfirmationPrompt`.

### ADR-005: Step 2 Switchable AI Brain Adapters (Gemini API, Local Ollama & Hybrid Fallback)
- **Date**: 2026-12-16
- **Status**: Accepted
- **Context**: Step 1 established `BrainProvider` with `LocalRuleBrain`. To understand arbitrary natural Hinglish/English sentences and complex multi-step requests, Wednesday needs LLM-backed `BrainProvider` implementations without adding third-party `node_modules` dependencies.
- **Decision**:
  - **Zero-Dependency HTTP Adapters**: Implement `GeminiBrain` (Google Gemini REST API) and `OllamaBrain` (local `/api/chat`) using built-in Node.js `fetch` with `AbortSignal.timeout`.
  - **Injectable `fetchFn` (DIP)**: Both adapters accept an optional `fetchFn` dependency so unit tests run deterministically offline.
  - **Strict JSON Intent Protocol**: `prompt-builder.mjs` injects registered `ActionHandler` schemas and parses strict JSON `ActionIntent[]` responses safely.
  - **Hybrid Fallback (`FallbackBrain`)**: Tries the configured AI brain first and falls back to `LocalRuleBrain` if offline or unreachable.
- **Consequences**:
  - Users can switch brains via `WEDNESDAY_BRAIN=local|gemini|ollama|hybrid` with zero code changes.
  - API keys (`GEMINI_API_KEY`) are read strictly from environment variables and never stored in source control.

### ADR-006: Step 3 Voice Input/Output & macOS Quick Popup
- **Date**: 2026-12-16
- **Status**: Accepted
- **Context**: Wednesday needs Siri-like voice output, mic/dictation input, and a quick popup launcher on macOS without requiring heavy native `node_modules` bindings.
- **Decision**:
  - **Voice Output (`MacosSpeaker`)**: Uses macOS built-in `say` via injectable `CommandRunner` (DIP), toggled via `--speak`, `WEDNESDAY_SPEAK=true`, or REPL `speak on|off`.
  - **Voice Input (`VoiceListener`)**: Strategy-based listener that uses `rec` + `whisper`/`whisper-cli` when installed, and gracefully falls back to a native macOS `osascript` dialog (supporting macOS Dictation `Fn+Fn` or quick typing).
  - **Quick Popup (`--popup`)**: Native macOS `osascript` input dialog that executes commands through `WednesdayAssistant` (with Safety Guard confirmation dialogs in GUI mode!) and optionally speaks the result.
- **Consequences**:
  - Works out of the box on every macOS machine with zero extra dependencies, and automatically upgrades when `whisper` + `sox` are installed.

### ADR-007: Step 4 Jarvis Always-On Wake-Word Daemon
- **Date**: 2026-12-16
- **Status**: Accepted
- **Context**: The user wants hands-free Jarvis-like behavior where Wednesday listens continuously for a wake word without opening a terminal or typing commands.
- **Decision**:
  - **JarvisDaemon (`src/voice/jarvis-daemon.mjs`)**: Runs a continuous listen -> wake-word check -> execute -> speak loop using `VoiceListener`, `WednesdayAssistant`, `MacosSpeaker`, and `showMacosConfirmDialog` for Safety Guard.
  - **Wake-Word Extraction (`extractWakeCommand`)**: Pure function matching configurable wake words (`wednesday`, `hey wednesday`, `jarvis`) and stripping the wake prefix before passing the command to `WednesdayAssistant`.
  - **Fail Fast Pre-flight**: Checks `detectVoiceCapabilities` on startup; if `rec` (`sox`) or `whisper`/`whisper-cli` is missing, reports the exact `brew install` command and stops cleanly.
  - **Graceful Shutdown**: Handles `SIGINT`/`SIGTERM` cleanly to exit the loop.
- **Consequences**:
  - Once `sox` and `whisper-cpp` are installed, `./w --jarvis` (or a macOS LaunchAgent) runs completely hands-free in the background.

### ADR-008: Step 5 Native macOS Screen Control & Vision Actions
- **Date**: 2026-12-16
- **Status**: Accepted
- **Context**: To bring Freefall-style screen agency to Wednesday, the assistant needs to inspect the active window/screen and perform GUI actions (click, type, scroll, keyboard shortcuts) without third-party native npm dependencies.
- **Decision**:
  - **Modular `src/actions/screen-actions.mjs`**: Register `type_text`, `press_key`, `click_at`, `scroll_screen`, `active_window`, and `see_screen` as `ActionHandler`s in `ActionRegistry`.
  - **Native macOS Drivers**: Use `osascript` (`System Events`) for keyboard input and frontmost window inspection, and `/usr/bin/swift -e` (`CoreGraphics` `CGEvent`) for pixel-accurate mouse clicks and wheel scrolling.
  - **Safety Classification**: `active_window`, `scroll_screen`, `see_screen`, and `press_key` are `safe`; `click_at` and `type_text` are `moderate` (gated by `SafetyGuard`).
  - **Screen Vision (`see_screen`)**: Captures a temporary screenshot (`screencapture -x`), analyzes it via Gemini Vision when `GEMINI_API_KEY` is configured (or returns active window context offline), and deletes the temporary image in `finally`.
- **Consequences**:
  - Zero external dependencies; all screen actions are testable via mocked `CommandRunner` and `fetchFn`.
  - macOS Accessibility & Screen Recording permissions are requested by macOS on first GUI/screen use.

### ADR-009: Step 6 Native macOS Menu Bar App (Wednesday.app) & Emergency Stop
- **Date**: 2026-12-16
- **Status**: Accepted
- **Context**: Users should be able to control Wednesday (Quick Popup, Start Jarvis, Emergency Stop, Logs) from the macOS Menu Bar without opening Terminal.
- **Decision**:
  - **Native AppKit Menu Bar (`app/WednesdayMenuBar.swift`)**: Compiled with `/usr/bin/swiftc` into `Wednesday.app` (`LSUIElement = true`) using standard `NSStatusBar` and `NSMenu` (inherently VoiceOver and keyboard accessible per WCAG 2.2 AA).
  - **Emergency Stop**: Immediately terminates active `say`, `rec`, and `whisper-cli` processes and boots out `com.wednesday.jarvis`.
  - **Build Script (`scripts/build-app.mjs`)**: Generates `Wednesday.app/Contents/Info.plist` and compiles the Swift binary via `npm run app:build` / `make app`.
- **Consequences**:
  - Zero third-party dependencies; double-clicking `Wednesday.app` puts a native Wednesday icon in the macOS Menu Bar.

### ADR-010: Step 7 Zero-Dependency MCP Stdio Server
- **Date**: 2026-12-16
- **Status**: Accepted
- **Context**: External AI tools (Antigravity, Claude, Cursor) should be able to invoke Wednesday's macOS and Screen actions via Model Context Protocol (MCP) without third-party SDK dependencies.
- **Decision**:
  - **Stdio JSON-RPC 2.0 Server (`src/mcp/server.mjs`)**: Implements `initialize`, `ping`, `tools/list`, and `tools/call` over newline-delimited stdin/stdout.
  - **Testable `McpServer` Class**: Separates pure `handleMessage(request)` protocol handling from stdio transport (SRP/DIP).
  - **Headless Safety Guard**: In MCP mode, `safe` actions run immediately while `moderate`/`destructive` actions require explicit `WEDNESDAY_MCP_ALLOW_RISKY=true` (or an injected `ConfirmationPrompt`).
- **Consequences**:
  - Any MCP-compatible client can connect via `node src/mcp/server.mjs` (`mcp_config.json`).

### ADR-011: Step 8 Siri-Style Animated Floating Orb UI
- **Date**: 2026-12-16
- **Status**: Accepted
- **Context**: The user wants a round, animated Siri-like visual orb that appears on screen when Wednesday is activated via wake word (`Hey Wednesday` / `Jarvis`) and hides when idle.
- **Decision**:
  - **IPC via State File (`/tmp/wednesday-orb-state.json`)**: `orb-state.mjs` writes `{ state: "idle" | "listening" | "thinking" | "speaking", text, updatedAt }` with an injectable `orbNotifier` port in `JarvisDaemon` (DIP).
  - **Native AppKit + CoreAnimation Orb (`app/WednesdayMenuBar.swift`)**: Borderless floating `NSPanel` with multi-layer glowing gradient rings (`CAGradientLayer` + `CAShapeLayer`) and smooth pulse/rotation animations, respecting `NSWorkspace.shared.accessibilityDisplayShouldReduceMotion` (WCAG 2.2 AA).
- **Consequences**:
  - Zero extra dependencies; works seamlessly across the background `LaunchAgent` and `Wednesday.app`.

### ADR-012: Step 9 Instant Global Hotkey (Option+Space), Floating Command Bar & Agentic Screen Loop
- **Date**: 2026-12-16
- **Status**: Accepted
- **Context**: Continuous 5s `rec + whisper-cli` polling introduces multi-second latency and false triggers. A Freefall/Spotlight-grade UX needs an instant global hotkey (`Option+Space`), a floating command bar (supporting typing or instant macOS Dictation `Fn+Fn`), and a bounded multi-step screen agent loop.
- **Decision**:
  - **Carbon Global Hotkey (`Option+Space`) + Floating Bar (`app/WednesdayMenuBar.swift`)**: Instantly opens a borderless floating command bar with the animated Siri orb; `Esc` cancels/dismisses immediately.
  - **Bounded Screen Agent (`src/actions/screen-agent.mjs`)**: `screen_task` executes up to 4 observe -> plan -> act iterations via `ActionContext.executeIntent` (preserving `SafetyGuard` gates), using Gemini Vision when `GEMINI_API_KEY` is present.
- **Consequences**:
  - Zero polling lag or background CPU/mic noise; instant activation from any app.

### ADR-013: Step 10 Persistent Personal Memory & Task Store
- **Date**: 2026-12-16
- **Status**: Accepted
- **Context**: Every `cli.mjs` invocation starts in a fresh process, so Wednesday previously forgot user facts, preferences, and tasks between commands.
- **Decision**:
  - **JSON-Backed `MemoryStore` (`src/memory/memory-store.mjs`)**: Stores personal memories (`notes`) and persistent `tasks` in `~/.wednesday/memory.json` (configurable via `WEDNESDAY_MEMORY_PATH` or constructor path for isolated tests).
  - **Memory & Task `ActionHandler`s (`src/actions/memory-actions.mjs`)**: `remember_note`, `recall_notes`, `forget_note` (`moderate`, gated by `SafetyGuard`), `add_task`, `list_tasks`, `complete_task`.
  - **Context Injection**: `MemoryStore.getPromptContext()` is passed to `buildSystemPrompt` so Gemini and Ollama brains can answer personal questions using saved memories.
- **Consequences**:
  - Zero external database dependencies; memories persist across voice, CLI, and MCP sessions.

### ADR-014: Step 11 Direct Spotify & YouTube Playback Actions
- **Date**: 2026-12-16
- **Status**: Accepted
- **Context**: Commands like "play something on Spotify" or "open yt and play a video on X" previously only opened the app or homepage without starting playback or playing a video.
- **Decision**:
  - **Add `src/actions/media-actions.mjs`**:
    - `play_spotify`: Resumes/plays Spotify via AppleScript for generic requests, or opens `spotify:search:<query>` for specific tracks/artists.
    - `play_youtube`: Fetches YouTube search results (`fetchFn` injectable for offline tests), extracts the top `videoId`, and opens `https://www.youtube.com/watch?v=<id>&autoplay=1` (falling back to search results if offline).
    - `pause_media`: Pauses active Spotify or Apple Music playback.
  - **Smart Compound Rule**: Collapse `"open yt/youtube and play ..."` and `"open spotify and play ..."` into a single `play_youtube` / `play_spotify` intent so duplicate tabs are not opened.
- **Consequences**:
  - Zero extra dependencies; YouTube topics auto-play the top matching video and Spotify commands trigger playback directly.

---

## Iteration Cycles

### Iteration 0 — Project Bootstrap & Governance Scaffold
- **Goal**: Establish Wednesday directory, governance docs (`agents.md`, `Memories.md`, `Decisions.md`, `Workflows.md`), `.agents/` customizations, `references/`, and automated quality gates.
- **Owner**: All 5 roles (Bootstrap)
- **Status**: Done — Validated via `make validate`

### Iteration 1 — Step 1: Core macOS Action Engine, Safety Guard & Interactive CLI
- **Goal**: Deliver working text CLI + Hinglish multi-step parser + macOS native actions + Safety Guard + full unit test coverage.
- **Scope**: `src/core/`, `src/actions/`, `src/brain/`, `src/cli.mjs`, `tests/`
- **Quality Gate**: `make validate` passing
- **Status**: Done — 15/15 tests passing

### Iteration 2 — Step 2: Switchable AI Brain Adapters (Gemini + Ollama + Hybrid)
- **Goal**: Add `GeminiBrain`, `OllamaBrain`, `FallbackBrain`, and strict JSON prompt/response parsing.
- **Scope**: `src/brain/`, `src/cli.mjs`, `src/index.mjs`, `tests/`
- **Quality Gate**: `make validate` passing
- **Status**: In Progress

### Iteration Template (Copy for New Cycles)
```markdown
### Iteration N — <Title>
- **Goal**: <What this iteration delivers>
- **Scope**: <Modules / issues covered>
- **Quality Gate**: `make validate` passing
- **Outcome**: <Summary of results & follow-ups>
```
