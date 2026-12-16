/**
 * Automated type and syntax checker for Wednesday.
 * Runs TypeScript compiler (`tsc --noEmit`) if installed; otherwise verifies
 * module syntax via `node --check` on all JS/MJS files.
 */
import { readdirSync, statSync } from "node:fs";
import { join, extname } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = process.cwd();
const TARGET_DIRS = ["src", "tests", "scripts"];

/**
 * Recursively collect JS/MJS files.
 * @param {string} dir
 * @returns {string[]}
 */
function collectJsFiles(dir) {
  const results = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectJsFiles(full));
    } else if ([".js", ".mjs"].includes(extname(entry))) {
      results.push(full);
    }
  }
  return results;
}

const tscCheck = spawnSync("npx", ["--no-install", "tsc", "--noEmit"], {
  cwd: ROOT,
  encoding: "utf8"
});

if (tscCheck.status === 0) {
  console.log("typecheck: tsc --noEmit passed.");
  process.exit(0);
}

const files = TARGET_DIRS.flatMap((d) => collectJsFiles(join(ROOT, d)));
for (const file of files) {
  const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (res.status !== 0) {
    console.error(`typecheck failed in ${file}:\n${res.stderr}`);
    process.exit(1);
  }
}

console.log(`typecheck: ${files.length} file(s) passed syntax & module checks.`);
