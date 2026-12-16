/**
 * Ollama Model Management, Health Checking, Task Routing, and Fallback for 16 GB Apple Silicon.
 * @module brain/ollama-model-manager
 */
import { ModelConfiguration } from "./model-config.mjs";

const HEALTH_CACHE_TTL_MS = 10_000;

/**
 * Checks whether Ollama is running, which models are installed, and which are loaded in RAM.
 */
export class ModelHealthChecker {
  /** @type {ModelConfiguration} */
  #config;
  /** @type {typeof fetch} */
  #fetchFn;
  /** @type {{ checkedAt: number, running: boolean, installed: readonly string[], loaded: readonly string[] } | null} */
  #cache = null;

  /**
   * @param {{ config?: ModelConfiguration, fetchFn?: typeof fetch }} [options]
   */
  constructor(options = {}) {
    this.#config = options.config ?? new ModelConfiguration();
    this.#fetchFn = options.fetchFn ?? fetch;
  }

  /**
   * Clear cached health snapshot (useful after pulling/unloading models or in tests).
   */
  invalidate() {
    this.#cache = null;
  }

  /**
   * Probe Ollama /api/tags and /api/ps.
   * @param {boolean} [forceRefresh]
   * @returns {Promise<{ running: boolean, installed: readonly string[], loaded: readonly string[], setupHint?: string }>}
   */
  async check(forceRefresh = false) {
    if (!forceRefresh && this.#cache && Date.now() - this.#cache.checkedAt < HEALTH_CACHE_TTL_MS) {
      return {
        running: this.#cache.running,
        installed: this.#cache.installed,
        loaded: this.#cache.loaded
      };
    }

    try {
      const tagsRes = await this.#fetchFn(`${this.#config.baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(2500)
      });
      if (!tagsRes.ok) {
        return {
          running: false,
          installed: [],
          loaded: [],
          setupHint: "Ollama server returned an error. Start it with 'ollama serve'."
        };
      }
      /** @type {{ models?: { name?: string }[] }} */
      const tagsData = await tagsRes.json();
      const installed = (tagsData.models ?? [])
        .map((m) => (typeof m.name === "string" ? m.name.trim() : ""))
        .filter(Boolean);

      let loaded = [];
      try {
        const psRes = await this.#fetchFn(`${this.#config.baseUrl}/api/ps`, {
          signal: AbortSignal.timeout(2000)
        });
        if (psRes.ok) {
          /** @type {{ models?: { name?: string }[] }} */
          const psData = await psRes.json();
          loaded = (psData.models ?? [])
            .map((m) => (typeof m.name === "string" ? m.name.trim() : ""))
            .filter(Boolean);
        }
      } catch {
        // /api/ps is optional on older Ollama builds.
      }

      this.#cache = {
        checkedAt: Date.now(),
        running: true,
        installed: Object.freeze(installed),
        loaded: Object.freeze(loaded)
      };
      return { running: true, installed: this.#cache.installed, loaded: this.#cache.loaded };
    } catch {
      this.#cache = { checkedAt: Date.now(), running: false, installed: [], loaded: [] };
      return {
        running: false,
        installed: [],
        loaded: [],
        setupHint: "Ollama is not running. Start it with 'ollama serve' or open the Ollama app."
      };
    }
  }
}

/**
 * Classifies user prompts into model roles and resolves the best installed model.
 */
export class ModelRouter {
  /** @type {ModelConfiguration} */
  #config;

  /**
   * @param {ModelConfiguration} [config]
   */
  constructor(config = new ModelConfiguration()) {
    this.#config = config;
  }

