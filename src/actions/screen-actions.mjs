/**
 * Native macOS Screen Control & Vision ActionHandlers (Step 5).
 * Uses osascript (System Events), swift CoreGraphics (CGEvent), and screencapture.
 * @module actions/screen-actions
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync, rmSync } from "node:fs";

/** @type {Readonly<Record<string, number>>} */
const KEY_CODES = Object.freeze({
  return: 36,
  enter: 36,
  tab: 48,
  space: 49,
  backspace: 51,
  delete: 51,
  escape: 53,
  esc: 53,
  left: 123,
  right: 124,
  down: 125,
  up: 126
});

/** @type {Readonly<Record<string, string>>} */
const MODIFIER_MAP = Object.freeze({
  cmd: "command down",
  command: "command down",
  ctrl: "control down",
  control: "control down",
  opt: "option down",
  option: "option down",
  alt: "option down",
  shift: "shift down"
});

/**
 * Escape string for AppleScript string literals.
 * @param {string} value
 * @returns {string}
 */
function escapeAppleScript(value) {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Format CommandOutput into ActionResult.
 * @param {import("../core/types.mjs").CommandOutput} out
 * @param {string} successMessage
 * @param {unknown} [data]
 * @returns {import("../core/types.mjs").ActionResult}
 */
function fromCommand(out, successMessage, data) {
  if (out.code !== 0) {
    return { ok: false, message: out.stderr || `Command exited with code ${out.code}` };
  }
  return { ok: true, message: successMessage, data };
}

/**
 * Build AppleScript to press a key or modifier combo (e.g. "cmd+c", "enter").
 * @param {string} combo
 * @returns {string | null}
 */
function buildKeyScript(combo) {
  const parts = combo
    .toLowerCase()
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return null;
  }

  const mainKey = parts[parts.length - 1] ?? "";
  const modifiers = parts
    .slice(0, -1)
    .map((m) => MODIFIER_MAP[m])
    .filter(Boolean);
  const usingClause = modifiers.length > 0 ? ` using {${modifiers.join(", ")}}` : "";

  const code = KEY_CODES[mainKey];
  if (code !== undefined) {
    return `tell application "System Events" to key code ${code}${usingClause}`;
  }
  if (mainKey.length === 1) {
    return `tell application "System Events" to keystroke "${escapeAppleScript(mainKey)}"${usingClause}`;
  }
  return null;
}

/**
 * Analyze a PNG screenshot via Gemini Vision if GEMINI_API_KEY is available.
 * @param {string} pngPath
 * @param {string} question
 * @param {typeof fetch} fetchFn
 * @param {string} apiKey
 * @returns {Promise<string>}
 */
async function analyzeScreenWithGemini(pngPath, question, fetchFn, apiKey) {
  const base64 = readFileSync(pngPath).toString("base64");
  const model = (process.env["WEDNESDAY_GEMINI_MODEL"] ?? "gemini-2.0-flash").trim();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const response = await fetchFn(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            { text: `${question} Answer concisely in 1-2 sentences.` },
            { inlineData: { mimeType: "image/png", data: base64 } }
          ]
        }
      ],
      generationConfig: { temperature: 0.2, maxOutputTokens: 150 }
    }),
    signal: AbortSignal.timeout(15_000)
  });

  if (!response.ok) {
    throw new Error(`Vision API failed with status ${response.status}`);
  }
  /** @type {{ candidates?: { content?: { parts?: { text?: string }[] } }[] }} */
  const payload = await response.json();
  return payload.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? "";
}

/**
 * Create native macOS Screen Control & Vision ActionHandlers.
 * @param {{ fetchFn?: typeof fetch }} [options]
 * @returns {readonly import("../core/types.mjs").ActionHandler[]}
 */
