import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { JarvisDaemon, extractWakeCommand } from "../src/voice/jarvis-daemon.mjs";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { WednesdayAssistant } from "../src/core/assistant.mjs";
import { createMacosActions } from "../src/actions/macos-actions.mjs";
import { LocalRuleBrain } from "../src/brain/local-rule-brain.mjs";

describe("extractWakeCommand", () => {
  it("extracts command after wake word including punctuation and phonetic variants", () => {
    assert.equal(extractWakeCommand("Hey Lucky, chrome khol"), "chrome khol");
    assert.equal(extractWakeCommand("Lucky volume 40% kar"), "volume 40% kar");
    assert.equal(extractWakeCommand("Hey Jarvis, chrome khol"), "chrome khol");
    assert.equal(extractWakeCommand("Hey Wednesday, chrome khol"), "chrome khol");
    assert.equal(extractWakeCommand("Wednesday volume 40% kar"), "volume 40% kar");
    assert.equal(extractWakeCommand("He wins, D. Open Chrome."), "Open Chrome.");
    assert.equal(extractWakeCommand("Hey, Wednesday! battery check kar"), "battery check kar");
    assert.equal(extractWakeCommand("jarvis"), "");
  });

  it("returns null when no wake word is present", () => {
    assert.equal(extractWakeCommand("random background talking"), null);
    assert.equal(extractWakeCommand("[inaudible]"), null);
    assert.equal(extractWakeCommand("   "), null);
  });
});

describe("JarvisDaemon", () => {
  function makeDaemon(hasAudioBins = true) {
    /** @type {string[]} */
    const spoken = [];
    /** @type {{ cmd: string, args: readonly string[] }[]} */
    const executed = [];

    const registry = new ActionRegistry();
    for (const h of createMacosActions()) {
      registry.register(h);
    }

    /** @type {import("../src/core/types.mjs").CommandRunner} */
    const runCommand = async (cmd, args) => {
      if (cmd === "which") {
        const bin = args[0] ?? "";
        const ok = hasAudioBins && (bin === "rec" || bin === "whisper-cli");
        return { code: ok ? 0 : 1, stdout: ok ? `/opt/homebrew/bin/${bin}` : "", stderr: "" };
      }
      executed.push({ cmd, args });
      return { code: 0, stdout: "ok", stderr: "" };
    };

    const assistant = new WednesdayAssistant({
      brain: new LocalRuleBrain(),
      registry,
      safetyGuard: new SafetyGuard(async () => false),
      runCommand
    });

    const daemon = new JarvisDaemon({
      assistant,
      listener: { async listenOnce() { return { text: "", mode: "whisper" }; } },
      speaker: {
        async speak(text) {
          spoken.push(text);
          return true;
        }
      },
      runCommand
    });

    return { daemon, spoken, executed };
  }

  it("fails fast with brew install instructions when sox/whisper-cpp are missing", async () => {
    const { daemon } = makeDaemon(false);
    await assert.rejects(() => daemon.start(() => {}), /brew install sox whisper-cpp/);
  });

  it("executes wake-word command and speaks response", async () => {
    const { daemon, spoken, executed } = makeDaemon(true);
    const out = await daemon.processTranscript("Hey Wednesday, chrome khol");

    assert.equal(out.triggered, true);
    assert.equal(out.results[0]?.ok, true);
    assert.deepEqual(executed[0], { cmd: "open", args: ["-a", "Google Chrome"] });
    assert.equal(spoken[0], "Opened Google Chrome.");
  });

  it("arms on bare wake word and executes the next spoken command", async () => {
    const { daemon, spoken, executed } = makeDaemon(true);
    const wakeOnly = await daemon.processTranscript("Lucky");
    assert.equal(wakeOnly.triggered, true);
    assert.equal(spoken[0], "Yes, I'm here.");

    const followUp = await daemon.processTranscript("chrome khol");
    assert.equal(followUp.triggered, true);
    assert.deepEqual(executed[0], { cmd: "open", args: ["-a", "Google Chrome"] });
  });

  it("ignores transcripts without wake word", async () => {
    const { daemon, spoken, executed } = makeDaemon(true);
    const out = await daemon.processTranscript("just chatting with a friend");

    assert.equal(out.triggered, false);
    assert.equal(executed.length, 0);
    assert.equal(spoken.length, 0);
  });

  it("ignores Wednesday's own spoken echo during follow-up window and recovers from TTS failure", async () => {
    const { daemon } = makeDaemon(true);
    const first = await daemon.processTranscript("Hey Wednesday, chrome khol");
    assert.equal(first.triggered, true);
    assert.ok(first.timings && first.timings.orchestrateMs >= 0);

    // Self-echo of Wednesday's spoken reply must not re-trigger during follow-up window
    const echo = await daemon.processTranscript("Opened Google Chrome.");
    assert.equal(echo.triggered, false);

    // TTS failure must not crash command execution
    const failingTtsDaemon = new JarvisDaemon({
      assistant: { handleInput: async () => [{ ok: true, message: "Done." }] },
      listener: { listenOnce: async () => ({ text: "", mode: "whisper" }) },
      speaker: { speak: async () => { throw new Error("TTS offline"); } },
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" })
    });
    const recovered = await failingTtsDaemon.processTranscript("Jarvis, volume 50");
    assert.equal(recovered.triggered, true);
    assert.equal(recovered.results[0]?.ok, true);
  });
});
