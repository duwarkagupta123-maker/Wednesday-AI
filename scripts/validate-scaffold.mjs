/**
 * Validates that all required Wednesday governance docs, agent rules,
 * skills, references, and config files exist and are non-empty.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const REQUIRED_PATHS = [
  "agents.md",
  "Memories.md",
  "Decisions.md",
  "Workflows.md",
  "README.md",
  "package.json",
  "tsconfig.json",
  "eslint.config.mjs",
  "Makefile",
  "mcp_config.json",
  ".gitignore",
  ".agents/skills.json",
  ".agents/rules/coding-standards.md",
  ".agents/rules/agent-roles.md",
  ".agents/skills/rtk-token-optimization/SKILL.md",
  ".github/workflows/ci.yml",
  "references/README.md",
  "references/solid-oops-reference.md",
  "references/wcag-accessibility.md",
  "references/production-readiness.md",
  "references/antigravity-tooling.md",
  "src/index.mjs",
  "tests/index.test.mjs"
];

const missingOrEmpty = [];

for (const relPath of REQUIRED_PATHS) {
  const full = join(ROOT, relPath);
  if (!existsSync(full) || statSync(full).size === 0) {
    missingOrEmpty.push(relPath);
  }
}

if (missingOrEmpty.length > 0) {
  console.error("scaffold-check failed. Missing or empty:\n" + missingOrEmpty.join("\n"));
  process.exit(1);
}

console.log(`scaffold-check: all ${REQUIRED_PATHS.length} required files verified.`);
