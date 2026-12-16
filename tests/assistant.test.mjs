import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { WednesdayAssistant } from "../src/core/assistant.mjs";
import { createMacosActions } from "../src/actions/macos-actions.mjs";
import { LocalRuleBrain } from "../src/brain/local-rule-brain.mjs";

/**
 * Create a test assistant with a recording CommandRunner.
 * @param {boolean} approveRisky
 */
function createTestHarness(approveRisky = false) {
  /** @type {{ cmd: string, args: readonly string[] }[]} */
  const calls = [];
  const registry = new ActionRegistry();
  for (const handler of createMacosActions()) {
    registry.register(handler);
  }

  const assistant = new WednesdayAssistant({
    brain: new LocalRuleBrain(),
    registry,
    safetyGuard: new SafetyGuard(async () => approveRisky),
    runCommand: async (cmd, args) => {
      calls.push({ cmd, args });
      return { code: 0, stdout: "ok", stderr: "" };
    }
  });

  return { assistant, calls };
}

describe("WednesdayAssistant", () => {
  it("executes multi-step Hinglish commands via mocked macOS runner", async () => {
    const { assistant, calls } = createTestHarness();
    const results = await assistant.handleInput("chrome khol aur volume 40% kar");

    assert.equal(results.length, 2);
    assert.equal(results[0]?.ok, true);
    assert.equal(results[1]?.ok, true);
    assert.deepEqual(calls[0], { cmd: "open", args: ["-a", "Google Chrome"] });
    assert.deepEqual(calls[1], {
      cmd: "osascript",
      args: ["-e", "set volume output volume 40"]
    });
  });

  it("blocks destructive run_shell when SafetyGuard declines", async () => {
    const { assistant, calls } = createTestHarness(false);
    const results = await assistant.handleInput("run echo hello");

    assert.equal(results[0]?.ok, false);
    assert.match(results[0]?.message ?? "", /Blocked by Safety Guard/);
    assert.equal(calls.length, 0);
  });

  it("executes run_routine coding_mode when approved", async () => {
    const { assistant, calls } = createTestHarness(true);
    const results = await assistant.handleInput("coding mode chalu kar");

    assert.equal(results[0]?.ok, true);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0], { cmd: "open", args: ["-a", "Visual Studio Code"] });
    assert.deepEqual(calls[1], { cmd: "open", args: ["-a", "Terminal"] });
    assert.deepEqual(calls[2], {
      cmd: "osascript",
      args: ["-e", "set volume output volume 30"]
    });
  });

  it("falls back to website in open_app when desktop app is not installed", async () => {
    /** @type {{ cmd: string, args: readonly string[] }[]} */
    const calls = [];
    const registry = new ActionRegistry();
    for (const h of createMacosActions()) {
      registry.register(h);
    }
    const assistant = new WednesdayAssistant({
      brain: new LocalRuleBrain(),
      registry,
      safetyGuard: new SafetyGuard(async () => false),
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args });
        if (args[0] === "-a") {
          return { code: 1, stdout: "", stderr: "Unable to find application" };
        }
        return { code: 0, stdout: "", stderr: "" };
      }
    });

    const res = await assistant.handleInput("whatsapp khol");
    assert.equal(res[0]?.ok, true);
    assert.equal(res[0]?.message, "Opened whatsapp.");
    assert.deepEqual(calls[0], { cmd: "open", args: ["-a", "whatsapp"] });
    assert.deepEqual(calls[1], { cmd: "open", args: ["https://web.whatsapp.com"] });
  });

  it("accepts alternate app parameter keys from LLM outputs", async () => {
    const { assistant, calls } = createTestHarness();
    const res = await assistant.executeIntent({
      action: "open_app",
      params: { application: "Spotify" }
    });

    assert.equal(res.ok, true);
    assert.deepEqual(calls[0], { cmd: "open", args: ["-a", "Spotify"] });
  });

  it("rejects non-http(s) URLs in open_url", async () => {
    const { assistant, calls } = createTestHarness();
    const res = await assistant.executeIntent({
      action: "open_url",
      params: { url: "file:///etc/passwd" }
    });

    assert.equal(res.ok, false);
    assert.match(res.message, /Only http and https/);
    assert.equal(calls.length, 0);
  });
});
