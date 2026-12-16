#!/usr/bin/env node
/**
 * Safe migration script: backs up ~/.wednesday/memory.json before migrating notes
 * into ~/.wednesday/memory-vectors.json with 0600 permissions.
 * @module scripts/migrate-memory
 */
import { copyFileSync, existsSync } from "node:fs";
import { DEFAULT_MEMORY_PATH } from "../src/memory/memory-store.mjs";
import { MemoryManager } from "../src/memory/memory-manager.mjs";

async function main() {
  const userId = process.argv[2] || "default";
  if (existsSync(DEFAULT_MEMORY_PATH)) {
    const backupPath = `${DEFAULT_MEMORY_PATH}.pre-vector-bak-${Date.now()}`;
    copyFileSync(DEFAULT_MEMORY_PATH, backupPath);
    console.log(`Backed up legacy memory to: ${backupPath}`);
  }
  const manager = new MemoryManager();
  const { migrated } = await manager.migrateFromLegacy(userId);
  console.log(`Migrated ${migrated} memory note(s) for user '${userId}'.`);
}

main().catch((err) => {
  console.error("Memory migration failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