  /**
   * Determine the appropriate ModelRole for a user request.
   * @param {string} input
   * @param {{ hasImage?: boolean }} [context]
   * @returns {import("./model-config.mjs").ModelRole}
   */
  classifyRole(input, context = {}) {
    if (context.hasImage) {
      return "vision";
    }
    const lower = input.toLowerCase();

    if (
      /\b(?:screen|screenshot|button|submit|click|window|what is on my screen|screen par|dikha)\b/i.test(lower) &&
      /\b(?:find|click|see|look|read|locate|submit|button|tab)\b/i.test(lower)
    ) {
      return "vision";
    }

    if (
      /\b(?:code|java|python|javascript|typescript|swift|rust|bug|debug|function|class|algorithm|sql|regex|refactor|error|stack\s*trace|compile|html|css)\b/i.test(
        lower
      )
    ) {
      return "coding";
    }

    if (
      input.length > 110 ||
      /\b(?:organize|plan|schedule|workflow|compare|analyze|summarize|strategy|architecture|step by step|workday|entire|detailed|explain why)\b/i.test(
        lower
      )
    ) {
      return "reasoning";
    }

    return "fast";
  }

  /**
   * Pick the highest-priority installed candidate for a role.
   * @param {import("./model-config.mjs").ModelRole} role
   * @param {readonly string[]} installed
   * @returns {{ spec: import("./model-config.mjs").RoleModelSpec, model: string | null, missingRecommended: string }}
   */
  selectModel(role, installed) {
    const spec = this.#config.roles[role];
    const normalizedInstalled = new Map(installed.map((m) => [m.toLowerCase(), m]));

    for (const candidate of spec.candidates) {
      const exact = normalizedInstalled.get(candidate.toLowerCase());
      if (exact) {
        return { spec, model: exact, missingRecommended: spec.candidates[0] };
      }
      if (!candidate.includes(":")) {
        const latest = normalizedInstalled.get(`${candidate.toLowerCase()}:latest`);
        if (latest) {
          return { spec, model: latest, missingRecommended: spec.candidates[0] };
        }
      }
    }

    // Any installed chat model is better than failing if user pulled a custom tag.
    if (role !== "embedding" && installed.length > 0) {
      const nonEmbed = installed.find((m) => !m.toLowerCase().includes("embed"));
      if (nonEmbed) {
        return { spec, model: nonEmbed, missingRecommended: spec.candidates[0] };
      }
    }

    return { spec, model: null, missingRecommended: spec.candidates[0] };
  }
}

/**
 * Coordinates 16 GB RAM-safe Ollama model loading, unloading, chat, and streaming.
 */
export class OllamaModelManager {
  /** @type {ModelConfiguration} */
  config;
  /** @type {ModelHealthChecker} */
  health;
  /** @type {ModelRouter} */
  router;
  /** @type {typeof fetch} */
  #fetchFn;

  /**
   * @param {{
   *   config?: ModelConfiguration,
   *   health?: ModelHealthChecker,
   *   router?: ModelRouter,
   *   fetchFn?: typeof fetch
   * }} [options]
   */
  constructor(options = {}) {
    this.config = options.config ?? new ModelConfiguration();
    this.#fetchFn = options.fetchFn ?? fetch;
    this.health = options.health ?? new ModelHealthChecker({ config: this.config, fetchFn: this.#fetchFn });
    this.router = options.router ?? new ModelRouter(this.config);
  }

  /**
   * Unload loaded models that differ from the target model to stay within 16 GB unified memory.
   * @param {string} targetModel
   * @param {readonly string[]} loadedModels
   */
  async evictConflictingModels(targetModel, loadedModels) {
    const targetLower = targetModel.toLowerCase();
    const toUnload = loadedModels.filter(
      (m) => m.toLowerCase() !== targetLower && !m.toLowerCase().includes("embed")
    );
    if (toUnload.length === 0) {
      return;
    }

    for (const model of toUnload) {
      try {
        await this.#fetchFn(`${this.config.baseUrl}/api/generate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, keep_alive: 0 }),
          signal: AbortSignal.timeout(2500)
        });
      } catch {
        // Best-effort memory eviction.
      }
    }
    this.health.invalidate();
  }

