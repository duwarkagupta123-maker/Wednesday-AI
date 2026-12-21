/**
 * Priority 3 & 4 — Real-Time Screen Understanding & Verification for Skydive Mode.
 * Consumes ScreenCaptureKit frames, detects stale/unchanged frames, queries macOS
 * Accessibility elements first, maps Retina/multi-monitor coordinates, and verifies actions.
 * @module skydive/screen-stream
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HybridVisionProvider } from "../vision/vision-provider.mjs";

export const DEFAULT_SKYDIVE_FRAME_PATH = join(tmpdir(), "wednesday-skydive-frame.png");

/**
 * Manages live screen observation, Accessibility lookup, multi-monitor Retina mapping,
 * and post-action verification.
 */
export class SkydiveScreenContext {
  /** @type {import("../core/types.mjs").CommandRunner} */
  #runCommand;
  /** @type {import("../actions/input-socket-client.mjs").InputSocketClient | null} */
  #inputClient;
  /** @type {HybridVisionProvider} */
  #vision;
  /** @type {string} */
  #liveFramePath;
  /** @type {number} */
  #lastAnalyzedMtimeMs = 0;
  /** @type {string} */
  #lastFrameHash = "";
  /** @type {string} */
  #lastWindowKey = "";
  /** @type {string} */
  #lastSummary = "";

  /**
   * @param {{
   *   runCommand: import("../core/types.mjs").CommandRunner,
   *   inputClient?: import("../actions/input-socket-client.mjs").InputSocketClient | null,
   *   vision?: HybridVisionProvider,
   *   fetchFn?: typeof fetch,
   *   liveFramePath?: string
   * }} deps
   */
  constructor({
    runCommand,
    inputClient = null,
    vision,
    fetchFn,
    liveFramePath = DEFAULT_SKYDIVE_FRAME_PATH
  }) {
    this.#runCommand = runCommand;
    this.#inputClient = inputClient;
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
   * Query connected displays in CoreGraphics global top-left coordinates (supports negative origins)
   * paired with Retina backingScaleFactor.
   * @returns {Promise<readonly { index: number, x: number, y: number, width: number, height: number, scale: number }[]>}
   */
  async getDisplays() {
    try {
      if (this.#inputClient) {
        const sockRes = await this.#inputClient.request("display_info", {});
        if (!sockRes.fallback) {
          const data = /** @type {{ displays?: readonly { index: number, x?: number, y?: number, width: number, height: number, scale: number }[] } | undefined} */ (
            sockRes.data
          );
          if (sockRes.ok && Array.isArray(data?.displays)) {
            return data.displays.map((d, idx) => ({
              index: typeof d.index === "number" ? d.index : idx,
              x: typeof d.x === "number" ? d.x : 0,
              y: typeof d.y === "number" ? d.y : 0,
              width: Number(d.width),
              height: Number(d.height),
              scale: Number(d.scale || 1)
            }));
          }
          return [];
        }
      }

      const swiftCode = [
        "import CoreGraphics",
        "let countPtr = UnsafeMutablePointer<UInt32>.allocate(capacity: 1)",
        "countPtr.initialize(to: 0)",
        "defer { countPtr.deallocate() }",
        "if CGGetActiveDisplayList(0, nil, countPtr) == .success, countPtr.pointee > 0 {",
        "  let cap = Int(countPtr.pointee)",
        "  let idsPtr = UnsafeMutablePointer<CGDirectDisplayID>.allocate(capacity: cap)",
        "  idsPtr.initialize(repeating: 0, count: cap)",
        "  defer { idsPtr.deallocate() }",
        "  let actualPtr = UnsafeMutablePointer<UInt32>.allocate(capacity: 1)",
        "  actualPtr.initialize(to: 0)",
        "  defer { actualPtr.deallocate() }",
        "  if CGGetActiveDisplayList(countPtr.pointee, idsPtr, actualPtr) == .success {",
        "    let active = Array(UnsafeBufferPointer(start: idsPtr, count: Int(actualPtr.pointee)))",
        "    let mainId = CGMainDisplayID()",
        "    let ordered = active.contains(mainId) ? [mainId] + active.filter { $0 != mainId } : active",
        "    for (idx, id) in ordered.enumerated() {",
        "      let b = CGDisplayBounds(id)",
        "      let rawScale = CGDisplayCopyDisplayMode(id).flatMap { b.width > 0 ? Double($0.pixelWidth) / Double(b.width) : nil }",
        "      let scale = (rawScale != nil && rawScale!.isFinite && rawScale! > 0) ? rawScale! : 1.0",
        '      print("\\(idx):\\(Int(b.origin.x)),\\(Int(b.origin.y)),\\(Int(b.size.width))x\\(Int(b.size.height))@\\(scale)")',
        "    }",
        "  }",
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
          const full = line.match(/^(\d+):(-?\d+),(-?\d+),(\d+)x(\d+)@([\d.]+)$/);
          if (full) {
            return {
              index: Number(full[1]),
              x: Number(full[2]),
              y: Number(full[3]),
              width: Number(full[4]),
              height: Number(full[5]),
              scale: Number(full[6])
            };
          }
          const simple = line.match(/^(\d+):(\d+)x(\d+)@([\d.]+)$/);
          if (simple) {
            return {
              index: Number(simple[1]),
              x: 0,
              y: 0,
              width: Number(simple[2]),
              height: Number(simple[3]),
              scale: Number(simple[4])
            };
          }
          return null;
        })
        .filter((d) => d !== null);
    } catch {
      return [];
    }
  }

