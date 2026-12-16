/**
 * Automated security scanner for Wednesday.
 * Checks for hardcoded secrets, dangerous dynamic execution, and tracked .env files.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = process.cwd();
const SCAN_DIRS = ["src", "tests"];
const SECRET_PATTERNS = [
  { name: "Private Key Block", regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: "AWS Access Key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub Token", regex: /\bgh[pousr]_[A-Za-z0-9_]{36,}\b/ },
  { name: "Dangerous eval()", regex: /\beval\s*\(/ },
  { name: "Dangerous new Function()", regex: /\bnew\s+Function\s*\(/ }
];

/**
 * Recursively collect files in a directory.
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
    if (statSync(full).isDirectory()) {
      results.push(...collectFiles(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

const findings = [];
const files = SCAN_DIRS.flatMap((d) => collectFiles(join(ROOT, d)));

for (const file of files) {
  const content = readFileSync(file, "utf8");
  for (const { name, regex } of SECRET_PATTERNS) {
    if (regex.test(content)) {
      findings.push(`${file}: matched ${name}`);
    }
  }
}

const gitTrackedEnv = spawnSync("git", ["ls-files", ".env", ".env.*"], {
  cwd: ROOT,
  encoding: "utf8"
});

const trackedSecrets =
  gitTrackedEnv.status === 0
    ? gitTrackedEnv.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && line !== ".env.example")
    : [];

if (trackedSecrets.length > 0) {
  findings.push(`Tracked .env file(s) detected: ${trackedSecrets.join(", ")}`);
}

if (findings.length > 0) {
  console.error("security-check failed:\n" + findings.join("\n"));
  process.exit(1);
}

console.log(`security-check: ${files.length} source/test file(s) clean, no tracked secrets.`);
