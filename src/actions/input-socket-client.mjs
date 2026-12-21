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

const INPUT_GATED_COMMANDS = new Set(["click", "double_click", "drag", "move", "scroll", "key", "type_text"]);

/**
 * Resolve default Wednesday Unix socket path.
 * Uses `WEDNESDAY_INPUT_SOCKET` when explicitly configured, otherwise the fixed
 * Application Support path for the live Lucky.app helper.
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
  /** @type {"active" | "paused" | "stopped"} */
  #authoritativeState;
  /** @type {number} */
  #stateSeq = 0;
  /** @type {boolean} */
  #pausedByHelper = false;
  /** @type {((event: { event: string, reason?: string }) => void)[]} */
  #eventListeners = [];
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
   * @param {{
   *   socketPath?: string | (() => string),
   *   token?: string | (() => string),
   *   now?: () => number,
   *   defaultState?: "active" | "paused" | "stopped"
   * }} [options]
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
    // Non-Skydive callers (CLI, MCP, VoiceDaemon, standalone ExecutionLoop) default to "active".
    // SkydiveSession overrides this explicitly with setSessionState("paused" | "stopped" | "active").
    this.#authoritativeState = options.defaultState ?? "active";
  }

  /**
   * @returns {"active" | "paused" | "stopped"}
   */
  getAuthoritativeState() {
    return this.#authoritativeState;
  }

  /**
   * Subscribe to asynchronous server events (lines without an `id`, e.g. takeover `paused`).
   * @param {(event: { event: string, reason?: string }) => void} listener
   * @returns {() => void}
   */
  onEvent(listener) {
    this.#eventListeners.push(listener);
    return () => {
      this.#eventListeners = this.#eventListeners.filter((fn) => fn !== listener);
    };
  }

  /**
   * Explicitly update per-connection session state (`active`, `paused`, `stopped`) and await ack if connected.
   * @param {"active" | "paused" | "stopped"} nextState
   * @returns {Promise<{ ok: boolean, message: string, fallback?: boolean }>}
   */
  async setSessionState(nextState) {
    this.#authoritativeState = nextState;
    if (nextState !== "paused") {
      this.#pausedByHelper = false;
    }
    const socketPath = this.#socketPathFn();
    if (!socketPath) {
      return { ok: true, fallback: true, message: `Local state set to ${nextState}.` };
    }
    try {
      await this.#ensureConnected(socketPath, { syncState: false });
    } catch (err) {
      return {
        ok: true,
        fallback: true,
        message: err instanceof Error ? err.message : `Local state set to ${nextState}.`
      };
    }
    return this.#sendStateUpdate(nextState);
  }

  /**
   * Task-scoped resume for non-Skydive entry points (CLI command, MCP tools/call, daemon utterance).
   * Explicitly sets active and awaits the helper ack once at task start without auto-resuming per command.
   * @returns {Promise<{ ok: boolean, message: string, fallback?: boolean }>}
   */
  async ensureTaskActive() {
    return this.setSessionState("active");
  }

  /**
   * Send a best-effort `cancel_all` over the persistent connection (e.g. on interrupt).
   * @returns {Promise<{ ok: boolean, message: string, fallback?: boolean }>}
   */
  async cancelAll() {
    const socketPath = this.#socketPathFn();
    if (!socketPath) {
      return { ok: true, fallback: true, message: "No socket." };
    }
    try {
      await this.#ensureConnected(socketPath);
    } catch {
      return { ok: true, fallback: true, message: "Socket unavailable." };
    }
    return this.#sendMultiplexed("cancel_all", {}, { timeoutMs: DEFAULT_TIMEOUT_MS, markSent: false });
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
      await this.#awaitWithAbort(this.#ensureConnected(socketPath), signal);
    } catch (err) {
      if (signal?.aborted) {
        return { ok: false, fallback: false, aborted: true, message: "Cancelled." };
      }
      return {
        ok: false,
        fallback: true,
        message: err instanceof Error ? err.message : "Wednesday input socket unavailable."
      };
    }

    if (signal?.aborted) {
      return { ok: false, fallback: false, aborted: true, message: "Cancelled." };
    }

    if (INPUT_GATED_COMMANDS.has(cmd) && (this.#pausedByHelper || this.#authoritativeState !== "active")) {
      const reason =
        this.#pausedByHelper || this.#authoritativeState === "paused" ? "session_paused" : "session_stopped";
      return { ok: false, fallback: false, message: reason, data: { paused: reason === "session_paused" } };
    }

    const timeoutMs = options.timeoutMs ?? (cmd === "drag" ? DRAG_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
    const enrichedParams = INPUT_GATED_COMMANDS.has(cmd)
      ? { ...params, deadlineMs: params["deadlineMs"] ?? Date.now() + timeoutMs }
      : params;
    return this.#sendMultiplexed(cmd, enrichedParams, { signal, timeoutMs, markSent: true });
  }

  /**
   * Close the persistent socket and reject any in-flight requests.
   */
  close() {
    this.#teardown("Socket closed.");
  }

  /**
   * @template T
   * @param {Promise<T>} promise
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<T>}
   */
  #awaitWithAbort(promise, signal) {
    if (!signal) {
      return promise;
    }
    if (signal.aborted) {
      return Promise.reject(new Error("Cancelled."));
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        reject(new Error("Cancelled."));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (val) => {
          signal.removeEventListener("abort", onAbort);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        }
      );
    });
  }

  /**
   * @param {string} socketPath
   * @param {{ syncState?: boolean }} [opts]
   * @returns {Promise<void>}
   */
  async #ensureConnected(socketPath, opts = {}) {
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

    this.#connectPromise = this.#connectAndHandshake(socketPath, opts.syncState ?? true).finally(() => {
      this.#connectPromise = null;
    });
    return this.#connectPromise;
  }

  /**
   * @param {string} socketPath
   * @param {boolean} syncState
   * @returns {Promise<void>}
   */
  async #connectAndHandshake(socketPath, syncState) {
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
        this.#stateSeq = 0;

        sock.on("data", (chunk) => this.#onData(chunk));
        sock.on("error", (err) => this.#teardown(err.message));
        sock.on("close", () => this.#teardown("Socket disconnected."));

        settled = true;
        resolve(undefined);
      });
    });

    // Always re-read the token file on every connection attempt (token rotates on app restart).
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

    if (syncState) {
      const stateToSync = this.#pausedByHelper ? "paused" : this.#authoritativeState;
      await this.#sendStateUpdate(stateToSync);
    }
  }

  /**
   * @param {"active" | "paused" | "stopped"} state
   * @returns {Promise<{ ok: boolean, message: string, fallback?: boolean }>}
   */
  async #sendStateUpdate(state) {
    this.#stateSeq += 1;
    const seq = this.#stateSeq;
    const res = await this.#sendMultiplexed(
      "set_state",
      { state, seq },
      { timeoutMs: DEFAULT_TIMEOUT_MS, markSent: false }
    );
    return { ok: res.ok, message: res.message, fallback: res.fallback };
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
    // Server-to-client async event (no `id`), e.g. {"event":"paused","reason":"user_input"}
    if (parsed.id === undefined && typeof parsed.event === "string") {
      if (parsed.event === "paused") {
        this.#pausedByHelper = true;
        this.#authoritativeState = "paused";
      }
      for (const listener of this.#eventListeners) {
        try {
          listener(/** @type {{ event: string, reason?: string }} */ (parsed));
        } catch {
          // Listener errors must never disrupt socket reads.
        }
      }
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
    const msg = typeof parsed.message === "string" ? parsed.message : parsed.ok ? "OK" : "Socket command failed.";
    const isPaused = !parsed.ok && /^session_paused\b/i.test(msg);
    entry.resolve({
      ok: Boolean(parsed.ok),
      fallback: false,
      message: msg,
      data: isPaused ? { ...(typeof parsed.data === "object" && parsed.data ? parsed.data : {}), paused: true } : parsed.data
    });
  }

  /**
   * @param {string} reason
   */
  #teardown(reason) {
    this.#handshakeDone = false;
    this.#stateSeq = 0;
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
