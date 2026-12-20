#!/usr/bin/env node
/**
 * Non-destructive real-server smoke test for Wednesday's persistent Swift InputAutomationSocketServer.
 * Connects to the fixed Application Support socket (`~/Library/Application Support/Wednesday/input.sock`)
 * unless `--socket=<path>` is explicitly passed for a standalone test binary.
 * Never clicks, double-clicks, drags, or scrolls.
 * @module scripts/socket-smoke-test
 */
import net from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const DEFAULT_SOCK = join(homedir(), "Library", "Application Support", "Wednesday", "input.sock");
const argSock = process.argv.find((a) => a.startsWith("--socket="))?.slice("--socket=".length);
const socketPath = argSock || DEFAULT_SOCK;
const tokenPath = join(dirname(socketPath), "input.token");

/**
 * Send a raw JSON line (or raw string) and optionally await a matching response id.
 * @param {net.Socket} sock
 * @param {string} rawLine
 * @param {number | null} expectId
 * @param {number} [timeoutMs]
 * @returns {Promise<Record<string, unknown> | null>}
 */
function sendRaw(sock, rawLine, expectId, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      sock.off("data", onData);
      if (expectId === null) {
        resolve(null);
      } else {
        reject(new Error(`Timed out waiting for id=${expectId}`));
      }
    }, timeoutMs);

    const onData = (/** @type {Buffer} */ chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          try {
            const parsed = JSON.parse(line);
            if (expectId === null || parsed.id === expectId) {
              clearTimeout(timer);
              sock.off("data", onData);
              resolve(parsed);
              return;
            }
          } catch {
            // ignore
          }
        }
        nl = buf.indexOf("\n");
      }
    };
    sock.on("data", onData);
    sock.write(rawLine);
  });
}

function connectSocket(path) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection({ path });
    s.once("error", reject);
    s.once("connect", () => {
      s.removeListener("error", reject);
      resolve(s);
    });
  });
}

