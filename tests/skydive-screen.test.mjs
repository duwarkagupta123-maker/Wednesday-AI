import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkydiveScreenContext } from "../src/skydive/screen-stream.mjs";

describe("Phase 2 (Skydive) — SkydiveScreenContext", () => {
  it("reuses fresh ScreenCaptureKit frame without invoking screencapture", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wednesday-sck-"));
    const livePath = join(dir, "live-frame.png");
    writeFileSync(livePath, "PNGFRAME");
    let screencaptureCalled = false;

    try {
      const ctx = new SkydiveScreenContext({
        liveFramePath: livePath,
        vision: {
          name: "mock-vision",
          async analyze() {
            return { text: "Chrome open with Search input.", provider: "mock-vision" };
          }
        },
        runCommand: async (cmd) => {
          if (cmd === "screencapture") {
            screencaptureCalled = true;
          }
          if (cmd === "osascript") {
            return { code: 0, stdout: "Google Chrome|YouTube", stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        }
      });

      const obs = await ctx.observe();
      assert.equal(obs.ok, true);
      assert.equal(obs.source, "screen_capture_kit");
      assert.equal(screencaptureCalled, false);
      assert.equal(obs.activeApp, "Google Chrome");
      assert.equal(obs.windowTitle, "YouTube");
      assert.ok(obs.screenMs >= 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles screencapture failure gracefully and parses multiple displays", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wednesday-sck-fail-"));
    try {
      const ctx = new SkydiveScreenContext({
        liveFramePath: join(dir, "missing.png"),
        runCommand: async (cmd) => {
          if (cmd === "screencapture") {
            return { code: 1, stdout: "", stderr: "Screen Recording permission required" };
          }
          if (cmd === "swift") {
            return { code: 0, stdout: "0:1470x956@2.0\n1:1920x1080@1.0\n", stderr: "" };
          }
          return { code: 0, stdout: "Finder|", stderr: "" };
        }
      });

      const obs = await ctx.observe();
      assert.equal(obs.ok, false);
      assert.match(obs.error ?? "", /Screen Recording/);

      const displays = await ctx.getDisplays();
      assert.equal(displays.length, 2);
      assert.equal(displays[0]?.scale, 2);
      assert.equal(displays[1]?.width, 1920);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
