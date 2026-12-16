/**
 * Zero-dependency .env loader for Wednesday CLI.
 * Loads KEY=VALUE pairs into process.env without overwriting existing env vars.
 * @module core/env-loader
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Strip matching single or double quotes around a value.
 * @param {string} value
 * @returns {string}
 */
function unquote(value) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * Load environment variables from a .env file if it exists.
 * @param {string} [filePath]
 * @param {Record<string, string | undefined>} [targetEnv]
 * @returns {number} Number of variables loaded
 */
export function loadEnvFile(filePath = resolve(process.cwd(), ".env"), targetEnv = process.env) {
  if (!existsSync(filePath)) {
    return 0;
  }

  const content = readFileSync(filePath, "utf8");
  let loaded = 0;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = line.slice(0, eqIdx).trim();
    const rawVal = line.slice(eqIdx + 1).trim();
    if (!key || targetEnv[key] !== undefined) {
      continue;
    }
    targetEnv[key] = unquote(rawVal);
    loaded += 1;
  }

  return loaded;
}
