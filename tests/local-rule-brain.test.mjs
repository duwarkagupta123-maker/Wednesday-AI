import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LocalRuleBrain } from "../src/brain/local-rule-brain.mjs";
import { createBrain } from "../src/brain/brain-factory.mjs";

describe("LocalRuleBrain", () => {
  const brain = new LocalRuleBrain();

  it("parses Hinglish single commands", async () => {
    const open = await brain.parse("chrome khol");
    assert.deepEqual(open[0]?.action, "open_app");
    assert.deepEqual(open[0]?.params, { app: "chrome" });

    const vol = await brain.parse("volume 40% kar");
    assert.deepEqual(vol[0]?.action, "set_volume");
    assert.deepEqual(vol[0]?.params, { level: 40 });

    const lowVol = await brain.parse("aawaz kam kar");
    assert.deepEqual(lowVol[0]?.action, "set_volume");
    assert.deepEqual(lowVol[0]?.params, { level: 25 });

    const routine = await brain.parse("coding mode chalu kar");
    assert.deepEqual(routine[0]?.action, "run_routine");
    assert.deepEqual(routine[0]?.params, { routine: "coding_mode" });

    const polite = await brain.parse("Can you please open YouTube bro?");
    assert.equal(polite[0]?.action, "open_app");
    assert.deepEqual(polite[0]?.params, { app: "YouTube" });

    const close = await brain.parse("Chrome band kar do");
    assert.equal(close[0]?.action, "close_app");

    const folder = await brain.parse("mera downloads folder dikhao");
    assert.equal(folder[0]?.action, "open_folder");
    assert.deepEqual(folder[0]?.params, { folder: "downloads" });

    const time = await brain.parse("what is the time?");
    assert.equal(time[0]?.action, "get_time");

    const chat = await brain.parse("kaisa hai bhai?");
    assert.equal(chat[0]?.action, "reply");
  });

  it("splits multi-step compound commands on aur/and/then/comma", async () => {
    const intents = await brain.parse("chrome khol aur volume 40% kar, dark mode on kar");
    assert.equal(intents.length, 3);
    assert.equal(intents[0]?.action, "open_app");
    assert.equal(intents[1]?.action, "set_volume");
    assert.deepEqual(intents[1]?.params, { level: 40 });
    assert.equal(intents[2]?.action, "toggle_dark_mode");
    assert.deepEqual(intents[2]?.params, { enabled: true });
  });

  it("returns empty array for blank or unknown input", async () => {
    assert.deepEqual(await brain.parse("   "), []);
    assert.deepEqual(await brain.parse("kuch random baat"), []);
  });
});

describe("createBrain", () => {
  it("returns local brain by default", () => {
    const brain = createBrain("local");
    assert.equal(brain.name, "local");
  });

  it("creates ollama and hybrid brains and rejects unknown providers", () => {
    assert.equal(createBrain("ollama").name, "ollama");
    assert.match(createBrain("hybrid").name, /^hybrid\(/);
    assert.throws(() => createBrain("invalid"), /Unknown brain provider/);
  });
});
