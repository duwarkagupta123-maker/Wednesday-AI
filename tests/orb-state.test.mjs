import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileOrbNotifier } from "../src/voice/orb-state.mjs";
import { JarvisDaemon } from "../src/voice/jarvis-daemon.mjs";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { WednesdayAssistant } from "../src/core/assistant.mjs";
import { createMacosActions } from "../src/actions/macos-actions.mjs";
import { LocalRuleBrain } from "../src/brain/local-rule-brain.mjs";

describe("createFileOrbNotifier", () => {
  it("writes truncated state payload to disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "wed-orb-"));
    try {
      const statePath = join(dir, "orb.json");
      const notify = createFileOrbNotifier(statePath);
      notify("speaking", "Opened Chrome.");

      const parsed = JSON.parse(readFileSync(statePath, "utf8"));
      assert.equal(parsed.state, "speaking");
      assert.equal(parsed.text, "Opened Chrome.");
      assert.equal(typeof parsed.updatedAt, "number");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("JarvisDaemon orb notifications", () => {
  it("emits thinking -> speaking -> listening (5s hold) transitions", async () => {
    /** @type {string[]} */
    const states = [];
    const registry = new ActionRegistry();
    for (const h of createMacosActions()) {
      registry.register(h);
    }

    /** @type {import("../src/core/types.mjs").CommandRunner} */
    const runCommand = async () => ({ code: 0, stdout: "ok", stderr: "" });
    const daemon = new JarvisDaemon({
      assistant: new WednesdayAssistant({
        brain: new LocalRuleBrain(),
        registry,
        safetyGuard: new SafetyGuard(async () => false),
        runCommand
      }),
      listener: { async listenOnce() { return { text: "", mode: "whisper" }; } },
      speaker: { async speak() { return true; } },
      runCommand,
      orbNotifier: (state) => states.push(state)
    });

    await daemon.processTranscript("Hey Wednesday, chrome khol");
    assert.deepEqual(states, ["thinking", "speaking", "listening"]);
  });
});
