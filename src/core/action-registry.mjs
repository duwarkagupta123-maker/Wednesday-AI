/**
 * Polymorphic registry mapping action names to ActionHandler strategies (OCP).
 * @module core/action-registry
 */

export class ActionRegistry {
  /** @type {Map<string, import("./types.mjs").ActionHandler>} */
  #handlers = new Map();

  /**
   * Register an ActionHandler.
   * @param {import("./types.mjs").ActionHandler} handler
   * @returns {this}
   */
  register(handler) {
    const key = handler.name.trim();
    if (!key) {
      throw new Error("ActionHandler name must be non-empty.");
    }
    if (this.#handlers.has(key)) {
      throw new Error(`ActionHandler '${key}' is already registered.`);
    }
    this.#handlers.set(key, handler);
    return this;
  }

  /**
   * Retrieve a registered handler by name.
   * @param {string} name
   * @returns {import("./types.mjs").ActionHandler | undefined}
   */
  get(name) {
    return this.#handlers.get(name.trim());
  }

  /**
   * List all registered handlers.
   * @returns {readonly import("./types.mjs").ActionHandler[]}
   */
  list() {
    return Object.freeze(Array.from(this.#handlers.values()));
  }
}
