/**
 * Phase 3 — Streaming Voice & Preliminary Safe Intent Extraction for Skydive Mode.
 * Allows Wednesday to start safe preliminary work (like opening an app) while the user
 * is still speaking, while strictly blocking incomplete or risky operations.
 * @module skydive/voice-stream
 */

const SAFE_APP_MAP = Object.freeze({
  chrome: "Google Chrome",
  "google chrome": "Google Chrome",
  safari: "Safari",
  youtube: "YouTube",
  spotify: "Spotify",
  notes: "Notes",
  terminal: "Terminal",
  finder: "Finder",
  vscode: "Visual Studio Code",
  "vs code": "Visual Studio Code"
});

const RISKY_PARTIAL_PATTERN =
  /\b(?:delete|remove|rm|send|submit|pay|buy|purchase|checkout|transfer|password|security|sudo|format|erase)\b/i;

/**
 * Inspect partial streaming speech and extract at most ONE safe preliminary intent
 * (e.g. "Open Chrome and find..." -> open_app("Google Chrome")) while the user keeps speaking.
 * Returns null if the partial phrase is ambiguous or mentions any risky keyword.
 * @param {string} partialTranscript
 * @returns {import("../core/types.mjs").ActionIntent | null}
 */
export function extractPreliminarySafeIntent(partialTranscript) {
  const clean = partialTranscript.trim();
  if (clean.length < 8 || RISKY_PARTIAL_PATTERN.test(clean)) {
    return null;
  }

  // Match "open <app> and ...", "<app> khol aur ...", "go to <app> ..."
  const openMatch = clean.match(
    /(?:open|launch|switch\s+to)\s+(google\s+chrome|chrome|safari|youtube|spotify|notes|terminal|finder|vs\s*code|vscode)\b(?:\s+(?:and|aur|then|to|par|pe)\b|\s*,)/i
  );
  if (openMatch?.[1]) {
    const app = SAFE_APP_MAP[openMatch[1].toLowerCase().replace(/\s+/g, " ")] ?? openMatch[1];
    return Object.freeze({ action: "open_app", params: { app }, rawText: clean });
  }

  const hinglishMatch = clean.match(
    /\b(google\s+chrome|chrome|safari|youtube|spotify|notes|terminal|finder)\s+(?:khol|open\s+kar)\b(?:\s+(?:aur|and|phir)\b|\s*,)/i
  );
  if (hinglishMatch?.[1]) {
    const app = SAFE_APP_MAP[hinglishMatch[1].toLowerCase().replace(/\s+/g, " ")] ?? hinglishMatch[1];
    return Object.freeze({ action: "open_app", params: { app }, rawText: clean });
  }

  return null;
}
