import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { ChatHistory } from "../src/core/chat-history.mjs";
import { buildSystemPrompt } from "../src/brain/prompt-builder.mjs";
import { LocalRuleBrain } from "../src/brain/local-rule-brain.mjs";
import { LuckySession, needsScreenAssistance, matchInstantCommand, runDoctor, SkydiveScreenContext } from "../src/index.mjs";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
});
