/**
 * Hybrid FallbackBrain (Decorator/Composite over BrainProvider).
 * Tries primary AI brain first and falls back to LocalRuleBrain on failure or empty result.
 * @module brain/fallback-brain
 */

const CIRCUIT_COOLDOWN_MS = 5 * 60 * 1000;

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
  /** @type {number} */
  #skipPrimaryUntil = 0;

  /**
   * @param {import("../core/types.mjs").BrainProvider} primary
   * @param {import("../core/types.mjs").BrainProvider} fallback
   */
  constructor(primary, fallback) {
    this.#primary = primary;
    this.#fallback = fallback;
    this.name = `hybrid(${primary.name}->${fallback.name})`;
  }

  /**
   * Parse user input using primary brain, falling back on error or empty result.
   * @param {string} input
   * @returns {Promise<readonly import("../core/types.mjs").ActionIntent[]>}
   */
  async parse(input) {
    if (Date.now() >= this.#skipPrimaryUntil) {
      try {
        const primaryIntents = await this.#primary.parse(input);
        if (primaryIntents.length > 0) {
          return primaryIntents;
        }
      } catch {
        this.#skipPrimaryUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
      }
    }
    return this.#fallback.parse(input);
  }
}
