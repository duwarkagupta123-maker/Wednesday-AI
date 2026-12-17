import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { SkydiveTaskController } from "../src/skydive/task-controller.mjs";
import { SkydiveScreenContext } from "../src/skydive/screen-stream.mjs";
import { SkydiveSession } from "../src/skydive/skydive-session.mjs";
import { evaluateRealtimeProvider } from "../src/skydive/realtime-provider.mjs";
import { extractPreliminarySafeIntent } from "../src/skydive/voice-stream.mjs";

function makePhase7Session({ brainFn, runCommand, verifyStatus = "verified", allowRisky = true } = {}) {
  const events = [];
  const registry = new ActionRegistry();
  registry.register({
    name: "open_app",
    description: "Open app",
    riskLevel: "safe",
    async execute(params, ctx) {
      const out = await ctx.runCommand("open", ["-a", String(params.app)]);
      return { ok: out.code === 0, message: `Opened ${params.app}.` };
    }
  });
  registry.register({
    name: "click_at",
    description: "Click",
    riskLevel: "moderate",
    async execute(params, ctx) {
      const out = await ctx.runCommand("swift", ["-e", "click"]);
      return { ok: out.code === 0, message: `Clicked (${params.x}, ${params.y}).` };
    }
  });

  const screenContext = {
    async observe() {
      return {
        ok: true,
        source: "screen_capture_kit",
        activeApp: "Finder",
        windowTitle: "Desktop",
        summary: "Desktop visible",
        changed: true,
        screenMs: 3
      };
    },
    async verifyActionOutcome() {
      return {
        status: verifyStatus,
        reason: `Verification ${verifyStatus}`,
        observation: {
          ok: true,
          source: "screen_capture_kit",
          activeApp: verifyStatus === "verified" ? "Google Chrome" : "Finder",
          windowTitle: "New Tab",
          summary: "Chrome open",
          changed: true,
          screenMs: 4
        }
      };
    }
  };

  const session = new SkydiveSession({
    brain: { name: "mock", parse: brainFn ?? (async () => [{ action: "open_app", params: { app: "Google Chrome" } }]) },
    registry,
    safetyGuard: new SafetyGuard(async () => allowRisky),
    runCommand: runCommand ?? (async () => ({ code: 0, stdout: "ok", stderr: "" })),
    screenContext,
    onEvent: (ev) => events.push(ev)
  });

  return { session, events };
}

describe("Phase 7 — Skydive Stability, Cancellation, Verification & Multi-Display", () => {
  it("propagates AbortController on interrupt, stop, pause, and task replacement (rejecting stale results)", async () => {
    let abortedSeen = false;
    const slowRunner = (_cmd, _args, _timeout, signal) =>
      new Promise((resolve) => {
        if (signal) {
          signal.addEventListener("abort", () => {
            abortedSeen = true;
            resolve({ code: 130, stdout: "", stderr: "Aborted" });
          });
        }
        setTimeout(() => resolve({ code: 0, stdout: "late", stderr: "" }), 200);
      });

    const { session } = makePhase7Session({ runCommand: slowRunner });
    session.start();

    // 1. Two simultaneous instructions: let first enter runCommand, then replace with second
    const firstPromise = session.handleUserInput("Open Chrome");
    await new Promise((r) => setTimeout(r, 15));
    const secondPromise = session.handleUserInput("Open Safari");
    const [firstRes, secondRes] = await Promise.all([firstPromise, secondPromise]);
    assert.equal(firstRes.stale, true);
    assert.equal(abortedSeen, true);
    assert.equal(secondRes.stale, false);

    // 2. Interrupt during long task
    const longTask = session.handleUserInput("Open Chrome");
    await new Promise((r) => setTimeout(r, 15));
    session.interrupt("User interrupted");
    const interruptedRes = await longTask;
    assert.equal(interruptedRes.stale, true);

    // 3. Pause and Stop during execution
    const pauseTask = session.handleUserInput("Open Chrome");
    await new Promise((r) => setTimeout(r, 15));
    session.pause();
    assert.equal((await pauseTask).stale, true);
    assert.equal(session.getState(), "paused");

    session.resume();
    assert.equal(session.getState(), "listening");

    session.stop();
    assert.equal(session.getState(), "idle");
    assert.equal(session.getActiveTaskId(), null);
  });

  it("verifies screen outcomes truthfully for verified, failed, and uncertain states", async () => {
    const okSession = makePhase7Session({ verifyStatus: "verified" });
    okSession.session.start();
    const resOk = await okSession.session.handleUserInput("Open Chrome");
    assert.equal(resOk.ok, true);

    const failSession = makePhase7Session({ verifyStatus: "failed" });
    failSession.session.start();
    const resFail = await failSession.session.handleUserInput("Open Chrome");
    assert.equal(resFail.ok, false);
    assert.match(resFail.message, /Verification failed/);

    const uncSession = makePhase7Session({ verifyStatus: "uncertain" });
    uncSession.session.start();
    const resUnc = await uncSession.session.handleUserInput("Open Chrome");
    assert.equal(resUnc.ok, true);
    assert.match(resUnc.message, /Verification uncertain/);
  });

  it("maps multi-display Retina coordinates and skips redundant Vision calls on unchanged frames", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wednesday-p7-"));
    const livePath = join(dir, "frame.png");
    writeFileSync(livePath, "PNG");
    let visionCalls = 0;

    try {
      const ctx = new SkydiveScreenContext({
        liveFramePath: livePath,
        vision: {
          name: "mock-vision",
          async analyze() {
            visionCalls += 1;
            return { text: "Chrome open", provider: "mock-vision" };
          }
        },
        runCommand: async (cmd) => {
          if (cmd === "osascript") {
            return { code: 0, stdout: "Google Chrome|Docs", stderr: "" };
          }
          if (cmd === "swift") {
            return { code: 0, stdout: "0:0,0,1470x956@2.0\n1:1470,0,1920x1080@1.0\n", stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        }
      });

      const first = await ctx.observe();
      const second = await ctx.observe();
      assert.equal(first.ok, true);
      assert.equal(second.provider, "cached-frame");
      assert.equal(visionCalls, 1);

      const displays = await ctx.getDisplays();
      const mapped0 = ctx.mapToDisplay(100, 200, displays);
      assert.equal(mapped0.displayIndex, 0);
      assert.equal(mapped0.retinaX, 200);
      assert.equal(mapped0.retinaY, 400);

      const mapped1 = ctx.mapToDisplay(1600, 300, displays);
      assert.equal(mapped1.displayIndex, 1);
      assert.equal(mapped1.retinaX, 130);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("evaluates realtime multimodal provider capabilities without silent downgrade and handles Hindi/Hinglish partials", () => {
    const batchEval = evaluateRealtimeProvider("ollama-batch", { requireStreamingAudio: true });
    assert.equal(batchEval.supported, false);
    assert.match(batchEval.reason ?? "", /does not support native streaming audio/i);

    const macosEval = evaluateRealtimeProvider("macos-hybrid-stream", {
      requireStreamingAudio: true,
      requireLiveFrames: true
    });
    assert.equal(macosEval.supported, true);

    const hinglish = extractPreliminarySafeIntent("Safari kholo aur YouTube open karo");
    assert.equal(hinglish?.action, "open_app");
    assert.deepEqual(hinglish?.params, { app: "Safari" });

    const tc = new SkydiveTaskController();
    const t1 = tc.beginTask("a");
    const t2 = tc.beginTask("b");
    assert.equal(tc.isCurrent(t1.taskId, t1.signal), false);
    assert.equal(tc.isCurrent(t2.taskId, t2.signal), true);
  });
});
