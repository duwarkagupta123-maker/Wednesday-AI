/**
 * Google Gemini REST API BrainProvider (Step 2).
 * Reads GEMINI_API_KEY from environment variables (never hardcoded).
 * @module brain/gemini-brain
 */
import { buildSystemPrompt, parseBrainJsonResponse } from "./prompt-builder.mjs";

const DEFAULT_MODEL = "gemini-2.0-flash";
const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * BrainProvider backed by Google Gemini generateContent API.
 */
export class GeminiBrain {
  name = "gemini";
  /** @type {string} */
  #apiKey;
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
   *   apiKey?: string,
   *   model?: string,
   *   fetchFn?: typeof fetch,
   *   actions?: readonly { name: string, description: string }[],
   *   getMemoryContext?: () => string
   * }} [options]
   */
  constructor(options = {}) {
    const key = (options.apiKey ?? process.env["GEMINI_API_KEY"] ?? "").trim();
    if (!key) {
      throw new Error("GEMINI_API_KEY environment variable is required for GeminiBrain.");
    }
    this.#apiKey = key;
    this.#model = (options.model ?? process.env["WEDNESDAY_GEMINI_MODEL"] ?? DEFAULT_MODEL).trim();
    this.#fetchFn = options.fetchFn ?? fetch;
    this.#actions = options.actions ?? [];
    this.#getMemoryContext = options.getMemoryContext ?? (() => "");
  }

  /**
   * Parse user input using Gemini.
   * @param {string} input
   * @returns {Promise<readonly import("../core/types.mjs").ActionIntent[]>}
   */
  async parse(input) {
    const clean = input.trim();
    if (!clean) {
      return [];
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.#model)}:generateContent`;
    const response = await this.#fetchFn(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": this.#apiKey
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: buildSystemPrompt(this.#actions, this.#getMemoryContext()) }]
        },
        contents: [{ role: "user", parts: [{ text: clean }] }],
        generationConfig: {
          temperature: 0.45,
          responseMimeType: "application/json"
        }
      }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    });

    if (!response.ok) {
      throw new Error(`Gemini API request failed with status ${response.status}.`);
    }

    /** @type {{ candidates?: { content?: { parts?: { text?: string }[] } }[] }} */
    const payload = await response.json();
    const text = payload.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
    return parseBrainJsonResponse(text, clean);
  }
}
