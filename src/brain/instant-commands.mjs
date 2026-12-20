/**
 * Zero-model Instant Command fast-path adapted from Freefall/Skydive.
 * Matches unambiguous single-step shortcuts, scrolls, and 15s scroll repeats
 * in ~1ms before invoking any LLM, while still executing via ActionRegistry + SafetyGuard.
 * @module brain/instant-commands
 */

const REPEAT_WINDOW_MS = 15_000;
const COMPLEX_TASK_MARKER = /\b(?:and|then|aur|phir|after|before|into|with|for|about)\b|[,;:!?]/i;

/** @type {ReadonlyArray<{ pattern: RegExp, key: string }>} */
const SHORTCUT_RULES = Object.freeze([
  { pattern: /^(?:(?:go|switch)\s+to\s+)?(?:the\s+)?next\s+tab$/i, key: "ctrl+tab" },
  { pattern: /^(?:(?:go|switch)\s+to\s+)?(?:the\s+)?(?:previous|prev)\s+tab$/i, key: "ctrl+shift+tab" },
  { pattern: /^(?:open\s+)?new\s+tab$/i, key: "cmd+t" },
  { pattern: /^close\s+(?:this\s+|the\s+)?tab$/i, key: "cmd+w" },
  { pattern: /^zoom\s+in$/i, key: "cmd+=" },
  { pattern: /^zoom\s+out$/i, key: "cmd+-" },
  { pattern: /^(?:reload|refresh)(?:\s+(?:this|the)\s+page)?$/i, key: "cmd+r" },
  { pattern: /^(?:go\s+)?back$/i, key: "cmd+[" },
  { pattern: /^go\s+forward$/i, key: "cmd+]" },
  { pattern: /^(?:find|(?:open|show)\s+(?:the\s+)?find(?:\s+bar)?)$/i, key: "cmd+f" },
  { pattern: /^undo$/i, key: "cmd+z" },
  { pattern: /^redo$/i, key: "cmd+shift+z" }
]);

/**
 * Match a fast local instant command, or return null to fall through to the AI brain.
 * @param {string} input
 * @param {{ lastScroll?: { direction: string, amount: number, atMs: number } | null, nowMs?: number }} [state]
 * @returns {import("../core/types.mjs").ActionIntent | null}
 */
export function matchInstantCommand(input, state = {}) {
  const clean = input
    .trim()
    .replace(/^(?:(?:hey|ok(?:ay)?)\s+(?:lucky|wednesday|jarvis)|lucky|wednesday|wensday|whensday|jarvis|please)[,\s]+/i, "")
    .replace(/\s+please[.!]*$/i, "")
    .replace(/[.!]+$/, "")
    .trim();

  if (!clean || COMPLEX_TASK_MARKER.test(clean)) {
    return null;
  }

  for (const rule of SHORTCUT_RULES) {
    if (rule.pattern.test(clean)) {
      return { action: "press_key", params: { key: rule.key }, rawText: input };
    }
  }

  const scrollMatch = clean.match(
    /^(?:scroll\s+(up|down|left|right)(?:\s+(?:by\s+)?(\d{1,2}))?|(upar|neeche|niche)\s+scroll)$/i
  );
  if (scrollMatch) {
    const rawDir = (scrollMatch[1] ?? scrollMatch[3] ?? "down").toLowerCase();
    const direction = rawDir === "upar" ? "up" : rawDir === "neeche" || rawDir === "niche" ? "down" : rawDir;
    const amount = scrollMatch[2] ? Math.max(1, Math.min(25, Number(scrollMatch[2]))) : 5;
    return { action: "scroll_screen", params: { direction, amount }, rawText: input };
  }

  const nowMs = state.nowMs ?? Date.now();
  const last = state.lastScroll;
  if (last && nowMs - last.atMs <= REPEAT_WINDOW_MS) {
    if (/^(?:again|same\s+again|phir\s+se)$/i.test(clean)) {
      return {
        action: "scroll_screen",
        params: { direction: last.direction, amount: last.amount },
        rawText: input
      };
    }
    if (/^(?:a\s+little\s+more|thoda\s+aur)$/i.test(clean)) {
      return {
        action: "scroll_screen",
        params: { direction: last.direction, amount: Math.max(2, Math.round(last.amount / 2)) },
        rawText: input
      };
    }
  }

  return null;
}
