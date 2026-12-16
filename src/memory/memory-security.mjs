/**
 * Memory security, user isolation, secret filtering, and filesystem permission helpers.
 * @module memory/memory-security
 */
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { containsSensitiveSecret } from "./memory-store.mjs";

const DEFAULT_USER_ID = "default";

/**
 * Sanitize and enforce a non-empty userId for strict per-user isolation.
 * @param {string | undefined} userId
 * @returns {string}
 */
export function normalizeUserId(userId) {
  const clean = typeof userId === "string" ? userId.trim().replace(/[^a-zA-Z0-9._-]/g, "_") : "";
  return clean || DEFAULT_USER_ID;
}

/**
 * Validate memory text against empty input and credential/secret leakage.
 * @param {string} text
 * @returns {string}
 */
export function validateMemoryText(text) {
  const clean = typeof text === "string" ? text.trim() : "";
  if (!clean) {
    throw new Error("Memory text must be non-empty.");
  }
  if (containsSensitiveSecret(clean)) {
    throw new Error("Refusing to store sensitive credentials (passwords, API keys, or tokens) in personal memory.");
  }
  return clean;
}

/**
 * Ensure parent directory exists with 0700 owner-only permissions.
 * @param {string} filePath
 */
export function ensureSecureDirectory(filePath) {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

/**
 * Enforce 0600 owner-only permissions on a persisted memory file.
 * @param {string} filePath
 */
export function enforceOwnerOnlyFileMode(filePath) {
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Ignore on filesystems that do not support POSIX chmod.
  }
}
