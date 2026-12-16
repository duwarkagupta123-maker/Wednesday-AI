# Wednesday AI

**Wednesday AI** is a local-first, voice- and screen-aware personal AI assistant for **macOS (Apple Silicon)** inspired by Jarvis. It combines a native Swift menu bar app (3D WebGL2 Aura Blob orb, live speech recognition, barge-in interruption, and neural Hindi/English TTS) with a modular Node.js AI orchestration engine, multi-model Ollama routing, hybrid vector memory, macOS Accessibility/CoreGraphics automation, and an MCP server.

---

## 1. Architecture

```mermaid
flowchart TD
  UI["macOS Menu Bar App (WednesdayMenuBar.swift)\n3D Aura Blob • VAD Wake Word • Option+M / Option+Space • Warm edge-tts"]
  ORCH["AI Orchestrator (src/orchestration/)\nContextManager -> TaskPlanner -> ExecutionLoop -> ResultVerifier"]
  BRAIN["Multi-Model Brain Layer (src/brain/)\nModelRouter • OllamaModelManager • GeminiBrain • LocalRuleBrain"]
  MEM["Hybrid Memory (src/memory/)\nMemoryManager -> VectorMemoryStore (qwen3-embedding) + MemoryStore (JSON) + ChatHistory"]
  ACT["macOS Automation & Vision (src/actions/, src/vision/)\nSafetyGuard -> ActionRegistry -> macOS/Media/Pointer/Accessibility/VisionProvider"]
  MCP["MCP Server (src/mcp/server.mjs)\nJSON-RPC 2.0 stdio"]

  UI --> ORCH
  MCP --> ORCH
  ORCH --> BRAIN
  ORCH --> MEM
  ORCH --> ACT
```

---

## 2. Multi-Model Ollama Setup (16 GB Apple Silicon)

Wednesday routes tasks automatically by complexity while evicting conflicting heavy models (`keep_alive: 0`) so your 16 GB unified memory stays responsive:

| Role | Preferred Model | Installed Fallback | Used For |
|------|-----------------|--------------------|----------|
| `fast` | `qwen3.5:4b` | `llama3.2:latest` | App launches, volume, quick commands |
| `reasoning` | `qwen3.5:9b` | `llama3.1:8b` | Multi-step planning & scheduling |
| `coding` | `qwen2.5-coder:7b` | `qwen2.5-coder:1.5b-base` | Code explanation & debugging |
| `embedding` | `qwen3-embedding:0.6b` | Keyword fallback | Semantic vector memory search |
| `vision` | `qwen3.5:4b` | Gemini Vision | Local screenshot & UI element analysis |

Pull recommended models when ready:

```bash
ollama pull qwen3.5:4b
ollama pull qwen3.5:9b
ollama pull qwen2.5-coder:7b
ollama pull qwen3-embedding:0.6b
```

---

## 3. Installation & Configuration

1. Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
2. Configure `WEDNESDAY_BRAIN` (`hybrid`, `ollama`, `gemini`, or `local`) and optionally add `GEMINI_API_KEY` for cloud fallback.
3. Build and launch the native macOS menu bar app:
   ```bash
   npm run app:build
   open Wednesday.app
   ```

---

## 4. Hybrid Vector Memory & Migration

Personal memories are stored locally in `~/.wednesday/memory-vectors.json` with `0600` owner-only permissions, `userId` isolation, automatic credential/secret filtering, and `WEDNESDAY_MEMORY_ENABLED=true|false` toggle.

To migrate existing `~/.wednesday/memory.json` notes (creates an automatic timestamped backup first):

```bash
node scripts/migrate-memory.mjs default
```

---

## 5. Voice, Vision & macOS Automation

- **Hotkeys**: `Option + M` (speak / interrupt), `Option + Space` (type command), `Option + W` (toggle hands-free `"Jarvis"` / `"Hey Wednesday"` wake word).
- **TTS**: Uses warm `edge-tts` (`en-IN-PrabhatNeural` for English/Hinglish, `hi-IN-MadhurNeural` for Devanagari Hindi) with instant `/usr/bin/say` fallback.
- **Vision**: `HybridVisionProvider` tries local Ollama Vision first, then Gemini Vision. Screen content is wrapped with prompt-injection guards.
- **Pointer & Accessibility**: `move_pointer`, `left_click`, `right_click`, `double_click`, `drag_and_drop`, `scroll_at`, `mouse_position`, `screenshot_display`, `locate_screen_element`, and `interact_with_screen` (prefers macOS Accessibility APIs, falls back to validated CoreGraphics coordinates).

---

## 6. macOS Permissions Required

Grant these in **System Settings → Privacy & Security** for `Wednesday.app` (and your terminal if running CLI):
- **Microphone** (live voice & wake word)
- **Speech Recognition** (Apple `SFSpeechRecognizer`)
- **Accessibility** (pointer/keyboard control & UI element lookup)
- **Screen Recording** (`screencapture` for `see_screen` / `screen_task`)
- **Automation** (controlling Spotify, Chrome, Music, System Events)

---

## 7. Security & Privacy

- All actions pass through `ActionRegistry` (strict allowlist) and `SafetyGuard` (interactive confirmation for `moderate`/`destructive` actions).
- Arbitrary LLM-generated shell execution is never auto-approved.
- API keys and passwords are blocked from `MemoryStore`, `VectorMemoryStore`, and `ChatHistory`.
- Temporary screenshots are deleted in `finally` blocks after analysis.

---

## 8. Running Tests & Validation

```bash
make validate
# Runs: lint, typecheck, security-check, node --test tests/**/*.test.mjs, scaffold:check
```

---

## 9. Troubleshooting

- **Ollama not responding**: Start Ollama (`ollama serve` or open the Ollama app). Wednesday automatically falls back to Gemini or `LocalRuleBrain` when offline.
- **Orange mic indicator in menu bar**: macOS shows this whenever hands-free Wake Word (`Option + W`) is enabled. Toggle `Option + W` off and use `Option + M` for zero-indicator idle mode.
- **Voice not speaking neural audio**: Verify `edge-tts` is installed (`pip install edge-tts`), or set `WEDNESDAY_TTS=system` in `.env` to use `/usr/bin/say`.
