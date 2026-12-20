/**
 * Priority 6 — Smarter Safe Preliminary Intent Extraction for Skydive Mode.
 * Supports English, Hindi, and Hinglish partial speech while strictly blocking
 * incomplete destructive, messaging, payment, or credential operations.
 * @module skydive/voice-stream
 */

const SAFE_APP_MAP = Object.freeze({
  chrome: "Google Chrome",
  "google chrome": "Google Chrome",
  safari: "Safari",
  youtube: "YouTube",
  yt: "YouTube",
  spotify: "Spotify",
  notes: "Notes",
  terminal: "Terminal",
  finder: "Finder",
  vscode: "Visual Studio Code",
  "vs code": "Visual Studio Code"
});

const RISKY_PARTIAL_PATTERN =
  /\b(?:delete|remove|rm|send|submit|pay|buy|purchase|checkout|transfer|password|security|sudo|format|erase|click|type|write|press|hotkey|shortcut|quit|close|bhej|hata|mitaa)\b/i;

/**
 * Inspect partial streaming speech and extract safe preliminary intents
 * (e.g. "Open Chrome and find...", "Safari kholo aur YouTube open karo", "Open Spotify and play...").
 * Never executes consequential or risky operations on partial speech.
 * @param {string} partialTranscript
 * @returns {import("../core/types.mjs").ActionIntent | null}
 */
export function extractPreliminarySafeIntent(partialTranscript) {
  const clean = partialTranscript.trim();
  if (clean.length < 8 || RISKY_PARTIAL_PATTERN.test(clean)) {
    return null;
  }

  // English: "Open Chrome and ...", "Launch Safari, then ...", "Switch to VS Code and ..."
  const openMatch = clean.match(
    /(?:open|launch|start|switch\s+to)\s+(google\s+chrome|chrome|safari|youtube|yt|spotify|notes|terminal|finder|vs\s*code|vscode)\b(?:\s+(?:and|aur|then|to|par|pe|for)\b|\s*,)/i
  );
  if (openMatch?.[1]) {
    const app = SAFE_APP_MAP[openMatch[1].toLowerCase().replace(/\s+/g, " ")] ?? openMatch[1];
    return Object.freeze({ action: "open_app", params: { app }, rawText: clean });
  }

  // Hinglish / Hindi: "Safari kholo aur ...", "Chrome khol phir ...", "Spotify chalu karo aur ..."
  const hinglishMatch = clean.match(
    /\b(google\s+chrome|chrome|safari|youtube|yt|spotify|notes|terminal|finder)\s+(?:kholo|khol|open\s+karo|open\s+kar|chalu\s+karo|chalu\s+kar)\b(?:\s+(?:aur|and|phir|toh)\b|\s*,)/i
  );
  if (hinglishMatch?.[1]) {
    const app = SAFE_APP_MAP[hinglishMatch[1].toLowerCase().replace(/\s+/g, " ")] ?? hinglishMatch[1];
    return Object.freeze({ action: "open_app", params: { app }, rawText: clean });
  }

  return null;
}
