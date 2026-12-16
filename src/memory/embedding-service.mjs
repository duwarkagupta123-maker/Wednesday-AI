/**
 * Local embedding generation via Ollama (qwen3-embedding:0.6b) with graceful offline fallback.
 * @module memory/embedding-service
 */
import { ModelConfiguration } from "../brain/model-config.mjs";

/**
 * Generates dense vector embeddings using local Ollama.
 */
export class EmbeddingService {
  /** @type {ModelConfiguration} */
  #config;
  /** @type {typeof fetch} */
  #fetchFn;
  /** @type {string} */
  #model;

  /**
   * @param {{ config?: ModelConfiguration, model?: string, fetchFn?: typeof fetch }} [options]
   */
  constructor(options = {}) {
    this.#config = options.config ?? new ModelConfiguration();
    this.#fetchFn = options.fetchFn ?? fetch;
    this.#model = (options.model ?? this.#config.roles.embedding.candidates[0]).trim();
  }

  /**
   * Generate an embedding vector for text. Returns null when Ollama or model is unavailable.
   * @param {string} text
   * @returns {Promise<readonly number[] | null>}
   */
  async embed(text) {
    const clean = text.trim();
    if (!clean) {
      return null;
    }

    try {
      const res = await this.#fetchFn(`${this.#config.baseUrl}/api/embed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.#model,
          input: clean,
          keep_alive: this.#config.roles.embedding.keepAlive
        }),
        signal: AbortSignal.timeout(this.#config.roles.embedding.timeoutMs)
      });
      if (!res.ok) {
        return null;
      }
      /** @type {{ embeddings?: number[][], embedding?: number[] }} */
      const payload = await res.json();
      const vec = payload.embeddings?.[0] ?? payload.embedding;
      return Array.isArray(vec) && vec.length > 0 ? Object.freeze(vec) : null;
    } catch {
      return null;
    }
  }
}

/**
 * Compute cosine similarity between two equal-length vectors.
 * @param {readonly number[]} a
 * @param {readonly number[]} b
 * @returns {number}
 */
export function cosineSimilarity(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}
