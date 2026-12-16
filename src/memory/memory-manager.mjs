/**
 * Unified MemoryManager coordinating MemoryStore (legacy JSON), VectorMemoryStore,
 * EmbeddingService, and user privacy controls.
 * @module memory/memory-manager
 */
import { MemoryStore } from "./memory-store.mjs";
import { VectorMemoryStore } from "./vector-memory-store.mjs";
import { EmbeddingService } from "./embedding-service.mjs";
import { MemoryRetriever } from "./memory-retriever.mjs";

/**
 * High-level facade for personal memory CRUD, semantic recall, and migration.
 */
export class MemoryManager {
  /** @type {MemoryStore} */
  legacyStore;
  /** @type {VectorMemoryStore} */
  vectorStore;
  /** @type {EmbeddingService} */
  embedder;
  /** @type {MemoryRetriever} */
  retriever;
  /** @type {boolean} */
  #enabled;

  /**
   * @param {{
   *   legacyStore?: MemoryStore,
   *   vectorStore?: VectorMemoryStore,
   *   embedder?: EmbeddingService,
   *   enabled?: boolean
   * }} [options]
   */
  constructor(options = {}) {
    this.legacyStore = options.legacyStore ?? new MemoryStore();
    this.vectorStore = options.vectorStore ?? new VectorMemoryStore();
    this.embedder = options.embedder ?? new EmbeddingService();
    this.retriever = new MemoryRetriever({ vectorStore: this.vectorStore, embedder: this.embedder });
    this.#enabled = options.enabled ?? process.env["WEDNESDAY_MEMORY_ENABLED"] !== "false";
  }

  /**
   * Enable or disable persistent memory storage at runtime.
   * @param {boolean} enabled
   */
  setEnabled(enabled) {
    this.#enabled = Boolean(enabled);
  }

  /**
   * @returns {boolean}
   */
  isEnabled() {
    return this.#enabled;
  }

  /**
   * Save a categorized personal memory with optional semantic embedding.
   * @param {{
   *   userId?: string,
   *   text: string,
   *   category?: import("./vector-memory-store.mjs").MemoryCategory,
   *   importance?: number,
   *   expiresAt?: string | null,
   *   metadata?: Record<string, unknown>
   * }} input
   * @returns {Promise<import("./vector-memory-store.mjs").VectorMemoryRecord>}
   */
  async remember(input) {
    if (!this.#enabled) {
      throw new Error("Personal memory is currently disabled by user settings.");
    }
    const embedding = await this.embedder.embed(input.text);
    return this.vectorStore.upsert({ ...input, embedding });
  }

  /**
   * Recall memories semantically (with keyword fallback when offline).
   * @param {{ userId?: string, query: string, category?: import("./vector-memory-store.mjs").MemoryCategory, limit?: number }} params
   */
  async recall(params) {
    if (!this.#enabled) {
      return [];
    }
    return this.retriever.retrieve(params);
  }

  /**
   * Migrate all notes from legacy MemoryStore into VectorMemoryStore for a userId.
   * @param {string} [userId]
   * @returns {Promise<{ migrated: number }>}
   */
  async migrateFromLegacy(userId = "default") {
    const notes = this.legacyStore.recall("");
    let migrated = 0;
    for (const note of notes) {
      const embedding = await this.embedder.embed(note.text);
      this.vectorStore.upsert({
        userId,
        text: note.text,
        category: "note",
        importance: 0.6,
        embedding,
        metadata: { legacyId: note.id, migratedFrom: "memory.json" }
      });
      migrated += 1;
    }
    return { migrated };
  }
}
