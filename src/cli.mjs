#!/usr/bin/env node
/**
 * Interactive, one-shot, voice, and popup CLI for Wednesday.
 * @module cli
 */
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "./core/env-loader.mjs";
import { ActionRegistry } from "./core/action-registry.mjs";
import { SafetyGuard } from "./core/safety-guard.mjs";
import { Orchestrator } from "./orchestration/orchestrator.mjs";
import { createSystemCommandRunner } from "./core/command-runner.mjs";
import { ChatHistory } from "./core/chat-history.mjs";
import { createMacosActions } from "./actions/macos-actions.mjs";
import { createScreenActions } from "./actions/screen-actions.mjs";
import { createScreenAgentAction } from "./actions/screen-agent.mjs";
import { createMemoryActions } from "./actions/memory-actions.mjs";
import { createMediaActions } from "./actions/media-actions.mjs";
import { defaultInputSocketClient } from "./actions/input-socket-client.mjs";
import { MemoryStore } from "./memory/memory-store.mjs";
import { createBrain } from "./brain/brain-factory.mjs";
import { MacosSpeaker } from "./voice/speaker.mjs";
import { VoiceListener } from "./voice/listener.mjs";
import { detectVoiceCapabilities } from "./voice/voice-capabilities.mjs";
import { showMacosConfirmDialog, showMacosNotification } from "./voice/popup.mjs";
import { JarvisDaemon } from "./voice/jarvis-daemon.mjs";
import { createFileOrbNotifier } from "./voice/orb-state.mjs";
import { runDoctor } from "./core/doctor.mjs";

/**
 * Print available commands and examples.
 * @param {WednesdayAssistant} assistant
 */
function printHelp(assistant) {
  console.log("\nLucky CLI (Hinglish/English + Voice + macOS Popup)");
  console.log("Examples:");
  console.log("  chrome khol");
  console.log("  volume 40% kar aur dark mode on kar");
  console.log("  coding mode chalu kar");
  console.log("  battery check kar");
  console.log("\nBuilt-in commands: help, actions, audit, mic, voice-check, speak on, speak off, exit");
  console.log("CLI flags: --speak, --voice (or --mic), --popup\n");
  console.log("Registered Actions:");
  for (const action of assistant.listActions()) {
    console.log(`  - ${action.name} [${action.riskLevel}]: ${action.description}`);
  }
  console.log("");
}

/**
 * Create a wired WednesdayAssistant instance.
 * @param {import("node:readline/promises").Interface} rl
 * @param {boolean} useGuiConfirm
 * @returns {{
 *   assistant: WednesdayAssistant,
 *   safetyGuard: SafetyGuard,
 *   brainName: string,
 *   runCommand: import("./core/types.mjs").CommandRunner
 * }}
 */
function createCliAssistant(rl, useGuiConfirm = false) {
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

  const safetyGuard = new SafetyGuard(async (promptMessage) => {
    if (useGuiConfirm) {
      return showMacosConfirmDialog(runCommand, promptMessage);
    }
    const answer = await rl.question(`\n${promptMessage} (y/N): `);
    return answer.trim().toLowerCase() === "y" || answer.trim().toLowerCase() === "yes";
  });

  const getMemoryContext = () =>
    [memoryStore.getPromptContext(), chatHistory.toPromptContext()].filter(Boolean).join("\n\n");

  const brain = createBrain(undefined, {
    actions: registry.list(),
    getMemoryContext
  });

  const assistant = new Orchestrator({
    brain,
    registry,
    safetyGuard,
    runCommand,
    getMemoryContext,
    onTurnComplete: (input, summary) => chatHistory.appendTurn(input, summary)
  });

  return { assistant, safetyGuard, brainName: brain.name, runCommand };
}

/**
 * Format, print, and optionally speak ActionResults.
 * @param {readonly import("./core/types.mjs").ActionResult[]} results
 * @param {MacosSpeaker} speaker
 * @param {boolean} shouldSpeak
 */
async function handleResults(results, speaker, shouldSpeak) {
  for (const result of results) {
    const prefix = result.ok ? "[OK]" : "[ERR]";
    console.log(`${prefix} ${result.message}`);
  }
  if (shouldSpeak && results.length > 0) {
    const summary = results.map((r) => r.message).join(". ");
    await speaker.speak(summary);
  }
}

/**
 * Parse CLI flags and positional command text.
 * @param {readonly string[]} argv
 */
function parseCliArgs(argv) {
  const flags = new Set();
  const textParts = [];
  for (const arg of argv) {
    if (arg.startsWith("--")) {
      flags.add(arg);
    } else {
      textParts.push(arg);
    }
  }
  return {
    speak: flags.has("--speak") || process.env["LUCKY_SPEAK"] === "true" || process.env["WEDNESDAY_SPEAK"] === "true",
    voice: flags.has("--voice") || flags.has("--mic"),
    popup: flags.has("--popup"),
    jarvis: flags.has("--jarvis"),
    doctor: flags.has("--doctor"),
    transcribeOnly: flags.has("--transcribe-only"),
    guiConfirm: flags.has("--gui-confirm"),
    commandText: textParts.join(" ").trim()
  };
}

