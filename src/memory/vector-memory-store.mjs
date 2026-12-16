/**
 * Local vector-capable personal memory store with strict userId isolation,
 * 0600 permissions, deduplication, expiration, and metadata filtering.
 * @module memory/vector-memory-store
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cosineSimilarity } from "./embedding-service.mjs";
import {
  enforceOwnerOnlyFileMode,
  ensureSecureDirectory,
  normalizeUserId,
  validateMemoryText
} from "./memory-security.mjs";

export const DEFAULT_VECTOR_MEMORY_PATH = join(homedir(), ".wednesday", "memory-vectors.json");

/**
 * @typedef {"personal" | "preference" | "project" | "learning" | "app" | "note" | "task" | "summary" | "instruction"} MemoryCategory
 */

/**
 * @typedef {Object} VectorMemoryRecord
 * @property {string} id
 * @property {string} userId
 * @property {string} text
 * @property {MemoryCategory} category
 * @property {number} importance
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {readonly number[] | null} embedding
 * @property {string | null} [expiresAt]
 * @property {Record<string, unknown>} [metadata]
 */

/**
 * Local vector memory store (zero native-addon dependency, Node 25 compatible).
 */
export class VectorMemoryStore {
  /** @type {string} */
  #filePath;
  /** @type {() => Date} */
  #now;
  /** @type {VectorMemoryRecord[]} */
  #records = [];

  /**
   * @param {{ filePath?: string, now?: () => Date }} [options]
   */
  constructor(options = {}) {
    this.#filePath = options.filePath ?? DEFAULT_VECTOR_MEMORY_PATH;
    this.#now = options.now ?? (() => new Date());
    this.#load();
  }

  /**
   * Insert or update a memory record for a specific userId.
   * @param {{
   *   userId?: string,
   *   text: string,
   *   category?: MemoryCategory,
   *   importance?: number,
   *   embedding?: readonly number[] | null,
   *   expiresAt?: string | null,
   *   metadata?: Record<string, unknown>
   * }} input
   * @returns {VectorMemoryRecord}
   */
  upsert(input) {
    const userId = normalizeUserId(input.userId);
    const text = validateMemoryText(input.text);
    const nowIso = this.#now().toISOString();
    const importance = Math.max(0, Math.min(1, input.importance ?? 0.6));
    const category = input.category ?? "note";

    const existingIdx = this.#records.findIndex(
      (r) => r.userId === userId && r.text.toLowerCase() === text.toLowerCase()
    );
    if (existingIdx !== -1) {
      const prev = this.#records[existingIdx];
      const updated = Object.freeze({
        ...prev,
        category,
        importance,
        updatedAt: nowIso,
        embedding: input.embedding ?? prev.embedding,
        expiresAt: input.expiresAt !== undefined ? input.expiresAt : prev.expiresAt,
        metadata: input.metadata ?? prev.metadata
      });
      this.#records[existingIdx] = updated;
      this.#save();
      return updated;
    }

