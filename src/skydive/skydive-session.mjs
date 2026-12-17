/**
 * Priority 2, 3, 7, 8, 9 — Real-Time Skydive Session & Computer-Use Loop.
 * Features AbortController cancellation propagation, stale-result rejection,
 * post-action screen verification, rich HUD metadata, and manual takeover protection.
 * @module skydive/skydive-session
 */
import { extractPreliminarySafeIntent } from "./voice-stream.mjs";
import { SkydiveTaskController } from "./task-controller.mjs";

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
  /** @type {SkydiveTaskController} */
  #taskController = new SkydiveTaskController();
  /** @type {(event: Record<string, unknown>) => void} */
  #onEvent;
  /** @type {() => void} */
  #onStopSpeech;
  /** @type {SkydiveState} */
  #state = "idle";
  /** @type {boolean} */
  #paused = false;
  /** @type {boolean} */
  #stopped = true;
  /** @type {Set<string>} */
  #completedPreliminary = new Set();
  /** @type {string | null} */
  #inFlightPreliminaryKey = null;

  /**
   * @param {{
   *   brain: import("../core/types.mjs").BrainProvider,
   *   registry: import("../core/action-registry.mjs").ActionRegistry,
   *   safetyGuard: import("../core/safety-guard.mjs").SafetyGuard,
   *   runCommand: import("../core/types.mjs").CommandRunner,
   *   screenContext: import("./screen-stream.mjs").SkydiveScreenContext,
   *   onEvent?: (event: Record<string, unknown>) => void,
   *   onStopSpeech?: () => void
   * }} deps
   */
  constructor({ brain, registry, safetyGuard, runCommand, screenContext, onEvent = () => {}, onStopSpeech = () => {} }) {
    this.#brain = brain;
    this.#registry = registry;
    this.#safetyGuard = safetyGuard;
    this.#runCommand = runCommand;
    this.#screenContext = screenContext;
    this.#onEvent = onEvent;
    this.#onStopSpeech = onStopSpeech;
  }

  /**
   * @returns {SkydiveState}
   */
  getState() {
    return this.#state;
  }

  /**
   * @returns {string | null}
   */
  getActiveTaskId() {
    return this.#taskController.getActiveTaskId();
  }

  /**
   * Start Skydive session and enter listening state.
   */
  start() {
    this.#stopped = false;
    this.#paused = false;
    this.#completedPreliminary.clear();
    this.#inFlightPreliminaryKey = null;
    this.#emit({ state: "listening", text: "Skydive active — speak or type anytime.", agentControlling: false });
  }

  /**
   * Stop Skydive session immediately, aborting all tasks/preliminary actions, stopping TTS,
   * cleaning temporary screen resources, and returning to idle.
   */
  stop() {
    this.#stopped = true;
    this.#taskController.cancelAll("Session stopped.");
    this.#onStopSpeech();
    this.#screenContext.cleanup?.();
    this.#paused = false;
    this.#completedPreliminary.clear();
    this.#inFlightPreliminaryKey = null;
    this.#emit({ state: "idle", text: "", agentControlling: false });
  }

  /**
   * Pause session and abort any pending main or preliminary actions immediately.
   * @param {string} [reason]
   */
  pause(reason = "Paused — you have manual control.") {
    this.#taskController.cancelAll(reason);
    this.#inFlightPreliminaryKey = null;
    this.#paused = true;
    this.#emit({ state: "paused", text: reason, agentControlling: false });
  }

  /**
   * Resume a paused session into listening state.
   */
  resume() {
    if (this.#stopped) {
      return;
    }
    this.#paused = false;
    this.#emit({ state: "listening", text: "Resumed — listening...", agentControlling: false });
  }

  /**
   * Triggered automatically when user manually moves mouse or presses keys.
   */
  onManualTakeover() {
    if (this.#stopped || this.#state === "idle" || this.#state === "paused") {
      return;
    }
    this.pause("Manual control detected — Wednesday stepped back.");
  }

  /**
   * Interrupt current plan/preliminary/TTS immediately and prepare for new user input.
   * @param {string} [reason]
   */
  interrupt(reason = "Interrupted — listening...") {
    if (this.#stopped) {
      return;
    }
    this.#taskController.cancelAll(reason);
    this.#onStopSpeech();
    this.#inFlightPreliminaryKey = null;
    this.#paused = false;
    this.#emit({ state: "interrupted", text: reason, agentControlling: false });
    this.#emit({ state: "listening", text: "Listening...", agentControlling: false });
  }

  /**
   * Handle streaming partial speech and execute safe preliminary steps with their own AbortController.
   * Only records completion AFTER the action succeeds un-cancelled so cancelled actions never count as done.
   * @param {string} partialText
   * @returns {Promise<import("../core/types.mjs").ActionResult | null>}
   */
  async handlePartialSpeech(partialText) {
    if (this.#stopped || this.#paused || this.#state === "idle") {
      return null;
    }
    const intent = extractPreliminarySafeIntent(partialText);
    if (!intent) {
      return null;
    }
    const key = `${intent.action}:${JSON.stringify(intent.params)}`;
    if (this.#completedPreliminary.has(key) || this.#inFlightPreliminaryKey === key) {
      return null;
    }
    const handler = this.#registry.get(intent.action);
    if (!handler || handler.riskLevel !== "safe") {
      return null;
    }

    const { prelimId, signal } = this.#taskController.beginPreliminary();
    const prelimRunner = SkydiveTaskController.wrapCommandRunner(this.#runCommand, signal);
    this.#inFlightPreliminaryKey = key;

    this.#emit({
      state: "acting",
      text: `Starting early: ${intent.action} (${JSON.stringify(intent.params)})`,
      currentAction: intent.action,
      agentControlling: true
    });

    try {
      const result = await this.#executeSingle(intent, prelimRunner);
      if (!this.#taskController.isPreliminaryCurrent(prelimId, signal) || this.#paused || this.#stopped) {
        return { ok: false, message: "Preliminary action cancelled." };
      }
      this.#taskController.finishPreliminary(prelimId);
      if (result.ok) {
        this.#completedPreliminary.add(key);
      }
      if (!this.#paused && !this.#stopped) {
        this.#emit({ state: "listening", text: partialText, agentControlling: false });
      }
      return result;
    } catch {
      this.#taskController.finishPreliminary(prelimId);
      return null;
    } finally {
      if (this.#inFlightPreliminaryKey === key) {
        this.#inFlightPreliminaryKey = null;
      }
    }
  }

  /**
   * Execute a full user instruction with AbortController cancellation, screen verification,
   * HUD telemetry, and stale-result rejection.
   * @param {string} input
   * @returns {Promise<{ ok: boolean, stale?: boolean, taskId?: string, message: string, results: readonly import("../core/types.mjs").ActionResult[], metrics: Record<string, number> }>}
   */
  async handleUserInput(input) {
    const clean = input.trim();
    if (!clean || this.#stopped) {
      return { ok: false, stale: this.#stopped, message: "", results: [], metrics: {} };
    }

    const { taskId, signal } = this.#taskController.beginTask(clean);
    const wrappedRunner = SkydiveTaskController.wrapCommandRunner(this.#runCommand, signal);
    this.#paused = false;
    const totalStart = performance.now();

    try {
      this.#emit({
        state: "understanding",
        taskId,
        currentTask: clean,
        text: `Understanding: "${clean}"`,
        agentControlling: false
      });

      const obs = await this.#screenContext.observe({
        question: `User goal: "${clean}". Summarize the current screen state and relevant UI elements.`
      });
      if (!this.#taskController.isCurrent(taskId, signal) || this.#paused) {
        return { ok: false, stale: true, taskId, message: "Cancelled.", results: [], metrics: {} };
      }

      this.#emit({
        state: "planning",
        taskId,
        currentTask: clean,
        activeApp: obs.activeApp,
        text: `Planning (${obs.activeApp || "Desktop"})...`,
        agentControlling: false
      });

      const planStart = performance.now();
      const contextualPrompt = obs.summary
        ? `[Live Screen: ${obs.activeApp} - ${obs.windowTitle}] ${obs.summary}\nUser request: ${clean}`
        : clean;
      const intents = await this.#brain.parse(contextualPrompt);
      const planMs = Math.round(performance.now() - planStart);

      if (!this.#taskController.isCurrent(taskId, signal) || this.#paused) {
        return { ok: false, stale: true, taskId, message: "Cancelled.", results: [], metrics: {} };
      }

      if (intents.length === 0) {
        const msg = "Samajh nahi aaya — could you rephrase?";
        this.#taskController.finishTask(taskId);
        this.#emit({ state: "listening", taskId, currentTask: clean, text: msg, agentControlling: false });
        return { ok: false, taskId, message: msg, results: [], metrics: { screenMs: obs.screenMs, planMs } };
      }

      /** @type {import("../core/types.mjs").ActionResult[]} */
      const results = [];
      /** @type {string[]} */
      const completedSteps = [];
      let actionMs = 0;
      let verifyMs = 0;
      const seenFailures = new Set();
      let beforeApp = obs.activeApp;
      let beforeWindow = obs.windowTitle;
      let beforeSummary = obs.summary;

      for (let idx = 0; idx < intents.length; idx += 1) {
        if (!this.#taskController.isCurrent(taskId, signal) || this.#paused) {
          return { ok: false, stale: true, taskId, message: "Cancelled.", results, metrics: {} };
        }

        const intent = intents[idx];
        const remainingSteps = intents.slice(idx + 1).map((i) => i.action);
        const key = `${intent.action}:${JSON.stringify(intent.params ?? {})}`;

        if (this.#completedPreliminary.has(key)) {
          this.#completedPreliminary.delete(key);
          completedSteps.push(intent.action);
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

        this.#emit({
          state: handler.riskLevel !== "safe" ? "waiting_approval" : "acting",
          taskId,
          currentTask: clean,
          currentAction: intent.action,
          completedSteps: [...completedSteps],
          remainingSteps,
          activeApp: beforeApp,
          agentControlling: handler.riskLevel === "safe",
          targetRect: this.#extractTargetRect(intent.params),
          text:
            handler.riskLevel !== "safe"
              ? `Waiting for approval: ${intent.action}`
              : `Running ${intent.action}...`
        });

        const actStart = performance.now();
        const res = await this.#executeSingle(intent, wrappedRunner);
        actionMs += Math.round(performance.now() - actStart);

        if (!this.#taskController.isCurrent(taskId, signal) || this.#paused) {
          return { ok: false, stale: true, taskId, message: "Cancelled.", results, metrics: {} };
        }

        if (!res.ok) {
          seenFailures.add(key);
          results.push(res);
          continue;
        }

        if (UI_VERIFY_ACTIONS.has(intent.action) && typeof this.#screenContext.verifyActionOutcome === "function") {
          this.#emit({
            state: "verifying",
            taskId,
            currentTask: clean,
            currentAction: intent.action,
            completedSteps: [...completedSteps],
            remainingSteps,
            activeApp: beforeApp,
            agentControlling: false,
            text: `Verifying ${intent.action}...`
          });

          const vStart = performance.now();
          const verification = await this.#screenContext.verifyActionOutcome({
            intent,
            beforeApp,
            beforeWindow,
            beforeSummary
          });
          verifyMs += Math.round(performance.now() - vStart);

          if (!this.#taskController.isCurrent(taskId, signal) || this.#paused) {
            return { ok: false, stale: true, taskId, message: "Cancelled.", results, metrics: {} };
          }

          beforeApp = verification.observation.activeApp;
          beforeWindow = verification.observation.windowTitle;
          beforeSummary = verification.observation.summary;

          if (verification.status === "failed") {
            seenFailures.add(key);
            results.push({ ok: false, message: verification.reason, data: { verification: verification.status } });
            continue;
          }
          if (verification.status === "uncertain") {
            completedSteps.push(`${intent.action} (unverified)`);
            results.push({
              ok: false,
              message: `Executed '${intent.action}', but outcome is unverified: ${verification.reason}`,
              data: { verification: "uncertain", executed: true }
            });
            continue;
          }
        }

        completedSteps.push(intent.action);
        results.push(res);
      }

      const summary = results.map((r) => r.message).filter(Boolean).join(" ") || "Done.";
      const totalMs = Math.round(performance.now() - totalStart);
      const metrics = { screenMs: obs.screenMs, planMs, actionMs, verifyMs, totalMs };

      if (!this.#taskController.isCurrent(taskId, signal) || this.#paused || this.#stopped) {
        return { ok: false, stale: true, taskId, message: "Cancelled.", results, metrics };
      }

      this.#taskController.finishTask(taskId);
      this.#emit({
        state: "listening",
        taskId,
        currentTask: clean,
        completedSteps,
        remainingSteps: [],
        activeApp: beforeApp,
        agentControlling: false,
        metrics,
        text: summary
      });
      return { ok: results.every((r) => r.ok), stale: false, taskId, message: summary, results, metrics };
    } catch (err) {
      this.#taskController.finishTask(taskId);
      if (signal.aborted || this.#paused) {
        return { ok: false, stale: true, taskId, message: "Cancelled.", results: [], metrics: {} };
      }
      const msg = err instanceof Error ? err.message : "Skydive execution error.";
      this.#emit({ state: "error", taskId, currentTask: clean, text: msg, agentControlling: false });
      return { ok: false, taskId, message: msg, results: [], metrics: {} };
    }
  }

  /**
   * @param {import("../core/types.mjs").ActionIntent} intent
   * @param {import("../core/types.mjs").CommandRunner} runner
   * @returns {Promise<import("../core/types.mjs").ActionResult>}
   */
  async #executeSingle(intent, runner) {
    const handler = this.#registry.get(intent.action);
    if (!handler) {
      return { ok: false, message: `Unknown action '${intent.action}'.` };
    }
    const auth = await this.#safetyGuard.authorize(handler, intent);
    if (!auth.allowed) {
      return { ok: false, message: `Blocked by Safety Guard (${auth.reason}).` };
    }
    return handler.execute(intent.params, {
      runCommand: runner,
      executeIntent: (nested) => this.#executeSingle(nested, runner)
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
    if (Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= 16_384 && Math.abs(y) <= 16_384) {
      return { x: Math.round(x) - 24, y: Math.round(y) - 24, width: 48, height: 48 };
    }
    return null;
  }

  /**
   * @param {Record<string, unknown>} payload
   */
  #emit(payload) {
    const nextState = /** @type {SkydiveState} */ (payload["state"] ?? this.#state);
    if (this.#stopped && nextState !== "idle") {
      return;
    }
    this.#state = nextState;
    this.#onEvent({ targetRect: null, ...payload });
  }
}
