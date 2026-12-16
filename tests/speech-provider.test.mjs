import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createSpeechProvider } from "../src/voice/speech-provider.mjs";

describe("Phase 6 — SpeechProvider", () => {
  it("routes edge-tts for Hindi/English and falls back to macOS say on failure", async () => {
    /** @type {{ cmd: string, args: readonly string[] }[]} */
    const calls = [];
    const provider = createSpeechProvider({
      ttsProvider: "edge",
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === "edge-tts" && args.some((a) => a.includes("fallback-trigger"))) {
          return { code: 1, stdout: "", stderr: "network error" };
        }
        return { code: 0, stdout: "", stderr: "" };
      }
    });

    assert.equal(provider.ttsName, "edge-tts");
    await provider.speak("नमस्ते दुनिया");
    assert.equal(calls[0]?.cmd, "edge-tts");
    assert.ok(calls[0]?.args.some((a) => a.includes("hi-IN-MadhurNeural")));
    assert.equal(calls[1]?.cmd, "afplay");

    await provider.speak("fallback-trigger");
    assert.equal(calls[calls.length - 1]?.cmd, "say");
  });
});
