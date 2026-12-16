#!/usr/bin/env node
/**
 * Zero-dependency MCP (Model Context Protocol) stdio JSON-RPC 2.0 server for Wednesday.
 * Exposes natural-language 'wednesday_run' and registered macOS/Screen actions as MCP tools.
 * @module mcp/server
 */
import { createInterface } from "node:readline";
import { stdin, stdout } from "node:process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "../core/env-loader.mjs";
import { ActionRegistry } from "../core/action-registry.mjs";
import { SafetyGuard } from "../core/safety-guard.mjs";
import { WednesdayAssistant } from "../core/assistant.mjs";
import { createSystemCommandRunner } from "../core/command-runner.mjs";
import { showMacosConfirmDialog } from "../voice/popup.mjs";
import { createMacosActions } from "../actions/macos-actions.mjs";
import { createScreenActions } from "../actions/screen-actions.mjs";
import { createScreenAgentAction } from "../actions/screen-agent.mjs";
import { createMemoryActions } from "../actions/memory-actions.mjs";
import { createMediaActions } from "../actions/media-actions.mjs";
import { MemoryStore } from "../memory/memory-store.mjs";
import { createBrain } from "../brain/brain-factory.mjs";

const PROTOCOL_VERSION = "2024-11-05";

/**
 * Pure JSON-RPC 2.0 MCP server handler (transport-agnostic for unit testing).
 */
export class McpServer {
  /** @type {WednesdayAssistant} */
  #assistant;

  /**
   * @param {WednesdayAssistant} assistant
   */
  constructor(assistant) {
    this.#assistant = assistant;
  }

  /**
   * Build MCP tool definitions from registered ActionHandlers plus 'wednesday_run'.
   * @returns {readonly Record<string, unknown>[]}
   */
  listTools() {
    const actionTools = this.#assistant.listActions().map((action) => ({
      name: action.name,
      description: `${action.description} [risk: ${action.riskLevel}]`,
      inputSchema: {
        type: "object",
        additionalProperties: true
      }
    }));

    return [
      {
        name: "wednesday_run",
        description: "Run a natural English or Hinglish command on macOS via Wednesday.",
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string", description: "Natural language command (e.g. 'chrome khol aur volume 40% kar')" }
          },
          required: ["command"]
        }
      },
      ...actionTools
    ];
  }

  /**
   * Handle a single JSON-RPC 2.0 request or notification.
   * Returns null for notifications (no id).
   * @param {Record<string, unknown>} msg
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async handleMessage(msg) {
    const id = msg["id"];
    const method = typeof msg["method"] === "string" ? msg["method"] : "";
    const params =
      msg["params"] && typeof msg["params"] === "object"
        ? /** @type {Record<string, unknown>} */ (msg["params"])
        : {};

    if (method === "notifications/initialized" || id === undefined) {
      return null;
    }

    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "wednesday", version: "0.1.0" }
        }
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: this.listTools() } };
    }

    if (method === "tools/call") {
      return this.#handleToolCall(id, params);
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    };
  }

  /**
   * @param {unknown} id
   * @param {Record<string, unknown>} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async #handleToolCall(id, params) {
    const name = typeof params["name"] === "string" ? params["name"].trim() : "";
    const args =
      params["arguments"] && typeof params["arguments"] === "object"
        ? /** @type {Record<string, unknown>} */ (params["arguments"])
        : {};

    if (name === "wednesday_run") {
      const command = typeof args["command"] === "string" ? args["command"].trim() : "";
      if (!command) {
        return this.#toolResult(id, [{ ok: false, message: "Missing 'command' argument." }]);
      }
      const results = await this.#assistant.handleInput(command);
      return this.#toolResult(id, results);
    }

    const result = await this.#assistant.executeIntent({ action: name, params: args });
    return this.#toolResult(id, [result]);
  }

  /**
   * @param {unknown} id
   * @param {readonly import("../core/types.mjs").ActionResult[]} results
   * @returns {Record<string, unknown>}
   */
  #toolResult(id, results) {
    const isError = results.some((r) => !r.ok);
    const text = results.map((r) => `${r.ok ? "[OK]" : "[ERR]"} ${r.message}`).join("\n");
    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text }],
        isError
      }
    };
  }
}

/**
 * Start the MCP stdio loop when executed directly.
 */
async function startStdioServer() {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  loadEnvFile(resolve(projectRoot, ".env"));

  const runCommand = createSystemCommandRunner();
  const memoryStore = new MemoryStore();
  const registry = new ActionRegistry();
  for (const handler of [
    ...createMacosActions(),
    ...createScreenActions(),
    createScreenAgentAction(),
    ...createMemoryActions(memoryStore),
    ...createMediaActions()
  ]) {
    registry.register(handler);
  }

  const assistant = new WednesdayAssistant({
    brain: createBrain(undefined, {
      actions: registry.list(),
      getMemoryContext: () => memoryStore.getPromptContext()
    }),
    registry,
    safetyGuard: new SafetyGuard(async (promptMessage) => showMacosConfirmDialog(runCommand, promptMessage)),
    runCommand
  });

  const server = new McpServer(assistant);
  const rl = createInterface({ input: stdin, crlfDelay: Infinity });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`
      );
      continue;
    }

    const response = await server.handleMessage(parsed);
    if (response !== null) {
      stdout.write(`${JSON.stringify(response)}\n`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startStdioServer().catch((err) => {
    process.stderr.write(`MCP server error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
