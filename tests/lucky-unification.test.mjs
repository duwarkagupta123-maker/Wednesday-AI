import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { ChatHistory } from "../src/core/chat-history.mjs";
import { buildSystemPrompt } from "../src/brain/prompt-builder.mjs";
import { LocalRuleBrain } from "../src/brain/local-rule-brain.mjs";
import {
  LuckySession,
  needsScreenAssistance,
  matchInstantCommand,
  runDoctor,
  SkydiveScreenContext,
  DEFAULT_ROLE_SPECS,
  MacosSpeaker
} from "../src/index.mjs";
import { GeminiBrain } from "../src/brain/gemini-brain.mjs";
import { JarvisDaemon } from "../src/voice/jarvis-daemon.mjs";
import { WednesdayAssistant } from "../src/core/assistant.mjs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("Phase 3 & 4 — Lucky Identity & Unified Screen-Assistance Routing", () => {
  it("uses Lucky as the user-facing identity in prompts, local brain, and chat history", async () => {
    const prompt = buildSystemPrompt();
    assert.match(prompt, /You are Lucky\b/);

    const brain = new LocalRuleBrain();
    const who = await brain.parse("who are you");
    assert.equal(who[0]?.action, "reply");
    assert.match(String(who[0]?.params?.text ?? ""), /Lucky/);

    const dir = mkdtempSync(join(tmpdir(), "lucky-chat-"));
    try {
      const history = new ChatHistory({ filePath: join(dir, "recent-chat.json") });
      history.appendTurn("hello", "Yes, I'm here.");
      assert.match(history.toPromptContext(), /Lucky: Yes, I'm here\./);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps screen capture OFF for normal conversation and activates it automatically for screen requests", async () => {
    let observeCalls = 0;
    let cleanupCalls = 0;
    const events = [];

    const registry = new ActionRegistry();
    registry.register({
      name: "reply",
      description: "Reply",
      riskLevel: "safe",
      async execute(params) {
        return { ok: true, message: String(params.text ?? "") };
      }
    });
    registry.register({
      name: "see_screen",
      description: "See screen",
      riskLevel: "safe",
      async execute() {
        return { ok: true, message: "I see VS Code open." };
      }
    });

    const session = new LuckySession({
      brain: {
        name: "mock-lucky",
        async parse(input) {
          if (/screen|error/i.test(input)) {
            return [{ action: "see_screen", params: {} }];
          }
          return [{ action: "reply", params: { text: "Inheritance lets a class reuse fields and methods." } }];
        }
      },
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      screenContext: {
        async observe() {
          observeCalls += 1;
          return {
            ok: true,
            activeApp: "Code",
            windowTitle: "Main.java",
            summary: "Java editor visible",
            changed: true,
            screenMs: 2
          };
        },
        cleanup() {
          cleanupCalls += 1;
        }
      },
      onEvent: (ev) => events.push(ev)
    });

    session.start();

    // 1. Normal conversation -> ScreenCaptureKit stays OFF
    const normalRes = await session.handleUserInput("Explain Java inheritance");
    assert.equal(normalRes.ok, true);
    assert.equal(observeCalls, 0);
    assert.equal(session.isScreenAssistActive(), false);

    // 2. Screen-related request -> ScreenCaptureKit activates automatically
    const screenRes = await session.handleUserInput("Lucky, look at my screen");
    assert.equal(screenRes.ok, true);
    assert.equal(observeCalls, 1);
    assert.equal(session.isScreenAssistActive(), true);
    assert.ok(events.some((e) => e.screenActive === true));

    // 3. Stop screen assistance -> returns to normal listening without ending session
    const stopAssistRes = await session.handleUserInput("stop screen assistance");
    assert.equal(stopAssistRes.ok, true);
    assert.equal(session.isScreenAssistActive(), false);
    assert.equal(cleanupCalls, 1);
    assert.equal(session.getState(), "listening");
  });

  it("classifies screen-assistance intent accurately", () => {
    assert.equal(needsScreenAssistance("Explain Java inheritance", []), false);
    assert.equal(needsScreenAssistance("Open VS Code", [{ action: "open_app", params: { app: "VS Code" } }]), false);
    assert.equal(needsScreenAssistance("Lucky, look at my screen", []), true);
    assert.equal(needsScreenAssistance("click submit", [{ action: "click_at", params: { x: 10, y: 20 } }]), true);
  });

  it("matches zero-model instant commands and skips LLM planning in LuckySession", async () => {
    const tab = matchInstantCommand("Lucky, next tab");
    assert.deepEqual(tab, { action: "press_key", params: { key: "ctrl+tab" }, rawText: "Lucky, next tab" });
    assert.equal(matchInstantCommand("scroll down and open chrome"), null);

    let brainCalls = 0;
    const executed = [];
    const registry = new ActionRegistry();
    registry.register({
      name: "press_key",
      description: "Press key",
      riskLevel: "safe",
      async execute(params) {
        executed.push({ action: "press_key", params });
        return { ok: true, message: `Pressed ${params.key}.` };
      }
    });
    registry.register({
      name: "scroll_screen",
      description: "Scroll",
      riskLevel: "safe",
      async execute(params) {
        executed.push({ action: "scroll_screen", params });
        return { ok: true, message: `Scrolled ${params.direction}.` };
      }
    });

    const session = new LuckySession({
      brain: {
        name: "mock-llm",
        async parse() {
          brainCalls += 1;
          return [];
        }
      },
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      screenContext: { async observe() { return { ok: true, activeApp: "", windowTitle: "", summary: "", screenMs: 0 }; } }
    });

    session.start();
    const r1 = await session.handleUserInput("next tab");
    const r2 = await session.handleUserInput("scroll down 6");
    const r3 = await session.handleUserInput("a little more");

    assert.equal(brainCalls, 0);
    assert.equal(r1.ok, true);
    assert.equal(r1.metrics.planMs, 0);
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, true);
    assert.deepEqual(executed[1], { action: "scroll_screen", params: { direction: "down", amount: 6 } });
    assert.deepEqual(executed[2], { action: "scroll_screen", params: { direction: "down", amount: 3 } });
  });

  it("skips redundant Vision calls when frame bytes SHA-256 are unchanged despite a newer mtime", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lucky-hash-"));
    const livePath = join(dir, "frame.png");
    writeFileSync(livePath, "IDENTICAL_PNG_BYTES");
    let visionCalls = 0;

    try {
      const ctx = new SkydiveScreenContext({
        liveFramePath: livePath,
        vision: {
          name: "mock-vision",
          async analyze() {
            visionCalls += 1;
            return { text: "Same screen", provider: "mock-vision" };
          }
        },
        runCommand: async () => ({ code: 0, stdout: "Code|app.mjs", stderr: "" })
      });

      const first = await ctx.observe();
      assert.equal(first.provider, "mock-vision");
      assert.equal(visionCalls, 1);

      // Rewrite same bytes with a newer mtime
      writeFileSync(livePath, "IDENTICAL_PNG_BYTES");
      const future = new Date(Date.now() + 5000);
      utimesSync(livePath, future, future);

      const second = await ctx.observe();
      assert.equal(second.provider, "cached-frame");
      assert.equal(visionCalls, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs readiness doctor diagnostics cleanly", async () => {
    const report = await runDoctor(
      async (_cmd, args) => ({
        code: args[0] === "rec" ? 0 : 1,
        stdout: args[0] === "rec" ? "/opt/homebrew/bin/rec" : "",
        stderr: ""
      }),
      { env: { GEMINI_API_KEY: "test-key" } }
    );
    assert.equal(report.ok, false);
    assert.ok(report.checks.some((c) => c.name.includes("Voice STT") && c.ok));
    assert.ok(report.checks.some((c) => c.name.includes("Cloud AI") && c.ok));
    assert.ok(report.problems.some((p) => p.includes("Whisper")));
  });

  it("validates action schemas before SafetyGuard inside LuckySession", async () => {
    let guardCalled = 0;
    const registry = new ActionRegistry();
    registry.register({
      name: "set_volume",
      description: "Set volume",
      riskLevel: "moderate",
      async execute() {
        return { ok: true, message: "Volume set." };
      }
    });

    const session = new LuckySession({
      brain: {
        name: "mock",
        async parse() {
          return [{ action: "set_volume", params: { level: 999 } }];
        }
      },
      registry,
      safetyGuard: new SafetyGuard(async () => {
        guardCalled += 1;
        return true;
      }),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      screenContext: { async observe() { return { ok: true, activeApp: "", windowTitle: "", summary: "", screenMs: 0 }; } }
    });

    session.start();
    const res = await session.handleUserInput("volume 999");
    assert.equal(res.ok, false);
    assert.equal(guardCalled, 0);
    assert.match(res.message, /Blocked 'set_volume'.*<= 100/);
  });

  it("forwards BrainRuntimeContext (activeApp, screenSummary, memoryContext) inside LuckySession", async () => {
    /** @type {import("../src/core/types.mjs").BrainRuntimeContext | undefined} */
    let seenContext;
    const registry = new ActionRegistry();
    registry.register({
      name: "reply",
      description: "Reply",
      riskLevel: "safe",
      async execute(params) {
        return { ok: true, message: String(params["text"] ?? "") };
      }
    });

    const session = new LuckySession({
      brain: {
        name: "mock",
        async parse(_input, ctx) {
          seenContext = ctx;
          return [{ action: "reply", params: { text: "Looking at VS Code." } }];
        }
      },
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      getMemoryContext: () => "User studies Java",
      screenContext: {
        async observe() {
          return {
            ok: true,
            activeApp: "Visual Studio Code",
            windowTitle: "Main.java",
            summary: "NullPointerException in Main.java",
            changed: true,
            screenMs: 3
          };
        }
      }
    });

    session.start();
    const res = await session.handleUserInput("Lucky, look at my screen and explain this error");
    assert.equal(res.ok, true);
    assert.equal(seenContext?.activeApp, "Visual Studio Code");
    assert.equal(seenContext?.screenSummary, "NullPointerException in Main.java");
    assert.equal(seenContext?.memoryContext, "User studies Java");
    assert.ok(seenContext?.observedAt);
  });

  it("reports partial task failures honestly via ResultVerifier.summarizeResults inside LuckySession", async () => {
    const registry = new ActionRegistry();
    registry.register({
      name: "open_app",
      description: "Open app",
      riskLevel: "safe",
      async execute(params) {
        return { ok: true, message: `Opened ${params["app"]}.` };
      }
    });
    registry.register({
      name: "set_volume",
      description: "Set volume",
      riskLevel: "safe",
      async execute() {
        return { ok: false, message: "Audio device busy." };
      }
    });

    const session = new LuckySession({
      brain: {
        name: "mock",
        async parse() {
          return [
            { action: "open_app", params: { app: "Chrome" } },
            { action: "set_volume", params: { level: 50 } }
          ];
        }
      },
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      screenContext: {
        async observe() {
          return { ok: true, activeApp: "Finder", windowTitle: "", summary: "", screenMs: 1 };
        },
        async verifyActionOutcome() {
          return {
            status: "verified",
            reason: "Chrome active",
            observation: { ok: true, activeApp: "Google Chrome", windowTitle: "", summary: "", screenMs: 1 }
          };
        }
      }
    });

    session.start();
    const res = await session.handleUserInput("open chrome and set volume 50");
    assert.equal(res.ok, false);
    assert.match(res.message, /Completed 1\/2 steps \(1 failed\)/);
    assert.match(res.message, /Opened Chrome\./);
    assert.match(res.message, /Audio device busy\./);
  });

  it("consolidates Swift TTS into speakReply(), supports LUCKY_* env vars, and drops executeOneShotCliFallback", () => {
    const swiftSrc = readFileSync("app/WednesdayMenuBar.swift", "utf8");
    assert.match(swiftSrc, /private func speakReply\(/);
    assert.doesNotMatch(swiftSrc, /speakAndShow\(/);
    assert.doesNotMatch(swiftSrc, /speakSkydiveReply\(/);
    assert.doesNotMatch(swiftSrc, /executeOneShotCliFallback\(/);
    assert.match(swiftSrc, /envValue\("LUCKY_VOICE", legacy: "WEDNESDAY_VOICE"\)/);
    assert.match(swiftSrc, /envValue\("LUCKY_NEURAL_VOICE", legacy: "WEDNESDAY_NEURAL_VOICE"\)/);
    assert.match(swiftSrc, /envValue\("LUCKY_TTS", legacy: "WEDNESDAY_TTS"\)/);
    assert.match(swiftSrc, /--voice --transcribe-only/);
  });

  it("preserves multi-part requests, avoids short-answer truncation, and passes complete replies to TTS", async () => {
    const local = new LocalRuleBrain();
    const multiLocal = await local.parse("open chrome and explain how React hooks work");
    assert.equal(multiLocal.length, 2);
    assert.equal(multiLocal[0]?.action, "open_app");
    assert.equal(multiLocal[1]?.action, "reply");
    assert.match(String(multiLocal[1]?.params?.text ?? ""), /explain how React hooks work/i);

    assert.ok(DEFAULT_ROLE_SPECS.fast.numPredict >= 768);
    assert.ok(DEFAULT_ROLE_SPECS.reasoning.numPredict >= 1536);

    /** @type {Record<string, unknown> | undefined} */
    let geminiBody;
    const longAnswer = "React hooks let function components manage state and side effects cleanly. ".repeat(20).trim();
    const gemini = new GeminiBrain({
      apiKey: "test-key",
      fetchFn: async (_url, init) => {
        geminiBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ functionCall: { name: "reply", args: { text: longAnswer } } }] } }]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });

    const intents = await gemini.parse("Explain React hooks in detail");
    assert.ok(Number(geminiBody?.generationConfig?.maxOutputTokens) >= 2048);
    assert.equal(intents[0]?.action, "reply");
    assert.equal(String(intents[0]?.params?.text ?? "").length, longAnswer.length);

    let spokenText = "";
    const speaker = new MacosSpeaker(
      async (_cmd, args) => {
        spokenText = String(args[args.length - 1] ?? "");
        return { code: 0, stdout: "", stderr: "" };
      },
      "Rishi",
      "182",
      "en-IN-PrabhatNeural"
    );
    await speaker.speak(longAnswer);
    assert.equal(spokenText, longAnswer);
  });

  it("cancels TTS on interruption, processes the new speech turn, and prevents self-echo interruption", async () => {
    let stopSpeechCalls = 0;
    const registry = new ActionRegistry();
    registry.register({
      name: "reply",
      description: "Reply",
      riskLevel: "safe",
      async execute(params) {
        return { ok: true, message: String(params["text"] ?? "") };
      }
    });

    const session = new LuckySession({
      brain: {
        name: "mock",
        async parse(input) {
          return [{ action: "reply", params: { text: `Answer to: ${input}` } }];
        }
      },
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      screenContext: { async observe() { return { ok: true, activeApp: "", windowTitle: "", summary: "", screenMs: 0 }; } },
      onStopSpeech: () => {
        stopSpeechCalls += 1;
      }
    });

    session.start();
    const firstTurn = await session.handleUserInput("explain Java");
    assert.equal(firstTurn.ok, true);

    // User interrupts while Lucky is speaking -> TTS stops, state returns to listening, next turn runs cleanly
    session.interrupt("User spoke during TTS");
    assert.equal(stopSpeechCalls, 1);
    assert.equal(session.getState(), "listening");

    const nextTurn = await session.handleUserInput("what about Python");
    assert.equal(nextTurn.ok, true);
    assert.match(nextTurn.message, /Answer to: what about Python/);

    // Verify Swift bargeInDetector enables any-speech barge-in with echo suppression and immediate isInterrupted
    const swiftSrc = readFileSync("app/WednesdayMenuBar.swift", "utf8");
    assert.match(swiftSrc, /interruptOnAnySpeech:\s*true/);
    assert.match(swiftSrc, /echoText:\s*spoken/);
    assert.match(swiftSrc, /onSpeechInterrupt:/);
    assert.match(swiftSrc, /nonEchoTokens\s*=\s*tokens\.filter\s*\{\s*!echoWords\.contains\(\$0\)\s*&&\s*\$0\.count\s*>=\s*3\s*\}/);
  });

  it("supports 5+ consecutive interruptions, completion/cancel rearming, and wake-word parity across Lucky, Wednesday, and Jarvis", async () => {
    // 1. Verify Swift WakeWordDetector includes Lucky, Wednesday, and Jarvis and initial ack enables barge-in
    const swiftSrc = readFileSync("app/WednesdayMenuBar.swift", "utf8");
    assert.match(swiftSrc, /"hey lucky"[\s\S]*"hey wednesday"[\s\S]*"hey jarvis"/);
    assert.match(swiftSrc, /speakReply\("Yes, I'm here\.", enableBargeIn: true\)/);
    assert.doesNotMatch(swiftSrc, /speakReply\("Yes, I'm here\.", enableBargeIn: false\)/);
    assert.match(swiftSrc, /taskGeneration:\s*UInt64\s*=\s*0/);
    assert.match(swiftSrc, /self\.taskGeneration == taskGen/);
    assert.match(swiftSrc, /private let sayProcessLock = NSLock\(\)/);
    assert.match(swiftSrc, /terminateActiveSayProcess\(\)/);
    assert.match(swiftSrc, /if self\.ensureAudioEngineRunning\(\), self\.interruptOnAnySpeech, self\.task == nil \{\s*self\.beginRecognitionTask\(\)/);
    assert.match(swiftSrc, /edgeTtsUnavailable\s*=\s*true/);
    assert.match(swiftSrc, /isEdgeTtsUnavailable/);

    // 2. Compile and run actual Swift SpeechTurnCoordinator across 6 consecutive interruptions + rearming
    const match = swiftSrc.match(/final class SpeechTurnCoordinator \{[\s\S]*?\n\}/);
    assert.ok(match, "SpeechTurnCoordinator class must exist in app/WednesdayMenuBar.swift");

    const dir = mkdtempSync(join(tmpdir(), "lucky-speech-coord-"));
    const testSwiftPath = join(dir, "speech_coord_test.swift");
    const testBinPath = join(dir, "speech_coord_test");
    const cacheDir = join(dir, "module-cache");

    const driver = `
import Foundation

${match[0]}

let coord = SpeechTurnCoordinator()

// 6 consecutive interruptions: stale turn finish must NEVER disarm the next turn
for turn in 1...6 {
  let gPrev = coord.beginSpeech()
  assert(coord.isCurrent(gPrev), "Turn \\(turn) must start current")
  assert(coord.interrupt(gen: gPrev), "Turn \\(turn) must interrupt")
  assert(!coord.isCurrent(gPrev))
  let gNext = coord.beginSpeech()
  assert(coord.isCurrent(gNext), "Next turn after interrupt \\(turn) must be armed")
  // Stale finish from interrupted gPrev must return isCurrent == false
  let staleFinish = coord.finishSpeech(gen: gPrev)
  assert(!staleFinish.isCurrent, "Stale turn \\(turn) must not disarm newer turn")
  assert(coord.isCurrent(gNext), "Newer turn must remain armed")
  let cleanFinish = coord.finishSpeech(gen: gNext)
  assert(cleanFinish.isCurrent && !cleanFinish.wasInterrupted)
}

// Cancel without overlap then rearm
let gCancel = coord.beginSpeech()
assert(coord.interrupt())
let finCancel = coord.finishSpeech(gen: gCancel)
assert(finCancel.isCurrent && finCancel.wasInterrupted)
let gAfterCancel = coord.beginSpeech()
assert(coord.isCurrent(gAfterCancel))

print("SWIFT_SPEECH_COORD_OK")
`;

    try {
      writeFileSync(testSwiftPath, driver, "utf8");
      execFileSync("swiftc", ["-module-cache-path", cacheDir, testSwiftPath, "-o", testBinPath], {
        encoding: "utf8",
        env: { ...process.env, CLANG_MODULE_CACHE_PATH: cacheDir }
      });
      const out = execFileSync(testBinPath, [], { encoding: "utf8" });
      assert.match(out, /SWIFT_SPEECH_COORD_OK/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 3. Verify 5+ consecutive interruptions in LuckySession + fresh Lucky/Wednesday/Jarvis wake activations + echo rejection
    let stopSpeechCalls = 0;
    const registry = new ActionRegistry();
    registry.register({
      name: "reply",
      description: "Reply",
      riskLevel: "safe",
      async execute(params) {
        return { ok: true, message: String(params["text"] ?? "") };
      }
    });

    const session = new LuckySession({
      brain: {
        name: "mock",
        async parse(input) {
          return [{ action: "reply", params: { text: `Reply: ${input}` } }];
        }
      },
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      screenContext: { async observe() { return { ok: true, activeApp: "", windowTitle: "", summary: "", screenMs: 0 }; } },
      onStopSpeech: () => {
        stopSpeechCalls += 1;
      }
    });
    session.start();

    for (let i = 1; i <= 6; i += 1) {
      const r = await session.handleUserInput(`question ${i}`);
      assert.equal(r.ok, true);
      session.interrupt(`interrupt ${i}`);
      assert.equal(session.getState(), "listening");
    }
    assert.equal(stopSpeechCalls, 6);

    for (const wake of ["Lucky", "Wednesday", "Jarvis"]) {
      const spoken = [];
      const daemon = new JarvisDaemon({
        assistant: new WednesdayAssistant({
          brain: {
            name: "mock",
            async parse(input) {
              return [{ action: "reply", params: { text: `Handled ${input}` } }];
            }
          },
          registry,
          safetyGuard: new SafetyGuard(async () => true),
          runCommand: async () => ({ code: 0, stdout: "", stderr: "" })
        }),
        listener: { async listenOnce() { return { text: "", mode: "whisper" }; } },
        speaker: {
          async speak(text) {
            spoken.push(text);
            return true;
          }
        },
        runCommand: async () => ({ code: 0, stdout: "", stderr: "" })
      });

      const ack = await daemon.processTranscript(wake);
      assert.equal(ack.triggered, true);
      assert.equal(spoken[0], "Yes, I'm here.");

      // Self-echo during follow-up window must not trigger
      const echo = await daemon.processTranscript("Yes, I'm here.");
      assert.equal(echo.triggered, false);

      const cmd = await daemon.processTranscript("explain recursion");
      assert.equal(cmd.triggered, true);
      assert.match(spoken[1] ?? "", /Handled explain recursion/);
    }
  });
});

describe("Stage A voice reliability fixes", () => {
  const swiftSrc = readFileSync(new URL("../app/WednesdayMenuBar.swift", import.meta.url), "utf8");

  it("returns listenSkydiveLoop to wake-word standby on empty timeout without killing session", () => {
    const loopStart = swiftSrc.indexOf("private func listenSkydiveLoop()");
    const envStart = swiftSrc.indexOf("private func envValue(", loopStart);
    assert.ok(loopStart !== -1 && envStart > loopStart);
    const loopBlock = swiftSrc.slice(loopStart, envStart);

    assert.match(loopBlock, /self\.enterStandbyPreservingSession\(\)/);
    assert.doesNotMatch(loopBlock, /else\s*\{\s*self\.listenSkydiveLoop\(\)\s*\}/);
    assert.match(loopBlock, /private func enterStandbyPreservingSession\(\)/);
    assert.match(loopBlock, /speechListener\.stop\(deliverResult:\s*false\)/);
    assert.match(loopBlock, /bargeInDetector\.stop\(\)/);
    assert.match(loopBlock, /isVoiceBusy\s*=\s*false/);
    assert.match(loopBlock, /isManualOrbActive\s*=\s*false/);
    assert.match(loopBlock, /orbController\.apply\(state:\s*"idle",\s*text:\s*""\)/);
    assert.match(loopBlock, /scheduleWakeWordResume\(delay:\s*0\.15\)/);
    assert.doesNotMatch(loopBlock, /stopSkydiveMode\(\)/);
    assert.doesNotMatch(loopBlock, /skydiveProcess\s*=\s*nil/);
  });

  it("prevents vadIdleTimer from cancelling bargeInDetector during TTS playback", () => {
    const resetStart = swiftSrc.indexOf("private func resetVadIdleTimer()");
    const finishStart = swiftSrc.indexOf("private func finishCurrentTask()", resetStart);
    assert.ok(resetStart !== -1 && finishStart > resetStart);
    const resetBlock = swiftSrc.slice(resetStart, finishStart);

    assert.match(resetBlock, /guard\s+!interruptOnAnySpeech\s+else\s*\{\s*return\s*\}/);
  });

  it("probes edge_tts availability during WarmTtsClient.warmUp()", () => {
    const probeStart = swiftSrc.indexOf("private func canImportEdgeTtsLocked(");
    const stopStart = swiftSrc.indexOf("func stop()", probeStart);
    assert.ok(probeStart !== -1 && stopStart > probeStart);
    const warmBlock = swiftSrc.slice(probeStart, stopStart);

    assert.match(warmBlock, /"-c",\s*"import edge_tts"/);
    assert.match(warmBlock, /canImportEdgeTtsLocked\(pythonPath:\s*py\)/);
    assert.match(warmBlock, /edgeTtsUnavailable\s*=\s*true/);
  });

  it("cancels pending delayed resumeWakeWordIfNeeded callbacks when active speech or commands start", () => {
    assert.match(swiftSrc, /pendingWakeResumeWorkItem:\s*DispatchWorkItem\?/);
    assert.match(swiftSrc, /wakeResumeGeneration:\s*UInt64\s*=\s*0/);
    assert.match(swiftSrc, /private func cancelPendingWakeWordResume\(\)/);
    assert.match(swiftSrc, /private func scheduleWakeWordResume\(delay:\s*TimeInterval\)/);
    assert.match(swiftSrc, /self\.wakeResumeGeneration\s*==\s*expectedGen/);
    assert.match(swiftSrc, /cancelCurrentActivity\(\)[\s\S]*?scheduleWakeWordResume\(delay:\s*0\.3\)/);
    assert.match(swiftSrc, /toggleCommandBar\(\)\s*\{\s*cancelPendingWakeWordResume\(\)/);
    assert.match(swiftSrc, /triggerVoiceCommand\(\)\s*\{\s*cancelPendingWakeWordResume\(\)/);
    assert.match(swiftSrc, /listenSkydiveLoop\(\)\s*\{[\s\S]*?cancelPendingWakeWordResume\(\)/);
    assert.match(swiftSrc, /executeCommand\(_ text: String, allowFollowUp: Bool\)\s*\{\s*cancelPendingWakeWordResume\(\)/);
  });

  it("sets orb to listening and uses 5s configurable LUCKY_FOLLOWUP_IDLE_MS in listenSkydiveLoop", () => {
    const loopStart = swiftSrc.indexOf("private func listenSkydiveLoop()");
    const envStart = swiftSrc.indexOf("private func envValue(", loopStart);
    assert.ok(loopStart !== -1 && envStart > loopStart);
    const loopBlock = swiftSrc.slice(loopStart, envStart);

    assert.match(loopBlock, /orbController\.apply\(state:\s*"listening",\s*text:\s*"Listening\.\.\."\)/);
    assert.match(loopBlock, /LUCKY_FOLLOWUP_IDLE_MS/);
    assert.match(loopBlock, /WEDNESDAY_FOLLOWUP_IDLE_MS/);
    assert.match(loopBlock, /5000\.0/);
    assert.match(loopBlock, /initialIdleSeconds:\s*followUpIdleSeconds/);
    assert.doesNotMatch(loopBlock, /initialIdleSeconds:\s*12\.0/);
  });

  it("chunks multi-sentence TTS playback, skips duplicate edgeBin CLI retry, and preserves interruption + say fallback", () => {
    assert.match(swiftSrc, /private func splitSpeechChunks\(_ text: String\) -> \[String\]/);
    const speakStart = swiftSrc.indexOf("private func speakReply(");
    const resumeStart = swiftSrc.indexOf("private func cancelPendingWakeWordResume(", speakStart);
    assert.ok(speakStart !== -1 && resumeStart > speakStart);
    const speakBlock = swiftSrc.slice(speakStart, resumeStart);

    assert.match(speakBlock, /splitSpeechChunks\(spoken\)/);
    assert.match(speakBlock, /for \(idx, chunk\) in chunks\.enumerated\(\)/);
    assert.match(speakBlock, /guard shouldContinue\(\) && !self\.isInterrupted else/);
    assert.match(speakBlock, /removeItem\(atPath:\s*chunkMp3\)/);
    assert.match(speakBlock, /\/usr\/bin\/say/);
    assert.doesNotMatch(speakBlock, /"--write-media=/);
  });

  it("unifies Wake Words, Option+M, Option+S, and Option+Space onto one shared Skydive session", () => {
    assert.doesNotMatch(swiftSrc, /private func listenLiveAndRun\(/);
    assert.match(swiftSrc, /private func ensureLuckySessionRunning\(\) -> Bool/);

    const toggleStart = swiftSrc.indexOf("@objc func toggleSkydiveMode()");
    const toggleEnd = swiftSrc.indexOf("@objc private func toggleSkydivePause()", toggleStart);
    assert.ok(toggleStart !== -1 && toggleEnd > toggleStart);
    const toggleBlock = swiftSrc.slice(toggleStart, toggleEnd);
    assert.match(toggleBlock, /ensureLuckySessionRunning\(\)/);
    assert.match(toggleBlock, /listenSkydiveLoop\(\)/);
    assert.doesNotMatch(toggleBlock, /stopSkydiveMode\(\)/);

    const trigStart = swiftSrc.indexOf("@objc func triggerVoiceCommand()");
    const trigEnd = swiftSrc.indexOf("private func pausePlayingMedia()", trigStart);
    assert.ok(trigStart !== -1 && trigEnd > trigStart);
    const trigBlock = swiftSrc.slice(trigStart, trigEnd);
    assert.match(trigBlock, /interruptActiveTurnForNewInput\(\)/);
    assert.match(trigBlock, /listenSkydiveLoop\(\)/);

    const wakeStart = swiftSrc.indexOf("private func resumeWakeWordIfNeeded()");
    const wakeEnd = swiftSrc.indexOf("@objc private func toggleWakeWord()", wakeStart);
    assert.ok(wakeStart !== -1 && wakeEnd > wakeStart);
    const wakeBlock = swiftSrc.slice(wakeStart, wakeEnd);
    assert.match(wakeBlock, /self\.listenSkydiveLoop\(\)/);
    assert.match(wakeBlock, /self\.executeCommand\(afterWake,\s*allowFollowUp:\s*true\)/);

    const execStart = swiftSrc.indexOf("private func executeCommand(");
    const execEnd = swiftSrc.indexOf("private func sanitizeReplyText(", execStart);
    assert.ok(execStart !== -1 && execEnd > execStart);
    const execBlock = swiftSrc.slice(execStart, execEnd);
    assert.match(execBlock, /ensureLuckySessionRunning\(\)/);
    assert.match(execBlock, /sendSkydiveMessage\(\["type":\s*"final",\s*"text":\s*text\]\)/);
  });

  it("adds 400ms bare-wake grace period, synchronous auth fast path, and arms barge-in before TTS dispatch", () => {
    const startIdx = swiftSrc.indexOf("  func start(\n    interruptOnAnySpeech:");
    const stopIdx = swiftSrc.indexOf("  func stop()", startIdx);
    assert.ok(startIdx !== -1 && stopIdx > startIdx);
    const detectorStartBlock = swiftSrc.slice(startIdx, stopIdx);
    assert.match(detectorStartBlock, /let authStatus = SFSpeechRecognizer\.authorizationStatus\(\)[\s\S]*?if authStatus == \.authorized/);

    const recogStart = swiftSrc.indexOf("private func beginRecognitionTask()");
    const recogEnd = swiftSrc.indexOf("private func matchAnyNonEchoInterrupt(", recogStart);
    assert.ok(recogStart !== -1 && recogEnd > recogStart);
    const recogBlock = swiftSrc.slice(recogStart, recogEnd);
    assert.match(recogBlock, /withTimeInterval:\s*0\.4,\s*repeats:\s*false/);
    assert.match(recogBlock, /self\.taskGeneration\s*==\s*taskGen/);

    const speakStart = swiftSrc.indexOf("private func speakReply(");
    const speakEnd = swiftSrc.indexOf("private func cancelPendingWakeWordResume(", speakStart);
    const speakBlock = swiftSrc.slice(speakStart, speakEnd);
    const bargeInPos = speakBlock.indexOf("self.bargeInDetector.start(");
    const globalDispatchPos = speakBlock.indexOf("DispatchQueue.global(qos: .userInitiated).async");
    assert.ok(bargeInPos !== -1 && globalDispatchPos !== -1 && bargeInPos < globalDispatchPos);
  });
});
