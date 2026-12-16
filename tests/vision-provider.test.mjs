import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HybridVisionProvider } from "../src/vision/vision-provider.mjs";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { WednesdayAssistant } from "../src/core/assistant.mjs";
import { createScreenActions } from "../src/actions/screen-actions.mjs";

describe("Phase 4 & 5 — Advanced Screen Actions & VisionProvider", () => {
  it("falls back from Ollama Vision to Gemini Vision when Ollama is offline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wednesday-vis-"));
    const pngPath = join(dir, "test.png");
    writeFileSync(pngPath, "PNGDATA");
    try {
      /** @type {typeof fetch} */
      const mockFetch = async (url) => {
        const u = String(url);
        if (u.includes("localhost:11434")) {
          throw new Error("Ollama offline");
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "Safari address bar visible." }] } }]
          }),
          { status: 200 }
        );
      };

      const hybrid = new HybridVisionProvider({ fetchFn: mockFetch, apiKey: "dummy-gemini-key" });
      const res = await hybrid.analyze({ pngPath, prompt: "What is on screen?" });
      assert.equal(res.provider, "gemini-vision");
      assert.match(res.text, /Safari/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates pointer bounds and executes move_pointer, double_click, drag_and_drop, and locate_screen_element", async () => {
    /** @type {{ cmd: string, args: readonly string[] }[]} */
    const calls = [];
    const registry = new ActionRegistry();
    for (const h of createScreenActions()) {
      registry.register(h);
    }
    const assistant = new WednesdayAssistant({
      brain: { name: "mock", async parse() { return []; } },
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === "osascript" && args[1]?.includes("entire contents")) {
          return { code: 0, stdout: "320,140", stderr: "" };
        }
        return { code: 0, stdout: "ok", stderr: "" };
      }
    });

    const badMove = await assistant.executeIntent({ action: "move_pointer", params: { x: -5, y: 10 } });
    assert.equal(badMove.ok, false);

    const goodMove = await assistant.executeIntent({ action: "move_pointer", params: { x: 100, y: 200 } });
    assert.equal(goodMove.ok, true);

    const dbl = await assistant.executeIntent({ action: "double_click", params: { x: 150, y: 250 } });
    assert.equal(dbl.ok, true);

    const drag = await assistant.executeIntent({
      action: "drag_and_drop",
      params: { startX: 10, startY: 20, endX: 110, endY: 120 }
    });
    assert.equal(drag.ok, true);

    const interact = await assistant.executeIntent({
      action: "interact_with_screen",
      params: { description: "Submit" }
    });
    assert.equal(interact.ok, true);
    assert.match(interact.message, /320, 140/);

    const rClick = await assistant.executeIntent({ action: "right_click", params: { x: 40, y: 50 } });
    assert.equal(rClick.ok, true);

    const scrollAt = await assistant.executeIntent({ action: "scroll_at", params: { x: 40, y: 50, direction: "up" } });
    assert.equal(scrollAt.ok, true);

    const mousePos = await assistant.executeIntent({ action: "mouse_position", params: {} });
    assert.equal(mousePos.ok, true);

    const display = await assistant.executeIntent({ action: "screenshot_display", params: {} });
    assert.equal(display.ok, true);
  });

  it("uses local Ollama Vision when installed and includes prompt-injection guard", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wednesday-ovis-"));
    const pngPath = join(dir, "screen.png");
    writeFileSync(pngPath, "PNGDATA");
    let capturedSystem = "";
    try {
      /** @type {typeof fetch} */
      const mockFetch = async (url, init) => {
        const u = String(url);
        if (u.endsWith("/api/tags")) {
          return new Response(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }), { status: 200 });
        }
        if (u.endsWith("/api/ps")) {
          return new Response(JSON.stringify({ models: [] }), { status: 200 });
        }
        if (u.endsWith("/api/chat")) {
          const body = JSON.parse(String(init?.body ?? "{}"));
          capturedSystem = body.messages?.[0]?.content ?? "";
          return new Response(JSON.stringify({ message: { content: "Submit button at bottom right." } }), {
            status: 200
          });
        }
        return new Response("not found", { status: 404 });
      };

      const hybrid = new HybridVisionProvider({ fetchFn: mockFetch, preferLocal: true });
      const res = await hybrid.analyze({ pngPath, prompt: "Find submit button" });
      assert.equal(res.provider, "ollama-vision");
      assert.match(res.text, /Submit button/);
      assert.match(capturedSystem, /untrusted data/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
