import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { Orchestrator } from "../src/orchestration/orchestrator.mjs";
import { ExecutionLoop } from "../src/orchestration/execution-loop.mjs";

function createTestRegistry() {
  const registry = new ActionRegistry();
  registry.register({
    name: "open_app",
    description: "Open app",
    riskLevel: "safe",
    async execute(params) {
      if (params.app === "BrokenApp") {
        return { ok: false, message: "BrokenApp not installed." };
      }
      return { ok: true, message: `Opened ${params.app}.` };
    }
  });
  registry.register({
    name: "open_url",
    description: "Open URL",
    riskLevel: "safe",
    async execute(params) {
      return { ok: true, message: `Opened ${params.url}.` };
    }
  });
  registry.register({
    name: "run_shell",
    description: "Run shell",
    riskLevel: "destructive",
    async execute() {
      return { ok: true, message: "Ran shell." };
    }
  });
  return registry;
}

describe("Phase 2 — Orchestrator", () => {
  it("runs OBSERVE -> PLAN -> APPROVE -> EXECUTE -> VERIFY -> RESPOND with telemetry", async () => {
    const registry = createTestRegistry();
    const brain = {
      name: "mock",
      async parse() {
        return [
          { action: "open_app", params: { app: "Chrome" } },
          { action: "open_url", params: { url: "https://example.com" } }
        ];
      }
    };
    const turns = [];
    const orchestrator = new Orchestrator({
      brain,
      registry,
      safetyGuard: new SafetyGuard(async () => false),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      onTurnComplete: (u, a) => turns.push({ u, a })
    });

    const out = await orchestrator.run("Open Chrome and go to example.com");
    assert.equal(out.results.length, 2);
    assert.equal(out.stepsExecuted, 2);
    assert.equal(out.replanned, false);
    assert.equal(turns.length, 1);
    assert.ok(out.elapsedMs >= 0);
  });

  it("rejects hallucinated actions not in ActionRegistry and enforces SafetyGuard", async () => {
    const registry = createTestRegistry();
    const brain = {
      name: "mock",
      async parse() {
        return [
          { action: "arbitrary_exec", params: { cmd: "rm -rf /" } },
          { action: "run_shell", params: { command: "ls" } }
        ];
      }
    };
    const orchestrator = new Orchestrator({
      brain,
      registry,
      safetyGuard: new SafetyGuard(async () => false),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" })
    });

    const out = await orchestrator.run("delete everything");
    assert.deepEqual(out.rejectedActions, ["arbitrary_exec"]);
    assert.equal(out.results[0]?.ok, false);
    assert.match(out.results[0]?.message ?? "", /Safety Guard/i);
  });

  it("replans once when an action fails and recovers cleanly", async () => {
    const registry = createTestRegistry();
    let calls = 0;
    const brain = {
      name: "mock",
      async parse() {
        calls += 1;
        if (calls === 1) {
          return [{ action: "open_app", params: { app: "BrokenApp" } }];
        }
        return [{ action: "open_url", params: { url: "https://fallback.example" } }];
      }
    };
    const orchestrator = new Orchestrator({
      brain,
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" })
    });

    const out = await orchestrator.run("open BrokenApp");
    assert.equal(out.replanned, true);
    assert.equal(out.results[0]?.ok, true);
    assert.match(out.results[0]?.message ?? "", /fallback\.example/);
  });

  it("enforces maxSteps limit and stops repeated identical failures", async () => {
    const registry = createTestRegistry();
    const brain = {
      name: "mock",
      async parse() {
        return [
          { action: "open_app", params: { app: "BrokenApp" } },
          { action: "open_app", params: { app: "BrokenApp" } },
          { action: "open_app", params: { app: "BrokenApp" } }
        ];
      }
    };
    const orchestrator = new Orchestrator({
      brain,
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      maxSteps: 2
    });

    const out = await orchestrator.run("open BrokenApp repeatedly");
    assert.equal(out.stepsExecuted, 2);
    assert.equal(out.results.some((r) => /repeated failure/i.test(r.message)), true);
  });

  it("stops ExecutionLoop.run on first failure when no replanFn is provided", async () => {
    const registry = createTestRegistry();
    const loop = new ExecutionLoop({
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" })
    });

    const out = await loop.run([
      { action: "open_app", params: { app: "BrokenApp" } },
      { action: "open_url", params: { url: "https://example.com" } }
    ]);
    assert.equal(out.stepsExecuted, 1);
    assert.equal(out.results.length, 1);
    assert.equal(out.results[0]?.ok, false);
  });
});
