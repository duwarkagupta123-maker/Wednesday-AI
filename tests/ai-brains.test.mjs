import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { GeminiBrain } from "../src/brain/gemini-brain.mjs";
import { OllamaBrain } from "../src/brain/ollama-brain.mjs";
import { FallbackBrain } from "../src/brain/fallback-brain.mjs";
import { LocalRuleBrain } from "../src/brain/local-rule-brain.mjs";
import { parseBrainJsonResponse } from "../src/brain/prompt-builder.mjs";
import { createBrain } from "../src/brain/brain-factory.mjs";

describe("parseBrainJsonResponse", () => {
  it("parses JSON arrays and strips markdown fences", () => {
    const raw = '```json\n[{"action":"open_app","params":{"app":"Chrome"}}]\n```';
    const intents = parseBrainJsonResponse(raw, "chrome khol");
    assert.equal(intents.length, 1);
    assert.equal(intents[0]?.action, "open_app");
    assert.deepEqual(intents[0]?.params, { app: "Chrome" });
    assert.equal(intents[0]?.rawText, "chrome khol");
  });

  it("supports { intents: [...] } wrapper objects", () => {
    const raw = '{"intents":[{"action":"set_volume","params":{"level":30}}]}';
    const intents = parseBrainJsonResponse(raw);
    assert.equal(intents.length, 1);
    assert.equal(intents[0]?.action, "set_volume");
  });

  it("supports single intent object and conversational fallback shapes", () => {
    const raw = '{"action":"reply","params":{"text":"Main badhiya hoon!"}}';
    const intents = parseBrainJsonResponse(raw);
    assert.equal(intents.length, 1);
    assert.equal(intents[0]?.action, "reply");

    const llmReply = '{"answer":"React is a UI library."}';
    const fallback = parseBrainJsonResponse(llmReply);
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0]?.action, "reply");
    assert.equal(fallback[0]?.params["text"], "React is a UI library.");
  });

  it("throws on invalid JSON", () => {
    assert.throws(() => parseBrainJsonResponse("not json"), /invalid JSON/);
  });
});

describe("GeminiBrain", () => {
  it("requires GEMINI_API_KEY", () => {
    assert.throws(() => new GeminiBrain({ apiKey: "" }), /GEMINI_API_KEY/);
  });

  it("parses multi-step intents from mocked Gemini API response", async () => {
    /** @type {typeof fetch} */
    const mockFetch = async (_url, init) => {
      const headers = /** @type {Record<string, string>} */ (init?.headers);
      assert.equal(headers["x-goog-api-key"], "test-key-123");
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify([
                      { action: "open_app", params: { app: "Spotify" } },
                      { action: "set_volume", params: { level: 50 } }
                    ])
                  }
                ]
              }
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const brain = new GeminiBrain({ apiKey: "test-key-123", fetchFn: mockFetch });
    const intents = await brain.parse("bhai spotify chala aur volume 50% kar");
    assert.equal(intents.length, 2);
    assert.equal(intents[0]?.action, "open_app");
    assert.equal(intents[1]?.action, "set_volume");
  });

  it("throws contextual error on non-2xx HTTP status", async () => {
    /** @type {typeof fetch} */
    const mockFetch = async () => new Response("rate limited", { status: 429 });
    const brain = new GeminiBrain({ apiKey: "test-key-123", fetchFn: mockFetch });
    await assert.rejects(() => brain.parse("chrome khol"), /status 429/);
  });
});

describe("OllamaBrain", () => {
  it("calls /api/chat and parses intents", async () => {
    let calledUrl = "";
    /** @type {typeof fetch} */
    const mockFetch = async (url) => {
      calledUrl = String(url);
      return new Response(
        JSON.stringify({
          message: {
            content: JSON.stringify([{ action: "toggle_dark_mode", params: { enabled: true } }])
          }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const brain = new OllamaBrain({ baseUrl: "http://127.0.0.1:11434/", fetchFn: mockFetch });
    const intents = await brain.parse("dark mode on kar");
    assert.equal(calledUrl, "http://127.0.0.1:11434/api/chat");
    assert.equal(intents.length, 1);
    assert.equal(intents[0]?.action, "toggle_dark_mode");
  });
});

describe("FallbackBrain", () => {
  it("falls back to LocalRuleBrain when primary brain throws", async () => {
    const failingPrimary = {
      name: "gemini",
      async parse() {
        throw new Error("Network offline");
      }
    };
    const hybrid = new FallbackBrain(failingPrimary, new LocalRuleBrain());
    const intents = await hybrid.parse("chrome khol aur volume 30% kar");

    assert.equal(intents.length, 2);
    assert.equal(intents[0]?.action, "open_app");
    assert.equal(intents[1]?.action, "set_volume");
  });

  it("createBrain('hybrid') with apiKey chains gemini -> ollama -> local", () => {
    const brain = createBrain("hybrid", { apiKey: "dummy-key" });
    assert.equal(brain.name, "hybrid(gemini->hybrid(ollama->local))");
  });
});