export function createScreenActions(options = {}) {
  const fetchFn = options.fetchFn ?? fetch;

  return [
    {
      name: "type_text",
      description: "Type text into the currently focused macOS app.",
      riskLevel: "moderate",
      async execute(params, ctx) {
        const text = typeof params["text"] === "string" ? params["text"] : "";
        if (!text.trim()) {
          return { ok: false, message: "Missing 'text' parameter." };
        }
        const script = `tell application "System Events" to keystroke "${escapeAppleScript(text)}"`;
        const out = await ctx.runCommand("osascript", ["-e", script]);
        return fromCommand(out, `Typed "${text}".`);
      }
    },
    {
      name: "press_key",
      description: "Press a key or shortcut (e.g. enter, escape, cmd+c, cmd+v, cmd+space).",
      riskLevel: "safe",
      async execute(params, ctx) {
        const key = typeof params["key"] === "string" ? params["key"].trim() : "";
        const script = buildKeyScript(key);
        if (!script) {
          return { ok: false, message: `Unsupported key or shortcut '${key}'.` };
        }
        const out = await ctx.runCommand("osascript", ["-e", script]);
        return fromCommand(out, `Pressed ${key}.`);
      }
    },
    {
      name: "click_at",
      description: "Click the mouse at screen coordinates (x, y).",
      riskLevel: "moderate",
      async execute(params, ctx) {
        const x = Number(params["x"]);
        const y = Number(params["y"]);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
          return { ok: false, message: "Coordinates x and y must be non-negative numbers." };
        }
        const button = params["button"] === "right" ? "right" : "left";
        const downType = button === "right" ? ".rightMouseDown" : ".leftMouseDown";
        const upType = button === "right" ? ".rightMouseUp" : ".leftMouseUp";
        const mouseBtn = button === "right" ? ".right" : ".left";

        const swiftCode = [
          "import CoreGraphics",
          `let pt = CGPoint(x: ${Math.round(x)}, y: ${Math.round(y)})`,
          `CGEvent(mouseEventSource: nil, mouseType: ${downType}, mouseCursorPosition: pt, mouseButton: ${mouseBtn})?.post(tap: .cghidEventTap)`,
          `CGEvent(mouseEventSource: nil, mouseType: ${upType}, mouseCursorPosition: pt, mouseButton: ${mouseBtn})?.post(tap: .cghidEventTap)`
        ].join("\n");

        const out = await ctx.runCommand("swift", ["-e", swiftCode]);
        return fromCommand(out, `Clicked ${button} at (${Math.round(x)}, ${Math.round(y)}).`);
      }
    },
    {
      name: "scroll_screen",
      description: "Scroll the active window up, down, left, or right.",
      riskLevel: "safe",
      async execute(params, ctx) {
        const dir = typeof params["direction"] === "string" ? params["direction"].trim().toLowerCase() : "down";
        const amountRaw = Number(params["amount"] ?? 5);
        const amount = Number.isFinite(amountRaw) && amountRaw > 0 ? Math.min(Math.round(amountRaw), 50) : 5;

        /** @type {Readonly<Record<string, [number, number]>>} */
        const deltas = {
          up: [amount, 0],
          down: [-amount, 0],
          left: [0, amount],
          right: [0, -amount]
        };
        const pair = deltas[dir];
        if (!pair) {
          return { ok: false, message: "Direction must be up, down, left, or right." };
        }

        const swiftCode = [
          "import CoreGraphics",
          `CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: ${pair[0]}, wheel2: ${pair[1]}, wheel3: 0)?.post(tap: .cghidEventTap)`
        ].join("\n");

        const out = await ctx.runCommand("swift", ["-e", swiftCode]);
        return fromCommand(out, `Scrolled ${dir}.`);
      }
    },
    {
      name: "active_window",
      description: "Get the currently focused macOS application and window title.",
      riskLevel: "safe",
      async execute(_params, ctx) {
        const script =
          'tell application "System Events" to tell (first application process whose frontmost is true) to return name & " — " & (try title of front window on error "" end try)';
        const out = await ctx.runCommand("osascript", ["-e", script]);
        return fromCommand(out, `Active window: ${out.stdout || "Unknown"}`, { window: out.stdout });
      }
    },
    {
      name: "see_screen",
      description: "Inspect what is currently visible on the Mac screen.",
      riskLevel: "safe",
      async execute(params, ctx) {
        const question =
          typeof params["question"] === "string" && params["question"].trim()
            ? params["question"].trim()
            : "What is currently on the screen?";
        const pngPath = join(tmpdir(), `wednesday-vision-${Date.now()}.png`);

        try {
          const cap = await ctx.runCommand("screencapture", ["-x", pngPath]);
          if (cap.code !== 0) {
            return { ok: false, message: cap.stderr || "Screen capture failed." };
          }

          const apiKey = (process.env["GEMINI_API_KEY"] ?? "").trim();
          if (apiKey && existsSync(pngPath)) {
            const description = await analyzeScreenWithGemini(pngPath, question, fetchFn, apiKey);
            if (description) {
              return { ok: true, message: description };
            }
          }

          const winOut = await ctx.runCommand("osascript", [
            "-e",
            'tell application "System Events" to get name of first application process whose frontmost is true'
          ]);
          const appName = winOut.code === 0 && winOut.stdout ? winOut.stdout : "your screen";
          return {
            ok: true,
            message: `Currently focused on ${appName}. Add GEMINI_API_KEY for full visual screen reading.`
          };
        } finally {
          if (existsSync(pngPath)) {
            rmSync(pngPath, { force: true });
          }
        }
      }
    }
  ];
}
