import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { SkydiveTaskController } from "../src/skydive/task-controller.mjs";
import { SkydiveScreenContext } from "../src/skydive/screen-stream.mjs";
import { SkydiveSession } from "../src/skydive/skydive-session.mjs";
import { evaluateRealtimeProvider } from "../src/skydive/realtime-provider.mjs";
import { createScreenActions } from "../src/actions/screen-actions.mjs";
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
    assert.equal(resUnc.ok, false);
    assert.equal(resUnc.results[0]?.data?.verification, "uncertain");
    assert.match(resUnc.message, /unverified/i);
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

  it("cancels preliminary speech actions on manual takeover, replacement task, and stop, and prevents duplicate execution", async () => {
    let prelimAborted = false;
    let execCount = 0;

    const { session } = makePhase7Session({
      runCommand: async (cmd, args, timeoutMs, signal) => {
        execCount += 1;
        return new Promise((resolve) => {
          const onAbort = () => {
            prelimAborted = true;
            resolve({ code: 130, stdout: "", stderr: "Aborted" });
          };
          if (signal?.aborted) return onAbort();
          signal?.addEventListener("abort", onAbort, { once: true });
          setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve({ code: 0, stdout: "", stderr: "" });
          }, 80);
        });
      }
    });

    session.start();

    // 1. Manual takeover cancels in-flight preliminary action via AbortSignal
    const prelim1 = session.handlePartialSpeech("Open Chrome and search");
    await new Promise((r) => setTimeout(r, 15));
    session.onManualTakeover();
    const res1 = await prelim1;
    assert.equal(prelimAborted, true);
    assert.equal(res1?.ok, false);
    assert.match(res1?.message ?? "", /cancelled/i);

    // 2. Replacement task cancels in-flight preliminary action
    prelimAborted = false;
    session.resume();
    const prelim2 = session.handlePartialSpeech("Open Safari and check");
    await new Promise((r) => setTimeout(r, 15));
    const replacement = await session.handleUserInput("Open Chrome");
    await prelim2;
    assert.equal(prelimAborted, true);
    assert.equal(replacement.ok, true);

    // 3. Duplicate prevention when final transcript arrives after completed preliminary open_app
    const beforeCount = execCount;
    const dupSession = makePhase7Session({
      runCommand: async () => {
        execCount += 1;
        return { code: 0, stdout: "", stderr: "" };
      }
    });
    dupSession.session.start();
    const donePrelim = await dupSession.session.handlePartialSpeech("Open Chrome and");
    assert.equal(donePrelim?.ok, true);
    const afterPrelimCount = execCount;
    assert.equal(afterPrelimCount - beforeCount, 1);
    await dupSession.session.handleUserInput("Open Chrome");
    assert.equal(execCount, afterPrelimCount);
  });

  it("maps negative secondary-display coordinates with Retina scaling accurately", async () => {
    const ctx = new SkydiveScreenContext({
      runCommand: async (cmd) => {
        if (cmd === "swift") {
          return {
            code: 0,
            stdout: "0:0,0,1470x956@2.0\n1:-1920,0,1920x1080@1.0\n",
            stderr: ""
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      }
    });

    const displays = await ctx.getDisplays();
    assert.equal(displays.length, 2);

    const mappedLeft = ctx.mapToDisplay(-400, 150, displays);
    assert.equal(mappedLeft.valid, true);
    assert.equal(mappedLeft.displayIndex, 1);
    assert.equal(mappedLeft.scale, 1);
    assert.equal(mappedLeft.localX, 1520);
    assert.equal(mappedLeft.localY, 150);
    assert.equal(mappedLeft.retinaX, 1520);
    assert.equal(mappedLeft.retinaY, 150);
  });

  it("stops cleanly and suppresses late emissions after session shutdown", async () => {
    const { session, events } = makePhase7Session({
      runCommand: async (_cmd, _args, _timeoutMs, signal) =>
        new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ code: 0, stdout: "", stderr: "" }), 80);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve({ code: 130, stdout: "", stderr: "Aborted" });
          });
        })
    });

    session.start();
    const pending = session.handleUserInput("Open Chrome");
    await new Promise((r) => setTimeout(r, 15));
    session.stop();

    const eventCountAtStop = events.length;
    const res = await pending;
    assert.equal(res.stale, true);

    const afterStop = await session.handleUserInput("Open Chrome");
    assert.equal(afterStop.ok, false);
    assert.equal(events.length, eventCountAtStop);
  });

  it("supports negative secondary-display clicking, rejects out-of-bounds clicks, and tags synthetic CGEvents", async () => {
    const swiftScripts = [];
    const actions = createScreenActions();
    const byName = new Map(actions.map((a) => [a.name, a]));

    const mockRun = async (cmd, args) => {
      if (cmd === "swift" && args?.[0] === "-e") {
        const src = String(args[1] ?? "");
        if (src.includes("CGDisplayBounds")) {
          return { code: 0, stdout: "0:0,0,1470x956@2.0\n1:-1920,0,1920x1080@1.0\n", stderr: "" };
        }
        swiftScripts.push(src);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const ctx = {
      runCommand: mockRun,
      executeIntent: async (intent) => {
        const h = byName.get(intent.action);
        return h ? h.execute(intent.params, ctx) : { ok: false, message: "missing" };
      }
    };

    const negClick = await byName.get("click_at").execute({ x: -400, y: 150 }, ctx);
    assert.equal(negClick.ok, true);
    assert.equal(negClick.data?.displayIndex, 1);

    const oobClick = await byName.get("click_at").execute({ x: 5000, y: 5000 }, ctx);
    assert.equal(oobClick.ok, false);
    assert.match(oobClick.message, /outside all connected displays/i);

    await byName.get("move_pointer").execute({ x: -300, y: 200 }, ctx);
    await byName.get("double_click").execute({ x: 100, y: 100 }, ctx);
    await byName.get("drag_and_drop").execute({ startX: -200, startY: 100, endX: 200, endY: 200 }, ctx);
    await byName.get("scroll_screen").execute({ direction: "down", amount: 3 }, ctx);

    assert.equal(swiftScripts.length, 5);
    for (const script of swiftScripts) {
      assert.match(script, /0x5745444E/);
      assert.match(script, /\.eventSourceUserData/);
    }
  });

  it("does not count an aborted in-flight preliminary action as completed when final transcript arrives", async () => {
    let completedApps = 0;
    let abortedApps = 0;

    const { session } = makePhase7Session({
      runCommand: async (_cmd, _args, _timeoutMs, signal) =>
        new Promise((resolve) => {
          const timer = setTimeout(() => {
            completedApps += 1;
            resolve({ code: 0, stdout: "", stderr: "" });
          }, 50);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              abortedApps += 1;
              resolve({ code: 130, stdout: "", stderr: "Aborted" });
            },
            { once: true }
          );
        })
    });

    session.start();
    const prelimPromise = session.handlePartialSpeech("Open Chrome and");
    await new Promise((r) => setTimeout(r, 10));

    // Final transcript arrives while preliminary is still in-flight -> must abort prelim and still run open_app once
    const finalRes = await session.handleUserInput("Open Chrome");
    const prelimRes = await prelimPromise;

    assert.equal(abortedApps, 1);
    assert.equal(prelimRes?.ok, false);
    assert.equal(finalRes.ok, true);
    assert.equal(completedApps, 1);
  });

  it("performs complete shutdown (TTS stop, temp frame cleanup) and restarts cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wednesday-p72-"));
    const livePath = join(dir, "frame.png");
    writeFileSync(livePath, "PNG");
    let stopSpeechCalls = 0;

    try {
      let launched = false;
      const screenContext = new SkydiveScreenContext({
        liveFramePath: livePath,
        runCommand: async () => ({
          code: 0,
          stdout: launched ? "Google Chrome|New Tab" : "Finder|Desktop",
          stderr: ""
        })
      });
      const registry = new ActionRegistry();
      registry.register({
        name: "open_app",
        description: "Open app",
        riskLevel: "safe",
        async execute() {
          launched = true;
          return { ok: true, message: "Opened Chrome." };
        }
      });

      const session = new SkydiveSession({
        brain: {
          name: "mock",
          async parse() {
            return [{ action: "open_app", params: { app: "Chrome" } }];
          }
        },
        registry,
        safetyGuard: new SafetyGuard(async () => true),
        runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
        screenContext,
        onStopSpeech: () => {
          stopSpeechCalls += 1;
        }
      });

      session.start();
      assert.equal(existsSync(livePath), true);
      session.stop();

      assert.equal(stopSpeechCalls, 1);
      assert.equal(existsSync(livePath), false);
      assert.equal(session.getState(), "idle");

      // Clean restart after Stop (ScreenCaptureKit resumes writing live frames)
      session.start();
      writeFileSync(livePath, "PNG-restarted");
      assert.equal(session.getState(), "listening");
      const restartedRes = await session.handleUserInput("Open Chrome");
      assert.equal(restartedRes.ok, true);
      assert.equal(restartedRes.stale, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resets cached screen state on cleanup() so restart analyzes fresh frames", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wednesday-p73-"));
    const livePath = join(dir, "frame.png");
    writeFileSync(livePath, "PNG-1");
    let visionCalls = 0;

    try {
      const ctx = new SkydiveScreenContext({
        liveFramePath: livePath,
        vision: {
          name: "mock-vision",
          async analyze() {
            visionCalls += 1;
            return { text: `Frame ${visionCalls}`, provider: "mock-vision" };
          }
        },
        runCommand: async () => ({ code: 0, stdout: "Finder|Desktop", stderr: "" })
      });

      const first = await ctx.observe();
      assert.equal(first.provider, "mock-vision");
      assert.equal(visionCalls, 1);

      ctx.cleanup();
      assert.equal(existsSync(livePath), false);

      writeFileSync(livePath, "PNG-2");
      const afterRestart = await ctx.observe();
      assert.equal(afterRestart.provider, "mock-vision");
      assert.equal(visionCalls, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("spawns session-cli.mjs worker, handles pause/resume/manual_takeover/stop cleanly, and restarts", async () => {
    const runWorkerCycle = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["src/skydive/session-cli.mjs"], {
          stdio: ["pipe", "pipe", "pipe"]
        });
        let out = "";
        child.stdout.on("data", (chunk) => {
          out += chunk.toString();
        });
        child.on("error", reject);
        child.on("close", (code) => {
          const lines = out
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .map((l) => JSON.parse(l));
          resolve({ code, lines });
        });

        child.stdin.write(`${JSON.stringify({ type: "pause" })}\n`);
        child.stdin.write(`${JSON.stringify({ type: "resume" })}\n`);
        child.stdin.write(`${JSON.stringify({ type: "manual_takeover" })}\n`);
        child.stdin.write(`${JSON.stringify({ type: "stop" })}\n`);
        child.stdin.end();
      });

    const firstRun = await runWorkerCycle();
    assert.equal(firstRun.code, 0);
    assert.ok(firstRun.lines.some((m) => m.type === "event" && m.state === "listening"));
    assert.ok(firstRun.lines.some((m) => m.type === "event" && m.state === "paused"));
    assert.ok(firstRun.lines.some((m) => m.type === "stop_speech"));
    assert.ok(firstRun.lines.some((m) => m.type === "event" && m.state === "idle"));

    const secondRun = await runWorkerCycle();
    assert.equal(secondRun.code, 0);
    assert.ok(secondRun.lines.some((m) => m.type === "event" && m.state === "listening"));
  });

  it("recovers SkydiveCaptureCoordinator from no-display/startup failures, stop-during-start, and multi-consumer sharing", () => {
    const swiftSrc = readFileSync("app/WednesdayMenuBar.swift", "utf8");
    const match = swiftSrc.match(/final class SkydiveCaptureCoordinator \{[\s\S]*?\n\}/);
    assert.ok(match, "SkydiveCaptureCoordinator class must exist in app/WednesdayMenuBar.swift");

    const dir = mkdtempSync(join(tmpdir(), "wednesday-coord-"));
    const testSwiftPath = join(dir, "coord_test.swift");
    const testBinPath = join(dir, "coord_test");

    const driver = `
import Foundation

${match[0]}

let coord = SkydiveCaptureCoordinator()

// 1. No display available -> failStart resets state -> retry succeeds
guard let gen1 = coord.beginStart(consumer: "skydive") else { fatalError("Expected gen1") }
assert(coord.isCurrent(gen1))
assert(coord.failStart(gen: gen1, consumer: "skydive"))
assert(!coord.isCurrent(gen1))
let snap1 = coord.snapshot()
assert(!snap1.isActive && snap1.consumers.isEmpty)
guard let gen2 = coord.beginStart(consumer: "skydive") else { fatalError("Expected retry gen2 after no-display") }

// 2. Startup throw -> failStart resets state -> retry succeeds
assert(coord.failStart(gen: gen2, consumer: "skydive"))
guard let gen3 = coord.beginStart(consumer: "skydive") else { fatalError("Expected retry gen3 after throw") }

// 3. Stop while capture is still starting -> late failStart must not clobber newer consumer
assert(coord.stop(consumer: "skydive"))
assert(!coord.isCurrent(gen3))
guard let gen4 = coord.beginStart(consumer: "other") else { fatalError("Expected gen4") }
assert(!coord.failStart(gen: gen3, consumer: "skydive"), "Stale failure must not invalidate newer generation")
assert(coord.isCurrent(gen4))

// 4. Multiple consumers sharing capture
assert(coord.beginStart(consumer: "preview") == nil, "Second consumer must reuse active stream")
assert(!coord.stop(consumer: "other"), "Stopping one consumer must keep stream active for preview")
assert(coord.snapshot().isActive)
assert(coord.stop(consumer: "preview"), "Stopping last consumer must release stream")
assert(!coord.snapshot().isActive)

print("SWIFT_COORDINATOR_OK")
`;

    try {
      writeFileSync(testSwiftPath, driver, "utf8");
      const cacheDir = join(dir, "module-cache");
      execFileSync("swiftc", ["-module-cache-path", cacheDir, testSwiftPath, "-o", testBinPath], {
        encoding: "utf8",
        env: { ...process.env, CLANG_MODULE_CACHE_PATH: cacheDir }
      });
      const out = execFileSync(testBinPath, [], { encoding: "utf8" });
      assert.match(out, /SWIFT_COORDINATOR_OK/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
