/**
 * VoiceListener captures speech via adaptive SoX VAD + Whisper or macOS Dictation dialog.
 * @module voice/listener
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync, existsSync, readFileSync, statSync } from "node:fs";
import { detectVoiceCapabilities } from "./voice-capabilities.mjs";

const DEFAULT_TRAILING_SILENCE_MS = 1200;
const DEFAULT_MIN_SPEECH_MS = 250;
const DEFAULT_MAX_RECORD_SECONDS = 30;
const DEFAULT_VAD_THRESHOLD = "2%";

/**
 * Parse a positive numeric environment variable with fallback.
 * @param {string | undefined} raw
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function parseBoundedNumber(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    return fallback;
  }
  return n;
}

/**
 * Captures user voice or dictation input on macOS using adaptive VAD.
 */
export class VoiceListener {
  /** @type {import("../core/types.mjs").CommandRunner} */
  #runCommand;
  /** @type {number} */
  #maxRecordSeconds;
  /** @type {number} */
  #trailingSilenceMs;
  /** @type {number} */
  #minSpeechMs;
  /** @type {string} */
  #vadThreshold;

  /**
   * @param {import("../core/types.mjs").CommandRunner} runCommand
   * @param {number | { maxRecordSeconds?: number, trailingSilenceMs?: number, minSpeechMs?: number, vadThreshold?: string }} [options]
   */
  constructor(runCommand, options = {}) {
    this.#runCommand = runCommand;
    const opts = typeof options === "number" ? { maxRecordSeconds: options } : options;
    this.#maxRecordSeconds =
      opts.maxRecordSeconds ??
      parseBoundedNumber(process.env["WEDNESDAY_MAX_RECORD_SECONDS"], DEFAULT_MAX_RECORD_SECONDS, 4, 120);
    this.#trailingSilenceMs =
      opts.trailingSilenceMs ??
      parseBoundedNumber(process.env["LUCKY_VAD_SILENCE_MS"] ?? process.env["WEDNESDAY_VAD_SILENCE_MS"], DEFAULT_TRAILING_SILENCE_MS, 500, 3000);
    this.#minSpeechMs =
      opts.minSpeechMs ??
      parseBoundedNumber(process.env["WEDNESDAY_MIN_SPEECH_MS"], DEFAULT_MIN_SPEECH_MS, 100, 1500);
    this.#vadThreshold = (opts.vadThreshold ?? process.env["WEDNESDAY_VAD_THRESHOLD"] ?? DEFAULT_VAD_THRESHOLD).trim();
  }

  /**
   * Listen once with adaptive VAD and return transcribed text.
   * @returns {Promise<{ text: string, mode: "whisper" | "dictation" | "unavailable" | "permission_denied" | "error", error?: string, durationMs?: number }>}
   */
  async listenOnce() {
    const startedAt = performance.now();
    const caps = await detectVoiceCapabilities(this.#runCommand);

    if (caps.rec && (caps.whisper || caps.whisperCli)) {
      const result = await this.#listenWithWhisper(caps.whisperCli ? "whisper-cli" : "whisper");
      return { ...result, durationMs: Math.round(performance.now() - startedAt) };
    }

    if (caps.osascript) {
      const text = await this.#listenWithDictationDialog();
      return { text, mode: "dictation", durationMs: Math.round(performance.now() - startedAt) };
    }

    return { text: "", mode: "unavailable", durationMs: Math.round(performance.now() - startedAt) };
  }

  /**
   * @param {"whisper" | "whisper-cli"} whisperBin
   * @returns {Promise<{ text: string, mode: "whisper" | "permission_denied" | "error", error?: string }>}
   */
  async #listenWithWhisper(whisperBin) {
    const stamp = Date.now();
    const wavPath = join(tmpdir(), `wednesday-mic-${stamp}.wav`);
    const txtPath = join(tmpdir(), `wednesday-mic-${stamp}.txt`);

    try {
      const minSpeechSec = (this.#minSpeechMs / 1000).toFixed(2);
      const trailingSilenceSec = (this.#trailingSilenceMs / 1000).toFixed(2);
      const recOut = await this.#runCommand(
        "rec",
        [
          "-q",
          "-r",
          "16000",
          "-c",
          "1",
          wavPath,
          "silence",
          "1",
          minSpeechSec,
          this.#vadThreshold,
          "1",
          trailingSilenceSec,
          this.#vadThreshold,
          "trim",
          "0",
          String(this.#maxRecordSeconds)
        ],
        (this.#maxRecordSeconds + 5) * 1000
      );

      if (recOut.code !== 0) {
        const stderr = recOut.stderr || "";
        if (/permission|denied|not authorized|microphone|audio device/i.test(stderr)) {
          return {
            text: "",
            mode: "permission_denied",
            error: "Microphone access denied. Enable Microphone permission in System Settings."
          };
        }
        return { text: "", mode: "error", error: stderr || "Audio recording failed." };
      }

      // Skip empty or ultra-short accidental noise captures (< ~12 KB WAV = < 0.35s @ 16kHz mono 16-bit)
      if (existsSync(wavPath)) {
        const bytes = statSync(wavPath).size;
        if (bytes < 4800) {
          return { text: "", mode: "whisper" };
        }
      }

      const modelPath = (process.env["LUCKY_WHISPER_MODEL"] ?? process.env["WEDNESDAY_WHISPER_MODEL"] ?? "models/ggml-base.bin").trim();
      const lang = (process.env["LUCKY_WHISPER_LANG"] ?? process.env["WEDNESDAY_WHISPER_LANG"] ?? "auto").trim();
      const promptHint = "Hey Lucky, open Chrome, volume, dark mode, coding mode, battery, screenshot, khol, kar.";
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
        return { text: "", mode: "error", error: sttOut.stderr || "Speech transcription failed." };
      }

      const rawText =
        whisperBin === "whisper-cli"
          ? sttOut.stdout.trim()
          : existsSync(txtPath)
            ? readFileSync(txtPath, "utf8").trim()
            : sttOut.stdout.trim();

      const cleaned = /^\[.*\]$|^\(.*\)$/.test(rawText) ? "" : rawText;
      return { text: cleaned, mode: "whisper" };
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
      'text returned of (display dialog "Lucky — Speak (press Fn twice for Dictation) or type command:" default answer "" with title "Lucky AI" buttons {"Cancel", "Run"} default button "Run")';
    const out = await this.#runCommand("osascript", ["-e", script], 60_000);
    return out.code === 0 ? out.stdout.trim() : "";
  }
}
