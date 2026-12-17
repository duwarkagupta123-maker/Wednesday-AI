/**
 * Phase 2 — Real-Time Screen Understanding for Skydive Mode.
 * Consumes live ScreenCaptureKit frame snapshots (when available) or screencapture fallback,
 * tracks active app/window, detects UI elements, and measures capture/vision latency.
 * @module skydive/screen-stream
 */
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HybridVisionProvider } from "../vision/vision-provider.mjs";

export const DEFAULT_SKYDIVE_FRAME_PATH = join(tmpdir(), "wednesday-skydive-frame.png");

/**
 * Manages live screen observation, multi-display metadata, and change detection.
 */
export class SkydiveScreenContext {
  /** @type {import("../core/types.mjs").CommandRunner} */
  #runCommand;
  /** @type {HybridVisionProvider} */
  #vision;
  /** @type {string} */
  #liveFramePath;
  /** @type {number} */
  #lastFrameMtimeMs = 0;
  /** @type {string} */
  #lastSummary = "";

  /**
   * @param {{
   *   runCommand: import("../core/types.mjs").CommandRunner,
   *   vision?: HybridVisionProvider,
   *   fetchFn?: typeof fetch,
   *   liveFramePath?: string
   * }} deps
   */
  constructor({ runCommand, vision, fetchFn, liveFramePath = DEFAULT_SKYDIVE_FRAME_PATH }) {
    this.#runCommand = runCommand;
    this.#vision = vision ?? new HybridVisionProvider({ fetchFn });
    this.#liveFramePath = liveFramePath;
  }

  /**
   * Query active macOS application and front window title.
   * @returns {Promise<{ activeApp: string, windowTitle: string }>}
   */
  async getActiveWindow() {
    try {
      const out = await this.#runCommand("osascript", [
        "-e",
        'tell application "System Events" to tell (first application process whose frontmost is true) to return name & "|" & (try title of front window on error "" end try)'
      ]);
      if (out.code !== 0 || !out.stdout.trim()) {
        return { activeApp: "", windowTitle: "" };
      }
      const [activeApp = "", windowTitle = ""] = out.stdout.trim().split("|");
      return { activeApp: activeApp.trim(), windowTitle: windowTitle.trim() };
    } catch {
      return { activeApp: "", windowTitle: "" };
    }
  }

  /**
   * Query connected displays and backing scale factors.
   * @returns {Promise<readonly { index: number, width: number, height: number, scale: number }[]>}
   */
  async getDisplays() {
    try {
      const swiftCode = [
        "import AppKit",
        "for (idx, scr) in NSScreen.screens.enumerated() {",
        '  print("\\(idx):\\(Int(scr.frame.width))x\\(Int(scr.frame.height))@\\(scr.backingScaleFactor)")',
        "}"
      ].join("\n");
      const out = await this.#runCommand("swift", ["-e", swiftCode]);
      if (out.code !== 0 || !out.stdout.trim()) {
        return [];
      }
      return out.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => {
          const m = line.match(/^(\d+):(\d+)x(\d+)@([\d.]+)$/);
          if (!m) {
            return null;
          }
          return {
            index: Number(m[1]),
            width: Number(m[2]),
            height: Number(m[3]),
            scale: Number(m[4])
          };
        })
        .filter((d) => d !== null);
    } catch {
      return [];
    }
  }

  /**
   * Capture or reuse the latest live ScreenCaptureKit frame and analyze it.
   * Avoids redundant screencapture calls when a fresh live stream frame exists.
   * @param {{ question?: string, maxFrameAgeMs?: number }} [options]
   * @returns {Promise<{
   *   ok: boolean,
   *   source: "screen_capture_kit" | "screencapture" | "none",
   *   activeApp: string,
   *   windowTitle: string,
   *   summary: string,
   *   changed: boolean,
   *   screenMs: number,
   *   provider?: string,
   *   error?: string
   * }>}
   */
  async observe(options = {}) {
    const startedAt = performance.now();
    const maxAgeMs = options.maxFrameAgeMs ?? 1500;
    const question =
      options.question?.trim() ||
      "Describe the active UI, visible buttons, text fields, dialogs, and current state concisely in 1-2 sentences.";

    const win = await this.getActiveWindow();
    let framePath = "";
    let source = /** @type {"screen_capture_kit" | "screencapture" | "none"} */ ("none");
    let transient = false;

    if (existsSync(this.#liveFramePath)) {
      try {
        const stat = statSync(this.#liveFramePath);
        if (Date.now() - stat.mtimeMs <= maxAgeMs && stat.size > 0) {
          framePath = this.#liveFramePath;
          source = "screen_capture_kit";
          this.#lastFrameMtimeMs = stat.mtimeMs;
        }
      } catch {
        // Fall back to transient screencapture below.
      }
    }

    if (!framePath) {
      const tmpPath = join(tmpdir(), `wednesday-skydive-obs-${Date.now()}.png`);
      const cap = await this.#runCommand("screencapture", ["-x", tmpPath]);
      if (cap.code !== 0 || !existsSync(tmpPath)) {
        return {
          ok: false,
          source: "none",
          activeApp: win.activeApp,
          windowTitle: win.windowTitle,
          summary: "",
          changed: false,
          screenMs: Math.round(performance.now() - startedAt),
          error: cap.stderr || "Screen capture failed. Check Screen Recording permission in System Settings."
        };
      }
      framePath = tmpPath;
      source = "screencapture";
      transient = true;
    }

    try {
      let summary = "";
      let provider = "accessibility-metadata";
      try {
        const analyzed = await this.#vision.analyze({ pngPath: framePath, prompt: question });
        summary = analyzed.text;
        provider = analyzed.provider;
      } catch {
        summary = win.activeApp
          ? `Active app: ${win.activeApp}${win.windowTitle ? ` (${win.windowTitle})` : ""}.`
          : "Screen captured.";
      }

      const changed = summary !== this.#lastSummary || this.#lastFrameMtimeMs > 0;
      this.#lastSummary = summary;

      return {
        ok: true,
        source,
        activeApp: win.activeApp,
        windowTitle: win.windowTitle,
        summary,
        changed,
        provider,
        screenMs: Math.round(performance.now() - startedAt)
      };
    } finally {
      if (transient && framePath && existsSync(framePath)) {
        rmSync(framePath, { force: true });
      }
    }
  }

  /**
   * Read raw bytes of the current live frame if available (for multimodal providers).
   * @returns {Buffer | null}
   */
  readLiveFrameBuffer() {
    if (!existsSync(this.#liveFramePath)) {
      return null;
    }
    try {
      return readFileSync(this.#liveFramePath);
    } catch {
      return null;
    }
  }
}
