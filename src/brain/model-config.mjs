/**
 * ModelConfiguration for Wednesday's 16 GB Apple Silicon multi-model Ollama system.
 * Defines task roles, preferred models, installed fallback aliases, and memory budgets.
 * @module brain/model-config
 */

/**
 * @typedef {"fast" | "reasoning" | "coding" | "embedding" | "vision"} ModelRole
 */

/**
 * @typedef {Object} RoleModelSpec
 * @property {ModelRole} role
 * @property {readonly string[]} candidates Ordered preference list of Ollama model tags
 * @property {number} temperature
 * @property {number} numPredict
 * @property {string} keepAlive
 * @property {number} timeoutMs
 * @property {number} approxRamGb
 */

/** @type {Readonly<Record<ModelRole, RoleModelSpec>>} */
export const DEFAULT_ROLE_SPECS = Object.freeze({
  fast: Object.freeze({
    role: "fast",
    candidates: Object.freeze(["qwen3.5:4b", "llama3.2:latest", "llama3.2", "qwen2.5-coder:1.5b-base"]),
    temperature: 0.25,
    numPredict: 768,
    keepAlive: "10m",
    timeoutMs: 25_000,
    approxRamGb: 3.0
  }),
  reasoning: Object.freeze({
    role: "reasoning",
    candidates: Object.freeze(["qwen3.5:9b", "llama3.1:8b", "qwen3.5:4b", "llama3.2:latest"]),
    temperature: 0.35,
    numPredict: 1536,
    keepAlive: "5m",
    timeoutMs: 30_000,
    approxRamGb: 6.0
  }),
  coding: Object.freeze({
    role: "coding",
    candidates: Object.freeze(["qwen2.5-coder:7b", "qwen2.5-coder:1.5b-base", "qwen3.5:9b", "llama3.1:8b"]),
    temperature: 0.2,
    numPredict: 1536,
    keepAlive: "5m",
    timeoutMs: 25_000,
    approxRamGb: 5.0
  }),
  embedding: Object.freeze({
    role: "embedding",
    candidates: Object.freeze(["qwen3-embedding:0.6b", "nomic-embed-text"]),
    temperature: 0,
    numPredict: 0,
    keepAlive: "15m",
    timeoutMs: 10_000,
    approxRamGb: 0.8
  }),
  vision: Object.freeze({
    role: "vision",
    candidates: Object.freeze(["qwen3.5:4b", "qwen2.5vl:7b", "llava:7b"]),
    temperature: 0.15,
    numPredict: 384,
    keepAlive: "3m",
    timeoutMs: 30_000,
    approxRamGb: 4.5
  })
});

/**
 * Configuration container for Ollama URL, RAM budget, and per-role model overrides.
 */
export class ModelConfiguration {
  /** @type {string} */
  baseUrl;
  /** @type {number} */
  maxRamGb;
  /** @type {Readonly<Record<ModelRole, RoleModelSpec>>} */
  roles;

  /**
   * @param {{
   *   baseUrl?: string,
   *   maxRamGb?: number,
   *   overrides?: Partial<Record<ModelRole, string>>
   * }} [options]
   */
  constructor(options = {}) {
    const rawUrl = (options.baseUrl ?? process.env["WEDNESDAY_OLLAMA_URL"] ?? "http://localhost:11434").trim();
    this.baseUrl = rawUrl.replace(/\/+$/, "");
    this.maxRamGb = options.maxRamGb ?? 10;

    const overrides = {
      fast: options.overrides?.fast ?? process.env["WEDNESDAY_OLLAMA_FAST_MODEL"] ?? process.env["WEDNESDAY_OLLAMA_MODEL"],
      reasoning: options.overrides?.reasoning ?? process.env["WEDNESDAY_OLLAMA_REASONING_MODEL"],
      coding: options.overrides?.coding ?? process.env["WEDNESDAY_OLLAMA_CODING_MODEL"],
      embedding: options.overrides?.embedding ?? process.env["WEDNESDAY_OLLAMA_EMBED_MODEL"],
      vision: options.overrides?.vision ?? process.env["WEDNESDAY_OLLAMA_VISION_MODEL"]
    };

    /** @type {Record<string, RoleModelSpec>} */
    const built = {};
    for (const [role, spec] of Object.entries(DEFAULT_ROLE_SPECS)) {
      const override = overrides[/** @type {ModelRole} */ (role)]?.trim();
      const candidates = override
        ? Object.freeze([override, ...spec.candidates.filter((c) => c !== override)])
        : spec.candidates;
      built[role] = Object.freeze({ ...spec, candidates });
    }
    this.roles = Object.freeze(/** @type {Record<ModelRole, RoleModelSpec>} */ (built));
  }
}
