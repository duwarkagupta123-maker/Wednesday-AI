/**
 * ResultVerifier inspects executed ActionResults, detects repeated failures, and checks completion.
 * @module orchestration/result-verifier
 */

/**
 * Verifies execution step outcomes and guards against failure loops.
 */
export class ResultVerifier {
  /** @type {number} */
  #maxRepeatedFailures;

  /**
   * @param {{ maxRepeatedFailures?: number }} [options]
   */
  constructor(options = {}) {
    this.#maxRepeatedFailures = options.maxRepeatedFailures ?? 2;
  }

  /**
   * Build a deterministic signature for an intent to detect repeated identical failures.
   * @param {import("../core/types.mjs").ActionIntent} intent
   * @returns {string}
   */
  signature(intent) {
    return `${intent.action}:${JSON.stringify(intent.params ?? {})}`;
  }

  /**
   * Evaluate whether execution should continue, replan, or stop.
   * @param {{
   *   intent: import("../core/types.mjs").ActionIntent,
   *   result: import("../core/types.mjs").ActionResult,
   *   failureCounts: Map<string, number>
   * }} step
   * @returns {{ ok: boolean, shouldReplan: boolean, repeatedFailure: boolean }}
   */
  verifyStep({ intent, result, failureCounts }) {
    if (result.ok) {
      return { ok: true, shouldReplan: false, repeatedFailure: false };
    }
    const sig = this.signature(intent);
    const nextCount = (failureCounts.get(sig) ?? 0) + 1;
    failureCounts.set(sig, nextCount);

    const repeatedFailure = nextCount >= this.#maxRepeatedFailures;
    return {
      ok: false,
      shouldReplan: !repeatedFailure,
      repeatedFailure
    };
  }
}
