/**
 * Central AI Orchestrator for Wednesday:
 * OBSERVE -> UNDERSTAND -> PLAN -> APPROVE -> EXECUTE -> VERIFY -> RESPOND.
 * @module orchestration/orchestrator
 */
import { ContextManager } from "./context-manager.mjs";
import { TaskPlanner } from "./task-planner.mjs";
import { ExecutionLoop } from "./execution-loop.mjs";

/**
 * Coordinates context observation, structured planning, safe execution, and verification.
 */
export class Orchestrator {
  /** @type {ContextManager} */
  #context;
  /** @type {TaskPlanner} */
  #planner;
  /** @type {ExecutionLoop} */
  #loop;
  /** @type {import("../core/action-registry.mjs").ActionRegistry} */
  #registry;
  /** @type {((input: string, summary: string) => void) | undefined} */
  #onTurnComplete;

  /**
   * @param {{
   *   brain: import("../core/types.mjs").BrainProvider,
   *   registry: import("../core/action-registry.mjs").ActionRegistry,
   *   safetyGuard: import("../core/safety-guard.mjs").SafetyGuard,
   *   runCommand: import("../core/types.mjs").CommandRunner,
   *   getMemoryContext?: () => string,
   *   onTurnComplete?: (input: string, summary: string) => void,
   *   maxSteps?: number
   * }} deps
   */
  constructor({ brain, registry, safetyGuard, runCommand, getMemoryContext, onTurnComplete, maxSteps }) {
    this.#registry = registry;
    this.#context = new ContextManager({ getMemoryContext, runCommand });
    this.#planner = new TaskPlanner({ brain, registry });
    this.#loop = new ExecutionLoop({ registry, safetyGuard, runCommand, maxSteps });
    this.#onTurnComplete = onTurnComplete;
  }

  /**
   * Run the full orchestration pipeline and return structured results plus timing telemetry.
   * @param {string} input
   * @param {{ includeActiveApp?: boolean }} [options]
   * @returns {Promise<{
   *   results: readonly import("../core/types.mjs").ActionResult[],
   *   summary: string,
   *   elapsedMs: number,
   *   stepsExecuted: number,
   *   replanned: boolean,
   *   rejectedActions: readonly string[]
   * }>}
   */
  async run(input, options = {}) {
    const startedAt = performance.now();
    const observation = await this.#context.observe(input, options);
    if (!observation.userInput) {
      return {
        results: [{ ok: false, message: "Please provide a command or question." }],
        summary: "Please provide a command or question.",
        elapsedMs: Math.round(performance.now() - startedAt),
        stepsExecuted: 0,
        replanned: false,
        rejectedActions: []
      };
    }

    const plan = await this.#planner.plan(observation.userInput);
    if (plan.intents.length === 0) {
      const msg =
        plan.rejected.length > 0
          ? `Blocked unsupported action(s): ${plan.rejected.join(", ")}.`
          : "Samajh nahi aaya.";
      return {
        results: [{ ok: false, message: msg }],
        summary: msg,
        elapsedMs: Math.round(performance.now() - startedAt),
        stepsExecuted: 0,
        replanned: false,
        rejectedActions: plan.rejected
      };
    }

    const exec = await this.#loop.run(plan.intents, async (failedIntent, result) => {
      const recoveryPrompt = `Previous step '${failedIntent.action}' failed with: ${result.message}. Original goal: ${observation.userInput}. Provide an alternative safe step or reply.`;
      const replan = await this.#planner.plan(recoveryPrompt);
      return replan.intents.filter(
        (i) => i.action !== failedIntent.action || JSON.stringify(i.params) !== JSON.stringify(failedIntent.params)
      );
    });

    const summary = exec.results.map((r) => r.message).filter(Boolean).join(" ");
    if (summary && this.#onTurnComplete) {
      try {
        this.#onTurnComplete(observation.userInput, summary);
      } catch {
        // Never fail command execution due to history persistence.
      }
    }

    return Object.freeze({
      results: exec.results,
      summary,
      elapsedMs: Math.round(performance.now() - startedAt),
      stepsExecuted: exec.stepsExecuted,
      replanned: exec.replanned,
      rejectedActions: plan.rejected
    });
  }

  /**
   * Drop-in compatibility with WednesdayAssistant.handleInput().
   * @param {string} input
   * @returns {Promise<readonly import("../core/types.mjs").ActionResult[]>}
   */
  async handleInput(input) {
    const out = await this.run(input);
    return out.results;
  }

  /**
   * List registered actions.
   * @returns {readonly { name: string, description: string, riskLevel: import("../core/types.mjs").RiskLevel }[]}
   */
  listActions() {
    return Object.freeze(
      this.#registry.list().map((h) => ({
        name: h.name,
        description: h.description,
        riskLevel: h.riskLevel
      }))
    );
  }
}
