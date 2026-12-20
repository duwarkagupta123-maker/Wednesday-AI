/**
 * SafetyGuard enforces confirmation gates on moderate/destructive actions
 * and maintains an immutable audit trail.
 * @module core/safety-guard
 */

/**
 * Guards action execution based on RiskLevel.
 */
export class SafetyGuard {
  /** @type {import("./types.mjs").ConfirmationPrompt} */
  #confirmPrompt;
  /** @type {() => Date} */
  #now;
  /** @type {import("./types.mjs").AuditEntry[]} */
  #auditLog = [];

  /**
   * @param {import("./types.mjs").ConfirmationPrompt} [confirmPrompt]
   * @param {() => Date} [nowProvider]
   */
  constructor(confirmPrompt = async () => false, nowProvider = () => new Date()) {
    this.#confirmPrompt = confirmPrompt;
    this.#now = nowProvider;
  }

  /**
   * Check whether an action is permitted to execute.
   * @param {import("./types.mjs").ActionHandler} handler
   * @param {import("./types.mjs").ActionIntent} intent
   * @returns {Promise<{ allowed: boolean, reason: string }>}
   */
  async authorize(handler, intent) {
    const effectiveRisk =
      typeof (/** @type {{ getRiskLevel?: (params: Record<string, unknown>) => import("./types.mjs").RiskLevel }} */ (handler)).getRiskLevel === "function"
        ? /** @type {{ getRiskLevel: (params: Record<string, unknown>) => import("./types.mjs").RiskLevel }} */ (handler).getRiskLevel(intent.params)
        : handler.riskLevel;

    if (effectiveRisk === "safe") {
      this.#record(handler.name, effectiveRisk, true, "Auto-approved (safe)");
      return { allowed: true, reason: "Auto-approved (safe)" };
    }

    const label = effectiveRisk === "destructive" ? "HIGH RISK" : "CONFIRM";
    const summary = `[${label}] Run '${handler.name}' with ${JSON.stringify(intent.params)}?`;
    const approved = await this.#confirmPrompt(summary, intent, effectiveRisk);

    const reason = approved ? "Approved by user" : "Declined by user";
    this.#record(handler.name, effectiveRisk, approved, reason);
    return { allowed: approved, reason };
  }

  /**
   * Record a nested action pre-authorized by an already-approved parent action.
   * @param {import("./types.mjs").ActionHandler} handler
   * @param {string} parentAction
   */
  recordParentAuthorized(handler, parentAction) {
    this.#record(handler.name, handler.riskLevel, true, `Authorized via parent: ${parentAction}`);
  }

  /**
   * Return an immutable snapshot of all authorization decisions.
   * @returns {readonly import("./types.mjs").AuditEntry[]}
   */
  getAuditLog() {
    return Object.freeze([...this.#auditLog]);
  }

  /**
   * @param {string} action
   * @param {import("./types.mjs").RiskLevel} riskLevel
   * @param {boolean} allowed
   * @param {string} reason
   */
  #record(action, riskLevel, allowed, reason) {
    this.#auditLog.push(
      Object.freeze({
        timestamp: this.#now().toISOString(),
        action,
        riskLevel,
        allowed,
        reason
      })
    );
  }
}
