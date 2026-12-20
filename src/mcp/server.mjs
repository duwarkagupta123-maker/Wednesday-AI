#!/usr/bin/env node
/**
 * Zero-dependency MCP (Model Context Protocol) stdio JSON-RPC 2.0 server for Wednesday.
 * Exposes natural-language 'wednesday_run' and registered macOS/Screen actions as MCP tools.
 * @module mcp/server
 */
import { createInterface } from "node:readline";
import { readFileSync, existsSync } from "node:fs";
import { stdin, stdout } from "node:process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "../core/env-loader.mjs";
import { ActionRegistry } from "../core/action-registry.mjs";
import { getActionSchema, validateActionParams } from "../core/action-schemas.mjs";
import { SafetyGuard } from "../core/safety-guard.mjs";
import { WednesdayAssistant } from "../core/assistant.mjs";
import { createSystemCommandRunner } from "../core/command-runner.mjs";
import { showMacosConfirmDialog } from "../voice/popup.mjs";
import { createMacosActions } from "../actions/macos-actions.mjs";
import { createScreenActions } from "../actions/screen-actions.mjs";
import { createScreenAgentAction } from "../actions/screen-agent.mjs";
import { createMemoryActions } from "../actions/memory-actions.mjs";
import { createMediaActions } from "../actions/media-actions.mjs";
import { defaultInputSocketClient } from "../actions/input-socket-client.mjs";
import { MemoryStore } from "../memory/memory-store.mjs";
import { createBrain } from "../brain/brain-factory.mjs";

const PROTOCOL_VERSION = "2024-11-05";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26"]);

export const DEFAULT_EXPOSED_ACTIONS = Object.freeze([
  "wednesday_run",
  "active_window",
  "remember_note",
  "recall_notes",
  "forget_note",
  "add_task",
  "list_tasks",
  "complete_task",
  "play_spotify",
  "play_youtube",
  "pause_media"
]);

/**
 * Load exposedActions allowlist from mcp_config.json when available.
 * @param {string} configPath
 * @returns {readonly string[]}
 */
export function loadExposedActions(configPath) {
  try {
    if (!existsSync(configPath)) {
      return DEFAULT_EXPOSED_ACTIONS;
    }
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    const list = raw?.mcpServers?.wednesday?.exposedActions;
    if (Array.isArray(list) && list.every((item) => typeof item === "string" && item.trim())) {
      return Object.freeze(list.map((s) => s.trim()));
    }
  } catch {
    // Fall back to safe default allowlist if config is unreadable or malformed.
  }
  return DEFAULT_EXPOSED_ACTIONS;
}

/**
 * Pure JSON-RPC 2.0 MCP server handler (transport-agnostic for unit testing).
 */
export class McpServer {
  /** @type {WednesdayAssistant} */
  #assistant;
  /** @type {ReadonlySet<string>} */
  #exposedActions;
  /** @type {import("../actions/input-socket-client.mjs").InputSocketClient | null} */
  #inputClient;
  /** @type {Map<unknown, AbortController>} */
  #inFlight = new Map();

  /**
   * @param {WednesdayAssistant} assistant
   * @param {{ exposedActions?: readonly string[], inputClient?: import("../actions/input-socket-client.mjs").InputSocketClient | null }} [options]
   */
  constructor(assistant, options = {}) {
    this.#assistant = assistant;
    this.#exposedActions = new Set(options.exposedActions ?? DEFAULT_EXPOSED_ACTIONS);
    this.#inputClient = options.inputClient ?? null;
  }

