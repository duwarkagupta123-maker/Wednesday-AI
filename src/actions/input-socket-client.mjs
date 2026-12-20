/**
 * Persistent Unix Domain Socket client for Wednesday native macOS input & display queries.
 * Eliminates ~1s `swift -e` cold-start overhead while preserving strict pre-send vs post-send
 * fallback semantics and AbortSignal cancellation.
 * @module actions/input-socket-client
 */
import net from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const DEFAULT_TIMEOUT_MS = 2000;
const DRAG_TIMEOUT_MS = 3000;
const RECONNECT_COOLDOWN_MS = 500;
const MAX_LINE_BYTES = 64 * 1024;
const PROTOCOL_VERSION = 1;

/**
 * Resolve default Wednesday Unix socket path.
 * @returns {string}
 */
export function getDefaultInputSocketPath() {
  const override = process.env["WEDNESDAY_INPUT_SOCKET"];
  if (typeof override === "string" && override.trim()) {
    return override.trim();
  }
  return join(homedir(), "Library", "Application Support", "Wednesday", "input.sock");
}

/**
 * Read authentication token from env or sibling token file.
 * @param {string} socketPath
 * @returns {string}
 */
function resolveAuthToken(socketPath) {
  const envToken = process.env["WEDNESDAY_INPUT_TOKEN"];
  if (typeof envToken === "string" && envToken.trim()) {
    return envToken.trim();
  }
  const tokenPath = join(dirname(socketPath), "input.token");
  try {
    if (existsSync(tokenPath)) {
      return readFileSync(tokenPath, "utf8").trim();
    }
  } catch {
    // Unreadable token file is treated as missing; handshake will fail cleanly.
  }
  return "";
}

/**
 * Persistent, multiplexed JSON-line Unix domain socket client for Wednesday.
 */
export class InputSocketClient {
  /** @type {() => string} */
  #socketPathFn;
  /** @type {(() => string) | undefined} */
  #tokenFn;
  /** @type {() => number} */
  #now;
  /** @type {net.Socket | null} */
  #socket = null;
  /** @type {Promise<void> | null} */
  #connectPromise = null;
  /** @type {boolean} */
  #handshakeDone = false;
  /** @type {number} */
  #lastFailureAt = 0;
  /** @type {string} */
  #buffer = "";
  /** @type {number} */
  #nextId = 1;
  /** @type {Map<number, { resolve: (val: { ok: boolean, fallback?: boolean, aborted?: boolean, message: string, data?: unknown }) => void, timer: NodeJS.Timeout, sent: boolean, cleanupAbort: () => void }>} */
  #pending = new Map();

  /**
   * @param {{ socketPath?: string | (() => string), token?: string | (() => string), now?: () => number }} [options]
   */
  constructor(options = {}) {
    this.#socketPathFn =
      typeof options.socketPath === "function"
        ? options.socketPath
        : () => (typeof options.socketPath === "string" ? options.socketPath : getDefaultInputSocketPath());
    if (typeof options.token === "function") {
      this.#tokenFn = options.token;
    } else if (typeof options.token === "string") {
      const fixed = options.token;
      this.#tokenFn = () => fixed;
    }
    this.#now = options.now ?? (() => Date.now());
  }

