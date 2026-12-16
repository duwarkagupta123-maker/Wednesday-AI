import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatHistory } from "../src/core/chat-history.mjs";

describe("ChatHistory", () => {
  it("persists recent turns, skips secrets, and expires old turns", () => {
    const dir = mkdtempSync(join(tmpdir(), "wednesday-chat-"));
    try {
      let currentTime = 1_000_000;
      const filePath = join(dir, "recent-chat.json");
      const history = new ChatHistory({
        filePath,
        ttlMs: 30 * 60 * 1000,
        now: () => currentTime
      });

      history.appendTurn("Taj Mahal kisne banwaya?", "Shah Jahan ne banwaya tha.");
      history.appendTurn("my api_key is secret123", "Okay.");

      const turns = history.loadRecent();
      assert.equal(turns.length, 2);
      assert.match(history.toPromptContext(), /Taj Mahal kisne banwaya/);
      assert.doesNotMatch(history.toPromptContext(), /secret123/);

      currentTime += 31 * 60 * 1000;
      assert.equal(history.loadRecent().length, 0);
      assert.equal(history.toPromptContext(), "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
