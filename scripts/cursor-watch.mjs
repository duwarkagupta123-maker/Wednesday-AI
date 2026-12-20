#!/usr/bin/env node
/**
 * Non-destructive production cursor watcher.
 * Explicitly connects to `~/Library/Application Support/Wednesday/input.sock` and polls
 * `mouse_position` every 50ms while running a target command (e.g. `make validate`),
 * proving cursor displacement stays at zero with zero failed samples.
 * Never issues click/drag/move/scroll or mutating input commands.
 * @module scripts/cursor-watch
 */
import net from "node:net";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const DEFAULT_PROD_SOCK = join(homedir(), "Library", "Application Support", "Wednesday", "input.sock");
const SAMPLE_INTERVAL_MS = 50;

/**
 * Send one JSON command over an open UDS socket and await matching response `id`.
 * @param {net.Socket} sock
 * @param {number} id
 * @param {string} cmd
 * @param {Record<string, unknown>} [params]
 * @returns {Promise<Record<string, unknown>>}
 */
function sendReq(sock, id, cmd, params = {}) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      sock.off("data", onData);
      reject(new Error(`Timeout waiting for ${cmd} response (id=${id})`));
    }, 1500);

    const onData = (/** @type {Buffer} */ chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          try {
            const parsed = JSON.parse(line);
            if (parsed.id === id) {
              clearTimeout(timer);
              sock.off("data", onData);
              resolve(parsed);
              return;
            }
          } catch {
            // ignore non-JSON framing noise
          }
        }
        nl = buf.indexOf("\n");
      }
    };
    sock.on("data", onData);
    sock.write(`${JSON.stringify({ id, cmd, params })}\n`);
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const sepIdx = argv.indexOf("--");
  const flagArgs = sepIdx === -1 ? [] : argv.slice(0, sepIdx);
  const cmdArgs = sepIdx === -1 ? argv : argv.slice(sepIdx + 1);
  if (cmdArgs.length === 0) {
    console.error("Usage: node scripts/cursor-watch.mjs [--socket=<path>] -- <command> [args...]");
    process.exit(2);
  }

  const sockArg = flagArgs.find((a) => a.startsWith("--socket="))?.slice("--socket=".length);
  const socketPath = sockArg || DEFAULT_PROD_SOCK;
  const tokenPath = join(dirname(socketPath), "input.token");

  if (!existsSync(socketPath) || !existsSync(tokenPath)) {
    console.error(`[FAIL] Production helper socket or token missing at ${socketPath}`);
    process.exit(1);
  }
  const token = readFileSync(tokenPath, "utf8").trim();
  const sock = await new Promise((resolveConn, rejectConn) => {
    const s = net.createConnection({ path: socketPath }, () => resolveConn(s));
    s.once("error", rejectConn);
  });

  let nextId = 1;
  const helloRes = await sendReq(sock, nextId++, "hello", { protocol: 1, token });
  if (!helloRes.ok) {
    sock.destroy();
    console.error(`[FAIL] Hello rejected: ${String(helloRes.message ?? "unknown")}`);
    process.exit(1);
  }

  const initialRes = await sendReq(sock, nextId++, "mouse_position", {});
  const initialData = /** @type {{ x?: number, y?: number } | undefined} */ (initialRes.data);
  if (!initialRes.ok || typeof initialData?.x !== "number" || typeof initialData?.y !== "number") {
    sock.destroy();
    console.error(`[FAIL] Initial mouse_position query failed: ${String(initialRes.message ?? "unknown")}`);
    process.exit(1);
  }

  const startPos = { x: initialData.x, y: initialData.y };
  let endPos = { ...startPos };
  let maxDisplacement = 0;
  let sampleCount = 1;
  let failedSamples = 0;
  let sampling = true;

  const sampleLoop = async () => {
    while (sampling) {
      await new Promise((r) => setTimeout(r, SAMPLE_INTERVAL_MS));
      if (!sampling) break;
      try {
        const res = await sendReq(sock, nextId++, "mouse_position", {});
        const d = /** @type {{ x?: number, y?: number } | undefined} */ (res.data);
        if (res.ok && typeof d?.x === "number" && typeof d?.y === "number") {
          sampleCount += 1;
          endPos = { x: d.x, y: d.y };
          const dist = Math.hypot(d.x - startPos.x, d.y - startPos.y);
          if (dist > maxDisplacement) {
            maxDisplacement = dist;
          }
        } else {
          failedSamples += 1;
        }
      } catch {
        if (sampling) {
          failedSamples += 1;
        }
      }
    }
  };

  const poller = sampleLoop();
  const child = spawn(cmdArgs[0], cmdArgs.slice(1), { stdio: "inherit" });
  const exitCode = await new Promise((resolveExit) => {
    child.once("exit", (code) => resolveExit(code ?? 1));
  });

  sampling = false;
  await poller;
  sock.destroy();

  const status = exitCode === 0 && sampleCount > 0 && failedSamples === 0 && maxDisplacement === 0 ? "PASS" : "FAIL";
  console.log("");
  console.log(`Cursor Watch Status: ${status}`);
  console.log(`Start position: (${startPos.x}, ${startPos.y})`);
  console.log(`End position:   (${endPos.x}, ${endPos.y})`);
  console.log(`Max displacement: ${maxDisplacement}`);
  console.log(`Sample count:   ${sampleCount}`);
  console.log(`Failed samples: ${failedSamples}`);

  process.exit(status === "PASS" ? 0 : 1);
}

main().catch((err) => {
  console.error("[FAIL] Cursor watch error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
