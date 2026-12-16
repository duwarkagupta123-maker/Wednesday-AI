import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { WednesdayAssistant } from "../src/core/assistant.mjs";
import { createScreenActions } from "../src/actions/screen-actions.mjs";
import { LocalRuleBrain } from "../src/brain/local-rule-brain.mjs";

function createScreenHarness(approveModerate = true) {
  /** @type {{ cmd: string, args: readonly string[] }[]} */
  const calls = [];
  const registry = new ActionRegistry();
  for (const handler of createScreenActions()) {
    registry.register(handler);
  }

  const assistant = new WednesdayAssistant({
    brain: new LocalRuleBrain(),
    registry,
    safetyGuard: new SafetyGuard(async () => approveModerate),
    runCommand: async (cmd, args) => {
      calls.push({ cmd, args });
      return { code: 0, stdout: "Google Chrome — YouTube", stderr: "" };
    }
  });

  return { assistant, calls };
}

describe("ScreenActions", () => {
  it("types text and presses key shortcuts via osascript", async () => {
    const { assistant, calls } = createScreenHarness(true);

    const typed = await assistant.handleInput('likho hello "world"');
    assert.equal(typed[0]?.ok, true);
    assert.equal(calls[0]?.cmd, "osascript");
    assert.match(calls[0]?.args[1] ?? "", /keystroke "hello \\"world\\""/);

    const pressed = await assistant.handleInput("copy");
    assert.equal(pressed[0]?.ok, true);
    assert.match(calls[1]?.args[1] ?? "", /keystroke "c" using \{command down\}/);
  });

  it("clicks and scrolls via swift CoreGraphics", async () => {
    const { assistant, calls } = createScreenHarness(true);

    const clicked = await assistant.handleInput("click at 500 300");
    assert.equal(clicked[0]?.ok, true);
    assert.equal(calls[0]?.cmd, "swift");
    assert.match(calls[0]?.args[1] ?? "", /CGPoint\(x: 500, y: 300\)/);

    const scrolled = await assistant.handleInput("neeche scroll kar");
    assert.equal(scrolled[0]?.ok, true);
    assert.equal(calls[1]?.cmd, "swift");
    assert.match(calls[1]?.args[1] ?? "", /wheel1: -5/);
  });

  it("reads active window and captures screen context", async () => {
    const { assistant, calls } = createScreenHarness(true);

    const win = await assistant.handleInput("active window");
    assert.equal(win[0]?.ok, true);
    assert.match(win[0]?.message ?? "", /Google Chrome/);

    const screen = await assistant.handleInput("screen par kya hai");
    assert.equal(screen[0]?.ok, true);
    assert.equal(calls[1]?.cmd, "screencapture");
  });

  it("blocks click_at when SafetyGuard declines", async () => {
    const { assistant, calls } = createScreenHarness(false);
    const res = await assistant.handleInput("click at 100 200");
    assert.equal(res[0]?.ok, false);
    assert.match(res[0]?.message ?? "", /Blocked by Safety Guard/);
    assert.equal(calls.length, 0);
  });
});
