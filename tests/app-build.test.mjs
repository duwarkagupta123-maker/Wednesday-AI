import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildInfoPlist, resolveSigningArgs } from "../scripts/build-app.mjs";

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

  it("keeps ad-hoc default when LUCKY_SIGN_IDENTITY is unset and uses stable identity when configured", () => {
    assert.equal(resolveSigningArgs("/tmp/Lucky.app", {}), null);
    assert.equal(resolveSigningArgs("/tmp/Lucky.app", { LUCKY_SIGN_IDENTITY: "   " }), null);
    assert.deepEqual(
      resolveSigningArgs("/tmp/Lucky.app", { LUCKY_SIGN_IDENTITY: "Lucky Local Dev" }),
      ["--force", "--sign", "Lucky Local Dev", "/tmp/Lucky.app"]
    );
  });
});
