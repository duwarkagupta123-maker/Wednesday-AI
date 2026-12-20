/**
 * TaskPlanner converts user requests + observed context into validated ActionIntent plans.
 * @module orchestration/task-planner
 */

import { getActionSchema, validateActionParams } from "../core/action-schemas.mjs";

const MAX_PLAN_STEPS = 8;

/**
 * Plans and validates structured action steps from a BrainProvider.
 */
export class TaskPlanner {
  /** @type {import("../core/types.mjs").BrainProvider} */
  #brain;
  /** @type {import("../core/action-registry.mjs").ActionRegistry} */
  #registry;

  /**
   * @param {{
   *   brain: import("../core/types.mjs").BrainProvider,
   *   registry: import("../core/action-registry.mjs").ActionRegistry
   * }} deps
   */
  constructor({ brain, registry }) {
    this.#brain = brain;
    this.#registry = registry;
  }

  /**
   * Generate and validate a bounded plan of ActionIntents.
   * @param {string} input
   * @param {import("../core/types.mjs").BrainRuntimeContext} [context]
   * @returns {Promise<{
   *   intents: readonly import("../core/types.mjs").ActionIntent[],
   *   rejected: readonly string[],
   *   rejectedDetails: readonly { action: string, reason: string }[]
   * }>}
   */
  async plan(input, context) {
    const rawIntents = await this.#brain.parse(input, context);
    /** @type {import("../core/types.mjs").ActionIntent[]} */
    const valid = [];
    /** @type {string[]} */
    const rejected = [];
    /** @type {{ action: string, reason: string }[]} */
    const rejectedDetails = [];

    for (const intent of rawIntents.slice(0, MAX_PLAN_STEPS)) {
      const actionName = intent && typeof intent.action === "string" ? intent.action.trim() : "";
      const handler = actionName ? this.#registry.get(actionName) : undefined;
      if (!handler) {
        const missing = actionName || "unknown";
        rejected.push(missing);
        rejectedDetails.push({ action: missing, reason: "Unknown action (not in allowlist)" });
        continue;
      }

      const params =
        intent.params && typeof intent.params === "object" && !Array.isArray(intent.params)
          ? intent.params
          : {};
      const check = validateActionParams(getActionSchema(handler), params);
      if (!check.ok) {
        rejected.push(handler.name);
        rejectedDetails.push({ action: handler.name, reason: check.reason });
        continue;
      }

      valid.push(Object.freeze({ action: handler.name, params, rawText: intent.rawText }));
    }

    return Object.freeze({
      intents: Object.freeze(valid),
      rejected: Object.freeze(rejected),
      rejectedDetails: Object.freeze(rejectedDetails)
    });
  }
}
