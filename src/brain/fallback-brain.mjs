/**
 * Hybrid FallbackBrain (Decorator/Composite over BrainProvider).
 * Tries primary AI brain first and falls back to LocalRuleBrain on failure or empty result.
 * @module brain/fallback-brain
 */

const BACKOFF_STEPS_MS = Object.freeze([10_000, 30_000, 120_000]);

/**
 * Wraps a primary BrainProvider with a deterministic fallback BrainProvider.
 */
export class FallbackBrain {
  /** @type {string} */
  name;
  /** @type {import("../core/types.mjs").BrainProvider} */
  #primary;
  /** @type {import("../core/types.mjs").BrainProvider} */
  #fallback;
  /** @type {readonly number[]} */
  #backoffStepsMs;
  /** @type {() => number} */
  #nowMs;
  /** @type {number} */
  #consecutiveFailures = 0;
  /** @type {number} */
  #skipPrimaryUntil = 0;

  /**
   * @param {import("../core/types.mjs").BrainProvider} primary
   * @param {import("../core/types.mjs").BrainProvider} fallback
   * @param {{ backoffStepsMs?: readonly number[], nowMs?: () => number }} [options]
   */
  constructor(primary, fallback, options = {}) {
    this.#primary = primary;
    this.#fallback = fallback;
    this.#backoffStepsMs = options.backoffStepsMs ?? BACKOFF_STEPS_MS;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    this.name = `hybrid(${primary.name}->${fallback.name})`;
  }

  /**
   * Parse user input using primary brain, falling back on error or empty result.
   * @param {string} input
   * @param {import("../core/types.mjs").BrainRuntimeContext} [context]
   * @returns {Promise<readonly import("../core/types.mjs").ActionIntent[]>}
   */
  async parse(input, context) {
    if (this.#nowMs() >= this.#skipPrimaryUntil) {
      try {
        const primaryIntents = await this.#primary.parse(input, context);
        if (primaryIntents.length > 0) {
          this.#consecutiveFailures = 0;
          this.#skipPrimaryUntil = 0;
          return primaryIntents;
        }
      } catch {
        const idx = Math.min(this.#consecutiveFailures, this.#backoffStepsMs.length - 1);
        const cooldownMs = this.#backoffStepsMs[idx] ?? 10_000;
        this.#consecutiveFailures += 1;
        this.#skipPrimaryUntil = this.#nowMs() + cooldownMs;
      }
    }
    return this.#fallback.parse(input, context);
  }
}
