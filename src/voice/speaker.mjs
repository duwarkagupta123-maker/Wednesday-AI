/**
 * macOS Text-to-Speech (TTS) Speaker using built-in 'say'.
 * @module voice/speaker
 */

/**
 * Speaks assistant responses aloud on macOS.
 */
export class MacosSpeaker {
  /** @type {import("../core/types.mjs").CommandRunner} */
  #runCommand;
  /** @type {string} */
  #voice;

  /**
   * @param {import("../core/types.mjs").CommandRunner} runCommand
   * @param {string} [voice]
   */
  constructor(runCommand, voice = process.env["WEDNESDAY_VOICE"] ?? "") {
    this.#runCommand = runCommand;
    this.#voice = voice.trim();
  }

  /**
   * Speak text aloud.
   * @param {string} text
   * @returns {Promise<boolean>}
   */
  async speak(text) {
    const clean = text.trim();
    if (!clean) {
      return false;
    }
    const args = this.#voice ? ["-v", this.#voice, clean] : [clean];
    const out = await this.#runCommand("say", args);
    return out.code === 0;
  }
}
