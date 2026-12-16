/**
 * Local Ollama BrainProvider (Step 2).
 * Connects to local Ollama /api/chat for 100% offline LLM intent parsing.
 * @module brain/ollama-brain
 */
import { buildSystemPrompt, parseBrainJsonResponse } from "./prompt-builder.mjs";

const DEFAULT_BASE_URL = "http://localhost:11434";
const DEFAULT_MODEL = "llama3.2";
const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * BrainProvider backed by a local Ollama server.
 */
export class OllamaBrain {
  name = "ollama";
  /** @type {string} */
  #baseUrl;
  /** @type {string} */
  #model;
  /** @type {typeof fetch} */
  #fetchFn;
  /** @type {readonly { name: string, description: string }[]} */
  #actions;
  /** @type {() => string} */
  #getMemoryContext;

  /**
   * @param {{
   *   baseUrl?: string,
   *   model?: string,
   *   fetchFn?: typeof fetch,
   *   actions?: readonly { name: string, description: string }[],
   *   getMemoryContext?: () => string
   * }} [options]
   */
  constructor(options = {}) {
    const rawUrl = (options.baseUrl ?? process.env["WEDNESDAY_OLLAMA_URL"] ?? DEFAULT_BASE_URL).trim();
    this.#baseUrl = rawUrl.replace(/\/+$/, "");
    this.#model = (options.model ?? process.env["WEDNESDAY_OLLAMA_MODEL"] ?? DEFAULT_MODEL).trim();
    this.#fetchFn = options.fetchFn ?? fetch;
    this.#actions = options.actions ?? [];
    this.#getMemoryContext = options.getMemoryContext ?? (() => "");
  }

  /**
   * Parse user input using local Ollama.
   * @param {string} input
   * @returns {Promise<readonly import("../core/types.mjs").ActionIntent[]>}
   */
  async parse(input) {
    const clean = input.trim();
    if (!clean) {
      return [];
    }

    const response = await this.#fetchFn(`${this.#baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.#model,
        stream: false,
        format: "json",
        keep_alive: "10m",
        options: { temperature: 0.2, num_predict: 120 },
        messages: [
          { role: "system", content: buildSystemPrompt(this.#actions, this.#getMemoryContext()) },
          { role: "user", content: clean }
        ]
      }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    });

    if (!response.ok) {
      throw new Error(`Ollama request failed with status ${response.status}.`);
    }

    /** @type {{ message?: { content?: string } }} */
    const payload = await response.json();
    const text = payload.message?.content ?? "";
    return parseBrainJsonResponse(text, clean);
  }
}
