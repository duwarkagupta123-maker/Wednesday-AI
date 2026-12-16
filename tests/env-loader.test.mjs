import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEnvFile } from "../src/core/env-loader.mjs";

describe("loadEnvFile", () => {
  it("loads quoted and unquoted variables without overwriting existing env", () => {
    const dir = mkdtempSync(join(tmpdir(), "wed-env-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(
        envPath,
        '# Comment line\nWEDNESDAY_BRAIN="hybrid"\nGEMINI_API_KEY=abc123\nEXISTING=\'new\'\n',
        "utf8"
      );

      /** @type {Record<string, string | undefined>} */
      const target = { EXISTING: "keep" };
      const count = loadEnvFile(envPath, target);

      assert.equal(count, 2);
      assert.equal(target["WEDNESDAY_BRAIN"], "hybrid");
      assert.equal(target["GEMINI_API_KEY"], "abc123");
      assert.equal(target["EXISTING"], "keep");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns 0 when .env file does not exist", () => {
    assert.equal(loadEnvFile("/nonexistent/path/.env", {}), 0);
  });
});
