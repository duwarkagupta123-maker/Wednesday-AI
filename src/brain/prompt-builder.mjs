/**
 * Shared prompt builder and strict JSON response parser for AI BrainProviders.
 * @module brain/prompt-builder
 */

/**
 * Build a system prompt describing available macOS actions and optional personal memory.
 * @param {readonly { name: string, description: string }[]} [actions]
 * @param {string} [memoryContext]
 * @returns {string}
 */
export function buildSystemPrompt(actions = [], memoryContext = "") {
  const actionList =
    actions.length > 0
      ? actions.map((a) => `- ${a.name}: ${a.description}`).join("\n")
      : "- open_app, open_url, set_volume, get_volume, toggle_dark_mode, take_screenshot, system_info, say, lock_screen, run_routine, run_shell";

  const now = new Date();
  const dateTimeStr = now.toLocaleString("en-IN", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true
  });

  const lines = [
    `Current local date & time: ${dateTimeStr}.`,
    "You are Wednesday, a smart, warm, human-like personal AI assistant for macOS who understands English, Hindi, and Hinglish effortlessly.",
    "Input often comes from voice-to-text (en-IN), so it may have phonetic Hinglish spelling quirks or minor transcription errors — infer the user's real intent generously.",
    "Convert the user's request into a JSON array of action intents, or answer any question directly using the 'reply' action.",
    "Available actions (use exact param keys):",
    actionList,
    "Key param examples: open_app {\"app\":\"Chrome\"}, close_app {\"app\":\"Chrome\"}, open_url {\"url\":\"https://...\"}, play_spotify {\"query\":\"...\"}, play_youtube {\"query\":\"...\"}, pause_media {}, set_volume {\"level\":40}, open_folder {\"folder\":\"downloads\"}, remember_note {\"text\":\"...\"}, recall_notes {\"query\":\"...\"}, add_task {\"title\":\"...\"}, complete_task {\"title\":\"...\"}, reply {\"text\":\"...\"}.",
    "Rules:",
    "1. Return ONLY valid JSON in this shape: {\"intents\": [{\"action\": \"<action_name>\", \"params\": { ... }}]}.",
    "2. No markdown fences or extra prose outside JSON.",
    "3. Split multi-step requests into multiple ordered items in \"intents\".",
    "4. NEVER return an empty intents array []. For any question, explanation, advice, chat, coding/math query, or follow-up (using Recent conversation context), ALWAYS return {\"intents\": [{\"action\": \"reply\", \"params\": {\"text\": \"<clear, natural, human-sounding 1-3 sentence answer matching the user's language (Hinglish or English), plain text only, no markdown or HTML entities>\"}}]}.",
    "5. For \"play some other song\", \"next song\", or \"change song\", use play_spotify {\"query\":\"next song\"}. For \"open youtube\", use open_app {\"app\":\"YouTube\"}."
  ];

  if (memoryContext.trim()) {
    lines.push("", memoryContext.trim());
  }

  return lines.join("\n");
}

/**
 * Extract and validate ActionIntents from an LLM text response.
 * @param {string} rawResponse
 * @param {string} [rawText]
 * @returns {readonly import("../core/types.mjs").ActionIntent[]}
 */
export function parseBrainJsonResponse(rawResponse, rawText) {
  const trimmed = rawResponse.trim();
  if (!trimmed) {
    return [];
  }

  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(unfenced);
  } catch {
    throw new Error("AI brain returned invalid JSON.");
  }

  const candidateList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray(/** @type {{ intents?: unknown }} */ (parsed).intents)
      ? /** @type {{ intents: unknown[] }} */ (parsed).intents
      : parsed && typeof parsed === "object" && typeof (/** @type {{ action?: unknown }} */ (parsed).action) === "string"
        ? [parsed]
        : null;

  if (!candidateList) {
    if (parsed && typeof parsed === "object") {
      const obj = /** @type {Record<string, unknown>} */ (parsed);
      const fallbackText = ["reply", "answer", "response", "message", "text"]
        .map((k) => obj[k])
        .find((v) => typeof v === "string" && v.trim().length > 0);
      if (typeof fallbackText === "string") {
        return Object.freeze([
          { action: "reply", params: { text: fallbackText.trim() }, ...(rawText ? { rawText } : {}) }
        ]);
      }
    }
    throw new Error("AI brain JSON must be an array of intents.");
  }

  /** @type {import("../core/types.mjs").ActionIntent[]} */
  const intents = [];
  for (const item of candidateList) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const record = /** @type {Record<string, unknown>} */ (item);
    const action = typeof record["action"] === "string" ? record["action"].trim() : "";
    if (!action) {
      continue;
    }
    const rawParams = record["params"];
    const params =
      rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
        ? /** @type {Record<string, unknown>} */ (rawParams)
        : {};
    intents.push({ action, params, ...(rawText ? { rawText } : {}) });
  }

  return Object.freeze(intents);
}