    /** @type {VectorMemoryRecord} */
    const record = Object.freeze({
      id: `vmem-${Date.now()}-${this.#records.length + 1}`,
      userId,
      text,
      category,
      importance,
      createdAt: nowIso,
      updatedAt: nowIso,
      embedding: input.embedding ?? null,
      expiresAt: input.expiresAt ?? null,
      metadata: input.metadata ?? {}
    });
    this.#records.push(record);
    this.#save();
    return record;
  }

  /**
   * Update a memory record by id (scoped strictly to userId).
   * @param {{ userId?: string, id: string, text?: string, importance?: number, category?: MemoryCategory }} params
   * @returns {VectorMemoryRecord | null}
   */
  update({ userId: rawUserId, id, text, importance, category }) {
    const userId = normalizeUserId(rawUserId);
    const idx = this.#records.findIndex((r) => r.id === id && r.userId === userId);
    if (idx === -1) {
      return null;
    }
    const prev = this.#records[idx];
    const updated = Object.freeze({
      ...prev,
      text: text !== undefined ? validateMemoryText(text) : prev.text,
      importance: importance !== undefined ? Math.max(0, Math.min(1, importance)) : prev.importance,
      category: category ?? prev.category,
      updatedAt: this.#now().toISOString()
    });
    this.#records[idx] = updated;
    this.#save();
    return updated;
  }

  /**
   * Delete records by id or substring query, strictly isolated to userId.
   * @param {{ userId?: string, id?: string, query?: string }} params
   * @returns {number}
   */
  remove({ userId: rawUserId, id, query }) {
    const userId = normalizeUserId(rawUserId);
    const before = this.#records.length;
    const q = typeof query === "string" ? query.trim().toLowerCase() : "";
    this.#records = this.#records.filter((r) => {
      if (r.userId !== userId) {
        return true;
      }
      if (id && r.id === id) {
        return false;
      }
      if (q && r.text.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
    const removed = before - this.#records.length;
    if (removed > 0) {
      this.#save();
    }
    return removed;
  }

  /**
   * List non-expired records for a specific userId.
   * @param {{ userId?: string, category?: MemoryCategory }} [filter]
   * @returns {readonly VectorMemoryRecord[]}
   */
  list(filter = {}) {
    const userId = normalizeUserId(filter.userId);
    const nowIso = this.#now().toISOString();
    return Object.freeze(
      this.#records.filter((r) => {
        if (r.userId !== userId) {
          return false;
        }
        if (r.expiresAt && r.expiresAt <= nowIso) {
          return false;
        }
        if (filter.category && r.category !== filter.category) {
          return false;
        }
        return true;
      })
    );
  }

  /**
   * Semantic + keyword search strictly isolated to userId.
   * @param {{
   *   userId?: string,
   *   query?: string,
   *   queryEmbedding?: readonly number[] | null,
   *   category?: MemoryCategory,
   *   limit?: number
   * }} params
   * @returns {readonly { record: VectorMemoryRecord, score: number }[]}
   */
  search({ userId, query = "", queryEmbedding = null, category, limit = 5 }) {
    const records = this.list({ userId, category });
    const q = query.trim().toLowerCase();
    const tokens = q.split(/\s+/).filter((t) => t.length > 1);

    const scored = records.map((record) => {
      let semantic = 0;
      if (queryEmbedding && record.embedding) {
        semantic = Math.max(0, cosineSimilarity(queryEmbedding, record.embedding));
      }
      let keyword = 0;
      if (q) {
        const lower = record.text.toLowerCase();
        if (lower.includes(q)) {
          keyword = 1;
        } else if (tokens.length > 0) {
          const hits = tokens.filter((t) => lower.includes(t)).length;
          keyword = hits / tokens.length;
        }
      }
      const score = queryEmbedding && record.embedding ? semantic * 0.75 + keyword * 0.25 : keyword;
      return { record, score: score + record.importance * 0.05 };
    });

    const filtered = q
      ? scored.filter((item) => item.score > 0.1)
      : scored;

    filtered.sort((a, b) => b.score - a.score);
    return Object.freeze(filtered.slice(0, limit));
  }

  #load() {
    if (!existsSync(this.#filePath)) {
      this.#records = [];
      return;
    }
    try {
      const raw = readFileSync(this.#filePath, "utf8");
      const parsed = JSON.parse(raw);
      this.#records = Array.isArray(parsed) ? parsed.filter((r) => r && typeof r.text === "string") : [];
    } catch {
      this.#records = [];
    }
  }

  #save() {
    ensureSecureDirectory(this.#filePath);
    writeFileSync(this.#filePath, JSON.stringify(this.#records, null, 2), { encoding: "utf8", mode: 0o600 });
    enforceOwnerOnlyFileMode(this.#filePath);
  }
}
