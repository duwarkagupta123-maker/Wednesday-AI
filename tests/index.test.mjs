import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TaskRegistry } from "../src/index.mjs";

describe("TaskRegistry", () => {
  const fixedClock = () => new Date("2026-12-15T12:00:00.000Z");

  it("adds and lists tasks with deterministic timestamps", () => {
    const registry = new TaskRegistry(fixedClock);
    const created = registry.add("t-1", "Bootstrap Wednesday");

    assert.equal(created.id, "t-1");
    assert.equal(created.title, "Bootstrap Wednesday");
    assert.equal(created.completed, false);
    assert.equal(created.createdAt, "2026-12-15T12:00:00.000Z");
    assert.equal(registry.list().length, 1);
  });

  it("completes an existing task", () => {
    const registry = new TaskRegistry(fixedClock);
    registry.add("t-2", "Run quality gates");
    const completed = registry.complete("t-2");

    assert.equal(completed.completed, true);
  });

  it("rejects empty ids, duplicate ids, and unknown completions", () => {
    const registry = new TaskRegistry(fixedClock);
    assert.throws(() => registry.add("  ", "Invalid"), /Task id/);
    assert.throws(() => registry.add("t-3", "  "), /Task title/);

    registry.add("t-3", "Valid");
    assert.throws(() => registry.add("t-3", "Duplicate"), /already exists/);
    assert.throws(() => registry.complete("missing"), /not found/);
  });
});
