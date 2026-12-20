/**
 * Local Ollama BrainProvider (Step 2).
 * Connects to local Ollama /api/chat for 100% offline LLM intent parsing.
 * @module brain/ollama-brain
 */
import { buildSystemPrompt, parseBrainJsonResponse } from "./prompt-builder.mjs";
import { ModelConfiguration } from "./model-config.mjs";
import { ModelFallbackManager, OllamaModelManager } from "./ollama-model-manager.mjs";

const DEFAULT_MODEL = "llama3.2";

/**
 * BrainProvider backed by a local Ollama server with optional multi-model routing.
 */
export class OllamaBrain {
  name = "ollama";
  /** @type {OllamaModelManager} */
  manager;
  /** @type {ModelFallbackManager} */
  #fallbackManager;
  /** @type {string | undefined} */
  #explicitModel;
  /** @type {boolean} */
  #useRouter;
  /** @type {readonly { name: string, description: string }[]} */
  #actions;
  /** @type {() => string} */
  #getMemoryContext;

  /**
   * @param {{
   *   baseUrl?: string,
   *   model?: string,
   *   useRouter?: boolean,
   *   fetchFn?: typeof fetch,
   *   actions?: readonly { name: string, description: string }[],
   *   getMemoryContext?: () => string,
   *   modelConfig?: ModelConfiguration
   * }} [options]
   */
  constructor(options = {}) {
    const config = options.modelConfig ?? new ModelConfiguration({ baseUrl: options.baseUrl });
    this.manager = new OllamaModelManager({ config, fetchFn: options.fetchFn });
    this.#fallbackManager = new ModelFallbackManager(this.manager);
    this.#explicitModel = (options.model ?? process.env["WEDNESDAY_OLLAMA_MODEL"])?.trim() || undefined;
    this.#useRouter = options.useRouter ?? false;
    this.#actions = options.actions ?? [];
    this.#getMemoryContext = options.getMemoryContext ?? (() => "");
  }

  /**
   * Parse user input using local Ollama (with multi-model routing when enabled).
   * @param {string} input
   * @param {import("../core/types.mjs").BrainRuntimeContext & { onToken?: (chunk: string) => void }} [callOptions]
   * @returns {Promise<readonly import("../core/types.mjs").ActionIntent[]>}
   */
  async parse(input, callOptions = {}) {
    const clean = input.trim();
    if (!clean) {
      return [];
    }

    const memoryContext = callOptions.memoryContext ?? this.#getMemoryContext();
    const messages = [
      { role: "system", content: buildSystemPrompt(this.#actions, memoryContext, callOptions) },
      { role: "user", content: clean }
    ];

    if (this.#useRouter) {
      const result = await this.#fallbackManager.executeWithFallback({
        input: clean,
        messages,
        explicitModel: this.#explicitModel,
        onToken: callOptions.onToken
      });
      return parseBrainJsonResponse(result.text, clean);
    }

    const spec = this.manager.config.roles.fast;
    const text = await this.manager.chat({
      model: this.#explicitModel ?? DEFAULT_MODEL,
      messages,
      spec,
      onToken: callOptions.onToken
    });
    return parseBrainJsonResponse(text, clean);
  }
}
