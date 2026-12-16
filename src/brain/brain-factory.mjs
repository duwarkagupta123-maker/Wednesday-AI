/**
 * Factory for selecting the active BrainProvider (DIP / Strategy).
 * Supports: local, gemini, ollama, hybrid.
 * @module brain/brain-factory
 */
import { LocalRuleBrain } from "./local-rule-brain.mjs";
import { GeminiBrain } from "./gemini-brain.mjs";
import { OllamaBrain } from "./ollama-brain.mjs";
import { FallbackBrain } from "./fallback-brain.mjs";

/**
 * Create a BrainProvider by name.
 * @param {string} [providerName]
 * @param {{
 *   actions?: readonly { name: string, description: string }[],
 *   getMemoryContext?: () => string,
 *   apiKey?: string,
 *   model?: string,
 *   baseUrl?: string,
 *   fetchFn?: typeof fetch
 * }} [options]
 * @returns {import("../core/types.mjs").BrainProvider}
 */
export function createBrain(providerName = process.env["WEDNESDAY_BRAIN"] ?? "local", options = {}) {
  const normalized = providerName.trim().toLowerCase();
  const local = new LocalRuleBrain();

  if (normalized === "local" || normalized === "") {
    return local;
  }

  if (normalized === "gemini") {
    return new GeminiBrain(options);
  }

  if (normalized === "ollama") {
    return new OllamaBrain({ ...options, useRouter: options.useRouter ?? true });
  }

  if (normalized === "hybrid") {
    const hasGeminiKey = Boolean((options.apiKey ?? process.env["GEMINI_API_KEY"] ?? "").trim());
    const ollamaFallback = new FallbackBrain(new OllamaBrain({ ...options, useRouter: options.useRouter ?? true }), local);
    if (hasGeminiKey) {
      return new FallbackBrain(new GeminiBrain(options), ollamaFallback);
    }
    return ollamaFallback;
  }

  throw new Error(
    `Unknown brain provider '${providerName}'. Supported: local, gemini, ollama, hybrid.`
  );
}
