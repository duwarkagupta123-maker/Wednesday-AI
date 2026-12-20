/**
 * System & Permission Readiness Doctor for Lucky AI (adapted from Freefall doctor).
 * Checks local binaries, AI provider config, and macOS readiness without leaking secrets.
 * @module core/doctor
 */
import { detectVoiceCapabilities } from "../voice/voice-capabilities.mjs";

/**
 * Run readiness diagnostics for Lucky AI.
 * @param {import("./types.mjs").CommandRunner} runCommand
 * @param {{ env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<{ ok: boolean, checks: readonly { name: string, ok: boolean, detail: string }[], problems: readonly string[] }>}
 */
export async function runDoctor(runCommand, options = {}) {
  const env = options.env ?? process.env;
  const caps = await detectVoiceCapabilities(runCommand);
  const hasGeminiKey = Boolean((env["GEMINI_API_KEY"] ?? "").trim());
  const ollamaOut = await runCommand("which", ["ollama"]);
  const hasOllama = ollamaOut.code === 0;

  const checks = [
    {
      name: "Voice STT (sox rec)",
      ok: caps.rec,
      detail: caps.rec ? "Installed" : "Missing — install with: brew install sox"
    },
    {
      name: "Offline Whisper (whisper-cli)",
      ok: caps.whisperCli || caps.whisper,
      detail: caps.whisperCli || caps.whisper ? "Installed" : "Missing — install with: brew install whisper-cpp"
    },
    {
      name: "Neural TTS (edge-tts)",
      ok: caps.edgeTts,
      detail: caps.edgeTts ? "Installed (fallback: macOS say)" : "Not installed — using macOS 'say'"
    },
    {
      name: "Local AI (Ollama)",
      ok: hasOllama,
      detail: hasOllama ? "Installed" : "Not installed — using local rules / Gemini"
    },
    {
      name: "Cloud AI (GEMINI_API_KEY)",
      ok: hasGeminiKey,
      detail: hasGeminiKey ? "Configured" : "Not set in .env"
    }
  ];

  const problems = checks
    .filter((c) => !c.ok && (c.name.includes("Voice") || c.name.includes("Whisper")))
    .map((c) => `${c.name}: ${c.detail}`);
  return { ok: problems.length === 0, checks, problems };
}
