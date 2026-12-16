/**
 * Short-term multi-turn conversation history for Wednesday AI.
 * Stores recent user/assistant turns with 0o600 permissions and automatic TTL expiry.
 * @module core/chat-history
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const DEFAULT_HISTORY_PATH = join(homedir(), ".wednesday", "recent-chat.json");
const MAX_TURNS = 8;
const DEFAULT_TTL_MS = 30 * 60 * 1000;
const SECRET_PATTERN = /(?:api[_-]?key|password|passwd|secret|token|bearer|AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9]{16,})/i;

/**
 * Manage short-term multi-turn conversation context.
 */
export class ChatHistory {
  /** @type {string} */
  #filePath;
  /** @type {number} */
  #ttlMs;
  /** @type {() => number} */
  #now;

  /**
   * @param {{ filePath?: string, ttlMs?: number, now?: () => number }} [options]
   */
  constructor(options = {}) {
    this.#filePath = options.filePath ?? DEFAULT_HISTORY_PATH;
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  /**
   * Load non-expired conversation turns.
   * @returns {readonly { role: "user" | "assistant", text: string, ts: number }[]}
   */
  loadRecent() {
    if (!existsSync(this.#filePath)) {
      return [];
    }
    try {
      const raw = readFileSync(this.#filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return [];
      }
      const cutoff = this.#now() - this.#ttlMs;
      return parsed
        .filter(
          (item) =>
            item &&
            (item.role === "user" || item.role === "assistant") &&
            typeof item.text === "string" &&
            item.text.trim().length > 0 &&
            typeof item.ts === "number" &&
            item.ts >= cutoff
        )
        .slice(-MAX_TURNS);
    } catch {
      return [];
    }
  }

  /**
   * Append a user + assistant exchange unless it contains sensitive credentials.
   * @param {string} userText
   * @param {string} assistantText
   */
  appendTurn(userText, assistantText) {
    const u = userText.trim();
    const a = assistantText.trim();
    if (!u || !a || SECRET_PATTERN.test(u) || SECRET_PATTERN.test(a)) {
      return;
    }
    const ts = this.#now();
    const turns = [
      ...this.loadRecent(),
      { role: /** @type {const} */ ("user"), text: u.slice(0, 400), ts },
      { role: /** @type {const} */ ("assistant"), text: a.slice(0, 500), ts }
    ].slice(-MAX_TURNS);

    const dir = dirname(this.#filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    writeFileSync(this.#filePath, JSON.stringify(turns, null, 2), { encoding: "utf8", mode: 0o600 });
  }

  /**
   * Format recent conversation turns for injection into the AI system prompt.
   * @returns {string}
   */
  toPromptContext() {
    const turns = this.loadRecent();
    if (turns.length === 0) {
      return "";
    }
    const lines = turns.map((t) => `${t.role === "user" ? "User" : "Wednesday"}: ${t.text}`);
    return `Recent conversation (for follow-up context):\n${lines.join("\n")}`;
  }
}
