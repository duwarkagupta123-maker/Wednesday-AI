import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ModelConfiguration } from "../src/brain/model-config.mjs";
import {
  ModelFallbackManager,
  ModelHealthChecker,
  ModelRouter,
  OllamaModelManager
} from "../src/brain/ollama-model-manager.mjs";
import { OllamaBrain } from "../src/brain/ollama-brain.mjs";

describe("Phase 1 — ModelRouter & OllamaModelManager", () => {
  it("classifies prompts into fast, coding, reasoning, and vision roles", () => {
    const router = new ModelRouter();
    assert.equal(router.classifyRole("Open Chrome."), "fast");
    assert.equal(router.classifyRole("Set volume to 40%."), "fast");
    assert.equal(router.classifyRole("Explain this Java code."), "coding");
    assert.equal(router.classifyRole("Organize my entire workday based on my tasks."), "reasoning");
    assert.equal(router.classifyRole("Find the submit button on my screen."), "vision");
  });

  it("selects preferred qwen models when available and falls back to installed models", () => {
    const router = new ModelRouter(new ModelConfiguration());
    const full = router.selectModel("coding", ["qwen2.5-coder:7b", "llama3.2:latest"]);
    assert.equal(full.model, "qwen2.5-coder:7b");

    const localInstalled = ["llama3.2:latest", "qwen2.5-coder:1.5b-base", "llama3.1:8b"];
    assert.equal(router.selectModel("fast", localInstalled).model, "llama3.2:latest");
    assert.equal(router.selectModel("reasoning", localInstalled).model, "llama3.1:8b");
    assert.equal(router.selectModel("coding", localInstalled).model, "qwen2.5-coder:1.5b-base");
  });

  it("reports Ollama offline with clear setupHint when connection fails", async () => {
    /** @type {typeof fetch} */
    const offlineFetch = async () => {
      throw new Error("ECONNREFUSED");
    };
    const checker = new ModelHealthChecker({ fetchFn: offlineFetch });
    const status = await checker.check(true);
    assert.equal(status.running, false);
    assert.match(status.setupHint ?? "", /ollama serve/i);
  });

  it("evicts conflicting loaded models and routes OllamaBrain with fallback", async () => {
    /** @type {{ url: string, body: Record<string, unknown> }[]} */
    const requests = [];
    /** @type {typeof fetch} */
    const mockFetch = async (url, init) => {
      const urlStr = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      requests.push({ url: urlStr, body });

      if (urlStr.endsWith("/api/tags")) {
        return new Response(
          JSON.stringify({ models: [{ name: "llama3.1:8b" }, { name: "llama3.2:latest" }] }),
          { status: 200 }
        );
      }
      if (urlStr.endsWith("/api/ps")) {
        return new Response(JSON.stringify({ models: [{ name: "llama3.2:latest" }] }), { status: 200 });
      }
      if (urlStr.endsWith("/api/generate")) {
        return new Response(JSON.stringify({ done: true }), { status: 200 });
      }
      if (urlStr.endsWith("/api/chat")) {
        if (body.model === "llama3.1:8b") {
          return new Response("Model error", { status: 500 });
        }
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                intents: [{ action: "reply", params: { text: "Here is your plan." } }]
              })
            }
          }),
          { status: 200 }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const brain = new OllamaBrain({ useRouter: true, fetchFn: mockFetch });
    const intents = await brain.parse("Organize my entire workday based on my tasks.");
    assert.equal(intents.length, 1);
    assert.equal(intents[0]?.action, "reply");

    const evicted = requests.some((r) => r.url.endsWith("/api/generate") && r.body.keep_alive === 0);
    assert.equal(evicted, true);
  });

  it("supports streaming NDJSON tokens via OllamaModelManager.chat", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('{"message":{"content":"{\\"intents\\":[]}"}}\n'));
        controller.close();
      }
    });
    /** @type {typeof fetch} */
    const streamFetch = async () => new Response(stream, { status: 200 });
    const manager = new OllamaModelManager({ fetchFn: streamFetch });
    const tokens = [];
    const text = await manager.chat({
      model: "llama3.2:latest",
      messages: [{ role: "user", content: "hi" }],
      spec: manager.config.roles.fast,
      onToken: (tok) => tokens.push(tok)
    });
    assert.equal(tokens.length, 1);
    assert.equal(text, '{"intents":[]}');
    assert.ok(new ModelFallbackManager(manager));
  });
});
