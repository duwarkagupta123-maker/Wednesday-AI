/**
 * Installs a macOS LaunchAgent so Wednesday Jarvis mode runs in the background on login.
 * @module scripts/setup-jarvis
 */
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const launchAgentsDir = join(homedir(), "Library", "LaunchAgents");
const plistPath = join(launchAgentsDir, "com.wednesday.jarvis.plist");
const logPath = join(homedir(), "Library", "Logs", "wednesday-jarvis.log");

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.wednesday.jarvis</string>
  <key>ProgramArguments</key>
  <array>
    <string>${process.execPath}</string>
    <string>${join(projectRoot, "src", "cli.mjs")}</string>
    <string>--jarvis</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${projectRoot}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${logPath}</string>
  <key>StandardErrorPath</key>
  <string>${logPath}</string>
</dict>
</plist>
`;

mkdirSync(launchAgentsDir, { recursive: true });
writeFileSync(plistPath, plist, "utf8");

const uid = typeof process.getuid === "function" ? process.getuid() : 501;
console.log(`LaunchAgent created at: ${plistPath}`);
console.log(`Start now: launchctl bootstrap gui/${uid} "${plistPath}"`);
console.log(`Stop later: launchctl bootout gui/${uid} "${plistPath}"`);
