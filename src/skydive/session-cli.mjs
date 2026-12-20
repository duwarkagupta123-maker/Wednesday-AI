#!/usr/bin/env node
/**
 * Non-blocking Persistent Skydive Mode JSON-line session worker.
 * Never awaits long-running tasks inside the stdin reader loop so interrupt, pause,
 * resume, manual_takeover, stop, and plan replacement execute immediately.
 * @module skydive/session-cli
 */
import { createInterface } from "node:readline";
import { stdin, stdout } from "node:process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "../core/env-loader.mjs";
import { ActionRegistry } from "../core/action-registry.mjs";
import { SafetyGuard } from "../core/safety-guard.mjs";
import { createSystemCommandRunner } from "../core/command-runner.mjs";
import { createMacosActions } from "../actions/macos-actions.mjs";
import { createScreenActions } from "../actions/screen-actions.mjs";
import { defaultInputSocketClient } from "../actions/input-socket-client.mjs";
import { createScreenAgentAction } from "../actions/screen-agent.mjs";
import { createMemoryActions } from "../actions/memory-actions.mjs";
import { createMediaActions } from "../actions/media-actions.mjs";
import { MemoryStore } from "../memory/memory-store.mjs";
import { ChatHistory } from "../core/chat-history.mjs";
import { createBrain } from "../brain/brain-factory.mjs";
import { showMacosConfirmDialog } from "../voice/popup.mjs";
import { SkydiveScreenContext } from "./screen-stream.mjs";
import { SkydiveSession } from "./skydive-session.mjs";

function emitJson(obj) {
  stdout.write(`${JSON.stringify(obj)}\n`);
}

async function main() {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  loadEnvFile(resolve(projectRoot, ".env"));

  const runCommand = createSystemCommandRunner();
  const memoryStore = new MemoryStore();
  const chatHistory = new ChatHistory();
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

  const safetyGuard = new SafetyGuard((promptMessage) => showMacosConfirmDialog(runCommand, promptMessage));
  const getMemoryContext = () =>
    [memoryStore.getPromptContext(), chatHistory.toPromptContext()].filter(Boolean).join("\n\n");
  const brain = createBrain(undefined, {
    actions: registry.list(),
    getMemoryContext
  });
  const screenContext = new SkydiveScreenContext({ runCommand, inputClient: defaultInputSocketClient });

  let stopped = false;

  const session = new SkydiveSession({
    brain,
    registry,
    safetyGuard,
    runCommand,
    screenContext,
    inputClient: defaultInputSocketClient,
    getMemoryContext,
    onEvent: (event) => {
      if (!stopped || event["state"] === "idle") {
        emitJson({ type: "event", ...event });
      }
    },
    onStopSpeech: () => {
      emitJson({ type: "stop_speech" });
    }
  });

  const shutdown = () => {
    if (stopped) return;
    stopped = true;
    session.stop();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);

  session.start();

  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed || stopped) {
      continue;
    }
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const type = typeof msg.type === "string" ? msg.type : "";
    if (type === "partial" && typeof msg.text === "string") {
      void session.handlePartialSpeech(msg.text).catch(() => {});
    } else if (type === "final" && typeof msg.text === "string") {
      // Fire-and-forget so stdin reader remains non-blocking for interrupt/pause/stop/redirect
      void session
        .handleUserInput(msg.text)
        .then((res) => {
          if (!stopped && !res.stale && res.message) {
            chatHistory.appendTurn(msg.text, res.message);
            emitJson({ type: "speak", text: res.message, taskId: res.taskId, metrics: res.metrics });
          }
        })
        .catch((err) => {
          if (!stopped) {
            emitJson({
              type: "event",
              state: "error",
              text: err instanceof Error ? err.message : "Skydive task error."
            });
          }
        });
    } else if (type === "pause") {
      session.pause();
    } else if (type === "resume") {
      session.resume();
    } else if (type === "manual_takeover") {
      session.onManualTakeover();
    } else if (type === "interrupt") {
      session.interrupt();
    } else if (type === "stop_screen_assist") {
      session.stopScreenAssist();
    } else if (type === "stop") {
      stopped = true;
      session.stop();
      rl.close();
      break;
    }
  }
}

main().catch((err) => {
  emitJson({ type: "event", state: "error", text: err instanceof Error ? err.message : "Skydive worker error." });
  process.exit(1);
});
