/**
 * Bounded Agentic Screen Loop (Freefall-style observe -> plan -> act).
 * Delegates every action through ActionContext.executeIntent so SafetyGuard is enforced.
 * @module actions/screen-agent
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync, rmSync } from "node:fs";

const MAX_STEPS = 4;

/**
 * Ask Gemini Vision for the next single GUI action given the current screen and goal.
 * @param {string} pngPath
 * @param {string} goal
 * @param {readonly string[]} history
 * @param {typeof fetch} fetchFn
 * @param {string} apiKey
 * @returns {Promise<{ done: boolean, summary?: string, action?: string, params?: Record<string, unknown> }>}
 */
async function planNextScreenStep(pngPath, goal, history, fetchFn, apiKey) {
  const base64 = readFileSync(pngPath).toString("base64");
  const model = (process.env["WEDNESDAY_GEMINI_MODEL"] ?? "gemini-2.0-flash").trim();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const prompt = [
    `Goal: ${goal}`,
    `Previous steps: ${history.length > 0 ? history.join(" -> ") : "none"}`,
    "Available actions: open_app(app), open_url(url), click_at(x,y), type_text(text), press_key(key), scroll_screen(direction).",
    'Return ONLY JSON: either {"done": true, "summary": "..."} or {"done": false, "action": "<name>", "params": {...}}.'
  ].join("\n");

  const response = await fetchFn(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            { text: prompt },
            { inlineData: { mimeType: "image/png", data: base64 } }
          ]
        }
      ],
      generationConfig: { temperature: 0.1, responseMimeType: "application/json" }
    }),
    signal: AbortSignal.timeout(15_000)
  });

  if (!response.ok) {
    throw new Error(`Screen planner failed with status ${response.status}`);
  }
  /** @type {{ candidates?: { content?: { parts?: { text?: string }[] } }[] }} */
  const payload = await response.json();
  const raw = payload.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? "";
  return JSON.parse(raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, ""));
}

/**
 * Create the screen_task ActionHandler.
 * @param {{ fetchFn?: typeof fetch, maxSteps?: number }} [options]
 * @returns {import("../core/types.mjs").ActionHandler}
 */
export function createScreenAgentAction(options = {}) {
  const fetchFn = options.fetchFn ?? fetch;
  const maxSteps = options.maxSteps ?? MAX_STEPS;

  return {
    name: "screen_task",
    description: "Run a multi-step visual screen task (observe -> plan -> act).",
    riskLevel: "moderate",
    async execute(params, ctx) {
      const goal = typeof params["goal"] === "string" ? params["goal"].trim() : "";
      if (!goal) {
        return { ok: false, message: "Missing 'goal' parameter for screen_task." };
      }

      const apiKey = (process.env["GEMINI_API_KEY"] ?? "").trim();
      if (!apiKey) {
        return {
          ok: false,
          message: "screen_task requires GEMINI_API_KEY for visual screen planning."
        };
      }

      /** @type {string[]} */
      const history = [];

      for (let step = 0; step < maxSteps; step += 1) {
        const pngPath = join(tmpdir(), `wednesday-agent-${Date.now()}-${step}.png`);
        try {
          const cap = await ctx.runCommand("screencapture", ["-x", pngPath]);
          if (cap.code !== 0 || !existsSync(pngPath)) {
            return { ok: false, message: cap.stderr || "Screen capture failed." };
          }

          const plan = await planNextScreenStep(pngPath, goal, history, fetchFn, apiKey);
          if (plan.done) {
            return { ok: true, message: plan.summary || `Completed: ${goal}`, data: { history } };
          }
          if (!plan.action) {
            return { ok: false, message: "Screen planner returned no action." };
          }

          const res = await ctx.executeIntent({ action: plan.action, params: plan.params ?? {} });
          history.push(`${plan.action}: ${res.ok ? "ok" : res.message}`);
          if (!res.ok) {
            return { ok: false, message: res.message, data: { history } };
          }
        } finally {
          if (existsSync(pngPath)) {
            rmSync(pngPath, { force: true });
          }
        }
      }

      return { ok: true, message: `Executed ${history.length} screen step(s) for '${goal}'.`, data: { history } };
    }
  };
}
