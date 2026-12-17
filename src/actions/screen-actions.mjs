/**
 * Native macOS Screen Control & Vision ActionHandlers (Step 5).
 * Uses osascript (System Events), swift CoreGraphics (CGEvent), and screencapture.
 * @module actions/screen-actions
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, rmSync } from "node:fs";
import { HybridVisionProvider } from "../vision/vision-provider.mjs";
import { SkydiveScreenContext } from "../skydive/screen-stream.mjs";

/** Synthetic CGEvent user-data tag ("WEDN") so Wednesday ignores its own input during manual takeover. */
export const WEDNESDAY_SYNTHETIC_EVENT_TAG = 0x5745444e;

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
 * Validate finite screen coordinates against global CoreGraphics bounds (supports negative secondary-display origins).
 * @param {unknown} rawX
 * @param {unknown} rawY
 * @returns {{ x: number, y: number } | null}
 */
function validateCoords(rawX, rawY) {
  const x = Number(rawX);
  const y = Number(rawY);
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 16_384 || Math.abs(y) > 16_384) {
    return null;
  }
  return { x: Math.round(x), y: Math.round(y) };
}

/**
 * Resolve and validate target coordinates against connected macOS displays when display geometry is available.
 * Supports negative secondary-monitor origins and optional displayIndex/Retina local coordinates.
 * @param {Record<string, unknown>} params
 * @param {import("../core/types.mjs").CommandRunner} runCommand
 * @param {{ xKey?: string, yKey?: string }} [keys]
 * @returns {Promise<{ ok: true, x: number, y: number, displayIndex?: number, scale?: number } | { ok: false, message: string }>}
 */
async function resolveDisplayPoint(params, runCommand, keys = {}) {
  const xKey = keys.xKey ?? "x";
  const yKey = keys.yKey ?? "y";
  const pt = validateCoords(params[xKey], params[yKey]);
  if (!pt) {
    return { ok: false, message: `Coordinates ${xKey} and ${yKey} must be valid finite screen coordinates.` };
  }

  const requestedDisplay = params["displayIndex"];
  const needsDisplayLookup =
    pt.x < 0 ||
    pt.y < 0 ||
    pt.x > 1920 ||
    pt.y > 1080 ||
    typeof requestedDisplay === "number" ||
    params["retina"] === true ||
    params["validateDisplays"] === true;

  if (!needsDisplayLookup) {
    return { ok: true, x: pt.x, y: pt.y };
  }

  const screenCtx = new SkydiveScreenContext({ runCommand });
  const displays = await screenCtx.getDisplays();
  if (displays.length === 0) {
    if (pt.x < 0 || pt.y < 0 || typeof requestedDisplay === "number") {
      return {
        ok: false,
        message: `Cannot map target (${pt.x}, ${pt.y}) confidently without display bounds.`
      };
    }
    return { ok: true, x: pt.x, y: pt.y };
  }

  if (typeof requestedDisplay === "number" && Number.isInteger(requestedDisplay)) {
    const targetDisplay = displays.find((d) => d.index === requestedDisplay);
    if (!targetDisplay) {
      return { ok: false, message: `Display ${requestedDisplay} is not connected.` };
    }
    const scale = params["retina"] === true ? targetDisplay.scale : 1;
    const globalX = Math.round((targetDisplay.x ?? 0) + pt.x / scale);
    const globalY = Math.round((targetDisplay.y ?? 0) + pt.y / scale);
    const mapped = screenCtx.mapToDisplay(globalX, globalY, displays);
    if (!mapped.valid || mapped.displayIndex !== requestedDisplay) {
      return { ok: false, message: `Target (${pt.x}, ${pt.y}) is outside display ${requestedDisplay} bounds.` };
    }
    return { ok: true, x: globalX, y: globalY, displayIndex: mapped.displayIndex, scale: mapped.scale };
  }

  const mapped = screenCtx.mapToDisplay(pt.x, pt.y, displays);
  if (!mapped.valid) {
    return { ok: false, message: `Target (${pt.x}, ${pt.y}) is outside all connected displays.` };
  }
  return { ok: true, x: pt.x, y: pt.y, displayIndex: mapped.displayIndex, scale: mapped.scale };
}

