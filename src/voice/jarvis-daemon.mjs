/**
 * Always-on Jarvis wake-word daemon for hands-free macOS control.
 * @module voice/jarvis-daemon
 */
import { detectVoiceCapabilities } from "./voice-capabilities.mjs";

const DEFAULT_WAKE_WORDS = Object.freeze([
  "hey wednesday",
  "ok wednesday",
  "okay wednesday",
  "wednesday",
  "wensday",
  "whensday",
  "wednes day",
  "he wins d",
  "wins d",
  "win's day",
  "hey jarvis",
  "jarvis"
]);

const SELF_ECHO_PATTERN = /^(?:yes|yes,?\s*sir|samajh\s+nahi\s+aaya|you|thank\s+you)\.?$/i;
const DEFAULT_FOLLOW_UP_MS = 5000;

/**
 * Convert a wake phrase into a regex that tolerates punctuation/whitespace between words.
 * @param {string} wake
 * @returns {RegExp}
 */
function buildWakeRegex(wake) {
  const escapedWords = wake
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`\\b${escapedWords.join("[\\s,.'-]+")}\\b`, "i");
}

/**
 * Extract the actionable command after a wake word, or return null if no wake word matched.
 * @param {string} transcript
 * @param {readonly string[]} [wakeWords]
 * @returns {string | null}
 */
export function extractWakeCommand(transcript, wakeWords = DEFAULT_WAKE_WORDS) {
  const clean = transcript.trim();
  if (!clean || /^\[.*\]$|^\(.*\)$/.test(clean)) {
    return null;
  }

  const sorted = [...wakeWords].sort((a, b) => b.length - a.length);

  for (const wake of sorted) {
    const match = clean.match(buildWakeRegex(wake));
    if (match && match.index !== undefined) {
      const after = clean.slice(match.index + match[0].length).replace(/^[\s,.:!?-]+/, "").trim();
      return after;
    }
  }
  return null;
}

/**
 * Continuous hands-free voice loop: listen -> wake-word check -> execute -> speak.
 */
export class JarvisDaemon {
  /** @type {import("../core/assistant.mjs").WednesdayAssistant} */
  #assistant;
  /** @type {{ listenOnce: () => Promise<{ text: string, mode: string }> }} */
  #listener;
  /** @type {{ speak: (text: string) => Promise<boolean> }} */
  #speaker;
  /** @type {import("../core/types.mjs").CommandRunner} */
  #runCommand;
  /** @type {readonly string[]} */
  #wakeWords;
  /** @type {import("./orb-state.mjs").OrbNotifier} */
  #notifyOrb;
  /** @type {() => number} */
  #nowMs;
  /** @type {number} */
  #followUpMs;
  /** @type {boolean} */
  #running = false;
  /** @type {number} */
  #armedUntil = 0;

  /**
   * @param {{
   *   assistant: import("../core/assistant.mjs").WednesdayAssistant,
   *   listener: { listenOnce: () => Promise<{ text: string, mode: string }> },
   *   speaker: { speak: (text: string) => Promise<boolean> },
   *   runCommand: import("../core/types.mjs").CommandRunner,
   *   wakeWords?: readonly string[],
   *   orbNotifier?: import("./orb-state.mjs").OrbNotifier,
   *   nowMs?: () => number,
   *   followUpMs?: number
   * }} deps
   */
  constructor({
    assistant,
    listener,
    speaker,
    runCommand,
    wakeWords = DEFAULT_WAKE_WORDS,
    orbNotifier = () => {},
    nowMs = () => Date.now(),
    followUpMs = DEFAULT_FOLLOW_UP_MS
  }) {
    this.#assistant = assistant;
    this.#listener = listener;
    this.#speaker = speaker;
    this.#runCommand = runCommand;
    this.#wakeWords = wakeWords;
    this.#notifyOrb = orbNotifier;
    this.#nowMs = nowMs;
    this.#followUpMs = followUpMs;
  }

  /**
   * Verify required mic & STT binaries exist before starting the loop.
   * @returns {Promise<{ ready: boolean, message: string }>}
   */
  async checkPreflight() {
    const caps = await detectVoiceCapabilities(this.#runCommand);
    if (!caps.rec || (!caps.whisper && !caps.whisperCli)) {
      return {
        ready: false,
        message:
          "Hands-free Jarvis mode requires 'sox' (rec) and 'whisper-cpp'. Install via:\n  brew install sox whisper-cpp"
      };
    }
    return { ready: true, message: "Jarvis voice pipeline ready." };
  }

  /**
   * Process a single transcribed phrase: check wake word (or armed follow-up), execute, and speak reply.
   * @param {string} transcript
   * @returns {Promise<{ triggered: boolean, results: readonly import("../core/types.mjs").ActionResult[] }>}
   */
  async processTranscript(transcript) {
    const clean = transcript.trim();
    const isArmed = this.#nowMs() < this.#armedUntil;
    if (!clean || /^\[.*\]$|^\(.*\)$/.test(clean)) {
      if (!isArmed) {
        this.#notifyOrb("idle", "");
      }
      return { triggered: false, results: [] };
    }

    let command = extractWakeCommand(clean, this.#wakeWords);
    if (command === null) {
      if (!isArmed) {
        return { triggered: false, results: [] };
      }
      if (SELF_ECHO_PATTERN.test(clean)) {
        return { triggered: false, results: [] };
      }
      command = clean;
    } else if (!command) {
      this.#armedUntil = this.#nowMs() + this.#followUpMs;
      this.#notifyOrb("listening", "Listening...");
      await this.#speaker.speak("Yes?");
      await new Promise((r) => setTimeout(r, 250));
      return { triggered: true, results: [] };
    }

    this.#notifyOrb("thinking", command);
    const results = await this.#assistant.handleInput(command);
    const toSpeak = results
      .filter((r) => !(r.data && typeof r.data === "object" && "spoken" in r.data && r.data.spoken === true))
      .map((r) => r.message)
      .join(". ");
    if (toSpeak) {
      this.#notifyOrb("speaking", toSpeak);
      await this.#speaker.speak(toSpeak);
    }
    this.#armedUntil = this.#nowMs() + this.#followUpMs;
    this.#notifyOrb("listening", "Listening (5s)...");
    return { triggered: true, results };
  }

  /**
   * Start the continuous listening loop until stop() is called.
   * @param {(line: string) => void} [log]
   * @returns {Promise<void>}
   */
  async start(log = console.log) {
    const preflight = await this.checkPreflight();
    if (!preflight.ready) {
      throw new Error(preflight.message);
    }

    this.#running = true;
    log(`Jarvis mode active. Say "${this.#wakeWords[1] ?? "Wednesday"}" followed by your command.`);

    while (this.#running) {
      const heard = await this.#listener.listenOnce();
      if (!this.#running) {
        continue;
      }
      if (!heard.text) {
        if (this.#nowMs() >= this.#armedUntil) {
          this.#notifyOrb("idle", "");
        }
        continue;
      }
      log(`[heard] ${heard.text}`);
      const outcome = await this.processTranscript(heard.text);
      if (outcome.triggered) {
        for (const r of outcome.results) {
          log(`${r.ok ? "[OK]" : "[ERR]"} ${r.message}`);
        }
      } else if (this.#nowMs() >= this.#armedUntil) {
        this.#notifyOrb("idle", "");
      }
    }
  }

  /**
   * Request graceful shutdown of the listening loop.
   */
  stop() {
    this.#running = false;
  }
}
