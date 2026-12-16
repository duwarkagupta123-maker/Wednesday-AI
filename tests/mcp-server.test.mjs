import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "../src/mcp/server.mjs";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { WednesdayAssistant } from "../src/core/assistant.mjs";
import { createMacosActions } from "../src/actions/macos-actions.mjs";
import { createScreenActions } from "../src/actions/screen-actions.mjs";
import { LocalRuleBrain } from "../src/brain/local-rule-brain.mjs";

function createTestMcpServer() {
  /** @type {{ cmd: string, args: readonly string[] }[]} */
  const calls = [];
  const registry = new ActionRegistry();
  for (const h of [...createMacosActions(), ...createScreenActions()]) {
    registry.register(h);
  }

  const assistant = new WednesdayAssistant({
    brain: new LocalRuleBrain(),
    registry,
    safetyGuard: new SafetyGuard(async () => false),
    runCommand: async (cmd, args) => {
      calls.push({ cmd, args });
      return { code: 0, stdout: "ok", stderr: "" };
    }
  });

  return { server: new McpServer(assistant), calls };
}

describe("McpServer", () => {
  it("handles initialize and tools/list", async () => {
    const { server } = createTestMcpServer();

    const init = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize" });
    assert.equal(init?.["id"], 1);
    const result = /** @type {{ serverInfo: { name: string } }} */ (init?.["result"]);
    assert.equal(result.serverInfo.name, "wednesday");

    const listed = await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = /** @type {{ tools: { name: string }[] }} */ (listed?.["result"]).tools;
    assert.ok(tools.some((t) => t.name === "wednesday_run"));
    assert.ok(tools.some((t) => t.name === "open_app"));
    assert.ok(tools.some((t) => t.name === "see_screen"));
  });

  it("executes wednesday_run and blocks risky run_shell via SafetyGuard", async () => {
    const { server, calls } = createTestMcpServer();

    const okRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "wednesday_run", arguments: { command: "chrome khol" } }
    });
    const okPayload = /** @type {{ isError: boolean, content: { text: string }[] }} */ (okRes?.["result"]);
    assert.equal(okPayload.isError, false);
    assert.match(okPayload.content[0]?.text ?? "", /Opened Google Chrome/);
    assert.deepEqual(calls[0], { cmd: "open", args: ["-a", "Google Chrome"] });

    const blockedRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "ls" } }
    });
    const blockedPayload = /** @type {{ isError: boolean, content: { text: string }[] }} */ (
      blockedRes?.["result"]
    );
    assert.equal(blockedPayload.isError, true);
    assert.match(blockedPayload.content[0]?.text ?? "", /Blocked by Safety Guard/);
  });

  it("returns -32601 for unknown methods and null for notifications", async () => {
    const { server } = createTestMcpServer();
    assert.equal(await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }), null);

    const errRes = await server.handleMessage({ jsonrpc: "2.0", id: 5, method: "unknown/method" });
    const err = /** @type {{ code: number }} */ (errRes?.["error"]);
    assert.equal(err.code, -32601);
  });
});
