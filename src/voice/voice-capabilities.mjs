/**
 * Detects installed macOS voice & audio binaries.
 * @module voice/voice-capabilities
 */

/**
 * @typedef {Object} VoiceCapabilities
 * @property {boolean} say
 * @property {boolean} osascript
 * @property {boolean} rec
 * @property {boolean} whisper
 * @property {boolean} whisperCli
 */

/**
 * Check if a binary exists on PATH using 'which'.
 * @param {import("../core/types.mjs").CommandRunner} runCommand
 * @param {string} bin
 * @returns {Promise<boolean>}
 */
async function hasBinary(runCommand, bin) {
  const out = await runCommand("which", [bin]);
  return out.code === 0 && out.stdout.length > 0;
}

/**
 * Probe available voice/STT tools on the current machine.
 * @param {import("../core/types.mjs").CommandRunner} runCommand
 * @returns {Promise<VoiceCapabilities>}
 */
export async function detectVoiceCapabilities(runCommand) {
  const [say, osascript, rec, whisper, whisperCli] = await Promise.all([
    hasBinary(runCommand, "say"),
    hasBinary(runCommand, "osascript"),
    hasBinary(runCommand, "rec"),
    hasBinary(runCommand, "whisper"),
    hasBinary(runCommand, "whisper-cli")
  ]);

  return Object.freeze({ say, osascript, rec, whisper, whisperCli });
}
