import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { extractPreliminarySafeIntent } from "../src/skydive/voice-stream.mjs";
import { SkydiveSession } from "../src/skydive/skydive-session.mjs";

function makeSession({ allowRisky = false, brainFn } = {}) {
  const events = [];
  const executed = [];
  const registry = new ActionRegistry();
  registry.register({
    name: "open_app",
    description: "Open app",
    riskLevel: "safe",
    async execute(params) {
      executed.push({ action: "open_app", params });
      return { ok: true, message: `Opened ${params.app}.` };
    }
  });
  registry.register({
    name: "click_at",
    description: "Click",
    riskLevel: "moderate",
    async execute(params) {
      executed.push({ action: "click_at", params });
      return { ok: true, message: `Clicked (${params.x}, ${params.y}).` };
    }
  });
  registry.register({
    name: "run_shell",
    description: "Shell",
    riskLevel: "destructive",
    async execute() {
      executed.push({ action: "run_shell" });
      return { ok: true, message: "Ran shell." };
    }
  });

  const session = new SkydiveSession({
    brain: {
      name: "mock-skydive",
      parse:
        brainFn ??
        (async () => [
          { action: "open_app", params: { app: "Google Chrome" } },
          { action: "click_at", params: { x: 200, y: 120 } }
        ])
    },
    registry,
    safetyGuard: new SafetyGuard(async () => allowRisky),
    runCommand: async () => ({ code: 0, stdout: "ok", stderr: "" }),
    screenContext: {
      async observe() {
        return {
          ok: true,
          source: "screen_capture_kit",
          activeApp: "Google Chrome",
          windowTitle: "YouTube",
          summary: "YouTube search bar visible.",
          changed: true,
          screenMs: 5
        };
      },
      async verifyActionOutcome() {
        return {
          status: "verified",
          reason: "Verified on screen.",
          observation: {
            ok: true,
            source: "screen_capture_kit",
            activeApp: "Google Chrome",
            windowTitle: "YouTube",
            summary: "YouTube search bar visible.",
            changed: true,
            screenMs: 5
          }
        };
      }
    },
    onEvent: (ev) => events.push(ev)
  });

  return { session, events, executed };
}

describe("Phase 3–6 (Skydive) — Voice Stream & SkydiveSession", () => {
  it("extracts safe preliminary intents from partial speech and blocks risky partials", () => {
    const safe = extractPreliminarySafeIntent("Open Chrome and find React hooks tutorials");
    assert.equal(safe?.action, "open_app");
    assert.deepEqual(safe?.params, { app: "Google Chrome" });

    const hinglish = extractPreliminarySafeIntent("youtube khol aur");
    assert.equal(hinglish?.action, "open_app");
    assert.deepEqual(hinglish?.params, { app: "YouTube" });

    assert.equal(extractPreliminarySafeIntent("Open Chrome and delete all files"), null);
    assert.equal(extractPreliminarySafeIntent("Open Safari and send payment"), null);
  });

  it("starts safe preliminary work early without duplicating it, verifies actions, and enforces SafetyGuard", async () => {
    const { session, events, executed } = makeSession({ allowRisky: false });
    session.start();
    assert.equal(session.getState(), "listening");

    const early = await session.handlePartialSpeech("Open Chrome and");
    assert.equal(early?.ok, true);
    assert.equal(executed.length, 1);

    const out = await session.handleUserInput("Open Chrome and click search");
    // open_app was not re-executed; click_at was blocked by SafetyGuard
    assert.equal(executed.length, 1);
    assert.equal(out.results[1]?.ok, false);
    assert.ok(events.some((e) => e.state === "waiting_approval"));
    assert.ok(events.some((e) => e.state === "understanding"));
    assert.ok(events.some((e) => e.state === "planning"));
    assert.ok(events.some((e) => e.state === "verifying") === false);
    assert.ok(out.metrics.totalMs >= 0);
  });

  it("verifies UI actions when approved, pauses on manual takeover, and supports interruption + error recovery", async () => {
    const { session, events } = makeSession({ allowRisky: true });
    session.start();

    const okOut = await session.handleUserInput("Open Chrome and click search");
    assert.equal(okOut.ok, true);
    assert.ok(events.some((e) => e.state === "verifying"));
    assert.equal(session.getState(), "listening");

    session.onManualTakeover();
    assert.equal(session.getState(), "paused");

    session.resume();
    assert.equal(session.getState(), "listening");

    session.interrupt();
    assert.ok(events.some((e) => e.state === "interrupted"));
    assert.equal(session.getState(), "listening");

    const failing = makeSession({
      brainFn: async () => {
        throw new Error("Provider disconnected");
      }
    });
    failing.session.start();
    const errRes = await failing.session.handleUserInput("help me");
    assert.equal(errRes.ok, false);
    assert.equal(failing.session.getState(), "error");

    session.stop();
    assert.equal(session.getState(), "idle");
  });
});
