import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, containsSensitiveSecret } from "../src/memory/memory-store.mjs";
import { createMemoryActions } from "../src/actions/memory-actions.mjs";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { WednesdayAssistant } from "../src/core/assistant.mjs";
import { LocalRuleBrain } from "../src/brain/local-rule-brain.mjs";
import { buildSystemPrompt } from "../src/brain/prompt-builder.mjs";

describe("MemoryStore", () => {
  it("persists memories and tasks across reloads", () => {
    const dir = mkdtempSync(join(tmpdir(), "wed-mem-"));
    const file = join(dir, "memory.json");
    try {
      const store1 = new MemoryStore(file, () => new Date("2026-12-16T10:00:00.000Z"));
      store1.remember("My favorite editor is VS Code");
      store1.addTask("Review pull request");

      const store2 = new MemoryStore(file);
      assert.equal(store2.recall("VS Code").length, 1);
      assert.equal(store2.listTasks(false).length, 1);
      assert.match(store2.getPromptContext(), /My favorite editor is VS Code/);
      assert.match(store2.getPromptContext(), /Review pull request/);

      const done = store2.completeTask("pull request");
      assert.equal(done?.completed, true);
      assert.equal(store2.listTasks(false).length, 0);

      const mode = statSync(file).mode & 0o777;
      assert.equal(mode, 0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects passwords, tokens, and API keys in memories and tasks", () => {
    const dir = mkdtempSync(join(tmpdir(), "wed-mem-sec-"));
    const file = join(dir, "memory.json");
    try {
      const store = new MemoryStore(file);
      assert.equal(containsSensitiveSecret("my password is hunter2"), true);
      assert.throws(() => store.remember("my password is hunter2"), /sensitive credentials/);
      assert.throws(() => store.remember("key AIzaSyDummyKey123456789012345"), /sensitive credentials/);
      assert.throws(() => store.addTask("save sk-proj-123456789012345678901234"), /sensitive credentials/);
      assert.equal(store.recall().length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("backs up corrupted memory.json and recovers cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "wed-mem-corrupt-"));
    const file = join(dir, "memory.json");
    try {
      writeFileSync(file, "{broken-json", "utf8");
      const store = new MemoryStore(file);
      assert.equal(store.recall().length, 0);
      const files = readdirSync(dir);
      assert.ok(files.some((f) => f.startsWith("memory.json.corrupt.")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Memory & Task Actions via WednesdayAssistant", () => {
  function createHarness(approveModerate = true) {
    const dir = mkdtempSync(join(tmpdir(), "wed-mem-act-"));
    const store = new MemoryStore(join(dir, "memory.json"));
    const registry = new ActionRegistry();
    for (const h of createMemoryActions(store)) {
      registry.register(h);
    }
    const assistant = new WednesdayAssistant({
      brain: new LocalRuleBrain(),
      registry,
      safetyGuard: new SafetyGuard(async () => approveModerate),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" })
    });
    return { assistant, dir, store };
  }

  it("remembers, recalls, and manages tasks in Hinglish and English", async () => {
    const { assistant, dir } = createHarness(true);
    try {
      const r1 = await assistant.handleInput("yaad rakh mera meeting 5 baje hai");
      assert.equal(r1[0]?.ok, true);

      const r2 = await assistant.handleInput("what do you remember about meeting");
      assert.equal(r2[0]?.ok, true);
      assert.match(r2[0]?.message ?? "", /5 baje/);

      const t1 = await assistant.handleInput("add task deploy wednesday");
      assert.equal(t1[0]?.ok, true);

      const t2 = await assistant.handleInput("show my tasks");
      assert.match(t2[0]?.message ?? "", /deploy wednesday/);

      const t3 = await assistant.handleInput("complete task deploy wednesday");
      assert.equal(t3[0]?.ok, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks forget_note when SafetyGuard declines", async () => {
    const { assistant, dir, store } = createHarness(false);
    try {
      store.remember("Keep this secret");
      const res = await assistant.handleInput("forget secret");
      assert.equal(res[0]?.ok, false);
      assert.match(res[0]?.message ?? "", /Blocked by Safety Guard/);
      assert.equal(store.recall("secret").length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("injects memory context into buildSystemPrompt", () => {
    const prompt = buildSystemPrompt([], "Saved User Memories:\n- Likes dark mode");
    assert.match(prompt, /Likes dark mode/);
  });
});
