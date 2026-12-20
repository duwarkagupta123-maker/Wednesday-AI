import { describe, it } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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
      if (msg.cmd === "hello") {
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
      if (msg.cmd === "hello") {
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
      if (msg.cmd === "hello") {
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
});
