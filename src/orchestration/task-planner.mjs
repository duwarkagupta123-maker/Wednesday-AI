/**
 * TaskPlanner converts user requests + observed context into validated ActionIntent plans.
 * @module orchestration/task-planner
 */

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
   * @returns {Promise<{ intents: readonly import("../core/types.mjs").ActionIntent[], rejected: readonly string[] }>}
   */
  async plan(input) {
    const rawIntents = await this.#brain.parse(input);
    /** @type {import("../core/types.mjs").ActionIntent[]} */
    const valid = [];
    /** @type {string[]} */
    const rejected = [];

    for (const intent of rawIntents.slice(0, MAX_PLAN_STEPS)) {
      if (!intent || typeof intent.action !== "string" || !this.#registry.get(intent.action)) {
        rejected.push(intent?.action || "unknown");
        continue;
      }
      const params =
        intent.params && typeof intent.params === "object" && !Array.isArray(intent.params)
          ? intent.params
          : {};
      valid.push(Object.freeze({ action: intent.action, params, rawText: intent.rawText }));
    }

    return Object.freeze({
      intents: Object.freeze(valid),
      rejected: Object.freeze(rejected)
    });
  }
}
