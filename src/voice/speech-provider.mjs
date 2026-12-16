/**
 * Switchable SpeechProvider abstraction for Wednesday TTS & STT.
 * Preserves English and Hindi/Hinglish support across macOS say, edge-tts, and VoiceListener.
 * @module voice/speech-provider
 */
import { MacosSpeaker } from "./speaker.mjs";
import { VoiceListener } from "./listener.mjs";

/**
 * Create a TTS SpeechProvider ("macos" or "edge-tts" with automatic macOS say fallback).
 * @param {{
 *   provider?: string,
 *   runCommand: import("../core/types.mjs").CommandRunner,
 *   voice?: string,
 *   neuralVoice?: string
 * }} options
 * @returns {{ name: string, speak: (text: string) => Promise<void> }}
 */
export function createSpeechOutputProvider(options) {
  const mode = (options.provider ?? process.env["WEDNESDAY_TTS"] ?? "edge").trim().toLowerCase();
  const macosSpeaker = new MacosSpeaker(options.runCommand, options.voice);

  if (mode === "system" || mode === "macos") {
    return {
      name: "macos-say",
      speak: (text) => macosSpeaker.speak(text)
    };
  }

  return {
    name: "edge-tts",
    async speak(text) {
      const clean = text.replace(/[`*]/g, "").trim();
      if (!clean) {
        return;
      }
      const hasDevanagari = /[\u0900-\u097F]/.test(clean);
      const neuralVoice =
        options.neuralVoice ??
        process.env["WEDNESDAY_NEURAL_VOICE"] ??
        (hasDevanagari ? "hi-IN-MadhurNeural" : "en-IN-PrabhatNeural");
      const outPath = `/tmp/wednesday-tts-${Date.now()}.mp3`;

      const synth = await options.runCommand("edge-tts", [
        `--voice=${neuralVoice}`,
        "--rate=+12%",
        `--text=${clean}`,
        `--write-media=${outPath}`
      ]);
      if (synth.code === 0) {
        await options.runCommand("afplay", [outPath]);
        await options.runCommand("rm", ["-f", outPath]);
        return;
      }
      await macosSpeaker.speak(clean);
    }
  };
}

/**
 * Create a unified SpeechProvider combining input (STT) and output (TTS).
 * @param {{
 *   ttsProvider?: string,
 *   runCommand: import("../core/types.mjs").CommandRunner,
 *   voice?: string,
 *   neuralVoice?: string
 * }} options
 */
export function createSpeechProvider(options) {
  const output = createSpeechOutputProvider({
    provider: options.ttsProvider,
    runCommand: options.runCommand,
    voice: options.voice,
    neuralVoice: options.neuralVoice
  });
  const listener = new VoiceListener({ runCommand: options.runCommand });

  return {
    ttsName: output.name,
    speak: (text) => output.speak(text),
    listenOnce: () => listener.listenOnce()
  };
}
