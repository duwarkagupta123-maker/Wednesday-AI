/**
 * Phase 4 — Real-Time Skydive Session & Computer-Use Loop.
 * Coordinates continuous screen observation, partial-speech preliminary execution,
 * safety confirmations, verification, interruption/redirection, and manual takeover.
 * @module skydive/skydive-session
 */
import { extractPreliminarySafeIntent } from "./voice-stream.mjs";

/**
 * @typedef {"idle" | "listening" | "understanding" | "planning" | "acting" | "verifying" | "waiting_approval" | "paused" | "interrupted" | "error"} SkydiveState
 */

const UI_VERIFY_ACTIONS = new Set([
  "open_app",
  "open_url",
  "click_at",
  "left_click",
  "right_click",
  "double_click",
  "drag_and_drop",
  "type_text",
  "interact_with_screen"
]);

/**
 * Stateful real-time Skydive computer-use session.
 */
export class SkydiveSession {
  /** @type {import("../core/types.mjs").BrainProvider} */
  #brain;
  /** @type {import("../core/action-registry.mjs").ActionRegistry} */
  #registry;
  /** @type {import("../core/safety-guard.mjs").SafetyGuard} */
  #safetyGuard;
  /** @type {import("../core/types.mjs").CommandRunner} */
  #runCommand;
  /** @type {import("./screen-stream.mjs").SkydiveScreenContext} */
  #screenContext;
  /** @type {(event: { state: SkydiveState, text: string, targetRect?: { x: number, y: number, width: number, height: number } | null, metrics?: Record<string, number> }) => void} */
  #onEvent;
  /** @type {SkydiveState} */
  #state = "idle";
  /** @type {number} */
  #revision = 0;
  /** @type {boolean} */
  #paused = false;
  /** @type {Set<string>} */
  #executedPreliminary = new Set();

  /**
   * @param {{
   *   brain: import("../core/types.mjs").BrainProvider,
   *   registry: import("../core/action-registry.mjs").ActionRegistry,
   *   safetyGuard: import("../core/safety-guard.mjs").SafetyGuard,
   *   runCommand: import("../core/types.mjs").CommandRunner,
   *   screenContext: import("./screen-stream.mjs").SkydiveScreenContext,
   *   onEvent?: (event: { state: SkydiveState, text: string, targetRect?: { x: number, y: number, width: number, height: number } | null, metrics?: Record<string, number> }) => void
   * }} deps
   */
  constructor({ brain, registry, safetyGuard, runCommand, screenContext, onEvent = () => {} }) {
    this.#brain = brain;
    this.#registry = registry;
    this.#safetyGuard = safetyGuard;
    this.#runCommand = runCommand;
    this.#screenContext = screenContext;
    this.#onEvent = onEvent;
  }

  /**
   * @returns {SkydiveState}
   */
  getState() {
    return this.#state;
  }

  /**
   * Start Skydive session and enter listening state.
   */
  start() {
    this.#paused = false;
    this.#executedPreliminary.clear();
    this.#emit("listening", "Skydive active — speak or type anytime.");
  }

  /**
   * Stop Skydive session immediately and return to idle.
   */
  stop() {
    this.#revision += 1;
    this.#paused = false;
    this.#executedPreliminary.clear();
    this.#emit("idle", "");
  }

  /**
   * Pause session (e.g. user clicked Pause or took manual control).
   * @param {string} [reason]
   */
  pause(reason = "Paused — you have manual control.") {
    this.#revision += 1;
    this.#paused = true;
    this.#emit("paused", reason);
  }

  /**
   * Resume a paused session into listening state.
   */
  resume() {
    this.#paused = false;
    this.#emit("listening", "Resumed — listening...");
  }

  /**
   * Triggered automatically when user manually moves mouse or presses keys.
   */
  onManualTakeover() {
    if (this.#state === "idle" || this.#state === "paused") {
      return;
    }
    this.pause("Manual control detected — paused.");
  }

  /**
   * Interrupt current plan/TTS immediately and prepare for new user input.
   * @param {string} [reason]
   */
  interrupt(reason = "Interrupted — listening...") {
    this.#revision += 1;
    this.#paused = false;
    this.#emit("interrupted", reason);
    this.#emit("listening", "Listening...");
  }

  /**
   * Handle streaming partial speech and execute safe preliminary steps early.
   * @param {string} partialText
   * @returns {Promise<import("../core/types.mjs").ActionResult | null>}
   */
  async handlePartialSpeech(partialText) {
    if (this.#paused || this.#state === "idle") {
      return null;
    }
    const intent = extractPreliminarySafeIntent(partialText);
    if (!intent) {
      return null;
    }
    const key = `${intent.action}:${JSON.stringify(intent.params)}`;
    if (this.#executedPreliminary.has(key)) {
      return null;
    }
    const handler = this.#registry.get(intent.action);
    if (!handler || handler.riskLevel !== "safe") {
      return null;
    }
    this.#executedPreliminary.add(key);
    this.#emit("acting", `Starting early: ${intent.action} (${JSON.stringify(intent.params)})`);
    const result = await this.#executeSingle(intent);
    if (!this.#paused) {
      this.#emit("listening", partialText);
    }
    return result;
  }

