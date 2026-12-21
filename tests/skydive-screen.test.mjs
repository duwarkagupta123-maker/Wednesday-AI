import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  it("requests a fresh isolated on-demand capture file, preserves it through vision.analyze, cleans up only that file, handles concurrency and errors, and fails closed without screencapture fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wednesday-sck-verify-"));
    const livePath = join(dir, "live-stale.png");
    writeFileSync(livePath, "STALE_SHARED_LIVE_FRAME");
    let screencaptureCalls = 0;
    let seq = 0;
    /** @type {Array<{ cmd: string, params: Record<string, unknown> }>} */
    const sockRequests = [];
    /** @type {(params?: Record<string, unknown>) => any} */
    let nextReplyFactory = () => {
      seq += 1;
      const capPath = join(dir, `cap-${seq}.png`);
      writeFileSync(capPath, `FRESH_PNG_${seq}`);
      return {
        ok: true,
        fallback: false,
        message: "ok",
        data: {
          framePath: capPath,
          capturedAtHostMs: 50_020 + seq,
          minCaptureHostMs: 50_000,
          clock: "cm_host_time_ms",
          frameSeq: seq,
          transient: true
        }
      };
    };

    try {
      let seenDuringAnalyze = false;
      let analyzedPath = "";
      const ctx = new SkydiveScreenContext({
        liveFramePath: livePath,
        inputClient: /** @type {any} */ ({
          async request(cmd, params) {
            sockRequests.push({ cmd, params });
            return nextReplyFactory(params);
          }
        }),
        vision: {
          name: "mock-vision",
          async analyze({ pngPath }) {
            analyzedPath = pngPath;
            await new Promise((r) => setTimeout(r, 10));
            seenDuringAnalyze = existsSync(pngPath) && readFileSync(pngPath, "utf8").startsWith("FRESH_PNG_");
            return { text: `Find bar visible (${seq})`, provider: "mock-vision" };
          }
        },
        runCommand: async (cmd) => {
          if (cmd === "screencapture") {
            screencaptureCalls += 1;
            return { code: 0, stdout: "", stderr: "" };
          }
          if (cmd === "osascript") {
            return { code: 0, stdout: "TextEdit|Untitled", stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        }
      });

      // 1-5) Unique path returned, non-empty during vision.analyze(), removed afterward, shared livePath untouched, no screencapture
      const verified1 = await ctx.verifyActionOutcome({
        intent: { action: "type_text", params: { text: "abc" } },
        beforeApp: "TextEdit",
        beforeWindow: "Untitled",
        beforeSummary: "Empty TextEdit document"
      });
      assert.equal(verified1.status, "verified");
      assert.equal(sockRequests[0]?.cmd, "capture_screen");
      assert.equal(seenDuringAnalyze, true, "capture file must remain present throughout vision.analyze()");
      assert.notEqual(analyzedPath, livePath);
      assert.equal(existsSync(analyzedPath), false, "on-demand capture file must be deleted after analyze completes");
      assert.equal(existsSync(livePath), true, "shared live frame must remain untouched");
      assert.equal(readFileSync(livePath, "utf8"), "STALE_SHARED_LIVE_FRAME");
      assert.equal(screencaptureCalls, 0);

      // Subsequent on-demand capture gets a distinct unique file path
      const prevPath = analyzedPath;
      seenDuringAnalyze = false;
      const verified2 = await ctx.verifyActionOutcome({
        intent: { action: "type_text", params: { text: "def" } },
        beforeApp: "TextEdit",
        beforeWindow: "Untitled",
        beforeSummary: "Previous summary"
      });
      assert.equal(verified2.status, "verified");
      assert.notEqual(analyzedPath, prevPath);
      assert.equal(seenDuringAnalyze, true);
      assert.equal(existsSync(analyzedPath), false);
      assert.equal(existsSync(livePath), true);
      assert.equal(screencaptureCalls, 0);

      // 6) Concurrent on-demand captures use separate files and do not delete each other prematurely
      const concA = join(dir, "concurrent-a.png");
      const concB = join(dir, "concurrent-b.png");
      writeFileSync(concA, "CONC_A");
      writeFileSync(concB, "CONC_B");
      const seenConcurrent = { a: false, b: false };
      let concurrentCount = 0;

      const makeConcurrentCtx = (tag, targetPath, delayMs) =>
        new SkydiveScreenContext({
          liveFramePath: livePath,
          inputClient: /** @type {any} */ ({
            async request() {
              concurrentCount += 1;
              return {
                ok: true,
                fallback: false,
                message: "ok",
                data: {
                  framePath: targetPath,
                  capturedAtHostMs: 60_010 + concurrentCount,
                  minCaptureHostMs: 60_000,
                  clock: "cm_host_time_ms",
                  frameSeq: concurrentCount,
                  transient: true
                }
              };
            }
          }),
          vision: {
            name: "mock-vision",
            async analyze({ pngPath }) {
              await new Promise((r) => setTimeout(r, delayMs));
              seenConcurrent[tag] = existsSync(pngPath);
              return { text: `Concurrent ${tag}`, provider: "mock-vision" };
            }
          },
          runCommand: async (cmd) => {
            if (cmd === "screencapture") screencaptureCalls += 1;
            return { code: 0, stdout: "TextEdit|Untitled", stderr: "" };
          }
        });

      const [resA, resB] = await Promise.all([
        makeConcurrentCtx("a", concA, 5).verifyActionOutcome({
          intent: { action: "type_text", params: { text: "a" } },
          beforeApp: "Other",
          beforeWindow: "Other",
          beforeSummary: "Before"
        }),
        makeConcurrentCtx("b", concB, 30).verifyActionOutcome({
          intent: { action: "type_text", params: { text: "b" } },
          beforeApp: "Other",
          beforeWindow: "Other",
          beforeSummary: "Before"
        })
      ]);
      assert.equal(resA.status, "verified");
      assert.equal(resB.status, "verified");
      assert.equal(seenConcurrent.a, true);
      assert.equal(seenConcurrent.b, true, "fast request A cleanup must not delete slow request B capture file");
      assert.equal(existsSync(concA), false);
      assert.equal(existsSync(concB), false);
      assert.equal(existsSync(livePath), true);
      assert.equal(screencaptureCalls, 0);

      // 7) Analysis failure still triggers cleanup without deleting shared livePath
      const errPath = join(dir, "cap-err.png");
      writeFileSync(errPath, "ERR_CAP");
      const errCtx = new SkydiveScreenContext({
        liveFramePath: livePath,
        inputClient: /** @type {any} */ ({
          async request() {
            return {
              ok: true,
              fallback: false,
              message: "ok",
              data: {
                framePath: errPath,
                capturedAtHostMs: 70_010,
                minCaptureHostMs: 70_000,
                clock: "cm_host_time_ms",
                frameSeq: 9,
                transient: true
              }
            };
          }
        }),
        vision: {
          name: "failing-vision",
          async analyze() {
            throw new Error("vision boom");
          }
        },
        runCommand: async () => ({ code: 0, stdout: "TextEdit|Untitled", stderr: "" })
      });
      const errObs = await errCtx.observe({ requireFreshFrame: true });
      assert.equal(errObs.ok, true);
      assert.equal(existsSync(errPath), false, "transient file must still be cleaned up if vision.analyze throws");
      assert.equal(existsSync(livePath), true);

      // 8) Missing, empty, and stale timestamp captures fail closed (and clean invalid transient file) with zero screencapture fallback
      const missingPath = join(dir, "missing-cap.png");
      nextReplyFactory = () => ({
        ok: true,
        fallback: false,
        message: "ok",
        data: { framePath: missingPath, capturedAtHostMs: 50_020, minCaptureHostMs: 50_000, clock: "cm_host_time_ms", transient: true }
      });
      const missingRes = await ctx.verifyActionOutcome({
        intent: { action: "type_text", params: { text: "abc" } },
        beforeApp: "TextEdit",
        beforeWindow: "Untitled",
        beforeSummary: "Empty"
      });
      assert.equal(missingRes.status, "uncertain");
      assert.equal(screencaptureCalls, 0);

      const emptyPath = join(dir, "empty-cap.png");
      writeFileSync(emptyPath, "");
      nextReplyFactory = () => ({
        ok: true,
        fallback: false,
        message: "ok",
        data: { framePath: emptyPath, capturedAtHostMs: 50_020, minCaptureHostMs: 50_000, clock: "cm_host_time_ms", transient: true }
      });
      const emptyRes = await ctx.verifyActionOutcome({
        intent: { action: "type_text", params: { text: "abc" } },
        beforeApp: "TextEdit",
        beforeWindow: "Untitled",
        beforeSummary: "Empty"
      });
      assert.equal(emptyRes.status, "uncertain");
      assert.equal(existsSync(emptyPath), false);
      assert.equal(screencaptureCalls, 0);

      const staleCapPath = join(dir, "stale-cap.png");
      writeFileSync(staleCapPath, "STALE_CAP");
      nextReplyFactory = () => ({
        ok: true,
        fallback: false,
        message: "ok",
        data: {
          framePath: staleCapPath,
          capturedAtHostMs: 49_999,
          minCaptureHostMs: 50_000,
          clock: "cm_host_time_ms",
          frameSeq: 2,
          transient: true
        }
      });
      const staleRes = await ctx.verifyActionOutcome({
        intent: { action: "type_text", params: { text: "abc" } },
        beforeApp: "TextEdit",
        beforeWindow: "Untitled",
        beforeSummary: "Empty"
      });
      assert.equal(staleRes.status, "uncertain");
      assert.match(staleRes.reason, /stale or invalid/i);
      assert.equal(existsSync(staleCapPath), false);
      assert.equal(existsSync(livePath), true);
      assert.equal(screencaptureCalls, 0);

      // 9a) Delivered denial/timeout (fallback: false) returns uncertain with zero screencapture fallback
      for (const reason of ["screen_capture_denied", "screen_capture_timeout"]) {
        nextReplyFactory = () => ({ ok: false, fallback: false, message: reason });
        const denied = await ctx.verifyActionOutcome({
          intent: { action: "type_text", params: { text: "abc" } },
          beforeApp: "TextEdit",
          beforeWindow: "Untitled",
          beforeSummary: "Empty"
        });
        assert.equal(denied.status, "uncertain");
        assert.equal(denied.reason, reason);
        assert.equal(screencaptureCalls, 0);
      }

      // 9b) Pre-send socket unavailability (fallback: true) still falls back to screencapture CLI
      nextReplyFactory = () => ({ ok: false, fallback: true, message: "Socket unavailable" });
      const fallbackRes = await ctx.verifyActionOutcome({
        intent: { action: "type_text", params: { text: "abc" } },
        beforeApp: "TextEdit",
        beforeWindow: "Untitled",
        beforeSummary: "Empty"
      });
      assert.equal(screencaptureCalls, 1);
      assert.equal(fallbackRes.status, "uncertain");
      assert.equal(existsSync(livePath), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
