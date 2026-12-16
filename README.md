# Wednesday AI

**Wednesday** is a modular, privacy-conscious **Voice + Screen AI Assistant** for macOS. It combines natural English & Hinglish voice/text commands, a 3-tier switchable AI brain (`Gemini -> Ollama -> Local`), persistent personal memory & task management, safe macOS & screen automation, an MCP server, and a native 3D Liquid-Glass orb Menu Bar app (`Wednesday.app`).

---

## Features

- **Native macOS Menu Bar App (`Wednesday.app`)**:
  - **3D Translucent Water-Drop Orb** rendered at 60fps via SceneKit + custom GLSL surface/geometry shaders.
  - **Global Hotkeys**:
    - `Option + M`: Live voice command with real-time transcription, 5-second silence auto-execute, and 5-second follow-up loop.
    - `Option + Space`: Floating command bar for fast typing.
    - `Esc`: Instant cancel / stop speaking.
  - **Wake Word (`"Jarvis"` / `"Hey Wednesday"`)**: Native `SFSpeechRecognizer` listener (toggleable from the `🎙️ W` menu).
  - **Media Auto-Pause**: Automatically pauses Spotify or Apple Music when Wednesday activates.
- **Natural Indian Human Voice**:
  - Uses `edge-tts` (`en-IN-PrabhatNeural` or `en-IN-NeerjaNeural`) with automatic offline fallback to macOS `say -v Rishi`.
- **Switchable 3-Tier AI Brain (`WEDNESDAY_BRAIN=hybrid`)**:
  - **Gemini API** (with 5-minute circuit breaker on errors) -> **Local Ollama** (`llama3.2`) -> **Offline `LocalRuleBrain`** (English + Hinglish multi-step parser).
- **Mac & Screen Control with SafetyGuard**:
  - Open/close apps (prefers installed desktop apps before browser fallback), open URLs/folders, volume, Dark Mode, screenshots, battery/OS info, routines (`coding_mode`, `study_mode`, `chill_mode`).
  - Screen actions (`type_text`, `press_key`, `click_at`, `scroll_screen`, `active_window`, `see_screen`, `screen_task`).
  - `SafetyGuard` auto-approves `safe` actions and requires explicit confirmation (CLI prompt or native macOS dialog) for `moderate` and `destructive` actions.
- **Persistent Personal Memory & Tasks**:
  - Saves notes and to-do tasks in `~/.wednesday/memory.json` with `0600` owner-only permissions, corrupted-file backup recovery, and automatic rejection of passwords/API keys/tokens.
- **Zero-Dependency MCP Server**:
  - Stdio JSON-RPC 2.0 server (`src/mcp/server.mjs`) exposing `wednesday_run` and registered actions to external AI clients.

---

## Prerequisites

