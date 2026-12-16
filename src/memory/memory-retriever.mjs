/**
 * Hybrid semantic + keyword memory retrieval across VectorMemoryStore and MemoryStore.
 * @module memory/memory-retriever
 */

/**
 * Retrieves relevant personal memories using Ollama embeddings when available,
 * falling back to keyword/token overlap when offline.
 */
export class MemoryRetriever {
  /** @type {import("./vector-memory-store.mjs").VectorMemoryStore} */
  #vectorStore;
  /** @type {import("./embedding-service.mjs").EmbeddingService} */
  #embedder;

  /**
   * @param {{
   *   vectorStore: import("./vector-memory-store.mjs").VectorMemoryStore,
   *   embedder: import("./embedding-service.mjs").EmbeddingService
   * }} deps
   */
  constructor({ vectorStore, embedder }) {
    this.#vectorStore = vectorStore;
    this.#embedder = embedder;
  }

  /**
   * Retrieve ranked memories for a user query.
   * @param {{
   *   userId?: string,
   *   query: string,
   *   category?: import("./vector-memory-store.mjs").MemoryCategory,
   *   limit?: number
   * }} params
   * @returns {Promise<readonly { record: import("./vector-memory-store.mjs").VectorMemoryRecord, score: number }[]>}
   */
  async retrieve({ userId, query, category, limit = 5 }) {
    const queryEmbedding = query.trim() ? await this.#embedder.embed(query) : null;
    return this.#vectorStore.search({
      userId,
      query,
      queryEmbedding,
      category,
      limit
    });
  }
}
