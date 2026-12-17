/**
 * Priority 5 — Modular Real-Time Multimodal Provider Evaluation & Registry.
 * Explicitly documents capabilities (streaming audio, live frames, tool calling, privacy, cost)
 * and never silently downgrades a real-time capability claim to a batch-only model.
 * @module skydive/realtime-provider
 */

/**
 * @typedef {Object} ProviderCapabilityProfile
 * @property {string} id
 * @property {string} label
 * @property {boolean} streamingAudioIn
 * @property {boolean} streamingAudioOut
 * @property {boolean} liveImageFrames
 * @property {boolean} toolCalling
 * @property {boolean} interruptionSupport
 * @property {"local" | "cloud"} privacy
 * @property {string} costNotes
 * @property {readonly string[]} requiredCredentials
 * @property {string} macosCompatibility
 */

/** @type {Readonly<Record<string, ProviderCapabilityProfile>>} */
export const REALTIME_PROVIDER_PROFILES = Object.freeze({
  "macos-hybrid-stream": Object.freeze({
    id: "macos-hybrid-stream",
    label: "macOS Native Stream (SFSpeechRecognizer + ScreenCaptureKit + Gemini/Ollama)",
    streamingAudioIn: true,
    streamingAudioOut: false,
    liveImageFrames: true,
    toolCalling: true,
    interruptionSupport: true,
    privacy: "local",
    costNotes: "Free local audio/screen capture; optional Gemini API token cost for vision/planning.",
    requiredCredentials: Object.freeze([]),
    macosCompatibility: "Native macOS 12.3+ (ScreenCaptureKit + Speech framework)"
  }),
  "gemini-live": Object.freeze({
    id: "gemini-live",
    label: "Gemini Multimodal Live API (WebSocket BidiGenerateContent)",
    streamingAudioIn: true,
    streamingAudioOut: true,
    liveImageFrames: true,
    toolCalling: true,
    interruptionSupport: true,
    privacy: "cloud",
    costNotes: "Paid Gemini API usage billed per audio/image/text token.",
    requiredCredentials: Object.freeze(["GEMINI_API_KEY"]),
    macosCompatibility: "Cross-platform WebSocket (requires user-approved cloud audio/screen streaming)"
  }),
  "ollama-batch": Object.freeze({
    id: "ollama-batch",
    label: "Local Ollama (qwen3.5 / llama3.2)",
    streamingAudioIn: false,
    streamingAudioOut: false,
    liveImageFrames: false,
    toolCalling: true,
    interruptionSupport: false,
    privacy: "local",
    costNotes: "100% free & offline on Apple Silicon 16 GB RAM.",
    requiredCredentials: Object.freeze([]),
    macosCompatibility: "Native macOS Apple Silicon Metal"
  })
});

/**
 * Inspect capability profile and validate whether a provider satisfies requested realtime features.
 * Never silently claims a batch-only provider supports streaming audio.
 * @param {string} providerId
 * @param {{ requireStreamingAudio?: boolean, requireLiveFrames?: boolean }} [requirements]
 * @returns {{ supported: boolean, profile: ProviderCapabilityProfile | null, reason?: string }}
 */
export function evaluateRealtimeProvider(providerId, requirements = {}) {
  const profile = REALTIME_PROVIDER_PROFILES[providerId] ?? null;
  if (!profile) {
    return {
      supported: false,
      profile: null,
      reason: `Unknown realtime provider '${providerId}'.`
    };
  }
  if (requirements.requireStreamingAudio && !profile.streamingAudioIn) {
    return {
      supported: false,
      profile,
      reason: `'${profile.label}' does not support native streaming audio input.`
    };
  }
  if (requirements.requireLiveFrames && !profile.liveImageFrames) {
    return {
      supported: false,
      profile,
      reason: `'${profile.label}' does not support continuous live image frame input.`
    };
  }
  for (const envKey of profile.requiredCredentials) {
    if (!(process.env[envKey] ?? "").trim()) {
      return {
        supported: false,
        profile,
        reason: `Missing required credential '${envKey}' for '${profile.label}'.`
      };
    }
  }
  return { supported: true, profile };
}
