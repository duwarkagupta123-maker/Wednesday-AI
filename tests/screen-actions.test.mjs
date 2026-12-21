import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { WednesdayAssistant } from "../src/core/assistant.mjs";
import { ExecutionLoop } from "../src/orchestration/execution-loop.mjs";
import { SkydiveSession } from "../src/skydive/skydive-session.mjs";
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
  it("types text and presses key shortcuts via tagged CoreGraphics events", async () => {
    const { assistant, calls } = createScreenHarness(true);

    const typed = await assistant.handleInput('likho hello "world"');
    assert.equal(typed[0]?.ok, true);
    assert.equal(calls[0]?.cmd, "swift");
    assert.match(calls[0]?.args[1] ?? "", /0x5745444E/);
    assert.match(calls[0]?.args[1] ?? "", /keyboardSetUnicodeString/);

    const pressed = await assistant.handleInput("copy");
    assert.equal(pressed[0]?.ok, true);
    assert.equal(calls[1]?.cmd, "swift");
    assert.match(calls[1]?.args[1] ?? "", /0x5745444E/);
    assert.match(calls[1]?.args[1] ?? "", /virtualKey: 55, keyDown: true/);
    assert.match(calls[1]?.args[1] ?? "", /virtualKey: 8, keyDown: true/);
    assert.match(calls[1]?.args[1] ?? "", /virtualKey: 8, keyDown: false/);
    assert.match(calls[1]?.args[1] ?? "", /virtualKey: 55, keyDown: false/);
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
    assert.equal(screen[0]?.ok, false);
    assert.equal(calls[1]?.cmd, "screencapture");
    assert.match(screen[0]?.message ?? "", /not seen/i);
  });

  it("blocks click_at when SafetyGuard declines", async () => {
    const { assistant, calls } = createScreenHarness(false);
    const res = await assistant.handleInput("click at 100 200");
    assert.equal(res[0]?.ok, false);
    assert.match(res[0]?.message ?? "", /Blocked by Safety Guard/);
    assert.equal(calls.length, 0);
  });

  it("prompts exactly once for top-level interact_with_screen and records parent + nested audit entries", async () => {
    let promptCount = 0;
    /** @type {{ cmd: string, args: readonly string[] }[]} */
    const calls = [];
    const registry = new ActionRegistry();
    for (const handler of createScreenActions()) {
      registry.register(handler);
    }
    const guard = new SafetyGuard(async () => {
      promptCount += 1;
      return true;
    });
    const loop = new ExecutionLoop({
      registry,
      safetyGuard: guard,
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === "osascript") {
          return { code: 0, stdout: "320,240", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      }
    });

    const res = await loop.executeIntent({
      action: "interact_with_screen",
      params: { description: "Submit" }
    });
    assert.equal(res.ok, true);
    assert.equal(promptCount, 1);
    assert.equal(calls.length, 2);

    const log = guard.getAuditLog();
    assert.deepEqual(
      log.map((e) => [e.action, e.allowed, e.reason]),
      [
        ["interact_with_screen", true, "Approved by user"],
        ["locate_screen_element", true, "Authorized via parent: interact_with_screen"],
        ["left_click", true, "Authorized via parent: interact_with_screen"],
        ["click_at", true, "Authorized via parent: left_click"]
      ]
    );
  });

  it("executes nothing when top-level interact_with_screen prompt is declined", async () => {
    let promptCount = 0;
    /** @type {{ cmd: string, args: readonly string[] }[]} */
    const calls = [];
    const registry = new ActionRegistry();
    for (const handler of createScreenActions()) {
      registry.register(handler);
    }
    const guard = new SafetyGuard(async () => {
      promptCount += 1;
      return false;
    });
    const loop = new ExecutionLoop({
      registry,
      safetyGuard: guard,
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args });
        return { code: 0, stdout: "", stderr: "" };
      }
    });

    const res = await loop.executeIntent({
      action: "interact_with_screen",
      params: { description: "Submit" }
    });
    assert.equal(res.ok, false);
    assert.match(res.message, /Blocked by Safety Guard/);
    assert.equal(promptCount, 1);
    assert.equal(calls.length, 0);
    assert.deepEqual(
      guard.getAuditLog().map((e) => [e.action, e.allowed, e.reason]),
      [["interact_with_screen", false, "Declined by user"]]
    );
  });

  it("shares ExecutionLoop single-prompt nested authorization inside SkydiveSession and validates unknown nested actions", async () => {
    let promptCount = 0;
    const registry = new ActionRegistry();
    for (const handler of createScreenActions()) {
      registry.register(handler);
    }
    const guard = new SafetyGuard(async () => {
      promptCount += 1;
      return true;
    });
    const session = new SkydiveSession({
      brain: {
        name: "mock",
        async parse() {
          return [{ action: "interact_with_screen", params: { description: "Save" } }];
        }
      },
      registry,
      safetyGuard: guard,
      runCommand: async (cmd) =>
        cmd === "osascript" ? { code: 0, stdout: "100,200", stderr: "" } : { code: 0, stdout: "", stderr: "" },
      screenContext: {
        async observe() {
          return { ok: true, activeApp: "Finder", windowTitle: "Save", summary: "Dialog", screenMs: 1 };
        }
      }
    });

    session.start();
    const res = await session.handleUserInput("click Save");
    assert.equal(res.ok, true);
    assert.equal(promptCount, 1);
    assert.equal(guard.getAuditLog().length, 4);

    const loop = new ExecutionLoop({
      registry,
      safetyGuard: guard,
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" })
    });
    const unknown = await loop.executeIntent(
      { action: "nonexistent_action", params: {} },
      { parentAuthorized: true, parentAction: "interact_with_screen" }
    );
    assert.equal(unknown.ok, false);
    assert.match(unknown.message, /Unknown action 'nonexistent_action'/);
  });

  it("requires confirmation for press_key('cmd+q') and allows harmless keys without prompting", async () => {
    let prompts = 0;
    const registry = new ActionRegistry();
    for (const handler of createScreenActions()) {
      registry.register(handler);
    }

    const denyLoop = new ExecutionLoop({
      registry,
      safetyGuard: new SafetyGuard(async () => {
        prompts += 1;
        return false;
      }),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" })
    });

    const quitDenied = await denyLoop.executeIntent({ action: "press_key", params: { key: "cmd+q" } });
    assert.equal(quitDenied.ok, false);
    assert.match(quitDenied.message, /Blocked by Safety Guard/);
    assert.equal(prompts, 1);

    const enterDenied = await denyLoop.executeIntent({ action: "press_key", params: { key: "enter" } });
    assert.equal(enterDenied.ok, false);
    assert.equal(prompts, 2);

    const plainSpaceDenied = await denyLoop.executeIntent({ action: "press_key", params: { key: "space" } });
    assert.equal(plainSpaceDenied.ok, false);
    assert.equal(prompts, 3);

    // Harmless keys do not prompt
    for (const params of [
      { key: "escape" },
      { key: "tab" },
      { key: "down" },
      { key: "page_up" },
      { key: "space", context: "media" }
    ]) {
      const okRes = await denyLoop.executeIntent({ action: "press_key", params });
      assert.equal(okRes.ok, true);
    }
    assert.equal(prompts, 3);
  });

  it("see_screen returns ok:false on vision failure/empty and ok:true when vision returns text", async () => {
    let visionText = "";
    const registry = new ActionRegistry();
    for (const handler of createScreenActions({
      vision: {
        async analyze() {
          if (visionText === "__THROW__") {
            throw new Error("Vision offline");
          }
          return { text: visionText, provider: "mock-vision" };
        }
      }
    })) {
      registry.register(handler);
    }
    const loop = new ExecutionLoop({
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async (cmd, args) => {
        if (cmd === "screencapture" && args[1]) {
          writeFileSync(args[1], "PNG");
        }
        return { code: 0, stdout: "", stderr: "" };
      }
    });

    const emptyRes = await loop.executeIntent({ action: "see_screen", params: {} });
    assert.equal(emptyRes.ok, false);
    assert.match(emptyRes.message, /not seen/i);

    visionText = "__THROW__";
    const errRes = await loop.executeIntent({ action: "see_screen", params: {} });
    assert.equal(errRes.ok, false);
    assert.match(errRes.message, /Vision offline/);

    visionText = "Terminal window is open.";
    const okRes = await loop.executeIntent({ action: "see_screen", params: {} });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.message, "Terminal window is open.");
  });

  it("locate_screen_element scales Retina/normalized coords and catches invalid vision JSON", async () => {
    let visionResponse = "{bad json";
    /** @type {string[]} */
    const cmds = [];
    const registry = new ActionRegistry();
    for (const handler of createScreenActions({
      vision: {
        async analyze() {
          return { text: visionResponse, provider: "mock-vision" };
        }
      }
    })) {
      registry.register(handler);
    }
    const loop = new ExecutionLoop({
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async (cmd, args) => {
        cmds.push(cmd);
        if (cmd === "osascript") {
          return { code: 1, stdout: "", stderr: "not found" };
        }
        if (cmd === "screencapture" && args[1]) {
          writeFileSync(args[1], "PNG");
        }
        if (cmd === "swift") {
          return { code: 0, stdout: "0:0,0,1440x900@2", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      }
    });

    const badJson = await loop.executeIntent({ action: "locate_screen_element", params: { description: "Submit" } });
    assert.equal(badJson.ok, false);
    assert.match(badJson.message, /invalid JSON/i);
    assert.ok(cmds.includes("sips"));

    // 0-1 normalized coordinates -> scaled to 1440x900
    visionResponse = JSON.stringify({ found: true, x: 0.5, y: 0.5 });
    const norm01 = await loop.executeIntent({ action: "locate_screen_element", params: { description: "Center" } });
    assert.equal(norm01.ok, true);
    assert.deepEqual(
      { x: (/** @type {{ x: number }} */ (norm01.data)).x, y: (/** @type {{ y: number }} */ (norm01.data)).y },
      { x: 720, y: 450 }
    );

    // 0-1000 normalized coordinates -> scaled to 1440x900
    visionResponse = JSON.stringify({ found: true, x: 500, y: 500, coordinateScale: 1000 });
    const norm1000 = await loop.executeIntent({ action: "locate_screen_element", params: { description: "Center1000" } });
    assert.equal(norm1000.ok, true);
    assert.deepEqual(
      { x: (/** @type {{ x: number }} */ (norm1000.data)).x, y: (/** @type {{ y: number }} */ (norm1000.data)).y },
      { x: 720, y: 450 }
    );
  });

  it("scroll_at returns move_pointer failure, click_at moves+sleeps, and drag_and_drop interpolates steps", async () => {
    /** @type {{ cmd: string, args: readonly string[] }[]} */
    const calls = [];
    let failMove = true;
    const registry = new ActionRegistry();
    for (const handler of createScreenActions()) {
      registry.register(handler);
    }
    const loop = new ExecutionLoop({
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args });
        if (failMove && cmd === "swift" && (args[1] ?? "").includes(".mouseMoved")) {
          return { code: 1, stdout: "", stderr: "move failed" };
        }
        return { code: 0, stdout: "", stderr: "" };
      }
    });

    const scrollFail = await loop.executeIntent({ action: "scroll_at", params: { x: 100, y: 100, direction: "down" } });
    assert.equal(scrollFail.ok, false);
    assert.match(scrollFail.message, /move failed/);
    assert.equal(calls.length, 1);

    failMove = false;
    calls.length = 0;
    const clicked = await loop.executeIntent({ action: "click_at", params: { x: 200, y: 300 } });
    assert.equal(clicked.ok, true);
    assert.match(calls[0]?.args[1] ?? "", /\.mouseMoved/);
    assert.match(calls[0]?.args[1] ?? "", /Thread\.sleep\(forTimeInterval:\s*0\.03\)/);

    calls.length = 0;
    const dragged = await loop.executeIntent({
      action: "drag_and_drop",
      params: { startX: 10, startY: 20, endX: 110, endY: 220 }
    });
    assert.equal(dragged.ok, true);
    assert.match(calls[0]?.args[1] ?? "", /for step in 1\.\.\.9/);
    assert.match(calls[0]?.args[1] ?? "", /Thread\.sleep\(forTimeInterval:\s*0\.015\)/);
  });

  it("type_text uses clipboard with tagged Cmd+V for Hindi/long text, restores clipboard on failure, and redacts secrets", async () => {
    /** @type {{ cmd: string, args: readonly string[] }[]} */
    const calls = [];
    let failPaste = false;
    const registry = new ActionRegistry();
    for (const handler of createScreenActions()) {
      registry.register(handler);
    }
    const loop = new ExecutionLoop({
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === "pbpaste") {
          return { code: 0, stdout: "original-clip", stderr: "" };
        }
        if (failPaste && cmd === "swift") {
          return { code: 1, stdout: "", stderr: "paste failed" };
        }
        return { code: 0, stdout: "", stderr: "" };
      }
    });

    const hindiRes = await loop.executeIntent({ action: "type_text", params: { text: "नमस्ते दुनिया" } });
    assert.equal(hindiRes.ok, true);
    assert.equal(calls[0]?.cmd, "pbpaste");
    assert.match(calls[1]?.args[1] ?? "", /set the clipboard to "नमस्ते दुनिया"/);
    assert.equal(calls[2]?.cmd, "swift");
    assert.match(calls[2]?.args[1] ?? "", /0x5745444E/);
    assert.match(calls[2]?.args[1] ?? "", /virtualKey: 9, keyDown: true/);
    assert.match(calls[3]?.args[1] ?? "", /set the clipboard to "original-clip"/);

    // Failure during tagged Cmd+V still restores original clipboard
    calls.length = 0;
    failPaste = true;
    const failRes = await loop.executeIntent({ action: "type_text", params: { text: "नमस्ते" } });
    assert.equal(failRes.ok, false);
    assert.match(calls[3]?.args[1] ?? "", /set the clipboard to "original-clip"/);
    failPaste = false;

    calls.length = 0;
    const secretRes = await loop.executeIntent({
      action: "type_text",
      params: { text: "my password is SuperSecretValue123456789012345" }
    });
    assert.equal(secretRes.ok, true);
    assert.doesNotMatch(secretRes.message, /SuperSecretValue/);
    assert.match(secretRes.message, /redacted/i);

    // Invalid or duplicate modifiers and unsupported keys fail validation without spawning swift
    calls.length = 0;
    for (const bad of ["foo+c", "cmd+command+c", "cmd+", "unknownkey"]) {
      const badRes = await loop.executeIntent({ action: "press_key", params: { key: bad } });
      assert.equal(badRes.ok, false);
    }
    assert.equal(calls.length, 0);
  });
});