  /**
   * Map a global CoreGraphics point (x, y) — including negative secondary-monitor origins —
   * to the monitor it belongs to and compute local + Retina pixel coordinates.
   * @param {number} x
   * @param {number} y
   * @param {readonly { index: number, x?: number, y?: number, width: number, height: number, scale: number }[]} displays
   * @returns {{ valid: boolean, displayIndex: number, scale: number, localX: number, localY: number, retinaX: number, retinaY: number }}
   */
  mapToDisplay(x, y, displays) {
    for (const d of displays) {
      const dx = d.x ?? 0;
      const dy = d.y ?? 0;
      if (x >= dx && x < dx + d.width && y >= dy && y < dy + d.height) {
        const localX = Math.round(x - dx);
        const localY = Math.round(y - dy);
        return {
          valid: true,
          displayIndex: d.index,
          scale: d.scale,
          localX,
          localY,
          retinaX: Math.round(localX * d.scale),
          retinaY: Math.round(localY * d.scale)
        };
      }
    }
    return {
      valid: false,
      displayIndex: -1,
      scale: 1,
      localX: Math.round(x),
      localY: Math.round(y),
      retinaX: Math.round(x),
      retinaY: Math.round(y)
    };
  }

  /**
   * Inspect structured UI elements (buttons, text fields, menus) via macOS Accessibility API.
   * @param {number} [limit]
   * @returns {Promise<readonly { role: string, title: string, x: number, y: number, width: number, height: number }[]>}
   */
  async getAccessibilityElements(limit = 12) {
    const script = [
      'tell application "System Events"',
      "  set frontApp to first application process whose frontmost is true",
      "  tell frontApp",
      "    try",
      "      set outList to {}",
      "      set elems to (entire contents of front window whose (role is \"AXButton\" or role is \"AXTextField\" or role is \"AXPopUpButton\" or role is \"AXMenuItem\"))",
      `      set maxN to ${Math.max(1, Math.min(25, limit))}`,
      "      if (count of elems) < maxN then set maxN to (count of elems)",
      "      repeat with i from 1 to maxN",
      "        set el to item i of elems",
      "        set r to role of el",
      '        set t to ""',
      '        try\n          set t to (title of el as string)\n        end try',
      '        if t is "" then\n          try\n            set t to (description of el as string)\n          end try\n        end if',
      "        set p to position of el",
      "        set s to size of el",
      '        set end of outList to r & "|" & t & "|" & (item 1 of p) & "|" & (item 2 of p) & "|" & (item 1 of s) & "|" & (item 2 of s)',
      "      end repeat",
      "      set AppleScript's text item delimiters to linefeed",
      "      return outList as string",
      "    end try",
      "  end tell",
      "end tell"
    ].join("\n");

    try {
      const out = await this.#runCommand("osascript", ["-e", script], 4000);
      if (out.code !== 0 || !out.stdout.trim()) {
        return [];
      }
      return out.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => {
          const [role = "", title = "", x = "0", y = "0", w = "0", h = "0"] = line.split("|");
          return {
            role: role.trim(),
            title: title.trim(),
            x: Number(x) || 0,
            y: Number(y) || 0,
            width: Number(w) || 0,
            height: Number(h) || 0
          };
        })
        .filter((el) => el.role);
    } catch {
      return [];
    }
  }

  /**
   * Capture or reuse the latest live ScreenCaptureKit frame, skipping redundant vision
   * calls when neither frame mtime nor active window changed.
   * When `requireFreshFrame` is true (e.g., post-action verification), never reuses an
   * older on-disk frame and requests a fresh post-action ScreenCaptureKit capture through
   * the authenticated input socket first (failing closed without standalone screencapture
   * fallback if the socket request was delivered and failed).
   * @param {{ question?: string, maxFrameAgeMs?: number, forceAnalyze?: boolean, includeElements?: boolean, requireFreshFrame?: boolean, captureTimeoutMs?: number }} [options]
   */
  async observe(options = {}) {
    const startedAt = performance.now();
    const maxAgeMs = options.maxFrameAgeMs ?? 2000;
    const requireFreshFrame = Boolean(options.requireFreshFrame);
    const captureTimeoutMs = typeof options.captureTimeoutMs === "number" ? options.captureTimeoutMs : 1500;
    const question =
      options.question?.trim() ||
      "Describe the active UI, visible buttons, text fields, dialogs, and current state concisely in 1-2 sentences.";

    const win = await this.getActiveWindow();
    const windowKey = `${win.activeApp}|${win.windowTitle}`;
    let framePath = "";
    let frameMtimeMs = 0;
    let frameAgeMs = 0;
    let source = /** @type {"screen_capture_kit" | "screencapture" | "none"} */ ("none");
    let transient = false;

    if (!requireFreshFrame && existsSync(this.#liveFramePath)) {
      try {
        const stat = statSync(this.#liveFramePath);
        frameAgeMs = Math.max(0, Date.now() - stat.mtimeMs);
        if (frameAgeMs <= maxAgeMs && stat.size > 0) {
          framePath = this.#liveFramePath;
          frameMtimeMs = stat.mtimeMs;
          source = "screen_capture_kit";
        }
      } catch {
        // Fall back to authenticated socket capture or transient screencapture below.
      }
    }

    // Avoid redundant Vision API calls if frame bytes/mtime and window have not changed
    let frameHash = "";
    if (!requireFreshFrame && source === "screen_capture_kit" && framePath) {
      try {
        frameHash = createHash("sha256").update(readFileSync(framePath)).digest("hex");
      } catch {
        frameHash = "";
      }
    }

    if (
      !requireFreshFrame &&
      source === "screen_capture_kit" &&
      !options.forceAnalyze &&
      (frameMtimeMs === this.#lastAnalyzedMtimeMs || (frameHash && frameHash === this.#lastFrameHash)) &&
      windowKey === this.#lastWindowKey &&
      this.#lastSummary
    ) {
      return {
        ok: true,
        source,
        activeApp: win.activeApp,
        windowTitle: win.windowTitle,
        summary: this.#lastSummary,
        changed: false,
        frameAgeMs,
        stale: false,
        elements: [],
        provider: "cached-frame",
        screenMs: Math.round(performance.now() - startedAt)
      };
    }

    if (!framePath && this.#inputClient) {
      const sockRes = await this.#inputClient.request(
        "capture_screen",
        { timeoutMs: captureTimeoutMs },
        { timeoutMs: captureTimeoutMs + 500 }
      );
      if (!sockRes.fallback) {
        if (!sockRes.ok) {
          return {
            ok: false,
            source: "none",
            activeApp: win.activeApp,
            windowTitle: win.windowTitle,
            summary: "",
            changed: false,
            frameAgeMs: -1,
            stale: true,
            elements: [],
            screenMs: Math.round(performance.now() - startedAt),
            error: sockRes.message || "Screen capture unavailable."
          };
        }
        const data = /** @type {{ framePath?: unknown, capturedAtHostMs?: unknown, minCaptureHostMs?: unknown, clock?: unknown, transient?: unknown } | undefined} */ (
          sockRes.data
        );
        const capPath = typeof data?.framePath === "string" ? data.framePath : "";
        const isTransientCapture = Boolean(capPath && capPath !== this.#liveFramePath && (data?.transient === true || !("transient" in (data ?? {}))));
        const capHostMs = typeof data?.capturedAtHostMs === "number" ? data.capturedAtHostMs : Number.NaN;
        const minHostMs = typeof data?.minCaptureHostMs === "number" ? data.minCaptureHostMs : Number.NaN;
        const validClock = data?.clock === "cm_host_time_ms";
        const validFreshness =
          validClock &&
          Number.isFinite(capHostMs) &&
          Number.isFinite(minHostMs) &&
          capHostMs > 0 &&
          minHostMs > 0 &&
          capHostMs >= minHostMs;
        let validFile = false;
        let capMtime = 0;
        if (capPath && existsSync(capPath)) {
          try {
            const st = statSync(capPath);
            validFile = st.size > 0;
            capMtime = st.mtimeMs;
          } catch {
            validFile = false;
          }
        }
        if (!validFreshness || !validFile) {
          if (isTransientCapture && capPath !== this.#liveFramePath && existsSync(capPath)) {
            try {
              rmSync(capPath, { force: true });
            } catch {
              // Ignore cleanup errors for rejected transient files.
            }
          }
          return {
            ok: false,
            source: "none",
            activeApp: win.activeApp,
            windowTitle: win.windowTitle,
            summary: "",
            changed: false,
            frameAgeMs: -1,
            stale: true,
            elements: [],
            screenMs: Math.round(performance.now() - startedAt),
            error: "Screen capture returned a stale or invalid frame."
          };
        }
        framePath = capPath;
        frameMtimeMs = capMtime;
        source = "screen_capture_kit";
        transient = isTransientCapture;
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
          frameAgeMs: -1,
          stale: true,
          elements: [],
          screenMs: Math.round(performance.now() - startedAt),
          error: cap.stderr || "Screen capture failed. Check Screen Recording permission in System Settings."
        };
      }
      framePath = tmpPath;
      source = "screencapture";
      transient = true;
    }

    try {
      if (source === "screen_capture_kit" && framePath) {
        try {
          frameHash = createHash("sha256").update(readFileSync(framePath)).digest("hex");
        } catch {
          frameHash = "";
        }
      }
      const elements = options.includeElements ? await this.getAccessibilityElements(10) : [];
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

      const changed = summary !== this.#lastSummary || windowKey !== this.#lastWindowKey;
      this.#lastAnalyzedMtimeMs = frameMtimeMs || Date.now();
      this.#lastFrameHash = frameHash;
      this.#lastWindowKey = windowKey;
      this.#lastSummary = summary;

      return {
        ok: true,
        source,
        activeApp: win.activeApp,
        windowTitle: win.windowTitle,
        summary,
        changed,
        frameAgeMs,
        stale: false,
        elements,
        provider,
        screenMs: Math.round(performance.now() - startedAt)
      };
    } finally {
      if (transient && framePath && framePath !== this.#liveFramePath && existsSync(framePath)) {
        try {
          rmSync(framePath, { force: true });
        } catch {
          // Ignore transient cleanup failure.
        }
      }
    }
  }

  /**
   * Verify whether an executed UI action produced its intended effect on screen.
   * @param {{
   *   intent: import("../core/types.mjs").ActionIntent,
   *   beforeApp: string,
   *   beforeWindow: string,
   *   beforeSummary: string
   * }} ctx
   * @returns {Promise<{ status: "verified" | "failed" | "uncertain", reason: string, observation: Awaited<ReturnType<SkydiveScreenContext["observe"]>> }>}
   */
  async verifyActionOutcome({ intent, beforeApp, beforeWindow, beforeSummary }) {
    const observation = await this.observe({
      forceAnalyze: true,
      requireFreshFrame: Boolean(this.#inputClient),
      captureTimeoutMs: 1500,
      question: `We just ran '${intent.action}' with ${JSON.stringify(intent.params ?? {})}. Did the screen update as intended? Answer concisely.`
    });

    if (!observation.ok) {
      return {
        status: "uncertain",
        reason: observation.error || "Could not capture updated screen to verify.",
        observation
      };
    }

    if (intent.action === "open_app") {
      const targetApp = String(intent.params?.["app"] ?? "").toLowerCase();
      const observedLower = observation.activeApp.toLowerCase();
      const summaryLower = observation.summary.toLowerCase();
      if (targetApp && (observedLower.includes(targetApp) || targetApp.includes(observedLower) && observedLower.length > 2 || summaryLower.includes(targetApp))) {
        return {
          status: "verified",
          reason: `Confirmed ${observation.activeApp || targetApp} is active on screen.`,
          observation
        };
      }
      return {
        status: "failed",
        reason: `Expected '${intent.params?.["app"]}' to be active, but active window is '${observation.activeApp || "unknown"}'.`,
        observation
      };
    }

    const windowChanged =
      observation.activeApp !== beforeApp || observation.windowTitle !== beforeWindow;
    const summaryChanged = Boolean(observation.summary && observation.summary !== beforeSummary);

    if (windowChanged || summaryChanged) {
      return {
        status: "verified",
        reason: `Screen updated (${observation.activeApp || "Desktop"}${observation.windowTitle ? ` — ${observation.windowTitle}` : ""}).`,
        observation
      };
    }

    return {
      status: "uncertain",
      reason: `No visible screen change detected after '${intent.action}'.`,
      observation
    };
  }

  /**
   * Read raw bytes of the current live frame if available.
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

  /**
   * Remove temporary live capture frame and reset cached screen state on shutdown.
   */
  cleanup() {
    this.#lastAnalyzedMtimeMs = 0;
    this.#lastFrameHash = "";
    this.#lastWindowKey = "";
    this.#lastSummary = "";
    if (existsSync(this.#liveFramePath)) {
      try {
        rmSync(this.#liveFramePath, { force: true });
      } catch {
        // Ignore cleanup errors on shutdown.
      }
    }
  }
}
