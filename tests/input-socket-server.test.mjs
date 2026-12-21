import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import net from "node:net";
import { InputSocketClient } from "../src/actions/input-socket-client.mjs";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { ExecutionLoop } from "../src/orchestration/execution-loop.mjs";
import { ResultVerifier } from "../src/orchestration/result-verifier.mjs";
import { SkydiveScreenContext } from "../src/skydive/screen-stream.mjs";

const TEST_BIN = "/tmp/wednesday-input-test";
const SWIFT_SRC = resolve(process.cwd(), "app", "WednesdayMenuBar.swift");

function ensureTestBinary() {
  if (existsSync(TEST_BIN) && statSync(TEST_BIN).mtimeMs >= statSync(SWIFT_SRC).mtimeMs) {
    return;
  }
  const res = spawnSync(
    "swiftc",
    [
      "-DTESTING",
      "-module-cache-path",
      "/tmp/wednesday-swift-cache",
      "-framework",
      "Cocoa",
      "-framework",
      "WebKit",
      "-framework",
      "Speech",
      "-framework",
      "AVFoundation",
      "-framework",
      "ScreenCaptureKit",
      "-framework",
      "CoreMedia",
      "-framework",
      "CoreVideo",
      SWIFT_SRC,
      "-o",
      TEST_BIN
    ],
    { encoding: "utf8" }
  );
  if (res.status !== 0) {
    throw new Error(`Failed to compile Swift test binary: ${res.stderr}`);
  }
}

/**
 * Start the real Swift #if TESTING InputAutomationSocketServer binary.
 * @param {string} sockPath
 * @param {string} logPath
 * @param {string[]} [extraArgs]
 */
