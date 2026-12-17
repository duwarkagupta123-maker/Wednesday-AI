/**
 * TaskController manages unique Skydive task IDs, AbortController cancellation propagation
 * for both main tasks and preliminary partial-speech actions, and stale-result rejection.
 * @module skydive/task-controller
 */

/**
 * Coordinates cancellation and isolation of concurrent Skydive tasks and preliminary actions.
 */
export class SkydiveTaskController {
  /** @type {number} */
  #seq = 0;
  /** @type {{ taskId: string, input: string, controller: AbortController } | null} */
  #active = null;
  /** @type {{ prelimId: string, controller: AbortController } | null} */
  #preliminary = null;

  /**
   * Start a new task, immediately aborting any previous main task and preliminary action.
   * @param {string} input
   * @returns {{ taskId: string, controller: AbortController, signal: AbortSignal }}
   */
  beginTask(input) {
    this.cancelPreliminary("Replaced by full task.");
    if (this.#active) {
      this.#active.controller.abort(new Error("Task replaced by newer instruction."));
    }
    this.#seq += 1;
    const taskId = `skydive-${this.#seq}-${Date.now()}`;
    const controller = new AbortController();
    this.#active = { taskId, input, controller };
    return { taskId, controller, signal: controller.signal };
  }

  /**
   * Start a cancellable preliminary action lifecycle.
   * @returns {{ prelimId: string, controller: AbortController, signal: AbortSignal }}
   */
  beginPreliminary() {
    this.cancelPreliminary("Replaced by newer preliminary intent.");
    this.#seq += 1;
    const prelimId = `prelim-${this.#seq}-${Date.now()}`;
    const controller = new AbortController();
    this.#preliminary = { prelimId, controller };
    return { prelimId, controller, signal: controller.signal };
  }

  /**
   * Cancel any active preliminary action immediately.
   * @param {string} [reason]
   * @returns {string | null}
   */
  cancelPreliminary(reason = "Preliminary action cancelled.") {
    if (!this.#preliminary) {
      return null;
    }
    const { prelimId, controller } = this.#preliminary;
    if (!controller.signal.aborted) {
      controller.abort(new Error(reason));
    }
    this.#preliminary = null;
    return prelimId;
  }

  /**
   * Check whether a preliminary action is still active and un-aborted.
   * @param {string} prelimId
   * @param {AbortSignal} signal
   * @returns {boolean}
   */
  isPreliminaryCurrent(prelimId, signal) {
    return !signal.aborted && this.#preliminary?.prelimId === prelimId;
  }

  /**
   * Mark a preliminary action finished.
   * @param {string} prelimId
   */
  finishPreliminary(prelimId) {
    if (this.#preliminary?.prelimId === prelimId) {
      this.#preliminary = null;
    }
  }

  /**
   * Cancel the active main task immediately if one exists.
   * @param {string} [reason]
   * @returns {string | null} Cancelled taskId or null
   */
  cancelActive(reason = "Cancelled by user.") {
    if (!this.#active) {
      return null;
    }
    const { taskId, controller } = this.#active;
    if (!controller.signal.aborted) {
      controller.abort(new Error(reason));
    }
    this.#active = null;
    return taskId;
  }

  /**
   * Cancel both active main task and any in-flight preliminary action.
   * @param {string} [reason]
   */
  cancelAll(reason = "Cancelled.") {
    this.cancelPreliminary(reason);
    this.cancelActive(reason);
  }

  /**
   * Check whether a taskId is still the active, un-aborted task.
   * @param {string} taskId
   * @param {AbortSignal} signal
   * @returns {boolean}
   */
  isCurrent(taskId, signal) {
    return !signal.aborted && this.#active?.taskId === taskId;
  }

  /**
   * Mark a task finished if it is still the active task.
   * @param {string} taskId
   */
  finishTask(taskId) {
    if (this.#active?.taskId === taskId) {
      this.#active = null;
    }
  }

  /**
   * Get the currently active taskId (or null).
   * @returns {string | null}
   */
  getActiveTaskId() {
    return this.#active?.taskId ?? null;
  }

  /**
   * Wrap a CommandRunner so it respects AbortSignal before and during execution.
   * @param {import("../core/types.mjs").CommandRunner} runCommand
   * @param {AbortSignal} signal
   * @returns {import("../core/types.mjs").CommandRunner}
   */
  static wrapCommandRunner(runCommand, signal) {
    return async (cmd, args, timeoutMs) => {
      if (signal.aborted) {
        return { code: 130, stdout: "", stderr: "Aborted" };
      }
      return await /** @type {any} */ (runCommand)(cmd, args, timeoutMs, signal);
    };
  }
}