  /**
   * Execute an Ollama /api/chat call (with optional token streaming callback).
   * @param {{
   *   model: string,
   *   messages: readonly { role: string, content: string, images?: readonly string[] }[],
   *   spec: import("./model-config.mjs").RoleModelSpec,
   *   format?: "json" | undefined,
   *   onToken?: (chunk: string) => void
   * }} params
   * @returns {Promise<string>}
   */
  async chat({ model, messages, spec, format = "json", onToken }) {
    const stream = typeof onToken === "function";
    const response = await this.#fetchFn(`${this.config.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        stream,
        ...(format ? { format } : {}),
        keep_alive: spec.keepAlive,
        options: {
          temperature: spec.temperature,
          num_predict: spec.numPredict
        },
        messages
      }),
      signal: AbortSignal.timeout(spec.timeoutMs)
    });

    if (!response.ok) {
      throw new Error(`Ollama request failed with status ${response.status} for model '${model}'.`);
    }

    if (!stream || !response.body) {
      /** @type {{ message?: { content?: string } }} */
      const payload = await response.json();
      return payload.message?.content ?? "";
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let fullText = "";
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const clean = line.trim();
        if (!clean) {
          continue;
        }
        try {
          /** @type {{ message?: { content?: string } }} */
          const chunk = JSON.parse(clean);
          const token = chunk.message?.content ?? "";
          if (token) {
            fullText += token;
            onToken(token);
          }
        } catch {
          // Ignore partial NDJSON fragments.
        }
      }
    }
    return fullText;
  }
}

/**
 * Executes routed Ollama chat requests with automatic fallback across installed models.
 */
export class ModelFallbackManager {
  /** @type {OllamaModelManager} */
  #manager;

  /**
   * @param {OllamaModelManager} manager
   */
  constructor(manager) {
    this.#manager = manager;
  }

  /**
   * Route input, check Ollama health, evict heavy conflicting models, and execute with fallback.
   * @param {{
   *   input: string,
   *   messages: readonly { role: string, content: string, images?: readonly string[] }[],
   *   explicitModel?: string,
   *   roleOverride?: import("./model-config.mjs").ModelRole,
   *   format?: "json" | undefined,
   *   onToken?: (chunk: string) => void
   * }} params
   * @returns {Promise<{ text: string, model: string, role: import("./model-config.mjs").ModelRole }>}
   */
  async executeWithFallback({ input, messages, explicitModel, roleOverride, format = "json", onToken }) {
    const status = await this.#manager.health.check();
    if (!status.running) {
      throw new Error(status.setupHint ?? "Ollama is not running.");
    }

    const role = roleOverride ?? this.#manager.router.classifyRole(input);
    const selection = this.#manager.router.selectModel(role, status.installed);
    /** @type {{ model: string, spec: import("./model-config.mjs").RoleModelSpec }[]} */
    const candidates = [];
    const seen = new Set();
    const addCandidate = (model, spec) => {
      if (model && !seen.has(model)) {
        seen.add(model);
        candidates.push({ model, spec });
      }
    };

    if (explicitModel) {
      addCandidate(explicitModel, selection.spec);
    }
    if (selection.model) {
      addCandidate(selection.model, selection.spec);
    }
    // Always allow falling back to fast model with fast role's spec if reasoning/coding model fails.
    if (role !== "fast") {
      const fastSel = this.#manager.router.selectModel("fast", status.installed);
      if (fastSel.model) {
        addCandidate(fastSel.model, fastSel.spec);
      }
    }

    if (candidates.length === 0) {
      throw new Error(
        `No compatible Ollama models installed for '${role}'. Run: ollama pull ${selection.missingRecommended}`
      );
    }

    let lastError = null;
    for (const candidate of candidates) {
      try {
        await this.#manager.evictConflictingModels(candidate.model, status.loaded);
        const text = await this.#manager.chat({
          model: candidate.model,
          messages,
          spec: candidate.spec,
          format,
          onToken
        });
        return { text, model: candidate.model, role };
      } catch (err) {
        lastError = err;
      }
    }

    throw lastError instanceof Error ? lastError : new Error("All Ollama model attempts failed.");
  }
}