  /**
   * Build MCP tool definitions from allowlisted ActionHandlers plus 'wednesday_run'.
   * @returns {readonly Record<string, unknown>[]}
   */
  listTools() {
    const actionTools = this.#assistant
      .listActions()
      .filter((action) => this.#exposedActions.has(action.name))
      .map((action) => {
        const schema = getActionSchema(
          /** @type {import("../core/types.mjs").ActionHandler} */ ({ name: action.name })
        );
        return {
          name: action.name,
          description: `${action.description} [risk: ${action.riskLevel}]`,
          inputSchema: {
            ...schema,
            additionalProperties: false
          }
        };
      });

    /** @type {Record<string, unknown>[]} */
    const tools = [];
    if (this.#exposedActions.has("wednesday_run")) {
      tools.push({
        name: "wednesday_run",
        description: "Run a natural English or Hinglish command on macOS via Wednesday.",
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string", description: "Natural language command (e.g. 'chrome khol aur volume 40% kar')" }
          },
          required: ["command"],
          additionalProperties: false
        }
      });
    }
    return [...tools, ...actionTools];
  }

  /**
   * Handle a single JSON-RPC 2.0 request or notification.
   * Returns null for notifications (no id).
   * @param {unknown} msg
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async handleMessage(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" }
      };
    }

    const req = /** @type {Record<string, unknown>} */ (msg);
    const id = req["id"];

    try {
      const method = typeof req["method"] === "string" ? req["method"] : "";
      const params =
        req["params"] && typeof req["params"] === "object" && !Array.isArray(req["params"])
          ? /** @type {Record<string, unknown>} */ (req["params"])
          : {};

      if (method === "notifications/cancelled") {
        const targetId = params["requestId"];
        if (targetId !== undefined) {
          this.#inFlight.get(targetId)?.abort();
        }
        return null;
      }

      if (method === "notifications/initialized" || id === undefined) {
        return null;
      }

      if (method === "initialize") {
        const requested = typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : "";
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : PROTOCOL_VERSION;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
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
        const controller = new AbortController();
        this.#inFlight.set(id, controller);
        try {
          return await this.#handleToolCall(id, params, controller.signal);
        } finally {
          this.#inFlight.delete(id);
        }
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : "Internal error"
        }
      };
    }
  }

  /**
   * @param {unknown} id
   * @param {Record<string, unknown>} params
   * @param {AbortSignal} [signal]
   * @returns {Promise<Record<string, unknown>>}
   */
  async #handleToolCall(id, params, signal) {
    if (signal?.aborted) {
      return { jsonrpc: "2.0", id, error: { code: -32800, message: "Request cancelled" } };
    }

    const name = typeof params["name"] === "string" ? params["name"].trim() : "";
    const args =
      params["arguments"] && typeof params["arguments"] === "object" && !Array.isArray(params["arguments"])
        ? /** @type {Record<string, unknown>} */ (params["arguments"])
        : {};

    if (!name || !this.#exposedActions.has(name)) {
      return this.#toolResult(id, [{ ok: false, message: `Tool '${name}' is not exposed by MCP allowlist.` }]);
    }

    if (name === "wednesday_run") {
      const command = typeof args["command"] === "string" ? args["command"].trim() : "";
      if (!command) {
        return this.#toolResult(id, [{ ok: false, message: "Missing 'command' argument." }]);
      }
      await this.#inputClient?.ensureTaskActive();
      const results = await this.#assistant.handleInput(command);
      if (signal?.aborted) {
        return { jsonrpc: "2.0", id, error: { code: -32800, message: "Request cancelled" } };
      }
      return this.#toolResult(id, results);
    }

    const actionMeta = this.#assistant.listActions().find((a) => a.name === name);
    if (!actionMeta) {
      return this.#toolResult(id, [{ ok: false, message: `Unknown action '${name}'.` }]);
    }
    const schema = getActionSchema(
      /** @type {import("../core/types.mjs").ActionHandler} */ ({ name: actionMeta.name })
    );
    const check = validateActionParams(schema, args);
    if (!check.ok) {
      return this.#toolResult(id, [{ ok: false, message: `Invalid arguments for '${name}': ${check.reason}` }]);
    }

    await this.#inputClient?.ensureTaskActive();
    const result = await this.#assistant.executeIntent({ action: name, params: args });
    if (signal?.aborted) {
      return { jsonrpc: "2.0", id, error: { code: -32800, message: "Request cancelled" } };
    }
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
  const toStderr = (...args) => {
    process.stderr.write(`${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`);
  };
  console.log = toStderr;
  console.info = toStderr;
  console.warn = toStderr;
  console.debug = toStderr;

  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  loadEnvFile(resolve(projectRoot, ".env"));
  const exposedActions = loadExposedActions(resolve(projectRoot, "mcp_config.json"));

  const runCommand = createSystemCommandRunner();
  const memoryStore = new MemoryStore();
  const registry = new ActionRegistry();
  for (const handler of [
    ...createMacosActions(),
    ...createScreenActions({ inputClient: defaultInputSocketClient }),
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

  const server = new McpServer(assistant, { exposedActions, inputClient: defaultInputSocketClient });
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

    void server
      .handleMessage(parsed)
      .then((response) => {
        if (response !== null) {
          stdout.write(`${JSON.stringify(response)}\n`);
        }
      })
      .catch((err) => {
        const reqId = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.id ?? null : null;
        stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: reqId,
            error: { code: -32603, message: err instanceof Error ? err.message : "Internal error" }
          })}\n`
        );
      });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startStdioServer().catch((err) => {
    process.stderr.write(`MCP server error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