async function main() {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  loadEnvFile(resolve(projectRoot, ".env"));

  const args = parseCliArgs(process.argv.slice(2));
  const rl = createInterface({ input: stdin, output: stdout });
  const { assistant, safetyGuard, brainName, runCommand } = createCliAssistant(
    rl,
    args.popup || args.jarvis || args.guiConfirm
  );
  const speaker = new MacosSpeaker(runCommand);
  const listener = new VoiceListener(runCommand);
  let speakEnabled = args.speak;

  if (args.doctor) {
    const report = await runDoctor(runCommand);
    for (const c of report.checks) {
      console.log(`${c.ok ? "[OK]" : "[WARN]"} ${c.name}: ${c.detail}`);
    }
    rl.close();
    process.exit(report.ok ? 0 : 1);
  }

  if (args.jarvis) {
    rl.close();
    const wakeEnv = process.env["WEDNESDAY_WAKE_WORDS"] ?? "";
    const wakeWords = wakeEnv
      ? wakeEnv.split(",").map((w) => w.trim()).filter(Boolean)
      : undefined;
    const daemon = new JarvisDaemon({
      assistant,
      listener,
      speaker,
      runCommand,
      wakeWords,
      orbNotifier: createFileOrbNotifier(),
      inputClient: defaultInputSocketClient
    });
    const shutdown = () => {
      createFileOrbNotifier()("idle", "");
      daemon.stop();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    await daemon.start();
    process.exit(0);
  }

  if (args.popup || args.voice) {
    const heard = await listener.listenOnce();
    if (!heard.text) {
      if (!args.transcribeOnly) {
        console.log("[INFO] Cancelled or no voice input captured.");
      }
      rl.close();
      process.exit(0);
    }
    if (args.transcribeOnly) {
      console.log(heard.text);
      rl.close();
      process.exit(0);
    }
    console.log(`[${heard.mode}] > ${heard.text}`);
    await defaultInputSocketClient.ensureTaskActive();
    const results = await assistant.handleInput(heard.text);
    await handleResults(results, speaker, speakEnabled);
    if (args.popup) {
      await showMacosNotification(
        runCommand,
        "Lucky",
        results.map((r) => r.message).join(" | ")
      );
    }
    rl.close();
    process.exit(results.every((r) => r.ok) ? 0 : 1);
  }

  if (args.commandText) {
    await defaultInputSocketClient.ensureTaskActive();
    const results = await assistant.handleInput(args.commandText);
    await handleResults(results, speaker, speakEnabled);
    rl.close();
    process.exit(results.every((r) => r.ok) ? 0 : 1);
  }

  console.log(`Lucky ready [brain: ${brainName}]. Type a command (or 'help' / 'mic' / 'exit').`);
  while (true) {
    let line;
    try {
      line = await rl.question("lucky> ");
    } catch {
      break;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed === "exit" || trimmed === "quit") {
      break;
    }
    if (trimmed === "help") {
      printHelp(assistant);
      continue;
    }
    if (trimmed === "actions") {
      for (const action of assistant.listActions()) {
        console.log(`- ${action.name} [${action.riskLevel}]: ${action.description}`);
      }
      continue;
    }
    if (trimmed === "audit") {
      console.log(JSON.stringify(safetyGuard.getAuditLog(), null, 2));
      continue;
    }
    if (trimmed === "speak on") {
      speakEnabled = true;
      console.log("[OK] Voice reply enabled.");
      continue;
    }
    if (trimmed === "speak off") {
      speakEnabled = false;
      console.log("[OK] Voice reply disabled.");
      continue;
    }
    if (trimmed === "voice-check") {
      console.log(JSON.stringify(await detectVoiceCapabilities(runCommand), null, 2));
      continue;
    }
    if (trimmed === "mic" || trimmed === "voice") {
      const heard = await listener.listenOnce();
      if (!heard.text) {
        console.log("[INFO] No voice input captured.");
        continue;
      }
      console.log(`[${heard.mode}] > ${heard.text}`);
      await defaultInputSocketClient.ensureTaskActive();
      const results = await assistant.handleInput(heard.text);
      await handleResults(results, speaker, speakEnabled);
      continue;
    }

    await defaultInputSocketClient.ensureTaskActive();
    const results = await assistant.handleInput(trimmed);
    await handleResults(results, speaker, speakEnabled);
  }

  rl.close();
}

main().catch((err) => {
  console.error("Fatal CLI error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
