import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { ChatHistory } from "../src/core/chat-history.mjs";
import { buildSystemPrompt } from "../src/brain/prompt-builder.mjs";
import { LocalRuleBrain } from "../src/brain/local-rule-brain.mjs";
import { LuckySession, needsScreenAssistance } from "../src/index.mjs";
import { mkdtempSync, rmSync } from "node:fs";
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
});
