/**
 * WednesdayAssistant orchestrates BrainProvider -> ActionRegistry -> SafetyGuard.
 * @module core/assistant
 */

/**
 * Main coordinator for parsing and executing user requests safely.
 */
export class WednesdayAssistant {
  /** @type {import("./types.mjs").BrainProvider} */
  #brain;
  /** @type {import("./action-registry.mjs").ActionRegistry} */
  #registry;
  /** @type {import("./safety-guard.mjs").SafetyGuard} */
  #safetyGuard;
  /** @type {import("./types.mjs").CommandRunner} */
  #runCommand;
  /** @type {((input: string, summary: string) => void) | undefined} */
  #onTurnComplete;

  /**
   * @param {{
   *   brain: import("./types.mjs").BrainProvider,
   *   registry: import("./action-registry.mjs").ActionRegistry,
   *   safetyGuard: import("./safety-guard.mjs").SafetyGuard,
   *   runCommand: import("./types.mjs").CommandRunner,
   *   onTurnComplete?: (input: string, summary: string) => void
   * }} deps
   */
  constructor({ brain, registry, safetyGuard, runCommand, onTurnComplete }) {
    this.#brain = brain;
    this.#registry = registry;
    this.#safetyGuard = safetyGuard;
    this.#runCommand = runCommand;
    this.#onTurnComplete = onTurnComplete;
  }

  /**
   * Parse natural language input and execute all resulting ActionIntents.
   * @param {string} input
   * @returns {Promise<readonly import("./types.mjs").ActionResult[]>}
   */
  async handleInput(input) {
    const intents = await this.#brain.parse(input);
    if (intents.length === 0) {
      return [{ ok: false, message: "Samajh nahi aaya." }];
    }

    const results = [];
    for (const intent of intents) {
      results.push(await this.executeIntent(intent));
    }
    const summary = results
      .map((r) => r.message)
      .filter(Boolean)
      .join(" ");
    if (summary && this.#onTurnComplete) {
      try {
        this.#onTurnComplete(input, summary);
      } catch {
        // Ignore history persistence errors so commands never fail.
      }
    }
    return Object.freeze(results);
  }

  /**
   * Execute a single ActionIntent through SafetyGuard and ActionRegistry.
   * @param {import("./types.mjs").ActionIntent} intent
   * @returns {Promise<import("./types.mjs").ActionResult>}
   */
  async executeIntent(intent) {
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
      executeIntent: (nested) => this.executeIntent(nested)
    });
  }

  /**
   * List all available action names and descriptions.
   * @returns {readonly { name: string, description: string, riskLevel: import("./types.mjs").RiskLevel }[]}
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
