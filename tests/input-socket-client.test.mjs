import { describe, it } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { InputSocketClient, getDefaultInputSocketPath } from "../src/actions/input-socket-client.mjs";
import { createScreenActions } from "../src/actions/screen-actions.mjs";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { ExecutionLoop } from "../src/orchestration/execution-loop.mjs";
import { SkydiveScreenContext } from "../src/skydive/screen-stream.mjs";

/**
 * Start a real Unix domain socket test server with JSON-line framing.
 * @param {string} sockPath
 * @param {(msg: { id: number, cmd: string, params: Record<string, unknown> }, socket: net.Socket) => void} onMsg
 */
async function startMockServer(sockPath, onMsg) {
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          onMsg(JSON.parse(line), socket);
        }
        nl = buf.indexOf("\n");
      }
    });
  });
  await new Promise((resolve) => server.listen(sockPath, resolve));
  return server;
}

describe("InputSocketClient (Wednesday UDS)", () => {
  it("respects WEDNESDAY_INPUT_SOCKET env override", () => {
    const prev = process.env["WEDNESDAY_INPUT_SOCKET"];
    process.env["WEDNESDAY_INPUT_SOCKET"] = "/tmp/wednesday-custom-test.sock";
    try {
      assert.equal(getDefaultInputSocketPath(), "/tmp/wednesday-custom-test.sock");
      delete process.env["WEDNESDAY_INPUT_SOCKET"];
      assert.equal(getDefaultInputSocketPath(), join(homedir(), "Library", "Application Support", "Wednesday", "input.sock"));
    } finally {
      if (prev === undefined) {
        delete process.env["WEDNESDAY_INPUT_SOCKET"];
      } else {
        process.env["WEDNESDAY_INPUT_SOCKET"] = prev;
      }
    }
  });

  it("performs hello handshake, multiplexes concurrent ids, and handles partial-chunk reads without tagged fields", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wed-sock-"));
    const sockPath = join(dir, "input.sock");
    /** @type {string[]} */
    const seenCmds = [];

    const server = await startMockServer(sockPath, (msg, socket) => {
      seenCmds.push(msg.cmd);
      if (msg.cmd === "hello") {
        assert.equal(msg.params["protocol"], 1);
        assert.equal(msg.params["token"], "secret-tok");
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, message: "hello" })}\n`);
        return;
      }
      if (msg.cmd === "set_state") {
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, data: msg.params })}\n`);
        return;
      }
      if (msg.cmd === "mouse_position") {
        // Reply after display_info (out-of-order) in two partial chunks to test both multiplexing and buffering
        const full = `${JSON.stringify({ id: msg.id, ok: true, data: { x: 42, y: 84 } })}\n`;
        setTimeout(() => {
          socket.write(full.slice(0, 12));
          setTimeout(() => socket.write(full.slice(12)), 10);
        }, 15);
        return;
      }
      if (msg.cmd === "display_info") {
        socket.write(
          `${JSON.stringify({
            id: msg.id,
            ok: true,
            data: {
              main: { width: 1440, height: 900, scale: 2 },
              displays: [{ index: 0, x: 0, y: 0, width: 1440, height: 900, scale: 2 }]
            }
          })}\n`
        );
      }
    });

    const client = new InputSocketClient({ socketPath: sockPath, token: "secret-tok" });
    try {
      const [posRes, dispRes] = await Promise.all([
        client.request("mouse_position", {}),
        client.request("display_info", {})
      ]);
      assert.equal(posRes.ok, true);
      assert.deepEqual(posRes.data, { x: 42, y: 84 });
      assert.equal("tagged" in posRes, false);
      assert.equal("eventSourceUserData" in posRes, false);

      assert.equal(dispRes.ok, true);
      assert.equal(seenCmds[0], "hello");
      assert.equal(seenCmds.filter((c) => c === "hello").length, 1);

      const screenCtx = new SkydiveScreenContext({
        runCommand: async () => {
          throw new Error("swift -e should not be called when socket succeeds");
        },
        inputClient: client
      });
      const displays = await screenCtx.getDisplays();
      assert.equal(displays.length, 1);
      assert.equal(displays[0]?.width, 1440);
    } finally {
      client.close();
      await new Promise((r) => server.close(r));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to swift -e ONLY on pre-send unavailability (ENOENT or failed handshake), never on post-send timeout/error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wed-fb-"));
    const missingSock = join(dir, "missing.sock");
    let swiftCalls = 0;

    const registry = new ActionRegistry();
    const missingClient = new InputSocketClient({ socketPath: missingSock, token: "t" });
    for (const h of createScreenActions({ inputClient: missingClient })) {
      registry.register(h);
    }
    const loopMissing = new ExecutionLoop({
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async (cmd) => {
        if (cmd === "swift") {
          swiftCalls += 1;
          return { code: 0, stdout: "10,20", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      }
    });

    // 1) ENOENT -> pre-send fallback to swift -e
    const enRes = await loopMissing.executeIntent({ action: "mouse_position", params: {} });
    assert.equal(enRes.ok, true);
    assert.equal(swiftCalls, 1);
    missingClient.close();

    // 2) Bad handshake token -> pre-send fallback to swift -e
    const authSock = join(dir, "auth.sock");
    const authServer = await startMockServer(authSock, (msg, socket) => {
      if (msg.cmd === "hello") {
        socket.write(`${JSON.stringify({ id: msg.id, ok: false, message: "unauthorized" })}\n`);
      }
    });
    const badAuthClient = new InputSocketClient({ socketPath: authSock, token: "wrong" });
    const regAuth = new ActionRegistry();
    for (const h of createScreenActions({ inputClient: badAuthClient })) {
      regAuth.register(h);
    }
    const loopAuth = new ExecutionLoop({
      registry: regAuth,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async (cmd) => {
        if (cmd === "swift") {
          swiftCalls += 1;
          return { code: 0, stdout: "30,40", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      }
    });
    const authRes = await loopAuth.executeIntent({ action: "mouse_position", params: {} });
    assert.equal(authRes.ok, true);
    assert.equal(swiftCalls, 2);
    badAuthClient.close();
    await new Promise((r) => authServer.close(r));

    // 3) Post-send timeout -> must NOT fall back to swift -e
    const slowSock = join(dir, "slow.sock");
    const slowServer = await startMockServer(slowSock, (msg, socket) => {
      if (msg.cmd === "hello" || msg.cmd === "set_state") {
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, message: "ok" })}\n`);
      }
      // Intentionally do not reply to "click"
    });
    const slowClient = new InputSocketClient({ socketPath: slowSock, token: "t" });
    const directTimeout = await slowClient.request("click", { x: 10, y: 20 }, { timeoutMs: 40 });
    assert.equal(directTimeout.ok, false);
    assert.equal(directTimeout.fallback, false);

    // Also test via ExecutionLoop that swift -e is NOT invoked on post-send error
    const regSlow = new ActionRegistry();
    for (const h of createScreenActions({ inputClient: slowClient })) {
      regSlow.register(h);
    }
    const swiftBefore = swiftCalls;
    // Server returns ok:false for click -> no fallback
    slowClient.close();
    await new Promise((r) => slowServer.close(r));

    const errSock = join(dir, "err.sock");
    const errServer = await startMockServer(errSock, (msg, socket) => {
      if (msg.cmd === "hello" || msg.cmd === "set_state") {
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, message: "ok" })}\n`);
      } else {
        socket.write(`${JSON.stringify({ id: msg.id, ok: false, message: "accessibility_not_granted" })}\n`);
      }
    });
    const errClient = new InputSocketClient({ socketPath: errSock, token: "t" });
    const regErr = new ActionRegistry();
    for (const h of createScreenActions({ inputClient: errClient })) {
      regErr.register(h);
    }
    const loopErr = new ExecutionLoop({
      registry: regErr,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async (cmd) => {
        if (cmd === "swift") swiftCalls += 1;
        return { code: 0, stdout: "", stderr: "" };
      }
    });
    const errActionRes = await loopErr.executeIntent({ action: "move_pointer", params: { x: 10, y: 20 } });
    assert.equal(errActionRes.ok, false);
    assert.match(errActionRes.message, /accessibility_not_granted/);
    assert.equal(swiftCalls, swiftBefore);

    errClient.close();
    await new Promise((r) => errServer.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  it("aborts immediately on AbortSignal, sends cancel_all, and never executes or falls back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wed-abort-"));
    const sockPath = join(dir, "abort.sock");
    /** @type {string[]} */
    const cmds = [];
    let swiftCalls = 0;

    const server = await startMockServer(sockPath, (msg, socket) => {
      cmds.push(msg.cmd);
      if (msg.cmd === "hello" || msg.cmd === "set_state") {
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, message: "ok" })}\n`);
      }
    });

    const client = new InputSocketClient({ socketPath: sockPath, token: "t" });
    const registry = new ActionRegistry();
    for (const h of createScreenActions({ inputClient: client })) {
      registry.register(h);
    }
    const loop = new ExecutionLoop({
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async (cmd) => {
        if (cmd === "swift") swiftCalls += 1;
        return { code: 0, stdout: "", stderr: "" };
      }
    });

    try {
      const controller = new AbortController();
      const pending = loop.executeIntent(
        { action: "click_at", params: { x: 50, y: 60 } },
        { signal: controller.signal }
      );
      setTimeout(() => controller.abort(), 15);
      const res = await pending;
      assert.equal(res.ok, false);
      assert.match(res.message, /Cancelled/);
      assert.equal(swiftCalls, 0);

      await new Promise((r) => setTimeout(r, 25));
      assert.ok(cmds.includes("cancel_all"));

      // Pre-aborted signal never sends or falls back
      const preAborted = new AbortController();
      preAborted.abort();
      const preRes = await loop.executeIntent(
        { action: "move_pointer", params: { x: 10, y: 10 } },
        { signal: preAborted.signal }
      );
      assert.equal(preRes.ok, false);
      assert.equal(swiftCalls, 0);

      // Aborting during slow/stalled set_state interrupts wait immediately (<300ms) and never sends click
      const stallSock = join(dir, "stall-state.sock");
      /** @type {string[]} */
      const stallCmds = [];
      const stallServer = await startMockServer(stallSock, (msg, socket) => {
        stallCmds.push(msg.cmd);
        if (msg.cmd === "hello") {
          socket.write(`${JSON.stringify({ id: msg.id, ok: true, message: "ok" })}\n`);
        }
        // Intentionally stall set_state
      });
      const stallClient = new InputSocketClient({ socketPath: stallSock, token: "t" });
      const stallAbort = new AbortController();
      const t0 = Date.now();
      setTimeout(() => stallAbort.abort(), 15);
      const stallRes = await stallClient.request("click", { x: 10, y: 10 }, { signal: stallAbort.signal });
      const elapsed = Date.now() - t0;
      assert.equal(stallRes.aborted, true);
      assert.ok(elapsed < 400, `Expected quick abort during set_state, got ${elapsed}ms`);
      assert.equal(stallCmds.includes("click"), false);
      stallClient.close();
      await new Promise((r) => stallServer.close(r));
    } finally {
      client.close();
      await new Promise((r) => server.close(r));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces 500ms reconnect cooldown and reconnects after server restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wed-recon-"));
    const sockPath = join(dir, "recon.sock");
    let fakeNow = 1000;
    const client = new InputSocketClient({ socketPath: sockPath, token: "t", now: () => fakeNow });

    // Missing socket -> records failure at t=1000
    const first = await client.request("mouse_position", {});
    assert.equal(first.fallback, true);

    // Start server, but within 500ms cooldown it still skips reconnect
    const server = await startMockServer(sockPath, (msg, socket) => {
      if (msg.cmd === "hello") {
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, message: "ok" })}\n`);
      } else {
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, data: { x: 5, y: 6 } })}\n`);
      }
    });

    try {
      fakeNow = 1200;
      const cooled = await client.request("mouse_position", {});
      assert.equal(cooled.fallback, true);
      assert.match(cooled.message, /cooldown/i);

      // Advance past 500ms cooldown -> reconnects cleanly
      fakeNow = 1600;
      const okRes = await client.request("mouse_position", {});
      assert.equal(okRes.ok, true);
      assert.deepEqual(okRes.data, { x: 5, y: 6 });
    } finally {
      client.close();
      await new Promise((r) => server.close(r));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("routes id-less paused event without breaking pending requests and resumes only on explicit ensureTaskActive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wed-evt-"));
    const sockPath = join(dir, "evt.sock");
    let tokenVal = "tok-1";
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "input.token"), tokenVal, { mode: 0o600 });

    const server = await startMockServer(sockPath, (msg, socket) => {
      if (msg.cmd === "hello") {
        const ok = msg.params["token"] === tokenVal;
        socket.write(`${JSON.stringify({ id: msg.id, ok, message: ok ? "hello" : "unauthorized" })}\n`);
        return;
      }
      if (msg.cmd === "set_state") {
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, data: msg.params })}\n`);
        return;
      }
      if (msg.cmd === "mouse_position") {
        // Emit an id-less async event right before replying to the pending request
        socket.write(`${JSON.stringify({ event: "paused", reason: "user_input" })}\n`);
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, data: { x: 7, y: 8 } })}\n`);
        return;
      }
      socket.write(`${JSON.stringify({ id: msg.id, ok: true, data: {} })}\n`);
    });

    const client = new InputSocketClient({ socketPath: sockPath });
    /** @type {{ event: string, reason?: string }[]} */
    const seenEvents = [];
    client.onEvent((ev) => seenEvents.push(ev));

    try {
      const posRes = await client.request("mouse_position", {});
      assert.equal(posRes.ok, true);
      assert.deepEqual(posRes.data, { x: 7, y: 8 });
      assert.deepEqual(seenEvents, [{ event: "paused", reason: "user_input" }]);

      // Subsequent input command must be rejected locally as session_paused (no auto-resume!)
      const blockedMove = await client.request("move", { x: 10, y: 20 });
      assert.equal(blockedMove.ok, false);
      assert.equal(blockedMove.fallback, false);
      assert.equal(blockedMove.message, "session_paused");

      // Explicit task-scoped resume succeeds
      const resumed = await client.ensureTaskActive();
      assert.equal(resumed.ok, true);
      const okMove = await client.request("move", { x: 10, y: 20 });
      assert.equal(okMove.ok, true);

      // Rotate token file on disk and close client -> reconnect re-reads rotated token
      client.close();
      tokenVal = "tok-2-rotated";
      writeFileSync(join(dir, "input.token"), tokenVal, { mode: 0o600 });
      const afterRotate = await client.request("mouse_position", {});
      assert.equal(afterRotate.ok, true);
    } finally {
      client.close();
      await new Promise((r) => server.close(r));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces global production-socket tripwire and isolates uninjected callers from live sockets", async () => {
    const { PRODUCTION_INPUT_SOCKET_PATH } = await import("./support/no-prod-socket.mjs");
    assert.throws(
      () => net.createConnection(PRODUCTION_INPUT_SOCKET_PATH),
      /TEST ISOLATION VIOLATION/
    );

    const dir = mkdtempSync(join(tmpdir(), "wed-guard-"));
    const liveSock = join(dir, "input.sock");
    let socketConnections = 0;
    const liveServer = net.createServer((socket) => {
      socketConnections += 1;
      socket.on("data", (chunk) => {
        const lines = chunk.toString("utf8").split("\n").filter(Boolean);
        for (const l of lines) {
          const msg = JSON.parse(l);
          socket.write(`${JSON.stringify({ id: msg.id, ok: true, data: {} })}\n`);
        }
      });
    });
    await new Promise((resolve) => liveServer.listen(liveSock, resolve));

    const prevEnv = process.env["WEDNESDAY_INPUT_SOCKET"];
    process.env["WEDNESDAY_INPUT_SOCKET"] = liveSock;
    try {
      const swiftCalls = [];
      const mockRun = async (cmd, args) => {
        swiftCalls.push({ cmd, args });
        if (cmd === "swift" && String(args?.[1] ?? "").includes("CGDisplayBounds")) {
          return { code: 0, stdout: "0:0,0,1440x900@2.0\n", stderr: "" };
        }
        return { code: 0, stdout: "10,20", stderr: "" };
      };

      const registry = new ActionRegistry();
      for (const h of createScreenActions()) {
        registry.register(h);
      }
      const loop = new ExecutionLoop({
        registry,
        safetyGuard: new SafetyGuard(async () => true),
        runCommand: mockRun
      });

      const moveRes = await loop.executeIntent({ action: "move_pointer", params: { x: 10, y: 20 } });
      const clickRes = await loop.executeIntent({ action: "click_at", params: { x: 15, y: 25 } });
      const posRes = await loop.executeIntent({ action: "mouse_position", params: {} });
      const displays = await new SkydiveScreenContext({ runCommand: mockRun }).getDisplays();

      assert.equal(moveRes.ok, true);
      assert.equal(clickRes.ok, true);
      assert.equal(posRes.ok, true);
      assert.equal(displays.length, 1);
      assert.equal(socketConnections, 0, "uninjected unit tests must never open socket connections");
      assert.ok(swiftCalls.length >= 4);
    } finally {
      if (prevEnv === undefined) {
        delete process.env["WEDNESDAY_INPUT_SOCKET"];
      } else {
        process.env["WEDNESDAY_INPUT_SOCKET"] = prevEnv;
      }
      await new Promise((r) => liveServer.close(r));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces session gating, cancellation, and no-fallback-after-send for key and type_text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wed-sock-kbd-cli-"));
    const sockPath = join(dir, "kbd.sock");
    /** @type {{ cmd: string, params?: { state?: string, keyCode?: number, modifiers?: string[], text?: string } }[]} */
    const received = [];
    let stallKey = false;

    const server = await startMockServer(sockPath, (msg, socket) => {
      received.push(msg);
      if (msg.cmd === "hello" || msg.cmd === "set_state") {
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, message: "ok" })}\n`);
        return;
      }
      if ((msg.cmd === "key" || msg.cmd === "type_text") && !stallKey) {
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, message: "ok" })}\n`);
      }
    });

    const client = new InputSocketClient({ socketPath: sockPath, token: "tok" });
    const osascriptCalls = [];
    let swiftCalls = 0;
    const registry = new ActionRegistry();
    for (const h of createScreenActions({ inputClient: client })) {
      registry.register(h);
    }
    const loop = new ExecutionLoop({
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async (cmd, args) => {
        if (cmd === "swift") swiftCalls += 1;
        if (cmd === "pbpaste") return { code: 0, stdout: "saved-clip", stderr: "" };
        if (cmd === "osascript") osascriptCalls.push(args[1] ?? "");
        return { code: 0, stdout: "", stderr: "" };
      }
    });

    try {
      const k = await loop.executeIntent({ action: "press_key", params: { key: "cmd+c" } });
      assert.equal(k.ok, true);

      const t = await loop.executeIntent({ action: "type_text", params: { text: "hello" } });
      assert.equal(t.ok, true);

      // Hindi text uses clipboard + tagged Cmd+V over socket (no swift fallback)
      const h = await loop.executeIntent({ action: "type_text", params: { text: "नमस्ते" } });
      assert.equal(h.ok, true);
      assert.equal(swiftCalls, 0);
      assert.ok(osascriptCalls.some((s) => s.includes('set the clipboard to "नमस्ते"')));
      assert.ok(osascriptCalls.some((s) => s.includes('set the clipboard to "saved-clip"')));

      // Both key and type_text trigger set_state gating before execution
      assert.equal(received.some((m) => m.cmd === "set_state" && m.params?.state === "active"), true);
      assert.ok(received.find((m) => m.cmd === "key" && m.params?.keyCode === 8));
      assert.ok(received.find((m) => m.cmd === "type_text" && m.params?.text === "hello"));
      assert.ok(received.find((m) => m.cmd === "key" && m.params?.keyCode === 9));

      // Post-send stall/abort must never fall back to swift
      stallKey = true;
      const ac = new AbortController();
      const pending = loop.executeIntent({ action: "press_key", params: { key: "enter" } }, { signal: ac.signal });
      setTimeout(() => ac.abort(), 15);
      const aborted = await pending;
      assert.equal(aborted.ok, false);
      assert.match(aborted.message, /Cancelled/);
      assert.equal(swiftCalls, 0);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(received.some((m) => m.cmd === "cancel_all"), true);
    } finally {
      client.close();
      await new Promise((r) => server.close(r));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