- **macOS** (Apple Silicon or Intel) with Xcode Command Line Tools (`swiftc`)
- **Node.js** `>= 22.0.0` (`node -v`)
- **Optional (for enhanced local AI & voice)**:
  - [Ollama](https://ollama.com/download/mac) for 100% offline LLM reasoning
  - Python 3 + `edge-tts` for neural Indian voice output
  - `sox` + `whisper-cpp` (`brew install sox whisper-cpp`) for Whisper CLI fallback

---

## Installation

```bash
git clone https://github.com/duwarkagupta123-maker/Wednesday-AI.git
cd Wednesday-AI
cp .env.example .env
npm run app:build
```

Verify the installation:

```bash
make validate
```

---

## Environment Variables

Copy `.env.example` to `.env` (`.env` is gitignored and never committed):

| Variable | Default | Description |
|---|---|---|
| `WEDNESDAY_BRAIN` | `local` (`.env.example`: `hybrid`) | `local`, `gemini`, `ollama`, or `hybrid` |
| `GEMINI_API_KEY` | *(empty)* | Google Gemini API key (never commit this) |
| `WEDNESDAY_GEMINI_MODEL` | `gemini-2.0-flash` | Gemini model ID |
| `WEDNESDAY_OLLAMA_URL` | `http://localhost:11434` | Local Ollama server URL |
| `WEDNESDAY_OLLAMA_MODEL` | `llama3.2` | Local Ollama model name |
| `WEDNESDAY_NEURAL_VOICE` | `en-IN-PrabhatNeural` | `edge-tts` voice (`en-IN-NeerjaNeural` for female) |
| `WEDNESDAY_VOICE` | `Rishi` | Offline macOS `say` fallback voice |
| `WEDNESDAY_MEMORY_PATH` | `~/.wednesday/memory.json` | Custom path for persistent memory JSON |
| `WEDNESDAY_MCP_ALLOW_RISKY` | `false` | Set `true` only if MCP clients may run `moderate`/`destructive` tools |

---

## Gemini Setup (Optional Cloud AI + Screen Vision)

1. Create a free API key at [Google AI Studio](https://aistudio.google.com/apikey).
2. Add it to `.env`:
   ```env
   WEDNESDAY_BRAIN=hybrid
   GEMINI_API_KEY=your_key_here
   WEDNESDAY_GEMINI_MODEL=gemini-2.0-flash
   ```

---

## Ollama Setup (100% Offline LLM)

1. Install Ollama from [ollama.com/download/mac](https://ollama.com/download/mac) or `brew install ollama`.
2. Pull a model and keep the Ollama app running:
   ```bash
   ollama pull llama3.2
   ```
3. Set `WEDNESDAY_BRAIN=ollama` (or `hybrid`) in `.env`.

---

## Voice Setup

- **Live Speech Input**: Built into `Wednesday.app` using Apple `SFSpeechRecognizer` (`en-IN`).
- **Neural Indian Voice Output**:
  ```bash
  pip3 install --user edge-tts
  ```
  If `edge-tts` is unavailable or offline, Wednesday automatically falls back to `say -v Rishi`.
- **Optional Whisper CLI Fallback**:
  ```bash
  brew install sox whisper-cpp
  mkdir -p models && curl -L -o models/ggml-base.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin
  ```

---

## macOS Permissions

On first use, macOS may ask you to grant `Wednesday.app` permissions in **System Settings -> Privacy & Security**:

1. **Microphone**: Required for `Option + M` and Wake Word listening.
2. **Speech Recognition**: Required for live on-screen transcription (`SFSpeechRecognizer`).
3. **Accessibility**: Required for `type_text`, `press_key`, `click_at`, `scroll_screen`, and `active_window`.
4. **Screen Recording**: Required for `take_screenshot`, `see_screen`, and `screen_task`.
5. **Automation (System Events / Spotify / Music)**: Required for app quitting, keyboard shortcuts, and media auto-pause.

---

## How to Run

### 1. Menu Bar App (Recommended)
```bash
npm run app:build
open Wednesday.app
```
- Click `🎙️ W` in the top-right Menu Bar, or press **`Option + M`** to speak / **`Option + Space`** to type.

### 2. Terminal / One-Shot CLI
```bash
./w
./w "chrome khol aur volume 40% kar"
./w "yaad rakh mera meeting 5 baje hai"
```

### 3. MCP Server
```bash
npm run mcp
```
Or point your MCP client to [mcp_config.json](mcp_config.json).

---

## Troubleshooting

- **Orb appears but voice does not transcribe**: Check **System Settings -> Privacy & Security -> Microphone** and **Speech Recognition** for `Wednesday`.
- **Click/type/window actions fail**: Grant **Accessibility** permission to `Wednesday` (and `Terminal` if running via CLI).
- **Ollama not responding**: Make sure the **Ollama** app is open (`curl http://localhost:11434/api/tags`).
- **Quality gates**: Run `make validate` to verify lint, typecheck, security scan, unit tests, and scaffold integrity.
