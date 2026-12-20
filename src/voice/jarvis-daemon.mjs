/**
 * Always-on Jarvis wake-word daemon for hands-free macOS control.
 * @module voice/jarvis-daemon
 */
import { detectVoiceCapabilities } from "./voice-capabilities.mjs";

const DEFAULT_WAKE_WORDS = Object.freeze([
  "hey lucky",
  "ok lucky",
  "okay lucky",
  "lucky",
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

const SELF_ECHO_PATTERN = /^(?:yes|yes,?\s*i'?m\s+here|yes,?\s*sir|samajh\s+nahi\s+aaya|you|thank\s+you)\.?$/i;
const DEFAULT_FOLLOW_UP_MS = 8000;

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
  /** @type {import("../actions/input-socket-client.mjs").InputSocketClient | null} */
  #inputClient;
  /** @type {boolean} */
  #running = false;
  /** @type {number} */
  #armedUntil = 0;
  /** @type {string} */
  #lastSpokenText = "";

  /**
   * @param {{
   *   assistant: import("../core/assistant.mjs").WednesdayAssistant,
   *   listener: { listenOnce: () => Promise<{ text: string, mode: string }> },
   *   speaker: { speak: (text: string) => Promise<boolean> },
   *   runCommand: import("../core/types.mjs").CommandRunner,
   *   wakeWords?: readonly string[],
   *   orbNotifier?: import("./orb-state.mjs").OrbNotifier,
   *   nowMs?: () => number,
   *   followUpMs?: number,
   *   inputClient?: import("../actions/input-socket-client.mjs").InputSocketClient | null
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
    followUpMs = DEFAULT_FOLLOW_UP_MS,
    inputClient = null
  }) {
    this.#assistant = assistant;
    this.#listener = listener;
    this.#speaker = speaker;
    this.#runCommand = runCommand;
    this.#wakeWords = wakeWords;
    this.#notifyOrb = orbNotifier;
    this.#nowMs = nowMs;
    this.#inputClient = inputClient;
    const envFollowUp = Number(process.env["LUCKY_FOLLOW_UP_MS"] ?? process.env["WEDNESDAY_FOLLOW_UP_MS"]);
    this.#followUpMs =
      followUpMs !== DEFAULT_FOLLOW_UP_MS
        ? followUpMs
        : Number.isFinite(envFollowUp) && envFollowUp >= 1000
          ? envFollowUp
          : followUpMs;
  }

  /**
   * Detect whether a transcript is an echo of Wednesday's own most recent spoken output.
   * @param {string} transcript
   * @returns {boolean}
   */
  #isSelfEcho(transcript) {
    if (SELF_ECHO_PATTERN.test(transcript)) {
      return true;
    }
    if (!this.#lastSpokenText) {
      return false;
    }
    const cleanTranscript = transcript.toLowerCase().replace(/[^a-z0-9\s]/g, "").trim();
    const cleanSpoken = this.#lastSpokenText.toLowerCase().replace(/[^a-z0-9\s]/g, "").trim();
    return Boolean(cleanTranscript && cleanSpoken && cleanSpoken.includes(cleanTranscript));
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
          "Hands-free Lucky mode requires 'sox' (rec) and 'whisper-cpp'. Install via:\n  brew install sox whisper-cpp"
      };
    }
    return { ready: true, message: "Lucky voice pipeline ready." };
  }

  /**
   * Process a single transcribed phrase: check wake word (or armed follow-up), execute, and speak reply.
   * @param {string} transcript
   * @returns {Promise<{ triggered: boolean, results: readonly import("../core/types.mjs").ActionResult[], timings?: { orchestrateMs: number, ttsMs: number } }>}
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
      if (this.#isSelfEcho(clean)) {
        return { triggered: false, results: [] };
      }
      command = clean;
    } else if (!command) {
      this.#armedUntil = this.#nowMs() + this.#followUpMs;
      this.#notifyOrb("listening", "Listening...");
      this.#lastSpokenText = "Yes, I'm here.";
      await this.#speaker.speak("Yes, I'm here.");
      return { triggered: true, results: [] };
    }

    this.#notifyOrb("thinking", command);
    await this.#inputClient?.ensureTaskActive();
    const orchStart = performance.now();
    const results = await this.#assistant.handleInput(command);
    const orchestrateMs = Math.round(performance.now() - orchStart);

    const toSpeak = results
      .filter((r) => !(r.data && typeof r.data === "object" && "spoken" in r.data && r.data.spoken === true))
      .map((r) => r.message)
      .join(". ");

    let ttsMs = 0;
    if (toSpeak) {
      this.#notifyOrb("speaking", toSpeak);
      this.#lastSpokenText = toSpeak;
      const ttsStart = performance.now();
      try {
        await this.#speaker.speak(toSpeak);
      } catch {
        // Never fail command completion if TTS fails.
      }
      ttsMs = Math.round(performance.now() - ttsStart);
    }

    this.#armedUntil = this.#nowMs() + this.#followUpMs;
    this.#notifyOrb("listening", "Listening (follow-up)...");
    return { triggered: true, results, timings: { orchestrateMs, ttsMs } };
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
    log(`Lucky mode active. Say "${this.#wakeWords[3] ?? "Lucky"}" followed by your command.`);

    while (this.#running) {
      const heard = await this.#listener.listenOnce();
      if (!this.#running) {
        continue;
      }
      if (heard.mode === "permission_denied") {
        log(`[ERR] ${heard.error ?? "Microphone permission denied."}`);
        this.#notifyOrb("idle", "");
        this.stop();
        break;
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
