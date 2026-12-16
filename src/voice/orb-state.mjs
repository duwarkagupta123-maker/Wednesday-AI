/**
 * Lightweight state bridge for the floating Siri-style orb in Wednesday.app.
 * @module voice/orb-state
 */
import { writeFileSync } from "node:fs";

export const DEFAULT_ORB_STATE_PATH = "/tmp/wednesday-orb-state.json";

/**
 * @typedef {"idle" | "listening" | "thinking" | "speaking"} OrbVisualState
 */

/**
 * @typedef {(state: OrbVisualState, text?: string) => void} OrbNotifier
 */

/**
 * Create an OrbNotifier that writes JSON state to disk for Wednesday.app.
 * @param {string} [filePath]
 * @returns {OrbNotifier}
 */
export function createFileOrbNotifier(filePath = DEFAULT_ORB_STATE_PATH) {
  return (state, text = "") => {
    try {
      const payload = JSON.stringify({
        state,
        text: text.slice(0, 140),
        updatedAt: Date.now()
      });
      writeFileSync(filePath, payload, "utf8");
    } catch {
      // UI orb is best-effort; never crash voice daemon on UI state write failure.
    }
  };
}
