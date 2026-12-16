import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createScreenAgentAction } from "../src/actions/screen-agent.mjs";

describe("createScreenAgentAction", () => {
  it("requires GEMINI_API_KEY when missing", async () => {
    const prev = process.env["GEMINI_API_KEY"];
    delete process.env["GEMINI_API_KEY"];
    try {
      const handler = createScreenAgentAction();
      const res = await handler.execute(
        { goal: "Open Chrome" },
        {
          runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
          executeIntent: async () => ({ ok: true, message: "ok" })
        }
      );
      assert.equal(res.ok, false);
      assert.match(res.message, /GEMINI_API_KEY/);
    } finally {
      if (prev !== undefined) {
        process.env["GEMINI_API_KEY"] = prev;
      }
    }
  });

  it("executes multi-step observe -> plan -> act loop until done", async () => {
    const prev = process.env["GEMINI_API_KEY"];
    process.env["GEMINI_API_KEY"] = "test-vision-key";
    let step = 0;

    /** @type {typeof fetch} */
    const mockFetch = async () => {
      step += 1;
      const body =
        step === 1
          ? { done: false, action: "open_app", params: { app: "Google Chrome" } }
          : { done: true, summary: "Opened Chrome cleanly." };
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(body) }] } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    try {
      /** @type {string[]} */
      const executed = [];
      const handler = createScreenAgentAction({ fetchFn: mockFetch, maxSteps: 4 });
      const res = await handler.execute(
        { goal: "Open Chrome" },
        {
          runCommand: async (cmd, args) => {
            if (cmd === "screencapture" && args[1]) {
              writeFileSync(args[1], "fake-png");
            }
            return { code: 0, stdout: "", stderr: "" };
          },
          executeIntent: async (intent) => {
            executed.push(intent.action);
            return { ok: true, message: "Opened Chrome" };
          }
        }
      );

      assert.equal(res.ok, true);
      assert.equal(res.message, "Opened Chrome cleanly.");
      assert.deepEqual(executed, ["open_app"]);
    } finally {
      if (prev === undefined) {
        delete process.env["GEMINI_API_KEY"];
      } else {
        process.env["GEMINI_API_KEY"] = prev;
      }
    }
  });
});