/**
 * Build a Swift snippet that tags synthetic CGEvents with WEDNESDAY_SYNTHETIC_EVENT_TAG before posting.
 * @param {string[]} lines
 * @returns {string}
 */
function buildTaggedCGEventScript(lines) {
  return [
    "import CoreGraphics",
    "let wednesdayTag: Int64 = 0x5745444E",
    "func postTagged(_ ev: CGEvent?) {",
    "  ev?.setIntegerValueField(.eventSourceUserData, value: wednesdayTag)",
    "  ev?.post(tap: .cghidEventTap)",
    "}",
    ...lines
  ].join("\n");
}

/**
 * Locate a UI element by title/description in the frontmost app using macOS Accessibility API.
 * @param {string} description
 * @param {import("../core/types.mjs").CommandRunner} runCommand
 * @returns {Promise<{ x: number, y: number, name: string, source: "accessibility" } | null>}
 */
async function locateViaAccessibility(description, runCommand) {
  const safe = escapeAppleScript(description.toLowerCase());
  const script = [
    'tell application "System Events"',
    "  set frontApp to first application process whose frontmost is true",
    "  tell frontApp",
    "    try",
    `      set matchedElems to (entire contents of front window whose (name contains "${safe}" or description contains "${safe}" or title contains "${safe}"))`,
    "      if (count of matchedElems) > 0 then",
    "        set el to item 1 of matchedElems",
    "        set pos to position of el",
    "        set sz to size of el",
    "        set cx to (item 1 of pos) + ((item 1 of sz) / 2)",
    "        set cy to (item 2 of pos) + ((item 2 of sz) / 2)",
    '        return (cx as string) & "," & (cy as string)',
    "      end if",
    "    end try",
    "  end tell",
    "end tell"
  ].join("\n");

  const out = await runCommand("osascript", ["-e", script]);
  if (out.code !== 0 || !out.stdout.includes(",")) {
    return null;
  }
  const [rawX, rawY] = out.stdout.trim().split(",");
  const coords = validateCoords(rawX, rawY);
  return coords ? { ...coords, name: description, source: "accessibility" } : null;
}

/**
 * Create native macOS Screen Control & Vision ActionHandlers.
 * @param {{ fetchFn?: typeof fetch }} [options]
 * @returns {readonly import("../core/types.mjs").ActionHandler[]}
 */
