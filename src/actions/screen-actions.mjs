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
import { containsSensitiveSecret } from "../memory/memory-store.mjs";

/** Synthetic CGEvent user-data tag ("WEDN") so Wednesday ignores its own input during manual takeover. */
export const WEDNESDAY_SYNTHETIC_EVENT_TAG = 0x5745444e;

/** @type {Readonly<Record<string, number>>} */
const KEY_CODES = Object.freeze({
  a: 0,
  s: 1,
  d: 2,
  f: 3,
  h: 4,
  g: 5,
  z: 6,
  x: 7,
  c: 8,
  v: 9,
  b: 11,
  q: 12,
  w: 13,
  e: 14,
  r: 15,
  y: 16,
  t: 17,
  "1": 18,
  "2": 19,
  "3": 20,
  "4": 21,
  "6": 22,
  "5": 23,
  "=": 24,
  equals: 24,
  "9": 25,
  "7": 26,
  "-": 27,
  minus: 27,
  "8": 28,
  "0": 29,
  "]": 30,
  rightbracket: 30,
  o: 31,
  u: 32,
  "[": 33,
  leftbracket: 33,
  i: 34,
  p: 35,
  return: 36,
  enter: 36,
  l: 37,
  j: 38,
  "'": 39,
  quote: 39,
  k: 40,
  ";": 41,
  semicolon: 41,
  "\\": 42,
  backslash: 42,
  ",": 43,
  comma: 43,
  "/": 44,
  slash: 44,
  n: 45,
  m: 46,
  ".": 47,
  period: 47,
  tab: 48,
  space: 49,
  "`": 50,
  grave: 50,
  backspace: 51,
  delete: 51,
  escape: 53,
  esc: 53,
  f5: 96,
  f6: 97,
  f7: 98,
  f3: 99,
  f8: 100,
  f9: 101,
  f11: 103,
  f10: 109,
  f12: 111,
  home: 115,
  pageup: 116,
  page_up: 116,
  forwarddelete: 117,
  forward_delete: 117,
  f4: 118,
  end: 119,
  f2: 120,
  pagedown: 121,
  page_down: 121,
  f1: 122,
  left: 123,
  right: 124,
  down: 125,
  up: 126
});

const HARMLESS_KEYS = new Set([
  "up",
  "down",
  "left",
  "right",
  "tab",
  "escape",
  "esc",
  "pageup",
  "page_up",
  "pagedown",
  "page_down"
]);

/** @type {Readonly<Record<string, "command" | "control" | "option" | "shift">>} */
const MODIFIER_MAP = Object.freeze({
  cmd: "command",
  command: "command",
  ctrl: "control",
  control: "control",
  opt: "option",
  option: "option",
  alt: "option",
  shift: "shift"
});

