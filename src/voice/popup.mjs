/**
 * Native macOS Quick Popup & GUI confirmation helper (Step 3).
 * @module voice/popup
 */

/**
 * Escape double quotes and backslashes for AppleScript string literals.
 * @param {string} value
 * @returns {string}
 */
function escapeAppleScript(value) {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Show a macOS GUI confirmation dialog for SafetyGuard in popup mode.
 * @param {import("../core/types.mjs").CommandRunner} runCommand
 * @param {string} promptMessage
 * @returns {Promise<boolean>}
 */
export async function showMacosConfirmDialog(runCommand, promptMessage) {
  const safeMsg = escapeAppleScript(promptMessage);
  const script = `display dialog "${safeMsg}" with title "Wednesday Safety Guard" buttons {"Cancel", "Allow"} default button "Cancel"`;
  const out = await runCommand("osascript", ["-e", script], 60_000);
  return out.code === 0 && out.stdout.includes("Allow");
}

/**
 * Show a macOS notification/result banner.
 * @param {import("../core/types.mjs").CommandRunner} runCommand
 * @param {string} title
 * @param {string} message
 * @returns {Promise<void>}
 */
export async function showMacosNotification(runCommand, title, message) {
  const safeTitle = escapeAppleScript(title);
  const safeMsg = escapeAppleScript(message);
  await runCommand("osascript", ["-e", `display notification "${safeMsg}" with title "${safeTitle}"`]);
}