  /**
   * Execute a full user instruction (voice or text) with screen observation,
   * safety checks, verification, and latency telemetry.
   * @param {string} input
   * @returns {Promise<{ ok: boolean, message: string, results: readonly import("../core/types.mjs").ActionResult[], metrics: Record<string, number> }>}
   */
  async handleUserInput(input) {
    const clean = input.trim();
    if (!clean) {
      return { ok: false, message: "", results: [], metrics: {} };
    }

    this.#revision += 1;
    const myRevision = this.#revision;
    this.#paused = false;
    const totalStart = performance.now();

    try {
      this.#emit("understanding", `Understanding: "${clean}"`);
      const obs = await this.#screenContext.observe({
        question: `User goal: "${clean}". Summarize the current screen state and relevant UI elements.`
      });
      if (this.#isCancelled(myRevision)) {
        return { ok: false, message: "Interrupted.", results: [], metrics: {} };
      }

      this.#emit("planning", `Planning steps (${obs.activeApp || "Desktop"})...`);
      const planStart = performance.now();
      const contextualPrompt = obs.summary
        ? `[Live Screen: ${obs.activeApp} - ${obs.windowTitle}] ${obs.summary}\nUser request: ${clean}`
        : clean;
      const intents = await this.#brain.parse(contextualPrompt);
      const planMs = Math.round(performance.now() - planStart);

      if (this.#isCancelled(myRevision)) {
        return { ok: false, message: "Interrupted.", results: [], metrics: {} };
      }

      if (intents.length === 0) {
        const msg = "Samajh nahi aaya — could you rephrase?";
        this.#emit("listening", msg);
        return { ok: false, message: msg, results: [], metrics: { screenMs: obs.screenMs, planMs } };
      }

      /** @type {import("../core/types.mjs").ActionResult[]} */
      const results = [];
      let actionMs = 0;
      let verifyMs = 0;
      const seenFailures = new Set();

      for (const intent of intents) {
        if (this.#isCancelled(myRevision)) {
          return { ok: false, message: "Interrupted.", results, metrics: {} };
        }
        const key = `${intent.action}:${JSON.stringify(intent.params ?? {})}`;
        if (this.#executedPreliminary.has(key)) {
          this.#executedPreliminary.delete(key);
          results.push({ ok: true, message: `Already started ${intent.action}.` });
          continue;
        }
        if (seenFailures.has(key)) {
          continue;
        }

        const handler = this.#registry.get(intent.action);
        if (!handler) {
          results.push({ ok: false, message: `Blocked unsupported action '${intent.action}'.` });
          continue;
        }

        if (handler.riskLevel !== "safe") {
          this.#emit("waiting_approval", `Waiting for approval: ${intent.action}`);
        } else {
          this.#emit("acting", `Running ${intent.action}...`, this.#extractTargetRect(intent.params));
        }

        const actStart = performance.now();
        const res = await this.#executeSingle(intent);
        actionMs += Math.round(performance.now() - actStart);
        results.push(res);

        if (!res.ok) {
          seenFailures.add(key);
          continue;
        }

        if (UI_VERIFY_ACTIONS.has(intent.action) && !this.#isCancelled(myRevision)) {
          this.#emit("verifying", `Verifying ${intent.action}...`);
          const vStart = performance.now();
          await this.#screenContext.observe({
            question: `Verify whether '${intent.action}' succeeded on screen.`
          });
          verifyMs += Math.round(performance.now() - vStart);
        }
      }

      const summary = results.map((r) => r.message).filter(Boolean).join(" ") || "Done.";
      const totalMs = Math.round(performance.now() - totalStart);
      const metrics = {
        screenMs: obs.screenMs,
        planMs,
        actionMs,
        verifyMs,
        totalMs
      };

      if (!this.#isCancelled(myRevision)) {
        this.#emit("speaking", summary, null, metrics);
        this.#emit("listening", "Listening...", null, metrics);
      }
      return { ok: results.every((r) => r.ok), message: summary, results, metrics };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Skydive execution error.";
      this.#emit("error", msg);
      return { ok: false, message: msg, results: [], metrics: {} };
    }
  }

  /**
   * @param {import("../core/types.mjs").ActionIntent} intent
   * @returns {Promise<import("../core/types.mjs").ActionResult>}
   */
  async #executeSingle(intent) {
    const handler = this.#registry.get(intent.action);
    if (!handler) {
      return { ok: false, message: `Unknown action '${intent.action}'.` };
    }
    const auth = await this.#safetyGuard.authorize(handler, intent);
    if (!auth.allowed) {
      return { ok: false, message: `Blocked by Safety Guard (${auth.reason}).` };
    }
    return handler.execute(intent.params, {
      runCommand: this.#runCommand,
      executeIntent: (nested) => this.#executeSingle(nested)
    });
  }

  /**
   * @param {Record<string, unknown> | undefined} params
   * @returns {{ x: number, y: number, width: number, height: number } | null}
   */
  #extractTargetRect(params) {
    if (!params) {
      return null;
    }
    const x = Number(params["x"]);
    const y = Number(params["y"]);
    if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0) {
      return { x: Math.round(x) - 24, y: Math.round(y) - 24, width: 48, height: 48 };
    }
    return null;
  }

  /**
   * @param {number} revision
   * @returns {boolean}
   */
  #isCancelled(revision) {
    return this.#paused || revision !== this.#revision;
  }

  /**
   * @param {SkydiveState} state
   * @param {string} text
   * @param {{ x: number, y: number, width: number, height: number } | null} [targetRect]
   * @param {Record<string, number>} [metrics]
   */
  #emit(state, text, targetRect = null, metrics) {
    this.#state = state;
    this.#onEvent({ state, text, targetRect, metrics });
  }
}
