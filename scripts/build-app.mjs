/**
 * Builds Wednesday.app (native macOS Menu Bar app) using /usr/bin/swiftc.
 * @module scripts/build-app
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Generate Info.plist contents for Wednesday.app.
 * @returns {string}
 */
export function buildInfoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Wednesday</string>
  <key>CFBundleDisplayName</key>
  <string>Wednesday</string>
  <key>CFBundleIdentifier</key>
  <string>com.wednesday.menubar</string>
  <key>CFBundleVersion</key>
  <string>0.1.0</string>
  <key>CFBundleExecutable</key>
  <string>Wednesday</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>Wednesday needs microphone access to listen for your voice commands.</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>Wednesday uses speech recognition to transcribe your voice commands live.</string>
  <key>NSAppleEventsUsageDescription</key>
  <string>Wednesday uses Apple Events to automate macOS apps, media playback, and keyboard input.</string>
</dict>
</plist>
`;
}

/**
 * Compile Wednesday.app into the target directory.
 * @param {string} [outputRoot]
 * @returns {string} Path to Wednesday.app
 */
export function buildWednesdayApp(outputRoot = projectRoot) {
  const appPath = join(outputRoot, "Wednesday.app");
  const macosDir = join(appPath, "Contents", "MacOS");
  mkdirSync(macosDir, { recursive: true });

  writeFileSync(join(appPath, "Contents", "Info.plist"), buildInfoPlist(), "utf8");

  const swiftSrc = join(projectRoot, "app", "WednesdayMenuBar.swift");
  const binaryOut = join(macosDir, "Wednesday");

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

  return appPath;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const built = buildWednesdayApp();
  console.log(`Built ${built}`);
}
