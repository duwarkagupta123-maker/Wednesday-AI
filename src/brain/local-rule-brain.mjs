/**
 * Local deterministic Hinglish + English BrainProvider (Step 1).
 * Splits compound commands and maps natural phrases to ActionIntents via a rule table.
 * @module brain/local-rule-brain
 */

/**
 * @typedef {Object} IntentRule
 * @property {RegExp} pattern
 * @property {(match: RegExpMatchArray, clause: string) => import("../core/types.mjs").ActionIntent} build
 */

/** @type {readonly IntentRule[]} */
const INTENT_RULES = [
  {
    pattern: /(?:volume|aawaz|awaz)\s+(?:set\s+to\s+|to\s+|kar\s+)?(\d{1,3})\s*%?/i,
    build: (m, rawText) => ({ action: "set_volume", params: { level: Number(m[1]) }, rawText })
  },
  {
    pattern: /(\d{1,3})\s*%?\s*(?:volume|aawaz|awaz)/i,
    build: (m, rawText) => ({ action: "set_volume", params: { level: Number(m[1]) }, rawText })
  },
  {
    pattern: /(?:volume|aawaz|awaz)\s+(?:kam|low|down|decrease|thoda\s+kam)|(?:lower|decrease|turn\s+down)\s+(?:the\s+)?(?:volume|aawaz|awaz)/i,
    build: (_m, rawText) => ({ action: "set_volume", params: { level: 25 }, rawText })
  },
  {
    pattern: /(?:volume|aawaz|awaz)\s+(?:zyada|full|high|up|increase|badha|tez)|(?:increase|raise|turn\s+up)\s+(?:the\s+)?(?:volume|aawaz|awaz)/i,
    build: (_m, rawText) => ({ action: "set_volume", params: { level: 80 }, rawText })
  },
  {
    pattern: /(?:mute|silent|chup)/i,
    build: (_m, rawText) => ({ action: "set_volume", params: { level: 0 }, rawText })
  },
  {
    pattern: /(?:check|what(?:'s| is)|kitna)\s*(?:the\s+)?(?:volume|aawaz)/i,
    build: (_m, rawText) => ({ action: "get_volume", params: {}, rawText })
  },
  {
    pattern: /dark\s*mode\s*(on|enable|chalu)/i,
    build: (_m, rawText) => ({ action: "toggle_dark_mode", params: { enabled: true }, rawText })
  },
  {
    pattern: /dark\s*mode\s*(off|disable|band)|light\s*mode\s*(on|chalu)/i,
    build: (_m, rawText) => ({ action: "toggle_dark_mode", params: { enabled: false }, rawText })
  },
  {
    pattern: /dark\s*mode/i,
    build: (_m, rawText) => ({ action: "toggle_dark_mode", params: {}, rawText })
  },
  {
    pattern: /(?:take\s+(?:a\s+)?)?screenshot/i,
    build: (_m, rawText) => ({ action: "take_screenshot", params: {}, rawText })
  },
  {
    pattern: /(?:battery|system\s+info|mac\s+info|device\s+info)/i,
    build: (_m, rawText) => ({ action: "system_info", params: {}, rawText })
  },
  {
    pattern: /(?:lock\s*(?:screen|mac)|sleep\s*screen)/i,
    build: (_m, rawText) => ({ action: "lock_screen", params: {}, rawText })
  },
  {
    pattern: /(?:coding|study|chill)\s*mode/i,
    build: (m, rawText) => {
      const mode = m[0].toLowerCase().replace(/\s+/g, "_");
      return { action: "run_routine", params: { routine: mode }, rawText };
    }
  },
  {
    pattern: /^(?:type|likh|likho)\s+(.+)$/i,
    build: (m, rawText) => ({ action: "type_text", params: { text: (m[1] ?? "").trim() }, rawText })
  },
  {
    pattern: /^press\s+(.+)$/i,
    build: (m, rawText) => ({ action: "press_key", params: { key: (m[1] ?? "").trim() }, rawText })
  },
  {
    pattern: /^(?:copy|copy\s+that)$/i,
    build: (_m, rawText) => ({ action: "press_key", params: { key: "cmd+c" }, rawText })
  },
  {
    pattern: /^(?:paste|paste\s+it)$/i,
    build: (_m, rawText) => ({ action: "press_key", params: { key: "cmd+v" }, rawText })
  },
  {
    pattern: /scroll\s+(up|down|left|right)|(?:(upar|neeche|niche)\s+scroll)/i,
    build: (m, rawText) => {
      const rawDir = (m[1] ?? m[2] ?? "down").toLowerCase();
      const direction = rawDir === "upar" ? "up" : rawDir === "neeche" || rawDir === "niche" ? "down" : rawDir;
      return { action: "scroll_screen", params: { direction }, rawText };
    }
  },
  {
    pattern: /click(?:\s+at)?\s+(\d+)\s*[, ]\s*(\d+)/i,
    build: (m, rawText) => ({
      action: "click_at",
      params: { x: Number(m[1]), y: Number(m[2]) },
      rawText
    })
  },
  {
    pattern: /(?:active\s+window|which\s+app\s+is\s+open|kaunsi\s+(?:app|window)\s+khuli)/i,
    build: (_m, rawText) => ({ action: "active_window", params: {}, rawText })
  },
  {
    pattern: /(?:what(?:'s| is)\s+on\s+(?:my\s+)?screen|screen\s+(?:par|pe)\s+kya\s+hai|see\s+screen|screen\s+dekho)/i,
    build: (_m, rawText) => ({ action: "see_screen", params: { question: rawText }, rawText })
  },
  {
    pattern: /^(?:remember|yaad\s*rakh(?:o|na)?|note\s+that)\s+(.+)$/i,
    build: (m, rawText) => ({ action: "remember_note", params: { text: (m[1] ?? "").trim() }, rawText })
  },
  {
    pattern: /^(?:what\s+do\s+you\s+remember(?:\s+about)?|recall|kya\s+yaad\s+hai|my\s+memories|show\s+memories)(?:\s+(.+))?$/i,
    build: (m, rawText) => ({ action: "recall_notes", params: { query: (m[1] ?? "").trim() }, rawText })
  },
  {
    pattern: /^(?:forget|bhool\s*ja(?:o)?)\s+(.+)$/i,
    build: (m, rawText) => ({ action: "forget_note", params: { query: (m[1] ?? "").trim() }, rawText })
  },
  {
    pattern: /^(?:add\s+task|todo\s+add|task\s+add|kaam\s+likh(?:o)?)\s+(.+)$/i,
    build: (m, rawText) => ({ action: "add_task", params: { title: (m[1] ?? "").trim() }, rawText })
  },
  {
    pattern: /^(?:list\s+tasks|show\s+(?:my\s+)?tasks|my\s+tasks|kya\s+kaam\s+hai|pending\s+tasks)$/i,
    build: (_m, rawText) => ({ action: "list_tasks", params: {}, rawText })
  },
  {
    pattern: /^(?:complete\s+task|finish\s+task|done\s+task|task\s+complete)\s+(.+)$/i,
    build: (m, rawText) => ({ action: "complete_task", params: { title: (m[1] ?? "").trim() }, rawText })
  },
  {
    pattern: /(?:pause|stop)\s+(?:music|spotify|song|songs|media)|(?:gaana|music)\s+(?:band|pause|stop)/i,
    build: (_m, rawText) => ({ action: "pause_media", params: {}, rawText })
  },
  {
    pattern: /(?:play|chala(?:o)?)\s+(.+?)\s+(?:on|in|par|pe)\s+spotify|^spotify\s+(?:par|pe|mein)\s+(?:(?:play|chala(?:o)?)\s+)?(.+?)(?:\s+(?:play|chala(?:o)?))?$|^(?:play|chala(?:o)?)\s+(?:on\s+)?spotify$/i,
    build: (m, rawText) => ({
      action: "play_spotify",
      params: { query: (m[1] ?? m[2] ?? "").replace(/\s+(?:play|chala(?:o)?)$/i, "").trim() },
      rawText
    })
  },
  {
    pattern: /(?:play|chala(?:o)?)\s+(?:(?:a\s+)?video\s+(?:on|about)\s+)?(.+?)\s+(?:on|in|par|pe)\s+(?:yt|youtube)|^(?:yt|youtube)\s+(?:par|pe|mein)\s+(?:(?:play|chala(?:o)?)\s+)?(?:(?:a\s+)?video\s+(?:on|about)\s+)?(.+?)(?:\s+(?:play|chala(?:o)?))?$|^(?:play|chala(?:o)?)\s+(?:a\s+)?video\s+(?:on|about)\s+(.+)/i,
    build: (m, rawText) => ({
      action: "play_youtube",
      params: { query: (m[1] ?? m[2] ?? m[3] ?? "").replace(/\s+(?:play|chala(?:o)?)$/i, "").trim() },
      rawText
    })
  },
  {
    pattern: /(?:play|chala(?:o)?)\s+(.+)$/i,
    build: (m, rawText) => ({
      action: "play_spotify",
      params: { query: (m[1] ?? "").replace(/^(?:some|a|the)\s+/i, "").trim() },
      rawText
    })
  },
  {
    pattern: /^(?:say|bol|speak)\s+(.+)$/i,
    build: (m, rawText) => ({ action: "say", params: { text: (m[1] ?? "").trim() }, rawText })
  },
  {
    pattern: /^(?:run|exec|shell)\s+(.+)$/i,
    build: (m, rawText) => ({ action: "run_shell", params: { command: (m[1] ?? "").trim() }, rawText })
  },
  {
    pattern: /^(?:kaisa\s+hai|kaise\s+ho|kya\s+haal\s*(?:hai|chal)|how\s+are\s+you|how's\s+it\s+going|sup|what's\s+up)$/i,
    build: (_m, rawText) => ({
      action: "reply",
      params: { text: "Main bilkul badhiya hoon! Batao kya kaam karun?" },
      rawText
    })
  },
  {
    pattern: /^(?:hi|hello|hey|namaste|yo|good\s+(?:morning|afternoon|evening))$/i,
    build: (_m, rawText) => ({
      action: "reply",
      params: { text: "Hey! Main Lucky hoon, batao kya karna hai?" },
      rawText
    })
  },
  {
    pattern: /(?:who\s+are\s+you|what\s+is\s+your\s+name|tum\s+kaun\s+ho|tera\s+naam\s+kya)/i,
    build: (_m, rawText) => ({
      action: "reply",
      params: { text: "Main Lucky hoon, aapka Mac AI assistant." },
      rawText
    })
  },
  {
    pattern: /(?:what\s+can\s+you\s+do|kya\s+kar\s+sakte\s+ho|help\s+me)/i,
    build: (_m, rawText) => ({
      action: "reply",
      params: { text: "Main apps, websites, volume, dark mode, screenshots, aur routines handle kar sakta hoon." },
      rawText
    })
  },
  {
    pattern: /^(?:thanks|thank\s+you|shukriya|dhanyawad|nice|good\s+job)$/i,
    build: (_m, rawText) => ({
      action: "reply",
      params: { text: "Anytime! Koi aur kaam ho toh bolna." },
      rawText
    })
  },
  {
    pattern: /(?:what(?:'s| is)\s+(?:the\s+)?time|time\s+kya\s+hua|kitna\s+baja|kya\s+baja\s+hai|tell\s+(?:me\s+)?(?:the\s+)?time)/i,
    build: (_m, rawText) => ({ action: "get_time", params: {}, rawText })
  },
  {
    pattern: /(?:close|quit|band)\s+(.+?)(?:\s+(?:band|close|quit))?$/i,
    build: (m, rawText) => ({ action: "close_app", params: { app: (m[1] ?? "").trim() }, rawText })
  },
  {
    pattern: /^(.+?)\s+(?:band(?:\s*karo?)?|close(?:\s*karo?)?|quit(?:\s*karo?)?)$/i,
    build: (m, rawText) => ({ action: "close_app", params: { app: (m[1] ?? "").trim() }, rawText })
  },
  {
    pattern: /(?:open|khol|dikhao|show)\s+(downloads|download|desktop|documents|document)(?:\s+folder)?|^(downloads|download|desktop|documents|document)(?:\s+folder)?\s+(?:khol|kholo|dikhao|open|show)/i,
    build: (m, rawText) => ({ action: "open_folder", params: { folder: (m[1] ?? m[2] ?? "").trim() }, rawText })
  },
  {
    pattern: /(?:open|khol|launch|start|chala)\s+(https?:\/\/\S+|\S+\.(?:com|org|in|dev|io|ai)\S*)/i,
    build: (m, rawText) => ({ action: "open_url", params: { url: (m[1] ?? "").trim() }, rawText })
  },
  {
    pattern: /(?:open|khol|launch|start|chala)\s+(.+?)(?:\s+(?:khol|open|chala|kar|karo))?$/i,
    build: (m, rawText) => ({ action: "open_app", params: { app: (m[1] ?? "").trim() }, rawText })
  },
  {
    pattern: /^(.+?)\s+(?:khol|kholo|chala|chalao)$/i,
    build: (m, rawText) => ({ action: "open_app", params: { app: (m[1] ?? "").trim() }, rawText })
  }
];

/**
 * Strip conversational filler words from the start and end of a spoken clause.
 * @param {string} clause
 * @returns {string}
 */
function stripFillers(clause) {
  return clause
    .replace(/[.!?]+$/g, "")
    .trim()
    .replace(/^(?:please|can\s+you|could\s+you|will\s+you|hey|bro|bhai|yaar|mera|meri|just|zara)\s+/gi, "")
    .replace(/^(?:please|can\s+you|could\s+you|mera|meri|just|zara)\s+/gi, "")
    .replace(/\s+(?:please|bro|bhai|yaar|na|kar\s*do|karo|do)$/gi, "")
    .trim();
}

function normalizeMediaCompound(input) {
  return input
    .replace(
      /(?:open|khol)\s+(?:yt|youtube)\s+(?:and|aur|then|phir)\s+(?:play|chala(?:o)?)\s+(?:(?:a\s+)?video\s+(?:on|about)\s+)?(.+)/i,
      "play $1 on youtube"
    )
    .replace(
      /(?:open|khol)\s+spotify\s+(?:and|aur|then|phir)\s+(?:play|chala(?:o)?)\s+(.+)/i,
      "play $1 on spotify"
    );
}

/**
 * Split a compound natural-language request into individual clauses.
 * @param {string} input
 * @returns {string[]}
 */
function splitClauses(input) {
  const normalized = normalizeMediaCompound(input);
  return normalized
    .split(/\s*(?:,|\band\b|\baur\b|\bthen\b|\bphir\b)\s*/i)
    .map((part) => stripFillers(part.trim()))
    .filter(Boolean);
}

/**
 * Deterministic rule-based BrainProvider for offline English/Hinglish commands.
 */
export class LocalRuleBrain {
  name = "local";

  /**
   * Parse user text into one or more ActionIntents.
   * @param {string} input
   * @returns {Promise<readonly import("../core/types.mjs").ActionIntent[]>}
   */
  async parse(input) {
    const clean = input.trim();
    if (!clean) {
      return [];
    }

    const clauses = splitClauses(clean);
    /** @type {import("../core/types.mjs").ActionIntent[]} */
    const intents = [];
    /** @type {string[]} */
    const unmatched = [];

    for (const clause of clauses) {
      const matched = this.#matchClause(clause);
      if (matched) {
        intents.push(matched);
      } else {
        unmatched.push(clause);
      }
    }

    if (intents.length > 0 && unmatched.length > 0) {
      intents.push({
        action: "reply",
        params: {
          text: `I could not handle this part locally: ${unmatched.join(", ")}. Ask with Gemini or Ollama enabled for a full answer.`
        },
        rawText: unmatched.join(", ")
      });
    }

    return Object.freeze(intents);
  }

  /**
   * @param {string} clause
   * @returns {import("../core/types.mjs").ActionIntent | null}
   */
  #matchClause(clause) {
    for (const rule of INTENT_RULES) {
      const match = clause.match(rule.pattern);
      if (match) {
        return rule.build(match, clause);
      }
    }
    return null;
  }
}