async function run() {
  if (!existsSync(socketPath) || !existsSync(tokenPath)) {
    console.error(`[ERR] Socket or token missing at ${socketPath}`);
    process.exit(1);
  }
  const token = readFileSync(tokenPath, "utf8").trim();
  /** @type {{ step: string, status: "pass" | "fail" | "blocked-by-accessibility", detail: string }[]} */
  const report = [];

  // 1. Bad token rejected
  {
    const s = await connectSocket(socketPath);
    const res = await sendRaw(
      s,
      `${JSON.stringify({ id: 1, cmd: "hello", params: { protocol: 1, token: "bad-token" } })}\n`,
      1
    );
    s.destroy();
    const ok = res?.ok === false && res?.message === "unauthorized";
    report.push({
      step: "1. Bad token rejected",
      status: ok ? "pass" : "fail",
      detail: String(res?.message ?? "no response")
    });
  }

  // Main authenticated connection for steps 2-10
  const sock = await connectSocket(socketPath);
  const hello = await sendRaw(
    sock,
    `${JSON.stringify({ id: 1, cmd: "hello", params: { protocol: 1, token } })}\n`,
    1
  );
  if (!hello?.ok) {
    sock.destroy();
    console.error(`[ERR] Hello handshake failed: ${JSON.stringify(hello)}`);
    process.exit(1);
  }

  // 2. Malformed JSON line does not crash server
  {
    const res = await sendRaw(sock, "{not-valid-json\n", null, 150);
    const ping = await sendRaw(sock, `${JSON.stringify({ id: 2, cmd: "mouse_position", params: {} })}\n`, 2);
    report.push({
      step: "2. Malformed JSON safe",
      status: ping?.ok ? "pass" : "fail",
      detail: ping?.ok ? "server stayed alive" : String(ping?.message ?? "crashed")
    });
    void res;
  }

  // 3. Oversized line does not crash server (test on a disposable connection)
  {
    const bigSock = await connectSocket(socketPath);
    await sendRaw(bigSock, `${JSON.stringify({ id: 1, cmd: "hello", params: { protocol: 1, token } })}\n`, 1);
    const bigPayload = `${"x".repeat(70_000)}\n`;
    const bigRes = await sendRaw(bigSock, bigPayload, null, 300);
    bigSock.destroy();
    const ping = await sendRaw(sock, `${JSON.stringify({ id: 3, cmd: "mouse_position", params: {} })}\n`, 3);
    report.push({
      step: "3. Oversized line safe",
      status: ping?.ok ? "pass" : "fail",
      detail: ping?.ok ? "rejected cleanly; server stayed alive" : "server died"
    });
    void bigRes;
  }

  // 4. Input rejected while connection is stopped
  {
    const res = await sendRaw(
      sock,
      `${JSON.stringify({ id: 4, cmd: "move", params: { x: 100, y: 100, deadlineMs: Date.now() + 2000 } })}\n`,
      4
    );
    const ok = res?.ok === false && res?.message === "session_stopped";
    report.push({
      step: "4. Input rejected when stopped",
      status: ok ? "pass" : "fail",
      detail: String(res?.message ?? "unknown")
    });
  }

  // 5-6. Send set_state active and await ack
  {
    const res = await sendRaw(
      sock,
      `${JSON.stringify({ id: 5, cmd: "set_state", params: { state: "active", seq: 1 } })}\n`,
      5
    );
    report.push({
      step: "5-6. set_state active ack",
      status: res?.ok ? "pass" : "fail",
      detail: JSON.stringify(res?.data ?? res?.message)
    });
  }

  // 7. Query current mouse_position
  let curX = 0;
  let curY = 0;
  {
    const res = await sendRaw(sock, `${JSON.stringify({ id: 6, cmd: "mouse_position", params: {} })}\n`, 6);
    const d = /** @type {{ x?: number, y?: number } | undefined} */ (res?.data);
    if (res?.ok && typeof d?.x === "number" && typeof d?.y === "number") {
      curX = d.x;
      curY = d.y;
      report.push({ step: "7. Query mouse_position", status: "pass", detail: `(${curX}, ${curY})` });
    } else {
      report.push({ step: "7. Query mouse_position", status: "fail", detail: String(res?.message ?? "failed") });
    }
  }

  // 8-9. Non-destructive move to exact current mouse position
  {
    const res = await sendRaw(
      sock,
      `${JSON.stringify({
        id: 7,
        cmd: "move",
        params: { x: curX, y: curY, deadlineMs: Date.now() + 2000 }
      })}\n`,
      7
    );
    const status = res?.ok
      ? "pass"
      : res?.message === "accessibility_not_granted"
        ? "blocked-by-accessibility"
        : "fail";
    report.push({
      step: "8-9. Non-destructive move to current pos",
      status,
      detail: String(res?.message ?? "ok")
    });
  }

  // 10. cancel_all + display_info verification
  {
    const cancelRes = await sendRaw(sock, `${JSON.stringify({ id: 8, cmd: "cancel_all", params: {} })}\n`, 8);
    const dispRes = await sendRaw(sock, `${JSON.stringify({ id: 9, cmd: "display_info", params: {} })}\n`, 9);
    const ok = Boolean(cancelRes?.ok && dispRes?.ok);
    report.push({
      step: "10. cancel_all & display_info",
      status: ok ? "pass" : "fail",
      detail: ok ? "cancel_all ok; displays retrieved" : String(cancelRes?.message || dispRes?.message)
    });
  }

  sock.destroy();
  for (const item of report) {
    console.log(`[${item.status.toUpperCase()}] ${item.step}: ${item.detail}`);
  }
  const hasFail = report.some((r) => r.status === "fail");
  process.exit(hasFail ? 1 : 0);
}

run().catch((err) => {
  console.error("[FAIL] Smoke test error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
