/**
 * Builds Lucky.app (native macOS Menu Bar app) using /usr/bin/swiftc.
 * Keeps CFBundleIdentifier = com.wednesday.menubar for macOS permission continuity.
 * @module scripts/build-app
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Generate Info.plist contents for Lucky.app.
 * @returns {string}
 */
export function buildInfoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Lucky</string>
  <key>CFBundleDisplayName</key>
  <string>Lucky</string>
  <key>CFBundleIdentifier</key>
  <string>com.wednesday.menubar</string>
  <key>CFBundleVersion</key>
  <string>0.1.0</string>
  <key>CFBundleExecutable</key>
  <string>Lucky</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>Lucky needs microphone access to listen for your voice commands.</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>Lucky uses speech recognition to transcribe your voice commands live.</string>
  <key>NSAppleEventsUsageDescription</key>
  <string>Lucky uses Apple Events to automate macOS apps, media playback, and keyboard input.</string>
</dict>
</plist>
`;
}

/**
 * Resolve optional codesign invocation args for LUCKY_SIGN_IDENTITY.
 * Returns null when LUCKY_SIGN_IDENTITY is unset/empty so ad-hoc linker signing is preserved.
 * Never alters bundle ID, display name, or entitlements.
 * @param {string} appPath
 * @param {Record<string, string | undefined>} [env]
 * @returns {readonly string[] | null}
 */
export function resolveSigningArgs(appPath, env = process.env) {
  const rawIdentity = env["LUCKY_SIGN_IDENTITY"];
  const identity = typeof rawIdentity === "string" ? rawIdentity.trim() : "";
  if (!identity) {
    return null;
  }
  return Object.freeze(["--force", "--sign", identity, appPath]);
}

/**
 * Compile Lucky.app into the target directory.
 * @param {string} [outputRoot]
 * @param {Record<string, string | undefined>} [env]
 * @returns {string} Path to Lucky.app
 */
export function buildLuckyApp(outputRoot = projectRoot, env = process.env) {
  const appPath = join(outputRoot, "Lucky.app");
  const macosDir = join(appPath, "Contents", "MacOS");
  mkdirSync(macosDir, { recursive: true });

  writeFileSync(join(appPath, "Contents", "Info.plist"), buildInfoPlist(), "utf8");

  const swiftSrc = join(projectRoot, "app", "WednesdayMenuBar.swift");
  const binaryOut = join(macosDir, "Lucky");

  const res = spawnSync(
    "swiftc",
    [
      "-O",
      "-module-cache-path",
      "/tmp/wednesday-swift-cache",
      "-framework",
      "Cocoa",
      "-framework",
      "WebKit",
      "-framework",
      "Speech",
      "-framework",
      "AVFoundation",
      "-framework",
      "ScreenCaptureKit",
      "-framework",
      "CoreMedia",
      "-framework",
      "CoreVideo",
      swiftSrc,
      "-o",
      binaryOut
    ],
    {
      cwd: projectRoot,
      encoding: "utf8"
    }
  );

  if (res.status !== 0) {
    throw new Error(`swiftc failed: ${res.stderr || res.stdout || "unknown error"}`);
  }

  const signArgs = resolveSigningArgs(appPath, env);
  if (signArgs) {
    const signRes = spawnSync("codesign", [...signArgs], {
      cwd: projectRoot,
      encoding: "utf8"
    });
    if (signRes.status !== 0) {
      throw new Error(`codesign failed: ${signRes.stderr || signRes.stdout || "unknown error"}`);
    }
  }

  return appPath;
}

/** Backward-compatible alias for existing imports/tests. */
export const buildWednesdayApp = buildLuckyApp;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const built = buildWednesdayApp();
  console.log(`Built ${built}`);
}
