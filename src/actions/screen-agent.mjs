/**
 * Bounded Agentic Screen Loop (Freefall-style observe -> plan -> act).
 * Delegates every action through ActionContext.executeIntent so SafetyGuard is enforced.
 * @module actions/screen-agent
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, rmSync } from "node:fs";
import { HybridVisionProvider } from "../vision/vision-provider.mjs";

const MAX_STEPS = 4;

/**
 * Ask the active VisionProvider (Ollama Vision or Gemini Vision fallback) for the next GUI action.
 * @param {HybridVisionProvider} vision
 * @param {string} pngPath
 * @param {string} goal
 * @param {readonly string[]} history
 * @returns {Promise<{ done: boolean, summary?: string, action?: string, params?: Record<string, unknown> }>}
 */
async function planNextScreenStep(vision, pngPath, goal, history) {
  const prompt = [
    `Goal: ${goal}`,
    `Previous steps: ${history.length > 0 ? history.join(" -> ") : "none"}`,
    "Available actions: open_app(app), open_url(url), click_at(x,y), move_pointer(x,y), left_click(x,y), right_click(x,y), double_click(x,y), type_text(text), press_key(key), scroll_screen(direction), locate_screen_element(description), interact_with_screen(description).",
    'Return ONLY JSON: either {"done": true, "summary": "..."} or {"done": false, "action": "<name>", "params": {...}}.'
  ].join("\n");

  const { text } = await vision.analyze({ pngPath, prompt, json: true });
  return JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, ""));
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
      const preferLocal = !apiKey || process.env["WEDNESDAY_VISION_PROVIDER"] === "ollama";
      if (!apiKey && process.env["WEDNESDAY_VISION_PROVIDER"] !== "ollama") {
        return {
          ok: false,
          message: "screen_task requires GEMINI_API_KEY or an Ollama vision model for visual screen planning."
        };
      }

      const vision = new HybridVisionProvider({ fetchFn, apiKey, preferLocal });

      /** @type {string[]} */
      const history = [];

      for (let step = 0; step < maxSteps; step += 1) {
        const pngPath = join(tmpdir(), `wednesday-agent-${Date.now()}-${step}.png`);
        try {
          const cap = await ctx.runCommand("screencapture", ["-x", pngPath]);
          if (cap.code !== 0 || !existsSync(pngPath)) {
            return { ok: false, message: cap.stderr || "Screen capture failed." };
          }

          const plan = await planNextScreenStep(vision, pngPath, goal, history);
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
