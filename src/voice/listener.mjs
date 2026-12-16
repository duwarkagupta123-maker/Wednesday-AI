/**
 * VoiceListener captures speech via Whisper (when installed) or macOS Dictation dialog.
 * @module voice/listener
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync, existsSync, readFileSync } from "node:fs";
import { detectVoiceCapabilities } from "./voice-capabilities.mjs";

const DEFAULT_RECORD_SECONDS = 4;

/**
 * Captures user voice or dictation input on macOS.
 */
export class VoiceListener {
  /** @type {import("../core/types.mjs").CommandRunner} */
  #runCommand;
  /** @type {number} */
  #recordSeconds;

  /**
   * @param {import("../core/types.mjs").CommandRunner} runCommand
   * @param {number} [recordSeconds]
   */
  constructor(runCommand, recordSeconds = DEFAULT_RECORD_SECONDS) {
    this.#runCommand = runCommand;
    this.#recordSeconds = recordSeconds;
  }

  /**
   * Listen once and return transcribed text (or empty string if cancelled).
   * @returns {Promise<{ text: string, mode: "whisper" | "dictation" | "unavailable" }>}
   */
  async listenOnce() {
    const caps = await detectVoiceCapabilities(this.#runCommand);

    if (caps.rec && (caps.whisper || caps.whisperCli)) {
      const text = await this.#listenWithWhisper(caps.whisperCli ? "whisper-cli" : "whisper");
      return { text, mode: "whisper" };
    }

    if (caps.osascript) {
      const text = await this.#listenWithDictationDialog();
      return { text, mode: "dictation" };
    }

    return { text: "", mode: "unavailable" };
  }

  /**
   * @param {"whisper" | "whisper-cli"} whisperBin
   * @returns {Promise<string>}
   */
  async #listenWithWhisper(whisperBin) {
    const stamp = Date.now();
    const wavPath = join(tmpdir(), `wednesday-mic-${stamp}.wav`);
    const txtPath = join(tmpdir(), `wednesday-mic-${stamp}.txt`);

    try {
      const recOut = await this.#runCommand(
        "rec",
        ["-q", "-r", "16000", "-c", "1", wavPath, "trim", "0", String(this.#recordSeconds)],
        (this.#recordSeconds + 5) * 1000
      );
      if (recOut.code !== 0) {
        return "";
      }

      const modelPath = (process.env["WEDNESDAY_WHISPER_MODEL"] ?? "models/ggml-base.bin").trim();
      const lang = (process.env["WEDNESDAY_WHISPER_LANG"] ?? "en").trim();
      const promptHint = "Hey Wednesday, open Chrome, volume, dark mode, coding mode, battery, screenshot, khol, kar.";
      const args =
        whisperBin === "whisper-cli"
          ? [
              ...(existsSync(modelPath) ? ["-m", modelPath] : []),
              "-t",
              "4",
              "-l",
              lang,
              "--prompt",
              promptHint,
              "-f",
              wavPath,
              "--no-timestamps"
            ]
          : [wavPath, "--model", "base", "--output_format", "txt", "--output_dir", tmpdir()];

      const sttOut = await this.#runCommand(whisperBin, args, 30_000);
      if (sttOut.code !== 0) {
        return "";
      }

      if (whisperBin === "whisper-cli") {
        return sttOut.stdout.trim();
      }
      return existsSync(txtPath) ? readFileSync(txtPath, "utf8").trim() : sttOut.stdout.trim();
    } finally {
      if (existsSync(wavPath)) {
        rmSync(wavPath, { force: true });
      }
      if (existsSync(txtPath)) {
        rmSync(txtPath, { force: true });
      }
    }
  }

  /**
   * Native macOS dialog supporting Fn+Fn Dictation or quick typing.
   * @returns {Promise<string>}
   */
  async #listenWithDictationDialog() {
    const script =
      'text returned of (display dialog "Wednesday — Speak (press Fn twice for Dictation) or type command:" default answer "" with title "Wednesday AI" buttons {"Cancel", "Run"} default button "Run")';
    const out = await this.#runCommand("osascript", ["-e", script], 60_000);
    return out.code === 0 ? out.stdout.trim() : "";
  }
}