  /**
   * Send a command over the persistent socket.
   * Returns `{ fallback: true }` ONLY when the socket was unavailable BEFORE the request was sent.
   * Returns `{ fallback: false, ok: false }` if the request was sent and then timed out/errored.
   * @param {string} cmd
   * @param {Record<string, unknown>} [params]
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
   * @returns {Promise<{ ok: boolean, fallback?: boolean, aborted?: boolean, message: string, data?: unknown }>}
   */
  async request(cmd, params = {}, options = {}) {
    const signal = options.signal;
    if (signal?.aborted) {
      return { ok: false, fallback: false, aborted: true, message: "Cancelled." };
    }

    const socketPath = this.#socketPathFn();
    if (!socketPath) {
      return { ok: false, fallback: true, message: "Socket path disabled." };
    }

    try {
      await this.#ensureConnected(socketPath);
    } catch (err) {
      return {
        ok: false,
        fallback: true,
        message: err instanceof Error ? err.message : "Wednesday input socket unavailable."
      };
    }

    if (signal?.aborted) {
      return { ok: false, fallback: false, aborted: true, message: "Cancelled." };
    }

    const timeoutMs = options.timeoutMs ?? (cmd === "drag" ? DRAG_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
    return this.#sendMultiplexed(cmd, params, { signal, timeoutMs, markSent: true });
  }

  /**
   * Close the persistent socket and reject any in-flight requests.
   */
  close() {
    this.#teardown("Socket closed.");
  }

  /**
   * @param {string} socketPath
   * @returns {Promise<void>}
   */
  async #ensureConnected(socketPath) {
    if (this.#socket && !this.#socket.destroyed && this.#handshakeDone) {
      return;
    }
    if (this.#connectPromise) {
      return this.#connectPromise;
    }
    if (this.#lastFailureAt > 0 && this.#now() - this.#lastFailureAt < RECONNECT_COOLDOWN_MS) {
      throw new Error("Input socket reconnect cooldown active.");
    }
    if (!existsSync(socketPath)) {
      this.#lastFailureAt = this.#now();
      throw new Error("Input socket does not exist.");
    }

    this.#connectPromise = this.#connectAndHandshake(socketPath).finally(() => {
      this.#connectPromise = null;
    });
    return this.#connectPromise;
  }

  /**
   * @param {string} socketPath
   * @returns {Promise<void>}
   */
  async #connectAndHandshake(socketPath) {
    await new Promise((resolve, reject) => {
      const sock = net.createConnection({ path: socketPath });
      sock.unref();
      let settled = false;

      const onConnectError = (/** @type {Error} */ err) => {
        if (!settled) {
          settled = true;
          this.#lastFailureAt = this.#now();
          sock.destroy();
          reject(err);
        }
      };

      sock.once("error", onConnectError);
      sock.once("connect", () => {
        sock.removeListener("error", onConnectError);
        this.#socket = sock;
        this.#buffer = "";
        this.#handshakeDone = false;

        sock.on("data", (chunk) => this.#onData(chunk));
        sock.on("error", (err) => this.#teardown(err.message));
        sock.on("close", () => this.#teardown("Socket disconnected."));

        settled = true;
        resolve(undefined);
      });
    });

    const token = this.#tokenFn ? this.#tokenFn() : resolveAuthToken(socketPath);
    const helloRes = await this.#sendMultiplexed(
      "hello",
      { protocol: PROTOCOL_VERSION, token },
      { timeoutMs: DEFAULT_TIMEOUT_MS, markSent: false }
    );
    if (!helloRes.ok) {
      this.#lastFailureAt = this.#now();
      this.#teardown(helloRes.message || "Handshake failed.");
      throw new Error(helloRes.message || "Handshake failed.");
    }
    this.#handshakeDone = true;
    this.#lastFailureAt = 0;
  }

  /**
   * @param {string} cmd
   * @param {Record<string, unknown>} params
   * @param {{ signal?: AbortSignal, timeoutMs: number, markSent: boolean }} opts
   * @returns {Promise<{ ok: boolean, fallback?: boolean, aborted?: boolean, message: string, data?: unknown }>}
   */
  #sendMultiplexed(cmd, params, opts) {
    const sock = this.#socket;
    if (!sock || sock.destroyed || !sock.writable) {
      return Promise.resolve({
        ok: false,
        fallback: !opts.markSent || !this.#handshakeDone,
        message: "Input socket is not writable."
      });
    }

    const id = this.#nextId;
    this.#nextId += 1;
    const payload = `${JSON.stringify({ id, cmd, params })}\n`;

    return new Promise((resolve) => {
      let finished = false;
      const finish = (/** @type {{ ok: boolean, fallback?: boolean, aborted?: boolean, message: string, data?: unknown }} */ res) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        cleanupAbort();
        this.#pending.delete(id);
        resolve(res);
      };

      const timer = setTimeout(() => {
        finish({
          ok: false,
          fallback: false,
          message: `Input socket request '${cmd}' timed out after ${opts.timeoutMs}ms.`
        });
      }, opts.timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        this.#sendCancelAll();
        finish({ ok: false, fallback: false, aborted: true, message: "Cancelled." });
      };
      const cleanupAbort = () => {
        opts.signal?.removeEventListener("abort", onAbort);
      };
      if (opts.signal) {
        if (opts.signal.aborted) {
          finish({ ok: false, fallback: false, aborted: true, message: "Cancelled." });
          return;
        }
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      this.#pending.set(id, {
        resolve: finish,
        timer,
        sent: opts.markSent,
        cleanupAbort
      });

      try {
        sock.write(payload, "utf8", (err) => {
          if (err && !finished) {
            finish({
              ok: false,
              fallback: !opts.markSent,
              message: err.message
            });
          }
        });
      } catch (err) {
        finish({
          ok: false,
          fallback: !opts.markSent,
          message: err instanceof Error ? err.message : "Socket write failed."
        });
      }
    });
  }

  #sendCancelAll() {
    const sock = this.#socket;
    if (!sock || sock.destroyed || !sock.writable || !this.#handshakeDone) {
      return;
    }
    const id = this.#nextId;
    this.#nextId += 1;
    try {
      sock.write(`${JSON.stringify({ id, cmd: "cancel_all", params: {} })}\n`);
    } catch {
      // Best-effort cancellation notice.
    }
  }

  /**
   * @param {Buffer | string} chunk
   */
  #onData(chunk) {
    this.#buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (Buffer.byteLength(this.#buffer, "utf8") > MAX_LINE_BYTES && !this.#buffer.includes("\n")) {
      this.#teardown("Socket response exceeded max line size.");
      return;
    }

    let nl = this.#buffer.indexOf("\n");
    while (nl !== -1) {
      const line = this.#buffer.slice(0, nl).trim();
      this.#buffer = this.#buffer.slice(nl + 1);
      if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
        this.#teardown("Socket response line exceeded max size.");
        return;
      }
      if (line) {
        this.#handleLine(line);
      }
      nl = this.#buffer.indexOf("\n");
    }
  }

  /**
   * @param {string} line
   */
  #handleLine(line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }
    const id = parsed.id;
    if (typeof id !== "number") {
      return;
    }
    const entry = this.#pending.get(id);
    if (!entry) {
      return;
    }
    clearTimeout(entry.timer);
    entry.cleanupAbort();
    this.#pending.delete(id);
    entry.resolve({
      ok: Boolean(parsed.ok),
      fallback: false,
      message: typeof parsed.message === "string" ? parsed.message : parsed.ok ? "OK" : "Socket command failed.",
      data: parsed.data
    });
  }

  /**
   * @param {string} reason
   */
  #teardown(reason) {
    this.#handshakeDone = false;
    this.#buffer = "";
    const sock = this.#socket;
    this.#socket = null;
    if (sock && !sock.destroyed) {
      sock.destroy();
    }
    for (const [id, entry] of this.#pending.entries()) {
      clearTimeout(entry.timer);
      entry.cleanupAbort();
      this.#pending.delete(id);
      entry.resolve({
        ok: false,
        fallback: !entry.sent,
        message: reason
      });
    }
  }
}

export const defaultInputSocketClient = new InputSocketClient();
