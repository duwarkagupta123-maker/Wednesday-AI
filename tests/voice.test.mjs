import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MacosSpeaker, formatForSpeech } from "../src/voice/speaker.mjs";
import { VoiceListener } from "../src/voice/listener.mjs";
import { detectVoiceCapabilities } from "../src/voice/voice-capabilities.mjs";
import { showMacosConfirmDialog } from "../src/voice/popup.mjs";

describe("MacosSpeaker", () => {
  it("invokes macOS 'say' with natural voice, rate, and cleaned text", async () => {
    /** @type {{ cmd: string, args: readonly string[] }[]} */
    const calls = [];
    const speaker = new MacosSpeaker(
      async (cmd, args) => {
        if (cmd === "which") {
          return { code: 1, stdout: "", stderr: "" };
        }
        calls.push({ cmd, args });
        return { code: 0, stdout: "", stderr: "" };
      },
      "Rishi",
      "182"
    );

    assert.equal(formatForSpeech("Hello **Wednesday** `test`"), "Hello Wednesday test");
    assert.equal(await speaker.speak("Hello **Wednesday**"), true);
    assert.deepEqual(calls[0], { cmd: "say", args: ["-v", "Rishi", "-r", "182", "Hello Wednesday"] });
    assert.equal(await speaker.speak("   "), false);
  });
});

describe("detectVoiceCapabilities", () => {
  it("detects installed binaries via which", async () => {
    const caps = await detectVoiceCapabilities(async (_cmd, args) => {
      const bin = args[0] ?? "";
      const installed = bin === "say" || bin === "osascript";
      return { code: installed ? 0 : 1, stdout: installed ? `/usr/bin/${bin}` : "", stderr: "" };
    });

    assert.equal(caps.say, true);
    assert.equal(caps.osascript, true);
    assert.equal(caps.rec, false);
    assert.equal(caps.whisper, false);
  });
});

describe("VoiceListener", () => {
  it("uses adaptive SoX VAD silence args (1.05s trailing silence) and whisper-cli", async () => {
    /** @type {readonly string[]} */
    let recArgs = [];
    const listener = new VoiceListener(
      async (cmd, args) => {
        if (cmd === "which") {
          const bin = args[0] ?? "";
          const ok = bin === "rec" || bin === "whisper-cli";
          return { code: ok ? 0 : 1, stdout: ok ? `/opt/homebrew/bin/${bin}` : "", stderr: "" };
        }
        if (cmd === "rec") {
          recArgs = args;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "whisper-cli") {
          return { code: 0, stdout: "Hey Wednesday, open Chrome, pause, actually open YouTube.", stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "" };
      },
      { trailingSilenceMs: 1050, maxRecordSeconds: 30, minSpeechMs: 250, vadThreshold: "2%" }
    );

    const result = await listener.listenOnce();
    assert.equal(result.mode, "whisper");
    assert.match(result.text, /open YouTube/);
    assert.ok(recArgs.includes("silence"));
    assert.ok(recArgs.includes("1.05"));
    assert.ok(recArgs.includes("30"));
  });

  it("handles microphone permission denial and ignores bracketed background noise", async () => {
    const deniedListener = new VoiceListener(async (cmd, args) => {
      if (cmd === "which") {
        const bin = args[0] ?? "";
        return { code: bin === "rec" || bin === "whisper-cli" ? 0 : 1, stdout: "/opt/homebrew/bin/" + bin, stderr: "" };
      }
      if (cmd === "rec") {
        return { code: 1, stdout: "", stderr: "Microphone permission denied" };
      }
      return { code: 0, stdout: "", stderr: "" };
    });

    const denied = await deniedListener.listenOnce();
    assert.equal(denied.mode, "permission_denied");
    assert.match(denied.error ?? "", /Microphone access denied/i);

    const noiseListener = new VoiceListener(async (cmd, args) => {
      if (cmd === "which") {
        const bin = args[0] ?? "";
        return { code: bin === "rec" || bin === "whisper-cli" ? 0 : 1, stdout: "/opt/homebrew/bin/" + bin, stderr: "" };
      }
      if (cmd === "whisper-cli") {
        return { code: 0, stdout: "[BLANK_AUDIO]", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    });

    const noise = await noiseListener.listenOnce();
    assert.equal(noise.text, "");
  });

  it("falls back to macOS dictation dialog when whisper is not installed", async () => {
    const listener = new VoiceListener(async (cmd, args) => {
      if (cmd === "which") {
        const ok = args[0] === "osascript";
        return { code: ok ? 0 : 1, stdout: ok ? "/usr/bin/osascript" : "", stderr: "" };
      }
      if (cmd === "osascript") {
        return { code: 0, stdout: "volume 40% kar", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    });

    const result = await listener.listenOnce();
    assert.equal(result.mode, "dictation");
    assert.equal(result.text, "volume 40% kar");
  });

  it("returns unavailable when no voice tools exist", async () => {
    const listener = new VoiceListener(async () => ({ code: 1, stdout: "", stderr: "" }));
    const result = await listener.listenOnce();
    assert.equal(result.mode, "unavailable");
    assert.equal(result.text, "");
  });
});

describe("showMacosConfirmDialog", () => {
  it("returns true only when user clicks Allow", async () => {
    const allowed = await showMacosConfirmDialog(
      async () => ({ code: 0, stdout: "button returned:Allow", stderr: "" }),
      'Run "ls"?'
    );
    const cancelled = await showMacosConfirmDialog(
      async () => ({ code: 1, stdout: "", stderr: "User canceled." }),
      'Run "rm"?'
    );
    assert.equal(allowed, true);
    assert.equal(cancelled, false);
  });
});
