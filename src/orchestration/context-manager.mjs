/**
 * ContextManager collects runtime environment, memory, and conversation context (OBSERVE).
 * @module orchestration/context-manager
 */

/**
 * Gathers observation context for planning and verification.
 */
export class ContextManager {
  /** @type {() => string} */
  #getMemoryContext;
  /** @type {import("../core/types.mjs").CommandRunner | undefined} */
  #runCommand;

  /**
   * @param {{
   *   getMemoryContext?: () => string,
   *   runCommand?: import("../core/types.mjs").CommandRunner
   * }} [options]
   */
  constructor(options = {}) {
    this.#getMemoryContext = options.getMemoryContext ?? (() => "");
    this.#runCommand = options.runCommand;
  }

  /**
   * Observe current context before planning.
   * @param {string} userInput
   * @param {{ includeActiveApp?: boolean }} [options]
   * @returns {Promise<{ userInput: string, memoryContext: string, activeApp: string, observedAt: string }>}
   */
  async observe(userInput, options = {}) {
    const memoryContext = this.#getMemoryContext();
    let activeApp = "";

    if (options.includeActiveApp && this.#runCommand) {
      try {
        const res = await this.#runCommand("osascript", [
          "-e",
          'tell application "System Events" to get name of first application process whose frontmost is true'
        ]);
        if (res.code === 0) {
          activeApp = res.stdout.trim();
        }
      } catch {
        activeApp = "";
      }
    }

    return Object.freeze({
      userInput: userInput.trim(),
      memoryContext,
      activeApp,
      observedAt: new Date().toISOString()
    });
  }
}
