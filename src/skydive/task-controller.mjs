/**
 * TaskController manages unique Skydive task IDs, AbortController cancellation propagation,
 * stale-result rejection, and single-active-plan enforcement.
 * @module skydive/task-controller
 */

/**
 * Coordinates cancellation and isolation of concurrent Skydive tasks.
 */
export class SkydiveTaskController {
  /** @type {number} */
  #seq = 0;
  /** @type {{ taskId: string, input: string, controller: AbortController } | null} */
  #active = null;

  /**
   * Start a new task, immediately aborting any previous in-flight task.
   * @param {string} input
   * @returns {{ taskId: string, controller: AbortController, signal: AbortSignal }}
   */
  beginTask(input) {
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
   * Cancel the active task immediately if one exists.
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