/** @type {Readonly<Record<"command" | "control" | "option" | "shift", { keyCode: number, flagExpr: string }>>} */
const MODIFIER_KEY_SPECS = Object.freeze({
  command: { keyCode: 55, flagExpr: ".maskCommand" },
  shift: { keyCode: 56, flagExpr: ".maskShift" },
  option: { keyCode: 58, flagExpr: ".maskAlternate" },
  control: { keyCode: 59, flagExpr: ".maskControl" }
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
 * Strictly parse a key or modifier combo (e.g. "cmd+c", "enter"), rejecting unknown or duplicate modifiers.
 * @param {string} combo
 * @returns {{ keyCode: number, modifiers: Array<"command" | "control" | "option" | "shift"> } | null}
 */
function parseKeyCombo(combo) {
  const parts = combo
    .toLowerCase()
    .split("+")
    .map((p) => p.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    return null;
  }

  const mainKey = parts[parts.length - 1] ?? "";
  const keyCode = KEY_CODES[mainKey];
  if (keyCode === undefined) {
    return null;
  }

  /** @type {Array<"command" | "control" | "option" | "shift">} */
  const modifiers = [];
  const seen = new Set();
  for (const rawMod of parts.slice(0, -1)) {
    const canonical = MODIFIER_MAP[rawMod];
    if (!canonical || seen.has(canonical)) {
      return null;
    }
    seen.add(canonical);
    modifiers.push(canonical);
  }
  return { keyCode, modifiers };
}

/**
 * Build tagged CoreGraphics Swift fallback script for pressing a key with validated modifiers.
 * @param {number} keyCode
 * @param {Array<"command" | "control" | "option" | "shift">} modifiers
 * @returns {string}
 */
function buildTaggedKeySwift(keyCode, modifiers) {
  const specs = modifiers.map((m) => MODIFIER_KEY_SPECS[m]);
  const flagExpr = specs.length > 0 ? `CGEventFlags([${specs.map((s) => s.flagExpr).join(", ")}])` : "CGEventFlags()";
  const lines = [
    "func runKey() {",
    "  let src = CGEventSource(stateID: .hidSystemState)",
    "  src?.userData = wednesdayTag"
  ];
  for (let i = 0; i < specs.length; i += 1) {
    const heldFlags = specs
      .slice(0, i + 1)
      .map((s) => s.flagExpr)
      .join(", ");
    lines.push(
      `  if let md = CGEvent(keyboardEventSource: src, virtualKey: ${specs[i].keyCode}, keyDown: true) { md.type = .flagsChanged; md.flags = CGEventFlags([${heldFlags}]); postTagged(md) }`
    );
  }
  lines.push(
    "  defer {",
    `    if let ku = CGEvent(keyboardEventSource: src, virtualKey: ${keyCode}, keyDown: false) { ku.flags = ${flagExpr}; postTagged(ku) }`
  );
  for (let i = specs.length - 1; i >= 0; i -= 1) {
    const remFlags =
      i > 0
        ? `CGEventFlags([${specs
            .slice(0, i)
            .map((s) => s.flagExpr)
            .join(", ")}])`
        : "CGEventFlags()";
    lines.push(
      `    if let mu = CGEvent(keyboardEventSource: src, virtualKey: ${specs[i].keyCode}, keyDown: false) { mu.type = .flagsChanged; mu.flags = ${remFlags}; postTagged(mu) }`
    );
  }
  lines.push(
    "  }",
    `  if let kd = CGEvent(keyboardEventSource: src, virtualKey: ${keyCode}, keyDown: true) { kd.flags = ${flagExpr}; postTagged(kd) }`,
    "}",
    "runKey()"
  );
  return buildTaggedCGEventScript(lines);
}

/**
 * Build tagged CoreGraphics Swift fallback script for typing short ASCII text via UTF-16 CGEvents.
 * @param {string} text
 * @returns {string}
 */
function buildTaggedTypeTextSwift(text) {
  const units = [];
  for (let i = 0; i < text.length; i += 1) {
    units.push(text.charCodeAt(i));
  }
  return buildTaggedCGEventScript([
    "func runType() {",
    "  let src = CGEventSource(stateID: .hidSystemState)",
    "  src?.userData = wednesdayTag",
    `  let units: [UniChar] = [${units.join(", ")}]`,
    "  for unit in units {",
    "    let arr: [UniChar] = [unit]",
    "    if let kd = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true) {",
    "      arr.withUnsafeBufferPointer { buf in kd.keyboardSetUnicodeString(stringLength: 1, unicodeString: buf.baseAddress) }",
    "      postTagged(kd)",
    "    }",
    "    if let ku = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {",
    "      arr.withUnsafeBufferPointer { buf in ku.keyboardSetUnicodeString(stringLength: 1, unicodeString: buf.baseAddress) }",
    "      postTagged(ku)",
    "    }",
    "  }",
    "}",
    "runType()"
  ]);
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
 * @param {import("./input-socket-client.mjs").InputSocketClient | null} [inputClient]
 * @returns {Promise<{ ok: true, x: number, y: number, displayIndex?: number, scale?: number } | { ok: false, message: string }>}
 */
async function resolveDisplayPoint(params, runCommand, keys = {}, inputClient = null) {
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

  const screenCtx = new SkydiveScreenContext({ runCommand, inputClient });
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
    "import Foundation",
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
 * Convert vision-returned coordinates (logical, physical, 0-1 normalized, or 0-1000 normalized) to logical points.
 * @param {Record<string, unknown>} parsed
 * @param {{ logicalWidth: number, logicalHeight: number, pixelScale: number }} metrics
 * @returns {{ x: number, y: number } | null}
 */
function normalizeVisionCoords(parsed, { logicalWidth, logicalHeight, pixelScale }) {
  if (Array.isArray(parsed["box_2d"]) && parsed["box_2d"].length === 4) {
    const [yMin, xMin, yMax, xMax] = parsed["box_2d"].map(Number);
    if ([yMin, xMin, yMax, xMax].every(Number.isFinite)) {
      return validateCoords(((xMin + xMax) / 2 / 1000) * logicalWidth, ((yMin + yMax) / 2 / 1000) * logicalHeight);
    }
  }
  const rawX = Number(parsed["x"]);
  const rawY = Number(parsed["y"]);
  if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
    return null;
  }
  if (rawX >= 0 && rawY >= 0 && rawX <= 1 && rawY <= 1 && (rawX < 1 || rawY < 1 || parsed["normalized"] === true)) {
    return validateCoords(rawX * logicalWidth, rawY * logicalHeight);
  }
  if (parsed["coordinateScale"] === 1000 || parsed["normalized"] === 1000) {
    return validateCoords((rawX / 1000) * logicalWidth, (rawY / 1000) * logicalHeight);
  }
  const scale = pixelScale > 1 ? pixelScale : 1;
  return validateCoords(rawX / scale, rawY / scale);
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
 * Execute a native input/display command over the persistent Wednesday socket,
 * falling back to `swift -e` ONLY when the socket is unavailable before sending.
 * @param {import("./input-socket-client.mjs").InputSocketClient | null} inputClient
 * @param {import("../core/types.mjs").ActionContext} ctx
 * @param {{
 *   cmd: string,
 *   params: Record<string, unknown>,
 *   fallbackSwift: () => string,
 *   formatResult: (socketData: unknown) => { message: string, data?: unknown },
 *   formatSwiftResult: (out: import("../core/types.mjs").CommandOutput) => import("../core/types.mjs").ActionResult
 * }} spec
 * @returns {Promise<import("../core/types.mjs").ActionResult>}
 */
async function runSocketOrSwift(inputClient, ctx, spec) {
  if (!inputClient) {
    const out = await ctx.runCommand("swift", ["-e", spec.fallbackSwift()]);
    return spec.formatSwiftResult(out);
  }
  const sockRes = await inputClient.request(spec.cmd, spec.params, { signal: ctx.signal });
  if (sockRes.aborted) {
    return { ok: false, message: "Cancelled." };
  }
  if (!sockRes.fallback) {
    if (!sockRes.ok) {
      return { ok: false, message: sockRes.message };
    }
    const formatted = spec.formatResult(sockRes.data);
    return { ok: true, message: formatted.message, data: formatted.data };
  }
  const out = await ctx.runCommand("swift", ["-e", spec.fallbackSwift()]);
  return spec.formatSwiftResult(out);
}

/**
 * Create native macOS Screen Control & Vision ActionHandlers.
 * @param {{
 *   fetchFn?: typeof fetch,
 *   vision?: { analyze: (params: { pngPath: string, prompt: string, json?: boolean }) => Promise<{ text: string, provider: string }> },
 *   inputClient?: import("./input-socket-client.mjs").InputSocketClient | null
 * }} [options]
 * @returns {readonly import("../core/types.mjs").ActionHandler[]}
 */
export function createScreenActions(options = {}) {
  const fetchFn = options.fetchFn ?? fetch;
  const vision = options.vision ?? new HybridVisionProvider({ fetchFn });
  const inputClient = options.inputClient ?? null;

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
        const safeMessage = containsSensitiveSecret(text) ? "Typed sensitive text (redacted)." : `Typed "${text}".`;
        const needsClipboard = /[^\x20-\x7E]/.test(text) || text.length > 40;
        if (!needsClipboard) {
          return runSocketOrSwift(inputClient, ctx, {
            cmd: "type_text",
            params: { text },
            fallbackSwift: () => buildTaggedTypeTextSwift(text),
            formatResult: () => ({ message: safeMessage }),
            formatSwiftResult: (out) => fromCommand(out, safeMessage)
          });
        }

        const prevClip = await ctx.runCommand("pbpaste", []);
        const hadPrevClip = prevClip.code === 0;
        try {
          const setOut = await ctx.runCommand("osascript", [
            "-e",
            `set the clipboard to "${escapeAppleScript(text)}"`
          ]);
          if (setOut.code !== 0) {
            return fromCommand(setOut, safeMessage);
          }
          return await runSocketOrSwift(inputClient, ctx, {
            cmd: "key",
            params: { keyCode: KEY_CODES.v, modifiers: ["command"] },
            fallbackSwift: () => buildTaggedKeySwift(KEY_CODES.v, ["command"]),
            formatResult: () => ({ message: safeMessage }),
            formatSwiftResult: (out) => fromCommand(out, safeMessage)
          });
        } finally {
          if (hadPrevClip) {
            await ctx.runCommand("osascript", [
              "-e",
              `set the clipboard to "${escapeAppleScript(prevClip.stdout)}"`
            ]);
          }
        }
      }
    },
    {
      name: "press_key",
      description: "Press a key or shortcut (e.g. enter, escape, cmd+c, cmd+v, cmd+space).",
      riskLevel: "moderate",
      /** @param {Record<string, unknown>} params */
      getRiskLevel(params) {
        const key = typeof params["key"] === "string" ? params["key"].trim().toLowerCase() : "";
        if (HARMLESS_KEYS.has(key)) {
          return "safe";
        }
        if (key === "space" && params["context"] === "media") {
          return "safe";
        }
        return "moderate";
      },
      async execute(params, ctx) {
        const key = typeof params["key"] === "string" ? params["key"].trim() : "";
        const parsed = parseKeyCombo(key);
        if (!parsed) {
          return { ok: false, message: `Unsupported key or shortcut '${key}'.` };
        }
        return runSocketOrSwift(inputClient, ctx, {
          cmd: "key",
          params: { keyCode: parsed.keyCode, modifiers: parsed.modifiers },
          fallbackSwift: () => buildTaggedKeySwift(parsed.keyCode, parsed.modifiers),
          formatResult: () => ({ message: `Pressed ${key}.` }),
          formatSwiftResult: (out) => fromCommand(out, `Pressed ${key}.`)
        });
      }
    },
    {
      name: "click_at",
      description: "Click the mouse at screen coordinates (x, y).",
      riskLevel: "moderate",
      async execute(params, ctx) {
        const resolved = await resolveDisplayPoint(params, ctx.runCommand, {}, inputClient);
        if (!resolved.ok) {
          return resolved;
        }
        const button = params["button"] === "right" ? "right" : "left";
        const downType = button === "right" ? ".rightMouseDown" : ".leftMouseDown";
        const upType = button === "right" ? ".rightMouseUp" : ".leftMouseUp";
        const mouseBtn = button === "right" ? ".right" : ".left";
        const meta = { x: resolved.x, y: resolved.y, displayIndex: resolved.displayIndex };

        return runSocketOrSwift(inputClient, ctx, {
          cmd: "click",
          params: { x: resolved.x, y: resolved.y, button },
          fallbackSwift: () =>
            buildTaggedCGEventScript([
              `let pt = CGPoint(x: ${resolved.x}, y: ${resolved.y})`,
              "postTagged(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left))",
              "Thread.sleep(forTimeInterval: 0.03)",
              `postTagged(CGEvent(mouseEventSource: nil, mouseType: ${downType}, mouseCursorPosition: pt, mouseButton: ${mouseBtn}))`,
              `postTagged(CGEvent(mouseEventSource: nil, mouseType: ${upType}, mouseCursorPosition: pt, mouseButton: ${mouseBtn}))`
            ]),
          formatResult: () => ({ message: `Clicked ${button} at (${resolved.x}, ${resolved.y}).`, data: meta }),
          formatSwiftResult: (out) => fromCommand(out, `Clicked ${button} at (${resolved.x}, ${resolved.y}).`, meta)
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

        return runSocketOrSwift(inputClient, ctx, {
          cmd: "scroll",
          params: { wheel1: pair[0], wheel2: pair[1], direction: dir },
          fallbackSwift: () =>
            buildTaggedCGEventScript([
              `postTagged(CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: ${pair[0]}, wheel2: ${pair[1]}, wheel3: 0))`
            ]),
          formatResult: () => ({ message: `Scrolled ${dir}.` }),
          formatSwiftResult: (out) => fromCommand(out, `Scrolled ${dir}.`)
        });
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
          if (cap.code !== 0 || !existsSync(pngPath)) {
            return { ok: false, message: cap.stderr || "Screen capture failed; screen was not seen." };
          }

          try {
            const { text, provider } = await vision.analyze({
              pngPath,
              prompt: `${question} Answer concisely in 1-2 sentences.`
            });
            if (text && text.trim()) {
              return { ok: true, message: text, data: { provider } };
            }
            return { ok: false, message: "Vision provider returned empty text; screen was not seen." };
          } catch (err) {
            return {
              ok: false,
              message: err instanceof Error ? `Screen was not seen: ${err.message}` : "Vision provider failed; screen was not seen."
            };
          }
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
        const resolved = await resolveDisplayPoint(params, ctx.runCommand, {}, inputClient);
        if (!resolved.ok) {
          return resolved;
        }
        const meta = { x: resolved.x, y: resolved.y, displayIndex: resolved.displayIndex };
        return runSocketOrSwift(inputClient, ctx, {
          cmd: "move",
          params: { x: resolved.x, y: resolved.y },
          fallbackSwift: () =>
            buildTaggedCGEventScript([
              `let pt = CGPoint(x: ${resolved.x}, y: ${resolved.y})`,
              "postTagged(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left))"
            ]),
          formatResult: () => ({ message: `Moved pointer to (${resolved.x}, ${resolved.y}).`, data: meta }),
          formatSwiftResult: (out) => fromCommand(out, `Moved pointer to (${resolved.x}, ${resolved.y}).`, meta)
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
        const resolved = await resolveDisplayPoint(params, ctx.runCommand, {}, inputClient);
        if (!resolved.ok) {
          return resolved;
        }
        const meta = { x: resolved.x, y: resolved.y, displayIndex: resolved.displayIndex };
        return runSocketOrSwift(inputClient, ctx, {
          cmd: "double_click",
          params: { x: resolved.x, y: resolved.y },
          fallbackSwift: () =>
            buildTaggedCGEventScript([
              `let pt = CGPoint(x: ${resolved.x}, y: ${resolved.y})`,
              "for clickCount in 1...2 {",
              "  let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)",
              "  down?.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount))",
              "  postTagged(down)",
              "  let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)",
              "  up?.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount))",
              "  postTagged(up)",
              "}"
            ]),
          formatResult: () => ({ message: `Double-clicked at (${resolved.x}, ${resolved.y}).`, data: meta }),
          formatSwiftResult: (out) => fromCommand(out, `Double-clicked at (${resolved.x}, ${resolved.y}).`, meta)
        });
      }
    },
    {
      name: "drag_and_drop",
      description: "Drag from (startX, startY) and drop at (endX, endY).",
      riskLevel: "moderate",
      async execute(params, ctx) {
        const start = await resolveDisplayPoint(params, ctx.runCommand, { xKey: "startX", yKey: "startY" }, inputClient);
        if (!start.ok) {
          return start;
        }
        const end = await resolveDisplayPoint(params, ctx.runCommand, { xKey: "endX", yKey: "endY" }, inputClient);
        if (!end.ok) {
          return end;
        }
        return runSocketOrSwift(inputClient, ctx, {
          cmd: "drag",
          params: { startX: start.x, startY: start.y, endX: end.x, endY: end.y, steps: 9, delayMs: 15 },
          fallbackSwift: () =>
            buildTaggedCGEventScript([
              `let p1 = CGPoint(x: ${start.x}, y: ${start.y})`,
              `let p2 = CGPoint(x: ${end.x}, y: ${end.y})`,
              "postTagged(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p1, mouseButton: .left))",
              "postTagged(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: p1, mouseButton: .left))",
              "for step in 1...9 {",
              "  let t = Double(step) / 10.0",
              "  let mid = CGPoint(x: p1.x + (p2.x - p1.x) * t, y: p1.y + (p2.y - p1.y) * t)",
              "  postTagged(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: mid, mouseButton: .left))",
              "  Thread.sleep(forTimeInterval: 0.015)",
              "}",
              "postTagged(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: p2, mouseButton: .left))",
              "postTagged(CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: p2, mouseButton: .left))"
            ]),
          formatResult: () => ({ message: `Dragged from (${start.x}, ${start.y}) to (${end.x}, ${end.y}).` }),
          formatSwiftResult: (out) => fromCommand(out, `Dragged from (${start.x}, ${start.y}) to (${end.x}, ${end.y}).`)
        });
      }
    },
    {
      name: "scroll_at",
      description: "Move pointer to (x, y) and scroll in a direction.",
      riskLevel: "safe",
      async execute(params, ctx) {
        const resolved = await resolveDisplayPoint(params, ctx.runCommand, {}, inputClient);
        if (!resolved.ok) {
          return resolved;
        }
        const moved = await ctx.executeIntent({ action: "move_pointer", params: { x: resolved.x, y: resolved.y } });
        if (!moved.ok) {
          return moved;
        }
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
        return runSocketOrSwift(inputClient, ctx, {
          cmd: "mouse_position",
          params: {},
          fallbackSwift: () =>
            [
              "import CoreGraphics",
              "if let loc = CGEvent(source: nil)?.location {",
              '  print("\\(Int(loc.x)),\\(Int(loc.y))")',
              "}"
            ].join("\n"),
          formatResult: (data) => {
            const d = /** @type {{ x?: number, y?: number } | undefined} */ (data);
            const pos = `${Math.round(Number(d?.x ?? 0))},${Math.round(Number(d?.y ?? 0))}`;
            return { message: `Mouse position: ${pos}`, data: { position: pos } };
          },
          formatSwiftResult: (out) =>
            fromCommand(out, `Mouse position: ${out.stdout.trim()}`, { position: out.stdout.trim() })
        });
      }
    },
    {
      name: "screenshot_display",
      description: "Capture display dimensions and Retina scale metadata.",
      riskLevel: "safe",
      async execute(_params, ctx) {
        return runSocketOrSwift(inputClient, ctx, {
          cmd: "display_info",
          params: {},
          fallbackSwift: () =>
            [
              "import AppKit",
              "if let scr = NSScreen.main {",
              '  print("\\(Int(scr.frame.width))x\\(Int(scr.frame.height))@\\(scr.backingScaleFactor)x")',
              "}"
            ].join("\n"),
          formatResult: (data) => {
            const d = /** @type {{ main?: { width?: number, height?: number, scale?: number } } | undefined} */ (data);
            const m = d?.main;
            const text = m ? `${m.width}x${m.height}@${m.scale}x` : "Unknown";
            return { message: `Display: ${text}`, data: { display: text } };
          },
          formatSwiftResult: (out) =>
            fromCommand(out, `Display: ${out.stdout.trim()}`, { display: out.stdout.trim() })
        });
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
          const displays = await new SkydiveScreenContext({ runCommand: ctx.runCommand, inputClient }).getDisplays();
          const primary = displays[0];
          const logicalWidth = primary?.width ?? 1440;
          const logicalHeight = primary?.height ?? 900;
          let pixelScale = primary?.scale ?? 1;
          if (pixelScale > 1 && primary) {
            const downscale = await ctx.runCommand("sips", [
              "-z",
              String(logicalHeight),
              String(logicalWidth),
              pngPath
            ]);
            if (downscale.code === 0) {
              pixelScale = 1;
            }
          }

          const { text, provider } = await vision.analyze({
            pngPath,
            json: true,
            prompt: `Locate the UI element "${description}" in this ${logicalWidth}x${logicalHeight} screen. Return JSON: {"found": true, "x": <number>, "y": <number>} or {"found": false}.`
          });
          /** @type {Record<string, unknown>} */
          let parsed;
          try {
            parsed = JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, ""));
          } catch {
            return { ok: false, message: `Vision model returned invalid JSON while locating '${description}'.` };
          }
          const coords = parsed["found"] ? normalizeVisionCoords(parsed, { logicalWidth, logicalHeight, pixelScale }) : null;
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
