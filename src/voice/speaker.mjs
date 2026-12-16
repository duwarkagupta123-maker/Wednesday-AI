/**
 * macOS Text-to-Speech (TTS) Speaker.
 * Uses neural Indian human voice via edge-tts (en-IN-PrabhatNeural) when available,
 * with automatic fallback to macOS built-in 'say -v Rishi'.
 * @module voice/speaker
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, rmSync } from "node:fs";

const DEFAULT_VOICE = "Rishi";
const DEFAULT_RATE_WPM = "182";
const DEFAULT_NEURAL_VOICE = "en-IN-PrabhatNeural";

/**
 * Clean markdown, code fences, and awkward symbols before speaking aloud.
 * @param {string} text
 * @returns {string}
 */
export function formatForSpeech(text) {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_#>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Speaks assistant responses aloud on macOS.
 */
export class MacosSpeaker {
  /** @type {import("../core/types.mjs").CommandRunner} */
  #runCommand;
  /** @type {string} */
  #voice;
  /** @type {string} */
  #rate;
  /** @type {string} */
  #neuralVoice;

  /**
   * @param {import("../core/types.mjs").CommandRunner} runCommand
   * @param {string} [voice]
   * @param {string} [rate]
   * @param {string} [neuralVoice]
   */
  constructor(
    runCommand,
    voice = process.env["WEDNESDAY_VOICE"] ?? DEFAULT_VOICE,
    rate = process.env["WEDNESDAY_VOICE_RATE"] ?? DEFAULT_RATE_WPM,
    neuralVoice = process.env["WEDNESDAY_NEURAL_VOICE"] ?? DEFAULT_NEURAL_VOICE
  ) {
    this.#runCommand = runCommand;
    this.#voice = voice.trim();
    this.#rate = rate.trim();
    this.#neuralVoice = neuralVoice.trim();
  }

  /**
   * Speak text aloud using neural Indian voice if available, else macOS 'say'.
   * @param {string} text
   * @returns {Promise<boolean>}
   */
  async speak(text) {
    const clean = formatForSpeech(text);
    if (!clean) {
      return false;
    }

    if (this.#neuralVoice) {
      const hasEdgeTts = await this.#runCommand("which", ["edge-tts"]);
      if (hasEdgeTts.code === 0 && hasEdgeTts.stdout) {
        const mp3Path = join(tmpdir(), `wednesday-tts-${Date.now()}.mp3`);
        try {
          const gen = await this.#runCommand(
            "edge-tts",
            ["--voice", this.#neuralVoice, "--text", clean, "--write-media", mp3Path],
            15_000
          );
          if (gen.code === 0 && existsSync(mp3Path)) {
            const play = await this.#runCommand("afplay", [mp3Path], 30_000);
            if (play.code === 0) {
              return true;
            }
          }
        } finally {
          if (existsSync(mp3Path)) {
            rmSync(mp3Path, { force: true });
          }
        }
      }
    }

    const args = [];
    if (this.#voice) {
      args.push("-v", this.#voice);
    }
    if (this.#rate) {
      args.push("-r", this.#rate);
    }
    args.push(clean);
    const out = await this.#runCommand("say", args);
    return out.code === 0;
  }
}
