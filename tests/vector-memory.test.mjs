import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "../src/memory/memory-store.mjs";
import { VectorMemoryStore } from "../src/memory/vector-memory-store.mjs";
import { EmbeddingService } from "../src/memory/embedding-service.mjs";
import { MemoryManager } from "../src/memory/memory-manager.mjs";

describe("Phase 3 — Hybrid Vector Memory", () => {
  it("stores embeddings, retrieves semantically with different wording, and enforces userId isolation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wednesday-vmem-"));
    try {
      /** @type {typeof fetch} */
      const mockFetch = async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const text = String(body.input ?? "").toLowerCase();
        // Map Java/programming/college concepts to nearby unit vectors
        const vec = text.includes("java") || text.includes("programming") || text.includes("college")
          ? [0.95, 0.25, 0.1]
          : [0.1, 0.95, 0.1];
        return new Response(JSON.stringify({ embeddings: [vec] }), { status: 200 });
      };

      const manager = new MemoryManager({
        legacyStore: new MemoryStore(join(dir, "memory.json")),
        vectorStore: new VectorMemoryStore({ filePath: join(dir, "vectors.json") }),
        embedder: new EmbeddingService({ fetchFn: mockFetch })
      });

      const saved = await manager.remember({
        userId: "duwaraka",
        text: "I am studying Java in my third semester.",
        category: "learning",
        importance: 0.9
      });
      await manager.remember({
        userId: "other-user",
        text: "I am studying Python in my first semester.",
        category: "learning"
      });

      const hits = await manager.recall({
        userId: "duwaraka",
        query: "What programming language am I learning at college?"
      });
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.record.id, saved.id);
      assert.equal(hits[0]?.record.userId, "duwaraka");

      // User isolation: other-user cannot see duwaraka's memory
      const otherHits = await manager.recall({ userId: "other-user", query: "Java" });
      assert.equal(otherHits.every((h) => h.record.userId === "other-user"), true);

      // Update and delete
      const updated = manager.vectorStore.update({
        userId: "duwaraka",
        id: saved.id,
        text: "I am studying Java and Spring Boot in third semester."
      });
      assert.match(updated?.text ?? "", /Spring Boot/);

      const removed = manager.vectorStore.remove({ userId: "duwaraka", id: saved.id });
      assert.equal(removed, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects API keys/passwords, respects disabled toggle, and migrates legacy memory.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wednesday-vmem-sec-"));
    try {
      const legacy = new MemoryStore(join(dir, "memory.json"));
      legacy.remember("My favorite editor is VS Code.");

      /** @type {typeof fetch} */
      const offlineFetch = async () => {
        throw new Error("Offline");
      };

      const manager = new MemoryManager({
        legacyStore: legacy,
        vectorStore: new VectorMemoryStore({ filePath: join(dir, "vectors.json") }),
        embedder: new EmbeddingService({ fetchFn: offlineFetch })
      });

      await assert.rejects(
        () => manager.remember({ userId: "duwaraka", text: "my api_key is AIzaSyDummySecretValue1234567890" }),
        /Refusing to store sensitive credentials/
      );

      const { migrated } = await manager.migrateFromLegacy("duwaraka");
      assert.equal(migrated, 1);

      const offlineRecall = await manager.recall({ userId: "duwaraka", query: "VS Code" });
      assert.equal(offlineRecall.length, 1);

      manager.setEnabled(false);
      await assert.rejects(() => manager.remember({ userId: "duwaraka", text: "Hello" }), /disabled/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces category filtering and expires past-due records", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wednesday-vmem-exp-"));
    try {
      let current = 1_000_000;
      const store = new VectorMemoryStore({
        filePath: join(dir, "vectors.json"),
        now: () => new Date(current)
      });
      store.upsert({
        userId: "duwaraka",
        text: "Temporary meeting at 5pm",
        category: "task",
        expiresAt: new Date(current + 60_000).toISOString()
      });
      store.upsert({
        userId: "duwaraka",
        text: "Prefers dark mode",
        category: "preference"
      });

      assert.equal(store.list({ userId: "duwaraka", category: "task" }).length, 1);
      current += 120_000;
      assert.equal(store.list({ userId: "duwaraka", category: "task" }).length, 0);
      assert.equal(store.list({ userId: "duwaraka", category: "preference" }).length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
