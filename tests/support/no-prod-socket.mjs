/**
 * Global test-only tripwire refusing any connection attempt to the production Wednesday/Lucky input socket.
 * Loaded via `node --import ./tests/support/no-prod-socket.mjs` in `npm test`.
 * @module tests/support/no-prod-socket
 */
import net from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const PRODUCTION_INPUT_SOCKET_PATH = resolve(
  join(homedir(), "Library", "Application Support", "Wednesday", "input.sock")
);

/**
 * Extract socket path if connect() arguments target a Unix domain socket.
 * @param {readonly unknown[]} args
 * @returns {string}
 */
function extractSocketPath(args) {
  const first = args[0];
  if (typeof first === "string") {
    return first;
  }
  if (Array.isArray(first)) {
    const opts = first[0];
    if (opts && typeof opts === "object" && "path" in opts && typeof opts.path === "string") {
      return opts.path;
    }
    return "";
  }
  if (first && typeof first === "object" && "path" in first && typeof first.path === "string") {
    return first.path;
  }
  return "";
}

const origConnect = net.Socket.prototype.connect;
// Guard once so multiple imports remain idempotent.
if (!("__wednesdayNoProdSocketInstalled" in origConnect)) {
  /**
   * @this {net.Socket}
   * @param {...unknown} args
   */
  const guardedConnect = function guardedConnect(...args) {
    const targetPath = extractSocketPath(args);
    if (targetPath && resolve(targetPath) === PRODUCTION_INPUT_SOCKET_PATH) {
      throw new Error(
        `TEST ISOLATION VIOLATION: Refused connection to production Wednesday socket (${PRODUCTION_INPUT_SOCKET_PATH}).`
      );
    }
    return origConnect.apply(this, args);
  };
  Object.defineProperty(guardedConnect, "__wednesdayNoProdSocketInstalled", { value: true });
  net.Socket.prototype.connect = guardedConnect;
}
