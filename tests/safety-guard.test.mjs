import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SafetyGuard } from "../src/core/safety-guard.mjs";

describe("SafetyGuard", () => {
  const fixedClock = () => new Date("2026-12-16T00:00:00.000Z");

  /** @type {import("../src/core/types.mjs").ActionHandler} */
  const safeHandler = {
    name: "open_app",
    description: "Open app",
    riskLevel: "safe",
    execute: async () => ({ ok: true, message: "ok" })
  };

  /** @type {import("../src/core/types.mjs").ActionHandler} */
  const destructiveHandler = {
    name: "run_shell",
    description: "Run shell",
    riskLevel: "destructive",
    execute: async () => ({ ok: true, message: "ok" })
  };

  it("auto-approves safe actions without prompting", async () => {
    let prompted = false;
    const guard = new SafetyGuard(async () => {
      prompted = true;
      return false;
    }, fixedClock);

    const res = await guard.authorize(safeHandler, { action: "open_app", params: { app: "Safari" } });
    assert.equal(res.allowed, true);
    assert.equal(prompted, false);
    assert.equal(guard.getAuditLog().length, 1);
    assert.equal(guard.getAuditLog()[0]?.timestamp, "2026-12-16T00:00:00.000Z");
  });

  it("prompts for destructive actions and blocks when declined", async () => {
    const guard = new SafetyGuard(async () => false, fixedClock);
    const res = await guard.authorize(destructiveHandler, {
      action: "run_shell",
      params: { command: "rm -rf /tmp/test" }
    });

    assert.equal(res.allowed, false);
    assert.equal(guard.getAuditLog()[0]?.allowed, false);
    assert.equal(guard.getAuditLog()[0]?.riskLevel, "destructive");
  });

  it("allows destructive actions when approved", async () => {
    const guard = new SafetyGuard(async () => true, fixedClock);
    const res = await guard.authorize(destructiveHandler, {
      action: "run_shell",
      params: { command: "ls" }
    });

    assert.equal(res.allowed, true);
    assert.equal(guard.getAuditLog()[0]?.allowed, true);
  });
});
