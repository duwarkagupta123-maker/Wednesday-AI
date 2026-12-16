/**
 * Automated linter for Wednesday.
 * Runs ESLint if installed locally; otherwise runs built-in static style checks.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, extname } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = process.cwd();
const TARGET_DIRS = ["src", "tests", "scripts"];
const JS_EXTS = new Set([".js", ".mjs", ".ts"]);

/**
 * Recursively collect files with matching extensions.
 * @param {string} dir
 * @returns {string[]}
 */
function collectFiles(dir) {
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
      results.push(...collectFiles(full));
    } else if (JS_EXTS.has(extname(entry))) {
      results.push(full);
    }
  }
  return results;
}

const eslintCheck = spawnSync("npx", ["--no-install", "eslint", "."], {
  cwd: ROOT,
  encoding: "utf8"
});

if (eslintCheck.status === 0) {
  console.log("lint: eslint passed.");
  process.exit(0);
}

const files = TARGET_DIRS.flatMap((d) => collectFiles(join(ROOT, d)));
const errors = [];

for (const file of files) {
  const content = readFileSync(file, "utf8");
  const lines = content.split("\n");
  lines.forEach((line, idx) => {
    if (/[ \t]+$/.test(line)) {
      errors.push(`${file}:${idx + 1} Trailing whitespace`);
    }
    if (/\bvar\s+/.test(line)) {
      errors.push(`${file}:${idx + 1} Disallowed 'var' declaration (use const/let)`);
    }
  });
}

if (errors.length > 0) {
  console.error("lint failed:\n" + errors.join("\n"));
  process.exit(1);
}

console.log(`lint: ${files.length} file(s) passed static lint checks.`);
