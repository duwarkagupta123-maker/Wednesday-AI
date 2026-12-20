/**
 * Wednesday starter domain module demonstrating SOLID & OOPS principles:
 * - Encapsulation via private fields (#tasks)
 * - Single Responsibility & Dependency Inversion via injectable clock
 */

/**
 * @typedef {Object} TaskItem
 * @property {string} id
 * @property {string} title
 * @property {boolean} completed
 * @property {string} createdAt
 */

export { ActionRegistry } from "./core/action-registry.mjs";
export {
  DEFAULT_ACTION_SCHEMAS,
  getActionSchema,
  validateActionParams,
  toGeminiFunctionDeclarations
} from "./core/action-schemas.mjs";
export { SafetyGuard } from "./core/safety-guard.mjs";
export { WednesdayAssistant } from "./core/assistant.mjs";
export { ChatHistory } from "./core/chat-history.mjs";
export { Orchestrator } from "./orchestration/orchestrator.mjs";
export { ContextManager } from "./orchestration/context-manager.mjs";
export { TaskPlanner } from "./orchestration/task-planner.mjs";
export { ResultVerifier } from "./orchestration/result-verifier.mjs";
export { ExecutionLoop } from "./orchestration/execution-loop.mjs";
export { createSystemCommandRunner } from "./core/command-runner.mjs";
export { createMacosActions } from "./actions/macos-actions.mjs";
export { createScreenActions } from "./actions/screen-actions.mjs";
export { createScreenAgentAction } from "./actions/screen-agent.mjs";
export {
  OllamaVisionProvider,
  GeminiVisionProvider,
  HybridVisionProvider
} from "./vision/vision-provider.mjs";
export { createMemoryActions } from "./actions/memory-actions.mjs";
export { createMediaActions } from "./actions/media-actions.mjs";
export { MemoryStore, DEFAULT_MEMORY_PATH, containsSensitiveSecret } from "./memory/memory-store.mjs";
export { VectorMemoryStore, DEFAULT_VECTOR_MEMORY_PATH } from "./memory/vector-memory-store.mjs";
export { EmbeddingService, cosineSimilarity } from "./memory/embedding-service.mjs";
export { MemoryRetriever } from "./memory/memory-retriever.mjs";
export { MemoryManager } from "./memory/memory-manager.mjs";
export { LocalRuleBrain } from "./brain/local-rule-brain.mjs";
export { matchInstantCommand } from "./brain/instant-commands.mjs";
export { runDoctor } from "./core/doctor.mjs";
export { GeminiBrain } from "./brain/gemini-brain.mjs";
export { OllamaBrain } from "./brain/ollama-brain.mjs";
export { ModelConfiguration, DEFAULT_ROLE_SPECS } from "./brain/model-config.mjs";
export {
  ModelHealthChecker,
  ModelRouter,
  OllamaModelManager,
  ModelFallbackManager
} from "./brain/ollama-model-manager.mjs";
export { FallbackBrain } from "./brain/fallback-brain.mjs";
export {
  buildSystemPrompt,
  parseBrainJsonResponse,
  extractGeminiToolIntents
} from "./brain/prompt-builder.mjs";
export { createBrain } from "./brain/brain-factory.mjs";
export { MacosSpeaker } from "./voice/speaker.mjs";
export { createSpeechProvider, createSpeechOutputProvider } from "./voice/speech-provider.mjs";
export { SkydiveScreenContext, DEFAULT_SKYDIVE_FRAME_PATH } from "./skydive/screen-stream.mjs";
export { SkydiveSession, LuckySession, needsScreenAssistance } from "./skydive/skydive-session.mjs";
export { extractPreliminarySafeIntent } from "./skydive/voice-stream.mjs";
export { VoiceListener } from "./voice/listener.mjs";
export { detectVoiceCapabilities } from "./voice/voice-capabilities.mjs";
export { showMacosConfirmDialog, showMacosNotification } from "./voice/popup.mjs";
export { JarvisDaemon, extractWakeCommand } from "./voice/jarvis-daemon.mjs";
export { createFileOrbNotifier, DEFAULT_ORB_STATE_PATH } from "./voice/orb-state.mjs";
export { McpServer } from "./mcp/server.mjs";

export class TaskRegistry {
  /** @type {Map<string, TaskItem>} */
  #tasks = new Map();
  /** @type {() => Date} */
  #now;

  /**
   * @param {() => Date} [nowProvider] Injectable clock for deterministic testing (DIP)
   */
  constructor(nowProvider = () => new Date()) {
    this.#now = nowProvider;
  }

  /**
   * Register a new task after validating invariants.
   * @param {string} id
   * @param {string} title
   * @returns {TaskItem}
   */
  add(id, title) {
    const cleanId = id.trim();
    const cleanTitle = title.trim();
    if (!cleanId) {
      throw new Error("Task id must be a non-empty string.");
    }
    if (!cleanTitle) {
      throw new Error("Task title must be a non-empty string.");
    }
    if (this.#tasks.has(cleanId)) {
      throw new Error(`Task '${cleanId}' already exists.`);
    }

    /** @type {TaskItem} */
    const item = Object.freeze({
      id: cleanId,
      title: cleanTitle,
      completed: false,
      createdAt: this.#now().toISOString()
    });
    this.#tasks.set(cleanId, item);
    return item;
  }

  /**
   * Mark an existing task as completed.
   * @param {string} id
   * @returns {TaskItem}
   */
  complete(id) {
    const existing = this.#tasks.get(id);
    if (!existing) {
      throw new Error(`Task '${id}' not found.`);
    }
    const updated = Object.freeze({ ...existing, completed: true });
    this.#tasks.set(id, updated);
    return updated;
  }

  /**
   * Return an immutable snapshot of all tasks.
   * @returns {readonly TaskItem[]}
   */
  list() {
    return Object.freeze(Array.from(this.#tasks.values()));
  }
}
