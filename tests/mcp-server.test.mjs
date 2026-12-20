import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { McpServer, loadExposedActions } from "../src/mcp/server.mjs";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { WednesdayAssistant } from "../src/core/assistant.mjs";
import { createMacosActions } from "../src/actions/macos-actions.mjs";
import { createScreenActions } from "../src/actions/screen-actions.mjs";
import { createMemoryActions } from "../src/actions/memory-actions.mjs";
import { createMediaActions } from "../src/actions/media-actions.mjs";
import { MemoryStore } from "../src/memory/memory-store.mjs";
import { LocalRuleBrain } from "../src/brain/local-rule-brain.mjs";

function createTestMcpServer({ exposedActions, confirmFn = async () => false } = {}) {
  /** @type {{ cmd: string, args: readonly string[] }[]} */
  const calls = [];
  const registry = new ActionRegistry();
  for (const h of [
    ...createMacosActions(),
    ...createScreenActions(),
    ...createMemoryActions(new MemoryStore()),
    ...createMediaActions()
  ]) {
    registry.register(h);
  }

  const assistant = new WednesdayAssistant({
    brain: new LocalRuleBrain(),
    registry,
    safetyGuard: new SafetyGuard(confirmFn),
    runCommand: async (cmd, args) => {
      calls.push({ cmd, args });
      return { code: 0, stdout: "ok", stderr: "" };
    }
  });

  return { server: new McpServer(assistant, { exposedActions }), calls };
}

describe("McpServer", () => {
  it("echoes supported protocolVersion on initialize and enforces default MCP allowlist + strict schemas", async () => {
    const { server } = createTestMcpServer();

    const init = await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" }
    });
    assert.equal(init?.["id"], 1);
    const result = /** @type {{ protocolVersion: string, serverInfo: { name: string } }} */ (init?.["result"]);
    assert.equal(result.protocolVersion, "2025-03-26");
    assert.equal(result.serverInfo.name, "wednesday");

    const listed = await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = /** @type {{ name: string, inputSchema: Record<string, unknown> }[]} */ (listed?.["result"]).tools;
    assert.ok(tools.some((t) => t.name === "wednesday_run"));
    assert.ok(tools.some((t) => t.name === "active_window"));
    assert.ok(tools.some((t) => t.name === "remember_note"));
    assert.ok(tools.some((t) => t.name === "play_spotify"));
    assert.ok(tools.some((t) => t.name === "pause_media"));

    // Screen-control / shell tools must NOT be exposed by default
    for (const blocked of ["see_screen", "click_at", "type_text", "press_key", "run_shell"]) {
      assert.equal(tools.some((t) => t.name === blocked), false);
    }

    const rememberTool = tools.find((t) => t.name === "remember_note");
    assert.equal(rememberTool?.inputSchema["additionalProperties"], false);
    assert.ok(Array.isArray(rememberTool?.inputSchema["required"]));

    const configAllowlist = loadExposedActions(resolve(process.cwd(), "mcp_config.json"));
    assert.ok(configAllowlist.includes("wednesday_run"));
    assert.equal(configAllowlist.includes("click_at"), false);
  });

  it("blocks unallowlisted tools, validates params, and enforces SafetyGuard when explicitly allowed", async () => {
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

    // Unallowlisted tool is rejected
    const unexposed = await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "click_at", arguments: { x: 10, y: 20 } }
    });
    assert.equal((/** @type {{ isError: boolean }} */ (unexposed?.["result"])).isError, true);
    assert.match((/** @type {{ content: { text: string }[] }} */ (unexposed?.["result"])).content[0]?.text ?? "", /allowlist/i);

    // Invalid params rejected by validateActionParams
    const invalidArgs = await server.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "remember_note", arguments: {} }
    });
    assert.equal((/** @type {{ isError: boolean }} */ (invalidArgs?.["result"])).isError, true);
    assert.match((/** @type {{ content: { text: string }[] }} */ (invalidArgs?.["result"])).content[0]?.text ?? "", /Invalid arguments/i);

    // Explicitly allowed risky tool still enforces SafetyGuard
    const { server: customServer } = createTestMcpServer({ exposedActions: ["wednesday_run", "run_shell"] });
    const blockedRes = await customServer.handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "ls" } }
    });
    const blockedPayload = /** @type {{ isError: boolean, content: { text: string }[] }} */ (blockedRes?.["result"]);
    assert.equal(blockedPayload.isError, true);
    assert.match(blockedPayload.content[0]?.text ?? "", /Blocked by Safety Guard/);
  });

  it("rejects non-object requests with -32600, catches internal errors as -32603, and handles concurrent ping + cancel", async () => {
    /** @type {(v: boolean) => void} */
    let resolveConfirm = () => {};
    /** @type {() => void} */
    let markConfirmEntered = () => {};
    const confirmEntered = new Promise((r) => {
      markConfirmEntered = r;
    });
    const { server } = createTestMcpServer({
      exposedActions: ["wednesday_run", "run_shell"],
      confirmFn: () => {
        markConfirmEntered();
        return new Promise((r) => {
          resolveConfirm = r;
        });
      }
    });

    for (const bad of [null, 42, "str", []]) {
      const errRes = await server.handleMessage(bad);
      assert.equal((/** @type {{ code: number }} */ (errRes?.["error"])).code, -32600);
    }

    assert.equal(await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }), null);

    const unknownMethod = await server.handleMessage({ jsonrpc: "2.0", id: 7, method: "unknown/method" });
    assert.equal((/** @type {{ code: number }} */ (unknownMethod?.["error"])).code, -32601);

    // Start slow tool call, wait until confirmation prompt is actually pending, verify ping responds concurrently, then cancel
    const slowPromise = server.handleMessage({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "ls" } }
    });
    await confirmEntered;
    const pingRes = await server.handleMessage({ jsonrpc: "2.0", id: 9, method: "ping" });
    assert.equal(pingRes?.["id"], 9);
    assert.deepEqual(pingRes?.["result"], {});

    await server.handleMessage({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 8 }
    });
    resolveConfirm(true);
    const cancelledRes = await slowPromise;
    assert.equal((/** @type {{ code: number }} */ (cancelledRes?.["error"])).code, -32800);

    // Internal exception inside handleMessage returns -32603
    const throwingServer = new McpServer(
      /** @type {WednesdayAssistant} */ (/** @type {unknown} */ ({
        listActions() {
          throw new Error("boom");
        }
      }))
    );
    const internalErr = await throwingServer.handleMessage({ jsonrpc: "2.0", id: 10, method: "tools/list" });
    assert.equal(internalErr?.["id"], 10);
    assert.equal((/** @type {{ code: number }} */ (internalErr?.["error"])).code, -32603);
  });
});
