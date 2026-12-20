/**
 * Google Gemini REST API BrainProvider (Step 2).
 * Reads GEMINI_API_KEY from environment variables (never hardcoded).
 * @module brain/gemini-brain
 */
import { buildSystemPrompt, extractGeminiToolIntents } from "./prompt-builder.mjs";
import { toGeminiFunctionDeclarations } from "../core/action-schemas.mjs";

const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 2048;

/**
 * BrainProvider backed by Google Gemini generateContent API with optional native tool calling.
 */
export class GeminiBrain {
  name = "gemini";
  /** @type {string} */
  #apiKey;
  /** @type {string} */
  #model;
  /** @type {typeof fetch} */
  #fetchFn;
  /** @type {readonly { name: string, description: string, parameters?: Record<string, unknown> }[]} */
  #actions;
  /** @type {() => string} */
  #getMemoryContext;
  /** @type {boolean} */
  #useToolCalling;

  /**
   * @param {{
   *   apiKey?: string,
   *   model?: string,
   *   fetchFn?: typeof fetch,
   *   actions?: readonly { name: string, description: string, parameters?: Record<string, unknown> }[],
   *   getMemoryContext?: () => string,
   *   useToolCalling?: boolean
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
    this.#useToolCalling = options.useToolCalling ?? this.#actions.length > 0;
  }

  /**
   * Parse user input using Gemini.
   * @param {string} input
   * @param {import("../core/types.mjs").BrainRuntimeContext} [runtimeContext]
   * @returns {Promise<readonly import("../core/types.mjs").ActionIntent[]>}
   */
  async parse(input, runtimeContext = {}) {
    const clean = input.trim();
    if (!clean) {
      return [];
    }

    const memoryContext = runtimeContext.memoryContext ?? this.#getMemoryContext();
    const useTools = this.#useToolCalling && this.#actions.length > 0;

    /** @type {Record<string, unknown>} */
    const body = {
      systemInstruction: {
        parts: [{ text: buildSystemPrompt(this.#actions, memoryContext, runtimeContext) }]
      },
      contents: [{ role: "user", parts: [{ text: clean }] }],
      generationConfig: useTools
        ? { temperature: 0.35, maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS }
        : { temperature: 0.45, maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS, responseMimeType: "application/json" }
    };

    if (useTools) {
      body["tools"] = [{ functionDeclarations: toGeminiFunctionDeclarations(this.#actions) }];
      body["toolConfig"] = { functionCallingConfig: { mode: "AUTO" } };
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.#model)}:generateContent`;
    const response = await this.#fetchFn(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": this.#apiKey
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    });

    if (!response.ok) {
      throw new Error(`Gemini API request failed with status ${response.status}.`);
    }

    /** @type {{ candidates?: { content?: { parts?: { text?: string, functionCall?: { name?: string, args?: Record<string, unknown> } }[] } }[] }} */
    const payload = await response.json();
    return extractGeminiToolIntents(payload, clean);
  }
}
