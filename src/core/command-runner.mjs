/**
 * System command runner using execFile (no shell interpolation by default).
 * @module core/command-runner
 */
import { execFile } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Create a production CommandRunner backed by node:child_process execFile.
 * @returns {import("./types.mjs").CommandRunner}
 */
export function createSystemCommandRunner() {
  return (cmd, args, timeoutMs = DEFAULT_TIMEOUT_MS, signal = undefined) =>
    new Promise((resolve) => {
      if (signal?.aborted) {
        resolve({ code: 130, stdout: "", stderr: "Aborted" });
        return;
      }
      execFile(cmd, [...args], { timeout: timeoutMs, encoding: "utf8", signal }, (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout: stdout.trim(), stderr: stderr.trim() });
          return;
        }
        const exitCode = typeof error.code === "number" ? error.code : 1;
        resolve({
          code: exitCode,
          stdout: (stdout ?? "").trim(),
          stderr: (stderr ?? error.message ?? "Command failed").trim()
        });
      });
    });
}
