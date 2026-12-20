/**
 * Bounded ExecutionLoop enforcing SafetyGuard, step limits, and replanning on failure.
 * @module orchestration/execution-loop
 */
import { ResultVerifier } from "./result-verifier.mjs";

const DEFAULT_MAX_STEPS = 10;

/**
 * Executes planned ActionIntents through ActionRegistry and SafetyGuard.
 */
export class ExecutionLoop {
  /** @type {import("../core/action-registry.mjs").ActionRegistry} */
  #registry;
  /** @type {import("../core/safety-guard.mjs").SafetyGuard} */
  #safetyGuard;
  /** @type {import("../core/types.mjs").CommandRunner} */
  #runCommand;
  /** @type {ResultVerifier} */
  #verifier;
  /** @type {number} */
  #maxSteps;

  /**
   * @param {{
   *   registry: import("../core/action-registry.mjs").ActionRegistry,
   *   safetyGuard: import("../core/safety-guard.mjs").SafetyGuard,
   *   runCommand: import("../core/types.mjs").CommandRunner,
   *   verifier?: ResultVerifier,
   *   maxSteps?: number
   * }} deps
   */
  constructor({ registry, safetyGuard, runCommand, verifier, maxSteps = DEFAULT_MAX_STEPS }) {
    this.#registry = registry;
    this.#safetyGuard = safetyGuard;
    this.#runCommand = runCommand;
    this.#verifier = verifier ?? new ResultVerifier();
    this.#maxSteps = maxSteps;
  }

  /**
   * Execute a single ActionIntent through SafetyGuard and ActionRegistry.
   * @param {import("../core/types.mjs").ActionIntent} intent
   * @param {{ parentAuthorized?: boolean, parentAction?: string, runCommand?: import("../core/types.mjs").CommandRunner, signal?: AbortSignal }} [options]
   * @returns {Promise<import("../core/types.mjs").ActionResult>}
   */
  async executeIntent(intent, options = {}) {
    if (options.signal?.aborted) {
      return { ok: false, message: "Cancelled." };
    }
    const handler = this.#registry.get(intent.action);
    if (!handler) {
      return { ok: false, message: `Unknown action '${intent.action}'.` };
    }

    if (options.parentAuthorized) {
      this.#safetyGuard.recordParentAuthorized(handler, options.parentAction ?? "parent");
    } else {
      const auth = await this.#safetyGuard.authorize(handler, intent);
      if (!auth.allowed) {
        return { ok: false, message: `Blocked by Safety Guard (${auth.reason}).` };
      }
    }

    if (options.signal?.aborted) {
      return { ok: false, message: "Cancelled." };
    }

    const runner = options.runCommand ?? this.#runCommand;
    return handler.execute(intent.params, {
      runCommand: runner,
      signal: options.signal,
      executeIntent: (nested) =>
        this.executeIntent(nested, {
          parentAuthorized: true,
          parentAction: intent.action,
          runCommand: runner,
          signal: options.signal
        })
    });
  }

  /**
   * Run a sequence of intents with step caps and repeated-failure detection.
   * @param {readonly import("../core/types.mjs").ActionIntent[]} intents
   * @param {(failedIntent: import("../core/types.mjs").ActionIntent, result: import("../core/types.mjs").ActionResult) => Promise<readonly import("../core/types.mjs").ActionIntent[]>} [replanFn]
   * @returns {Promise<{ results: readonly import("../core/types.mjs").ActionResult[], stepsExecuted: number, replanned: boolean }>}
   */
  async run(intents, replanFn) {
    const queue = [...intents];
    /** @type {import("../core/types.mjs").ActionResult[]} */
    const results = [];
    /** @type {Map<string, number>} */
    const failureCounts = new Map();
    let stepsExecuted = 0;
    let replanned = false;

    while (queue.length > 0 && stepsExecuted < this.#maxSteps) {
      const intent = queue.shift();
      if (!intent) {
        break;
      }
      stepsExecuted += 1;
      const result = await this.executeIntent(intent);
      const check = this.#verifier.verifyStep({ intent, result, failureCounts });

      if (check.ok) {
        results.push(result);
        continue;
      }

      if (check.paused) {
        results.push(result);
        break;
      }

      if (check.repeatedFailure) {
        results.push({
          ok: false,
          message: `Stopped after repeated failure on '${intent.action}': ${result.message}`
        });
        break;
      }

      if (replanFn && !replanned) {
        const recovery = await replanFn(intent, result);
        if (recovery.length > 0) {
          replanned = true;
          queue.unshift(...recovery);
          continue;
        }
      }

      results.push(result);
      if (!replanFn) {
        break;
      }
    }

    return Object.freeze({
      results: Object.freeze(results),
      stepsExecuted,
      replanned
    });
  }
}
