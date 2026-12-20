/**
 * Shared domain contracts and port types for Wednesday.
 * @module core/types
 */

/**
 * @typedef {"safe" | "moderate" | "destructive"} RiskLevel
 */

/**
 * @typedef {Object} ActionIntent
 * @property {string} action
 * @property {Record<string, unknown>} params
 * @property {string} [rawText]
 */

/**
 * @typedef {Object} ActionResult
 * @property {boolean} ok
 * @property {string} message
 * @property {unknown} [data]
 */

/**
 * @typedef {Object} CommandOutput
 * @property {number} code
 * @property {string} stdout
 * @property {string} stderr
 */

/**
 * Injectable process execution port (DIP).
 * @typedef {(cmd: string, args: readonly string[], timeoutMs?: number) => Promise<CommandOutput>} CommandRunner
 */

/**
 * Injectable confirmation prompt port for SafetyGuard (DIP).
 * @typedef {(promptMessage: string, intent: ActionIntent, riskLevel: RiskLevel) => Promise<boolean>} ConfirmationPrompt
 */

/**
 * @typedef {Object} ActionContext
 * @property {CommandRunner} runCommand
 * @property {(intent: ActionIntent) => Promise<ActionResult>} executeIntent
 * @property {AbortSignal} [signal]
 */

/**
 * Strategy interface for every macOS action handler (OCP / ISP).
 * @typedef {Object} ActionHandler
 * @property {string} name
 * @property {string} description
 * @property {RiskLevel} riskLevel
 * @property {Record<string, unknown>} [parameters]
 * @property {(params: Record<string, unknown>, context: ActionContext) => Promise<ActionResult>} execute
 */

/**
 * Runtime context passed to AI brains during planning.
 * @typedef {Object} BrainRuntimeContext
 * @property {string} [activeApp]
 * @property {string} [screenSummary]
 * @property {string} [memoryContext]
 * @property {string} [observedAt]
 */

/**
 * Strategy interface for AI / rule-based intent parsers (DIP).
 * @typedef {Object} BrainProvider
 * @property {string} name
 * @property {(input: string, context?: BrainRuntimeContext) => Promise<readonly ActionIntent[]>} parse
 */

/**
 * @typedef {Object} AuditEntry
 * @property {string} timestamp
 * @property {string} action
 * @property {RiskLevel} riskLevel
 * @property {boolean} allowed
 * @property {string} reason
 */

export {};