export function createScreenActions(options = {}) {
  const fetchFn = options.fetchFn ?? fetch;
  const vision = new HybridVisionProvider({ fetchFn });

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
        const resolved = await resolveDisplayPoint(params, ctx.runCommand);
        if (!resolved.ok) {
          return resolved;
        }
        const button = params["button"] === "right" ? "right" : "left";
        const downType = button === "right" ? ".rightMouseDown" : ".leftMouseDown";
        const upType = button === "right" ? ".rightMouseUp" : ".leftMouseUp";
        const mouseBtn = button === "right" ? ".right" : ".left";

        const swiftCode = buildTaggedCGEventScript([
          `let pt = CGPoint(x: ${resolved.x}, y: ${resolved.y})`,
          `postTagged(CGEvent(mouseEventSource: nil, mouseType: ${downType}, mouseCursorPosition: pt, mouseButton: ${mouseBtn}))`,
          `postTagged(CGEvent(mouseEventSource: nil, mouseType: ${upType}, mouseCursorPosition: pt, mouseButton: ${mouseBtn}))`
        ]);

        const out = await ctx.runCommand("swift", ["-e", swiftCode]);
        return fromCommand(out, `Clicked ${button} at (${resolved.x}, ${resolved.y}).`, {
          x: resolved.x,
          y: resolved.y,
          displayIndex: resolved.displayIndex
        });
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

        const swiftCode = buildTaggedCGEventScript([
          `postTagged(CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: ${pair[0]}, wheel2: ${pair[1]}, wheel3: 0))`
        ]);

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

          if (existsSync(pngPath)) {
            try {
              const { text, provider } = await vision.analyze({
                pngPath,
                prompt: `${question} Answer concisely in 1-2 sentences.`
              });
              if (text) {
                return { ok: true, message: text, data: { provider } };
              }
            } catch {
              // Fall back to frontmost application metadata when no vision provider is available.
            }
          }

          const winOut = await ctx.runCommand("osascript", [
            "-e",
            'tell application "System Events" to get name of first application process whose frontmost is true'
          ]);
          const appName = winOut.code === 0 && winOut.stdout ? winOut.stdout : "your screen";
          return {
            ok: true,
            message: `Currently focused on ${appName}. Add GEMINI_API_KEY or an Ollama vision model for full visual screen reading.`
          };
        } finally {
          if (existsSync(pngPath)) {
            rmSync(pngPath, { force: true });
          }
        }
      }
    },
    {
      name: "move_pointer",
      description: "Move the macOS mouse pointer smoothly to (x, y).",
      riskLevel: "safe",
      async execute(params, ctx) {
        const resolved = await resolveDisplayPoint(params, ctx.runCommand);
        if (!resolved.ok) {
          return resolved;
        }
        const swiftCode = buildTaggedCGEventScript([
          `let pt = CGPoint(x: ${resolved.x}, y: ${resolved.y})`,
          "postTagged(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left))"
        ]);
        const out = await ctx.runCommand("swift", ["-e", swiftCode]);
        return fromCommand(out, `Moved pointer to (${resolved.x}, ${resolved.y}).`, {
          x: resolved.x,
          y: resolved.y,
          displayIndex: resolved.displayIndex
        });
      }
    },
    {
      name: "left_click",
      description: "Left click at screen coordinates (x, y).",
      riskLevel: "moderate",
      async execute(params, ctx) {
        return ctx.executeIntent({ action: "click_at", params: { ...params, button: "left" } });
      }
    },
    {
      name: "right_click",
      description: "Right click (context click) at screen coordinates (x, y).",
      riskLevel: "moderate",
      async execute(params, ctx) {
        return ctx.executeIntent({ action: "click_at", params: { ...params, button: "right" } });
      }
    },
    {
      name: "double_click",
      description: "Double click at screen coordinates (x, y).",
      riskLevel: "moderate",
      async execute(params, ctx) {
        const resolved = await resolveDisplayPoint(params, ctx.runCommand);
        if (!resolved.ok) {
          return resolved;
        }
        const swiftCode = buildTaggedCGEventScript([
          `let pt = CGPoint(x: ${resolved.x}, y: ${resolved.y})`,
          "for clickCount in 1...2 {",
          "  let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)",
          "  down?.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount))",
          "  postTagged(down)",
          "  let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)",
          "  up?.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount))",
          "  postTagged(up)",
          "}"
        ]);
        const out = await ctx.runCommand("swift", ["-e", swiftCode]);
        return fromCommand(out, `Double-clicked at (${resolved.x}, ${resolved.y}).`, {
          x: resolved.x,
          y: resolved.y,
          displayIndex: resolved.displayIndex
        });
      }
    },
    {
      name: "drag_and_drop",
      description: "Drag from (startX, startY) and drop at (endX, endY).",
      riskLevel: "moderate",
      async execute(params, ctx) {
        const start = await resolveDisplayPoint(params, ctx.runCommand, { xKey: "startX", yKey: "startY" });
        if (!start.ok) {
          return start;
        }
        const end = await resolveDisplayPoint(params, ctx.runCommand, { xKey: "endX", yKey: "endY" });
        if (!end.ok) {
          return end;
        }
        const swiftCode = buildTaggedCGEventScript([
          `let p1 = CGPoint(x: ${start.x}, y: ${start.y})`,
          `let p2 = CGPoint(x: ${end.x}, y: ${end.y})`,
          "postTagged(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: p1, mouseButton: .left))",
          "postTagged(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: p2, mouseButton: .left))",
          "postTagged(CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: p2, mouseButton: .left))"
        ]);
        const out = await ctx.runCommand("swift", ["-e", swiftCode]);
        return fromCommand(out, `Dragged from (${start.x}, ${start.y}) to (${end.x}, ${end.y}).`);
      }
    },
    {
      name: "scroll_at",
      description: "Move pointer to (x, y) and scroll in a direction.",
      riskLevel: "safe",
      async execute(params, ctx) {
        const resolved = await resolveDisplayPoint(params, ctx.runCommand);
        if (!resolved.ok) {
          return resolved;
        }
        await ctx.executeIntent({ action: "move_pointer", params: { x: resolved.x, y: resolved.y } });
        return ctx.executeIntent({
          action: "scroll_screen",
          params: { direction: params["direction"] ?? "down", amount: params["amount"] ?? 5 }
        });
      }
    },
    {
      name: "mouse_position",
      description: "Get the current macOS cursor coordinates (x, y).",
      riskLevel: "safe",
      async execute(_params, ctx) {
        const swiftCode = [
          "import CoreGraphics",
          "if let loc = CGEvent(source: nil)?.location {",
          '  print("\\(Int(loc.x)),\\(Int(loc.y))")',
          "}"
        ].join("\n");
        const out = await ctx.runCommand("swift", ["-e", swiftCode]);
        return fromCommand(out, `Mouse position: ${out.stdout.trim()}`, { position: out.stdout.trim() });
      }
    },
    {
      name: "screenshot_display",
      description: "Capture display dimensions and Retina scale metadata.",
      riskLevel: "safe",
      async execute(_params, ctx) {
        const swiftCode = [
          "import AppKit",
          "if let scr = NSScreen.main {",
          '  print("\\(Int(scr.frame.width))x\\(Int(scr.frame.height))@\\(scr.backingScaleFactor)x")',
          "}"
        ].join("\n");
        const out = await ctx.runCommand("swift", ["-e", swiftCode]);
        return fromCommand(out, `Display: ${out.stdout.trim()}`, { display: out.stdout.trim() });
      }
    },
    {
      name: "locate_screen_element",
      description: "Locate a UI element on screen via macOS Accessibility API first, then Vision fallback.",
      riskLevel: "safe",
      async execute(params, ctx) {
        const description = typeof params["description"] === "string" ? params["description"].trim() : "";
        if (!description) {
          return { ok: false, message: "Missing 'description' parameter." };
        }

        const axHit = await locateViaAccessibility(description, ctx.runCommand);
        if (axHit) {
          return {
            ok: true,
            message: `Located '${description}' at (${axHit.x}, ${axHit.y}) via Accessibility.`,
            data: axHit
          };
        }

        const pngPath = join(tmpdir(), `wednesday-locate-${Date.now()}.png`);
        try {
          const cap = await ctx.runCommand("screencapture", ["-x", pngPath]);
          if (cap.code !== 0 || !existsSync(pngPath)) {
            return { ok: false, message: cap.stderr || "Screen capture failed." };
          }
          const { text, provider } = await vision.analyze({
            pngPath,
            json: true,
            prompt: `Locate the UI element "${description}". Return JSON: {"found": true, "x": <number>, "y": <number>} or {"found": false}.`
          });
          const parsed = JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, ""));
          const coords = parsed.found ? validateCoords(parsed.x, parsed.y) : null;
          if (!coords) {
            return { ok: false, message: `Could not locate '${description}' on screen.` };
          }
          return {
            ok: true,
            message: `Located '${description}' at (${coords.x}, ${coords.y}) via ${provider}.`,
            data: { ...coords, name: description, source: provider }
          };
        } catch (err) {
          return {
            ok: false,
            message: err instanceof Error ? err.message : `Unable to locate '${description}'.`
          };
        } finally {
          if (existsSync(pngPath)) {
            rmSync(pngPath, { force: true });
          }
        }
      }
    },
    {
      name: "interact_with_screen",
      description: "Locate a UI element by description and click it safely.",
      riskLevel: "moderate",
      async execute(params, ctx) {
        const description = typeof params["description"] === "string" ? params["description"].trim() : "";
        if (!description) {
          return { ok: false, message: "Missing 'description' parameter." };
        }
        const located = await ctx.executeIntent({ action: "locate_screen_element", params: { description } });
        if (!located.ok || !located.data || typeof located.data !== "object") {
          return located;
        }
        const data = /** @type {{ x?: number, y?: number }} */ (located.data);
        const coords = validateCoords(data.x, data.y);
        if (!coords) {
          return { ok: false, message: `Located '${description}' without valid coordinates.` };
        }
        return ctx.executeIntent({ action: "left_click", params: coords });
      }
    }
  ];
}
