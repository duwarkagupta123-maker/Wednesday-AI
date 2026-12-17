import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildInfoPlist } from "../scripts/build-app.mjs";

describe("Lucky.app builder", () => {
  it("generates valid LSUIElement Info.plist with Lucky branding and preserved com.wednesday.menubar bundle ID", () => {
    const plist = buildInfoPlist();
    assert.match(plist, /<key>CFBundleName<\/key>\s*<string>Lucky<\/string>/);
    assert.match(plist, /<key>CFBundleDisplayName<\/key>\s*<string>Lucky<\/string>/);
    assert.match(plist, /<key>CFBundleExecutable<\/key>\s*<string>Lucky<\/string>/);
    assert.match(plist, /<key>CFBundleIdentifier<\/key>\s*<string>com\.wednesday\.menubar<\/string>/);
    assert.match(plist, /<key>LSUIElement<\/key>\s*<true\/>/);
    assert.match(plist, /NSMicrophoneUsageDescription/);
    assert.match(plist, /NSSpeechRecognitionUsageDescription/);
    assert.match(plist, /NSAppleEventsUsageDescription/);
  });
});