async function startSwiftTestServer(sockPath, logPath, extraArgs = []) {
  const proc = spawn(TEST_BIN, [sockPath, logPath, ...extraArgs], {
    stdio: ["ignore", "pipe", "pipe"]
  });
  await new Promise((resolveReady, rejectReady) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => rejectReady(new Error(`Server start timeout: ${err}`)), 5000);
    proc.stdout.on("data", (d) => {
      out += d.toString("utf8");
      if (out.includes("READY")) {
        clearTimeout(timer);
        resolveReady(undefined);
      }
    });
    proc.stderr.on("data", (d) => {
      err += d.toString("utf8");
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Server exited early (${code}): ${err}`));
    });
  });
  return proc;
}

function sendJson(sock, obj) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      sock.off("data", onData);
      reject(new Error(`Timeout waiting for id=${obj.id}`));
    }, 2500);
    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const parsed = JSON.parse(line);
          if (parsed.id === obj.id) {
            clearTimeout(timer);
            sock.off("data", onData);
            resolve(parsed);
            return;
          }
        }
        nl = buf.indexOf("\n");
      }
    };
    sock.on("data", onData);
    sock.write(`${JSON.stringify(obj)}\n`);
  });
}

describe("Wednesday Core Swift InputAutomationSocketServer (#if TESTING binary)", () => {
  it("enforces token/socket permissions, flock single-instance lock, per-connection state, limits, and cancel isolation", async () => {
    ensureTestBinary();
    const dir = mkdtempSync(join(tmpdir(), "wed-swift-"));
    const sockPath = join(dir, "input.sock");
    const tokenPath = join(dir, "input.token");
    const logPath = join(dir, "events.jsonl");

    const proc = await startSwiftTestServer(sockPath, logPath);
    try {
      // 1) Permissions check: dir 0700, token 0600, socket 0600
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      assert.equal(statSync(tokenPath).mode & 0o777, 0o600);
      assert.equal(statSync(sockPath).mode & 0o777, 0o600);
      const token = readFileSync(tokenPath, "utf8").trim();
      assert.equal(token.length, 64);

      // 2) Second instance must fail via flock without deleting socket/token
      const second = spawnSync(TEST_BIN, [sockPath, `${logPath}.2`], { encoding: "utf8" });
      assert.notEqual(second.status, 0);
      assert.equal(existsSync(sockPath), true);
      assert.equal(readFileSync(tokenPath, "utf8").trim(), token);

      // 3) Bad token rejected
      const badClient = new InputSocketClient({ socketPath: sockPath, token: "wrong-token" });
      const badRes = await badClient.request("mouse_position", {});
      assert.equal(badRes.fallback, true);
      badClient.close();

      // 4) Per-connection state: starts stopped, rejects stale seq, requires explicit set_state active
      const s1 = net.createConnection({ path: sockPath });
      await new Promise((r) => s1.once("connect", r));
      const h1 = await sendJson(s1, { id: 1, cmd: "hello", params: { protocol: 1, token } });
      assert.equal(h1.ok, true);

      const stoppedMove = await sendJson(s1, {
        id: 2,
        cmd: "move",
        params: { x: 100, y: 100, deadlineMs: Date.now() + 2000 }
      });
      assert.equal(stoppedMove.ok, false);
      assert.equal(stoppedMove.message, "session_stopped");

      const st1 = await sendJson(s1, { id: 3, cmd: "set_state", params: { state: "active", seq: 2 } });
      assert.equal(st1.ok, true);
      const staleSeq = await sendJson(s1, { id: 4, cmd: "set_state", params: { state: "paused", seq: 1 } });
      assert.equal(staleSeq.ok, false);
      assert.equal(staleSeq.message, "stale_state_seq");

      // Second connection must still start as stopped independently!
      const s2 = net.createConnection({ path: sockPath });
      await new Promise((r) => s2.once("connect", r));
      await sendJson(s2, { id: 1, cmd: "hello", params: { protocol: 1, token } });
      const s2Stopped = await sendJson(s2, {
        id: 2,
        cmd: "move",
        params: { x: 100, y: 100, deadlineMs: Date.now() + 2000 }
      });
      assert.equal(s2Stopped.message, "session_stopped");
      await sendJson(s2, { id: 3, cmd: "set_state", params: { state: "active", seq: 1 } });

      // 5) Limits: missing/expired deadline, out-of-bounds coord (never clamped!), excessive drag steps
      const noDeadline = await sendJson(s1, { id: 5, cmd: "move", params: { x: 100, y: 100 } });
      assert.equal(noDeadline.message, "invalid_params");
      const expired = await sendJson(s1, {
        id: 6,
        cmd: "move",
        params: { x: 100, y: 100, deadlineMs: Date.now() - 50 }
      });
      assert.equal(expired.message, "deadline_exceeded");
      const outOfBounds = await sendJson(s1, {
        id: 7,
        cmd: "move",
        params: { x: 999_999, y: 100, deadlineMs: Date.now() + 2000 }
      });
      assert.equal(outOfBounds.message, "invalid_params");
      const badSteps = await sendJson(s1, {
        id: 8,
        cmd: "drag",
        params: { startX: 10, startY: 10, endX: 50, endY: 50, steps: 99, deadlineMs: Date.now() + 2000 }
      });
      assert.equal(badSteps.message, "invalid_params");

      // 6) Per-connection cancel_all isolation + mouseUp defer guarantee during drag
      const dragPromise = sendJson(s1, {
        id: 10,
        cmd: "drag",
        params: { startX: 10, startY: 10, endX: 100, endY: 100, steps: 20, delayMs: 25, deadlineMs: Date.now() + 3000 }
      });
      await new Promise((r) => setTimeout(r, 40));
      const cancelAck = await sendJson(s1, { id: 11, cmd: "cancel_all", params: {} });
      assert.equal(cancelAck.ok, true);
      const dragRes = await dragPromise;
      assert.equal(dragRes.ok, false);
      assert.equal(dragRes.message, "cancelled");

      // s2 must NOT be cancelled by s1's cancel_all
      const s2Move = await sendJson(s2, {
        id: 4,
        cmd: "move",
        params: { x: 50, y: 50, deadlineMs: Date.now() + 2000 }
      });
      assert.equal(s2Move.ok, true);

      // 7) Verify recorded event log has matching mouseUp and tag 0x5745444E
      const events = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      const dragDowns = events.filter((e) => e.event === "mouseDown").length;
      const dragUps = events.filter((e) => e.event === "mouseUp").length;
      assert.equal(dragDowns, dragUps);
      assert.ok(events.every((e) => e.userData === 0x5745444e));

      // 8) Per-connection queue cap (16) -> 17th/18th queued commands return queue_full
      const queuePromises = [];
      for (let i = 20; i < 38; i += 1) {
        const dragParams =
          i === 20
            ? { startX: 10, startY: 10, endX: 30, endY: 30, steps: 5, delayMs: 40, deadlineMs: Date.now() + 3000 }
            : { startX: 10, startY: 10, endX: 30, endY: 30, steps: 1, delayMs: 0, deadlineMs: Date.now() + 3000 };
        queuePromises.push(sendJson(s1, { id: i, cmd: "drag", params: dragParams }));
      }
      const qResults = await Promise.all(queuePromises);
      assert.ok(qResults.some((r) => r.ok === false && r.message === "queue_full"));
      const rejectedIds = qResults
        .filter((r) => r.ok === false && r.message === "queue_full")
        .map((r) => r.id);
      assert.deepEqual(rejectedIds, [36, 37]);

      s1.destroy();
      s2.destroy();
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      // Verify clean shutdown removed socket and token file
      assert.equal(existsSync(sockPath), false);
      assert.equal(existsSync(tokenPath), false);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles disconnect mid-drag with matching mouseUp, stale cancel after reconnect, and display_info parity", async () => {
    ensureTestBinary();
    const dir = mkdtempSync(join(tmpdir(), "wed-disc-"));
    const sockPath = join(dir, "input.sock");
    const logPath = join(dir, "events.jsonl");

    const proc = await startSwiftTestServer(sockPath, logPath);
    try {
      const token = readFileSync(join(dir, "input.token"), "utf8").trim();

      // Disconnect mid-drag
      const s1 = net.createConnection({ path: sockPath });
      await new Promise((r) => s1.once("connect", r));
      await sendJson(s1, { id: 1, cmd: "hello", params: { protocol: 1, token } });
      await sendJson(s1, { id: 2, cmd: "set_state", params: { state: "active", seq: 1 } });
      s1.write(
        `${JSON.stringify({
          id: 3,
          cmd: "drag",
          params: { startX: 10, startY: 10, endX: 80, endY: 80, steps: 20, delayMs: 30, deadlineMs: Date.now() + 3000 }
        })}\n`
      );
      await new Promise((r) => setTimeout(r, 60));
      s1.destroy();
      await new Promise((r) => setTimeout(r, 120));

      const events = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      assert.equal(
        events.filter((e) => e.event === "mouseDown").length,
        events.filter((e) => e.event === "mouseUp").length
      );

      // New connection with id:2 must NOT be cancelled by old connection's history, and display_info works via InputSocketClient
      const client = new InputSocketClient({ socketPath: sockPath });
      const moveOk = await client.request("move", { x: 25, y: 25 });
      assert.equal(moveOk.ok, true);

      const screenCtx = new SkydiveScreenContext({
        runCommand: async () => ({ code: 1, stdout: "", stderr: "" }),
        inputClient: client
      });
      const displays = await screenCtx.getDisplays();
      assert.ok(displays.length >= 1);
      assert.ok(typeof displays[0]?.width === "number" && displays[0].width > 0);
      assert.ok(typeof displays[0]?.scale === "number" && displays[0].scale >= 1);

      client.close();
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats session_paused as hard stop in ExecutionLoop and ResultVerifier and handles id-less async events", async () => {
    const verifier = new ResultVerifier();
    const pauseCheck = verifier.verifyStep({
      intent: { action: "click_at", params: { x: 10, y: 20 } },
      result: { ok: false, message: "session_paused", data: { paused: true } },
      failureCounts: new Map()
    });
    assert.equal(pauseCheck.paused, true);
    assert.equal(pauseCheck.shouldReplan, false);

    let replanned = 0;
    const registry = new ActionRegistry();
    registry.register({
      name: "click_at",
      description: "click",
      riskLevel: "safe",
      async execute() {
        return { ok: false, message: "session_paused", data: { paused: true } };
      }
    });
    registry.register({
      name: "move_pointer",
      description: "move",
      riskLevel: "safe",
      async execute() {
        return { ok: true, message: "moved" };
      }
    });
    const loop = new ExecutionLoop({
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" })
    });
    const out = await loop.run(
      [
        { action: "click_at", params: { x: 10, y: 20 } },
        { action: "move_pointer", params: { x: 30, y: 40 } }
      ],
      async () => {
        replanned += 1;
        return [{ action: "move_pointer", params: { x: 1, y: 1 } }];
      }
    );
    assert.equal(replanned, 0);
    assert.equal(out.stepsExecuted, 1);
    assert.equal(out.results[0]?.message, "session_paused");
  });

  it("Phase 1.1: FD-reuse race and blocked-writer unblock self-test passes", () => {
    ensureTestBinary();
    const res = spawnSync(TEST_BIN, ["--self-test-fd-race"], { encoding: "utf8" });
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
  });

  it("Phase 1.1a: concurrent close from two threads claims once-only atomic closeInitiated flag", () => {
    ensureTestBinary();
    const res = spawnSync(TEST_BIN, ["--self-test-concurrent-close"], { encoding: "utf8" });
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
  });

  it("Phase 1.1b: repeated close never calls shutdown or close on reused FD", () => {
    ensureTestBinary();
    const res = spawnSync(TEST_BIN, ["--self-test-repeated-close"], { encoding: "utf8" });
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
  });

  it("Phase 1.1c: close while writer is blocked unblocks via shutdown(SHUT_RDWR) cleanly", () => {
    ensureTestBinary();
    const res = spawnSync(TEST_BIN, ["--self-test-blocked-writer-close"], { encoding: "utf8" });
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
  });

  it("Phase 1.2: rejects repeated hello with already_authenticated without undoing cancellation, state, or seq", async () => {
    ensureTestBinary();
    const dir = mkdtempSync(join(tmpdir(), "wed-sock-p1-hello-"));
    const sockPath = join(dir, "input.sock");
    const tokenPath = join(dir, "input.token");
    const logPath = join(dir, "events.jsonl");
    const proc = await startSwiftTestServer(sockPath, logPath);
    try {
      const token = readFileSync(tokenPath, "utf8").trim();
      const sock = await new Promise((resolveConn, rejectConn) => {
        const c = net.createConnection({ path: sockPath }, () => resolveConn(c));
        c.once("error", rejectConn);
      });
      const hello1 = await sendJson(sock, { id: 1, cmd: "hello", params: { protocol: 1, token } });
      assert.equal(hello1.ok, true);

      const s1 = await sendJson(sock, { id: 2, cmd: "set_state", params: { state: "active", seq: 1 } });
      assert.equal(s1.ok, true);

      // Queue a slow drag (id=3) and a queued follow-up move (id=4), then cancel_all (id=5) and send repeated hello (id=6).
      const dragP = sendJson(sock, {
        id: 3,
        cmd: "drag",
        params: { startX: 20, startY: 20, endX: 120, endY: 120, steps: 10, delayMs: 25, deadlineMs: Date.now() + 3000 }
      });
      const queuedMoveP = sendJson(sock, {
        id: 4,
        cmd: "move",
        params: { x: 80, y: 90, deadlineMs: Date.now() + 3000 }
      });
      const cancelP = sendJson(sock, { id: 5, cmd: "cancel_all", params: {} });
      const hello2 = await sendJson(sock, { id: 6, cmd: "hello", params: { protocol: 1, token } });
      assert.equal(hello2.ok, false);
      assert.equal(hello2.message, "already_authenticated");

      const [cancelRes, queuedMoveRes, dragRes] = await Promise.all([cancelP, queuedMoveP, dragP]);
      assert.equal(cancelRes.ok, true);
      assert.equal(queuedMoveRes.ok, false);
      assert.equal(queuedMoveRes.message, "cancelled");
      assert.ok(dragRes.message === "cancelled" || dragRes.ok === true);

      // Repeated hello must NOT reset active state or _stateSeq
      const staleSeq = await sendJson(sock, { id: 7, cmd: "set_state", params: { state: "paused", seq: 1 } });
      assert.equal(staleSeq.ok, false);
      assert.equal(staleSeq.message, "stale_state_seq");

      const moveOk = await sendJson(sock, {
        id: 8,
        cmd: "move",
        params: { x: 50, y: 60, deadlineMs: Date.now() + 2000 }
      });
      assert.equal(moveOk.ok, true);
      sock.destroy();
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Phase 1.3: closes connection cleanly on timed-out write without blocking later clients", async () => {
    ensureTestBinary();
    const dir = mkdtempSync(join(tmpdir(), "wed-sock-p1-wto-"));
    const sockPath = join(dir, "input.sock");
    const tokenPath = join(dir, "input.token");
    const logPath = join(dir, "events.jsonl");
    const bigDisplays = Array.from({ length: 1200 }, (_, i) => ({
      index: i,
      displayId: i + 1,
      isMain: i === 0,
      x: i * 100,
      y: 0,
      width: 1920,
      height: 1080,
      scale: 2.0,
      note: "padding_to_fill_socket_send_buffer_for_deterministic_write_timeout_test_0123456789abcdef"
    }));
    const proc = await startSwiftTestServer(sockPath, logPath, [
      "--write-timeout-ms=80",
      `--fixture-displays=${JSON.stringify(bigDisplays)}`,
      "--fixture-main-id=1"
    ]);
    try {
      const token = readFileSync(tokenPath, "utf8").trim();
      const slowSock = await new Promise((resolveConn, rejectConn) => {
        const c = net.createConnection({ path: sockPath }, () => resolveConn(c));
        c.once("error", rejectConn);
      });
      const helloSlow = await sendJson(slowSock, { id: 1, cmd: "hello", params: { protocol: 1, token } });
      assert.equal(helloSlow.ok, true);

      // Pause reading so kernel UDS buffers fill during large display_info replies.
      slowSock.pause();
      const closedPromise = new Promise((resolveClosed) => {
        slowSock.once("close", () => resolveClosed(true));
        slowSock.once("error", () => resolveClosed(true));
      });
      for (let i = 2; i < 10; i += 1) {
        if (slowSock.destroyed) break;
        slowSock.write(`${JSON.stringify({ id: i, cmd: "display_info", params: {} })}\n`);
      }
      // Probe periodically without arbitrary fixed delays: as soon as server closes the fd on 80ms write timeout, write fails/closes.
      const probeTimer = setInterval(() => {
        if (!slowSock.destroyed && slowSock.writable) {
          try {
            slowSock.write('{"id":999,"cmd":"mouse_position","params":{}}\n');
          } catch {
            // ignore synchronous write error; close listener handles it
          }
        }
      }, 40);
      let closed = false;
      try {
        closed = await Promise.race([
          closedPromise,
          new Promise((r) => setTimeout(() => r(false), 2500))
        ]);
      } finally {
        clearInterval(probeTimer);
      }
      assert.equal(closed, true, "server must close connection after write timeout");

      // A healthy second client must remain completely responsive
      const client2 = new InputSocketClient({ socketPath: sockPath, token });
      const pos = await client2.request("mouse_position", {});
      assert.equal(pos.ok, true);
      client2.close();
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Phase 1.4: reconciles set_state seq across Node client, stale seq rejection, and reconnect reset", async () => {
    ensureTestBinary();
    const dir = mkdtempSync(join(tmpdir(), "wed-sock-p1-seq-"));
    const sockPath = join(dir, "input.sock");
    const tokenPath = join(dir, "input.token");
    const logPath = join(dir, "events.jsonl");
    const proc = await startSwiftTestServer(sockPath, logPath);
    const seenSeqs = [];
    const origWrite = net.Socket.prototype.write;
    net.Socket.prototype.write = function patchedWrite(chunk, ...rest) {
      const str = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      for (const line of str.split("\n")) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.cmd === "set_state" && typeof msg.params?.seq === "number") {
            seenSeqs.push(msg.params.seq);
          }
        } catch {
          // ignore non-JSON writes
        }
      }
      return origWrite.call(this, chunk, ...rest);
    };
    try {
      const token = readFileSync(tokenPath, "utf8").trim();
      const client = new InputSocketClient({ socketPath: sockPath, token });
      const res1 = await client.request("move", { x: 10, y: 20 });
      assert.equal(res1.ok, true);
      await client.setSessionState("paused");
      await client.setSessionState("active");

      // Drop socket and reconnect: Node #stateSeq must reset to 0 and start again at seq=1
      client.close();
      const res2 = await client.request("move", { x: 30, y: 40 });
      assert.equal(res2.ok, true);
      client.close();
      assert.deepEqual(seenSeqs, [1, 2, 3, 1]);

      // Raw socket verification: server starts at _stateSeq=0, accepts seq=1, rejects <= current
      const raw = await new Promise((resolveConn, rejectConn) => {
        const c = net.createConnection({ path: sockPath }, () => resolveConn(c));
        c.once("error", rejectConn);
      });
      await sendJson(raw, { id: 1, cmd: "hello", params: { protocol: 1, token } });
      const seq1 = await sendJson(raw, { id: 2, cmd: "set_state", params: { state: "active", seq: 1 } });
      assert.equal(seq1.ok, true);
      const dupSeq1 = await sendJson(raw, { id: 3, cmd: "set_state", params: { state: "paused", seq: 1 } });
      assert.equal(dupSeq1.ok, false);
      assert.equal(dupSeq1.message, "stale_state_seq");
      const seq2 = await sendJson(raw, { id: 4, cmd: "set_state", params: { state: "paused", seq: 2 } });
      assert.equal(seq2.ok, true);
      raw.destroy();
    } finally {
      net.Socket.prototype.write = origWrite;
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Phase 1.5: sets FD_CLOEXEC/O_CLOEXEC on lock, listen, and client sockets", () => {
    ensureTestBinary();
    const dir = mkdtempSync(join(tmpdir(), "wed-sock-p1-cloexec-"));
    chmodSync(dir, 0o700);
    try {
      const res = spawnSync(TEST_BIN, ["--self-test-cloexec", `--dir=${dir}`], { encoding: "utf8" });
      assert.equal(
        res.status,
        0,
        `status=${res.status}, signal=${res.signal}, error=${res.error?.message ?? "none"}, stderr=${res.stderr}`
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Phase 1.6: handles lock retry (<1s release), persistent lockHeld exit (code 10), and non-lock startup failure", async () => {
    ensureTestBinary();
    const dir = mkdtempSync(join(tmpdir(), "wed-sock-p1-lock-"));
    const sockPath = join(dir, "input.sock");
    const tokenPath = join(dir, "input.token");
    const logPath = join(dir, "events.jsonl");

    // 1. Persistent lock held >1s exits cleanly with code 10 and preserves first token
    const proc1 = await startSwiftTestServer(sockPath, logPath);
    try {
      const tokenBefore = readFileSync(tokenPath, "utf8");
      const dup = spawnSync(TEST_BIN, [sockPath, join(dir, "ev2.jsonl")], { encoding: "utf8" });
      assert.equal(dup.status, 10, `expected exit 10 on lockHeld, got ${dup.status}: ${dup.stderr}`);
      assert.equal(readFileSync(tokenPath, "utf8"), tokenBefore);
      assert.equal(existsSync(sockPath), true);
    } finally {
      proc1.kill("SIGTERM");
      await new Promise((r) => proc1.once("exit", r));
    }

    // 2. Lock released within 1s retry window (~200ms) allows second instance to start READY
    const holder = await startSwiftTestServer(sockPath, logPath);
    setTimeout(() => holder.kill("SIGTERM"), 200);
    const proc2 = await startSwiftTestServer(sockPath, join(dir, "ev3.jsonl"));
    try {
      assert.equal(existsSync(sockPath), true);
    } finally {
      proc2.kill("SIGTERM");
      await new Promise((r) => proc2.once("exit", r));
    }

    // 3. Non-lock startup failure (parent is a regular file, not a directory) fails cleanly with code 1
    const blockerFile = join(dir, "not-a-dir");
    writeFileSync(blockerFile, "x", "utf8");
    const bad = spawnSync(TEST_BIN, [join(blockerFile, "input.sock"), join(dir, "ev4.jsonl")], { encoding: "utf8" });
    assert.equal(bad.status, 1, `expected exit 1 on failed startup, got ${bad.status}: ${bad.stderr}`);

    // Verify menu bar app distinguishes .lockHeld vs .failed without silently claiming active
    const swiftText = readFileSync(SWIFT_SRC, "utf8");
    assert.match(swiftText, /case \.lockHeld:[\s\S]*?NSApplication\.shared\.terminate/);
    assert.match(swiftText, /case \.failed\(let reason\):[\s\S]*?Input helper unavailable/);

    rmSync(dir, { recursive: true, force: true });
  });

  it("Phase 1.7: display_info selects CGMainDisplayID even when non-main is first and matches CoreGraphics ScreenContext fallback", async () => {
    ensureTestBinary();
    const dir = mkdtempSync(join(tmpdir(), "wed-sock-p1-disp-"));
    const sockPath = join(dir, "input.sock");
    const tokenPath = join(dir, "input.token");
    const logPath = join(dir, "events.jsonl");
    const fixture = [
      { index: 0, displayId: 11, isMain: false, x: -1920, y: 0, width: 1920, height: 1080, scale: 1.0 },
      { index: 1, displayId: 2, isMain: true, x: 0, y: 0, width: 1440, height: 900, scale: 2.0 }
    ];
    const proc = await startSwiftTestServer(sockPath, logPath, [
      `--fixture-displays=${JSON.stringify(fixture)}`,
      "--fixture-main-id=2"
    ]);
    try {
      const token = readFileSync(tokenPath, "utf8").trim();
      const client = new InputSocketClient({ socketPath: sockPath, token });
      const res = await client.request("display_info", {});
      assert.equal(res.ok, true);
      assert.equal(res.data?.main?.displayId, 2);
      assert.equal(res.data?.main?.width, 1440);
      assert.equal(res.data?.main?.scale, 2.0);
      client.close();
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      rmSync(dir, { recursive: true, force: true });
    }

    // Live hardware parity check when run without fixture: Swift display_info matches Node CoreGraphics fallback
    const dirLive = mkdtempSync(join(tmpdir(), "wed-sock-p1-disp-live-"));
    const sockLive = join(dirLive, "input.sock");
    const tokenLive = join(dirLive, "input.token");
    const logLive = join(dirLive, "events.jsonl");
    const procLive = await startSwiftTestServer(sockLive, logLive);
    try {
      const tokenL = readFileSync(tokenLive, "utf8").trim();
      const clientLive = new InputSocketClient({ socketPath: sockLive, token: tokenL });
      const swiftResp = await clientLive.request("display_info", {});
      assert.equal(swiftResp.ok, true);
      clientLive.close();

      const { createSystemCommandRunner } = await import("../src/core/command-runner.mjs");
      const sysRunner = createSystemCommandRunner();
      const nodeCtx = new SkydiveScreenContext({
        runCommand: (cmd, args, timeoutMs, signal) => sysRunner(cmd, args, Math.max(timeoutMs ?? 0, 20_000), signal)
      });
      const nodeDisplays = await nodeCtx.getDisplays();
      const swiftDisplays = swiftResp.data?.displays ?? [];
      const swiftMain = swiftResp.data?.main;
      assert.ok(nodeDisplays.length >= 1 && swiftMain);
      assert.equal(nodeDisplays.length, swiftDisplays.length);
      for (let i = 0; i < swiftDisplays.length; i += 1) {
        assert.equal(nodeDisplays[i].index, swiftDisplays[i].index);
        assert.equal(nodeDisplays[i].x, swiftDisplays[i].x);
        assert.equal(nodeDisplays[i].y, swiftDisplays[i].y);
        assert.equal(nodeDisplays[i].width, swiftDisplays[i].width);
        assert.equal(nodeDisplays[i].height, swiftDisplays[i].height);
        assert.equal(nodeDisplays[i].scale, swiftDisplays[i].scale);
      }
    } finally {
      procLive.kill("SIGTERM");
      await new Promise((r) => procLive.once("exit", r));
      rmSync(dirLive, { recursive: true, force: true });
    }
  });

  it("Phase 1.8: drag waits >= 30ms between initial move and mouseDown and enforces deadline after settle", async () => {
    ensureTestBinary();
    const dir = mkdtempSync(join(tmpdir(), "wed-sock-p1-drag-"));
    const sockPath = join(dir, "input.sock");
    const tokenPath = join(dir, "input.token");
    const logPath = join(dir, "events.jsonl");
    const proc = await startSwiftTestServer(sockPath, logPath);
    try {
      const token = readFileSync(tokenPath, "utf8").trim();
      const client = new InputSocketClient({ socketPath: sockPath, token });
      const dragRes = await client.request("drag", {
        startX: 100,
        startY: 100,
        endX: 300,
        endY: 250,
        steps: 6,
        delayMs: 15
      });
      assert.equal(dragRes.ok, true);

      const events = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      const moveEv = events.find((e) => e.event === "move");
      const downEv = events.find((e) => e.event === "mouseDown");
      const upEv = events.find((e) => e.event === "mouseUp");
      assert.ok(moveEv && downEv && upEv);
      const settleMs = downEv.tMs - moveEv.tMs;
      assert.ok(settleMs >= 25, `Expected >=25ms settle delay between move and mouseDown, got ${settleMs}ms`);

      // A drag whose deadline expires during the 30ms settle must abort before posting mouseDown
      const countBefore = events.filter((e) => e.event === "mouseDown").length;
      const expiredDrag = await client.request(
        "drag",
        { startX: 100, startY: 100, endX: 200, endY: 200, steps: 4, delayMs: 10, deadlineMs: Date.now() + 15 },
        { timeoutMs: 2000 }
      );
      assert.equal(expiredDrag.ok, false);
      assert.equal(expiredDrag.message, "deadline_exceeded");
      const eventsAfter = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      assert.equal(eventsAfter.filter((e) => e.event === "mouseDown").length, countBefore);
      client.close();
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Phase 1.9: appends 0600 input-audit.log without tokens and rotates when size-capped", async () => {
    ensureTestBinary();
    const dir = mkdtempSync(join(tmpdir(), "wed-sock-p1-audit-"));
    const sockPath = join(dir, "input.sock");
    const tokenPath = join(dir, "input.token");
    const logPath = join(dir, "events.jsonl");
    const auditPath = join(dir, "input-audit.log");
    const auditRotatePath = join(dir, "input-audit.log.1");
    const proc = await startSwiftTestServer(sockPath, logPath, ["--audit-max-bytes=180"]);
    try {
      const token = readFileSync(tokenPath, "utf8").trim();
      const client = new InputSocketClient({ socketPath: sockPath, token });

      // Non-input queries must NOT write to input-audit.log
      const pos = await client.request("mouse_position", {});
      assert.equal(pos.ok, true);
      assert.equal(existsSync(auditPath), false);

      // Executed input commands append 0600 lines and rotate cleanly at cap
      for (let i = 0; i < 6; i += 1) {
        const res = await client.request("move", { x: 40 + i, y: 50 + i });
        assert.equal(res.ok, true);
      }
      client.close();

      assert.equal(existsSync(auditPath), true);
      assert.equal(existsSync(auditRotatePath), true, "expected size-capped rotation to input-audit.log.1");
      assert.equal(statSync(auditPath).mode & 0o777, 0o600);

      const combined = readFileSync(auditRotatePath, "utf8") + readFileSync(auditPath, "utf8");
      assert.equal(combined.includes(token), false, "audit log must never contain auth token");
      const entries = combined.trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(entries.length, 6);
      for (const entry of entries) {
        assert.equal(typeof entry.ts, "string");
        assert.equal(typeof entry.connId, "number");
        assert.ok(entry.connId >= 1);
        assert.equal(entry.cmd, "move");
        assert.equal(entry.result, "ok");
      }
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Synthetic keyboard: validates inputs, tags events 0x5745444E, releases modifiers on failure, redacts audit log, and classifies keyDown", async () => {
    ensureTestBinary();
    const keyMonitorCheck = spawnSync(TEST_BIN, ["--self-test-keydown-monitor"], { encoding: "utf8" });
    assert.equal(keyMonitorCheck.status, 0, keyMonitorCheck.stderr);

    const dir = mkdtempSync(join(tmpdir(), "wed-sock-kbd-"));
    const sockPath = join(dir, "input.sock");
    const tokenPath = join(dir, "input.token");
    const logPath = join(dir, "events.jsonl");
    const auditPath = join(dir, "input-audit.log");
    const proc = await startSwiftTestServer(sockPath, logPath);
    try {
      const token = readFileSync(tokenPath, "utf8").trim();
      const client = new InputSocketClient({ socketPath: sockPath, token });

      // 1) Valid shortcut pairs modifierDown -> keyDown -> keyUp -> modifierUp with 0x5745444E
      const combo = await client.request("key", { keyCode: 8, modifiers: ["command", "shift"] });
      assert.equal(combo.ok, true);

      // 2) Unicode type_text pairs unicodeDown/unicodeUp with 0x5745444E and never logs typed text in audit log
      const secretText = "नमस्ते-secret123";
      const typed = await client.request("type_text", { text: secretText });
      assert.equal(typed.ok, true);

      // 3) Invalid keycodes, modifiers, duplicates, and out-of-range text are rejected before posting
      for (const [cmd, params] of [
        ["key", { keyCode: 999, modifiers: [] }],
        ["key", { keyCode: -1, modifiers: [] }],
        ["key", { keyCode: 8, modifiers: ["super"] }],
        ["key", { keyCode: 8, modifiers: ["command", "command"] }],
        ["type_text", { text: "" }],
        ["type_text", { text: "x".repeat(129) }]
      ]) {
        const bad = await client.request(cmd, params);
        assert.equal(bad.ok, false);
        assert.equal(bad.message, "invalid_params");
      }
      client.close();

      const events = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      for (const ev of events) {
        assert.equal(ev.userData, 0x5745444e);
      }
      const keyEvents = events.slice(0, 6);
      assert.deepEqual(
        keyEvents.map((e) => [e.event, e.keyCode]),
        [
          ["modifierDown", 55],
          ["modifierDown", 56],
          ["keyDown", 8],
          ["keyUp", 8],
          ["modifierUp", 56],
          ["modifierUp", 55]
        ]
      );
      const unicodeEvents = events.slice(6);
      assert.equal(unicodeEvents.length, secretText.length * 2);
      assert.equal(unicodeEvents[0]?.event, "unicodeDown");
      assert.equal(unicodeEvents[1]?.event, "unicodeUp");

      const auditRaw = readFileSync(auditPath, "utf8");
      assert.equal(auditRaw.includes(secretText), false);
      assert.equal(auditRaw.includes("secret123"), false);
      assert.match(auditRaw, /"cmd":"type_text"/);
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      rmSync(dir, { recursive: true, force: true });
    }

    // 4) Modifier cleanup on mid-sequence event post failure (event #2 keyDown fails)
    const dir2 = mkdtempSync(join(tmpdir(), "wed-sock-kbd-fail-"));
    const sockPath2 = join(dir2, "input.sock");
    const tokenPath2 = join(dir2, "input.token");
    const logPath2 = join(dir2, "events2.jsonl");
    const proc2 = await startSwiftTestServer(sockPath2, logPath2, ["--fail-on-key-event=2"]);
    try {
      const token2 = readFileSync(tokenPath2, "utf8").trim();
      const client2 = new InputSocketClient({ socketPath: sockPath2, token: token2 });
      const failRes = await client2.request("key", { keyCode: 8, modifiers: ["command"] });
      assert.equal(failRes.ok, false);
      assert.equal(failRes.message, "post_failed");
      client2.close();

      const events2 = readFileSync(logPath2, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      assert.deepEqual(
        events2.map((e) => [e.event, e.keyCode]),
        [
          ["modifierDown", 55],
          ["modifierUp", 55]
        ]
      );
    } finally {
      proc2.kill("SIGTERM");
      await new Promise((r) => proc2.once("exit", r));
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  it("PATCH 2 capture_screen: enforces auth, cm_host_time_ms freshness, timeout, and denial semantics", async () => {
    ensureTestBinary();
    const clockSelfTest = spawnSync(TEST_BIN, ["--self-test-capture-clock"], { encoding: "utf8" });
    assert.equal(clockSelfTest.status, 0, clockSelfTest.stderr);

    // 1) Unauthenticated capture_screen rejected & fresh capture validated
    const dir = mkdtempSync(join(tmpdir(), "wed-sock-cap-"));
    const sockPath = join(dir, "input.sock");
    const tokenPath = join(dir, "input.token");
    const logPath = join(dir, "events.jsonl");
    const proc = await startSwiftTestServer(sockPath, logPath, ["--capture-mode=fresh"]);
    try {
      const unauthSock = net.createConnection({ path: sockPath });
      const unauthReply = await new Promise((resolve) => {
        let buf = "";
        unauthSock.on("data", (c) => {
          buf += c.toString("utf8");
          if (buf.includes("\n")) resolve(JSON.parse(buf.trim()));
        });
        unauthSock.write(`${JSON.stringify({ id: 1, cmd: "capture_screen", params: { timeoutMs: 500 } })}\n`);
      });
      unauthSock.destroy();
      assert.equal(unauthReply.ok, false);
      assert.equal(unauthReply.message, "unauthorized");

      const token = readFileSync(tokenPath, "utf8").trim();
      const client = new InputSocketClient({ socketPath: sockPath, token });

      const badTimeout = await client.request("capture_screen", { timeoutMs: 50 });
      assert.equal(badTimeout.ok, false);
      assert.equal(badTimeout.message, "invalid_params");

      const fresh = await client.request("capture_screen", { timeoutMs: 500 }, { timeoutMs: 2000 });
      assert.equal(fresh.ok, true);
      const data = /** @type {{ clock: string, capturedAtHostMs: number, minCaptureHostMs: number, framePath: string }} */ (fresh.data);
      assert.equal(data.clock, "cm_host_time_ms");
      assert.ok(data.capturedAtHostMs >= data.minCaptureHostMs);
      assert.equal(existsSync(data.framePath), true);
      client.close();
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      rmSync(dir, { recursive: true, force: true });
    }

    // 2) Denied capture mode returns screen_capture_denied cleanly
    const dirDenied = mkdtempSync(join(tmpdir(), "wed-sock-cap-den-"));
    const procDenied = await startSwiftTestServer(join(dirDenied, "input.sock"), join(dirDenied, "events.jsonl"), [
      "--capture-mode=denied"
    ]);
    try {
      const token = readFileSync(join(dirDenied, "input.token"), "utf8").trim();
      const client = new InputSocketClient({ socketPath: join(dirDenied, "input.sock"), token });
      const res = await client.request("capture_screen", { timeoutMs: 500 }, { timeoutMs: 2000 });
      assert.equal(res.ok, false);
      assert.equal(res.fallback, false);
      assert.equal(res.message, "screen_capture_denied");
      client.close();
    } finally {
      procDenied.kill("SIGTERM");
      await new Promise((r) => procDenied.once("exit", r));
      rmSync(dirDenied, { recursive: true, force: true });
    }

    // 3) Stale-only stream times out with screen_capture_timeout
    const dirTimeout = mkdtempSync(join(tmpdir(), "wed-sock-cap-to-"));
    const procTimeout = await startSwiftTestServer(join(dirTimeout, "input.sock"), join(dirTimeout, "events.jsonl"), [
      "--capture-mode=stale-timeout"
    ]);
    try {
      const token = readFileSync(join(dirTimeout, "input.token"), "utf8").trim();
      const client = new InputSocketClient({ socketPath: join(dirTimeout, "input.sock"), token });
      const res = await client.request("capture_screen", { timeoutMs: 200 }, { timeoutMs: 2000 });
      assert.equal(res.ok, false);
      assert.equal(res.fallback, false);
      assert.equal(res.message, "screen_capture_timeout");
      client.close();
    } finally {
      procTimeout.kill("SIGTERM");
      await new Promise((r) => procTimeout.once("exit", r));
      rmSync(dirTimeout, { recursive: true, force: true });
    }
  });
});
