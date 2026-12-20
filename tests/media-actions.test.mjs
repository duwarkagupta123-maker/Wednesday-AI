import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ActionRegistry } from "../src/core/action-registry.mjs";
import { SafetyGuard } from "../src/core/safety-guard.mjs";
import { WednesdayAssistant } from "../src/core/assistant.mjs";
import { createMediaActions } from "../src/actions/media-actions.mjs";
import { LocalRuleBrain } from "../src/brain/local-rule-brain.mjs";

function createMediaHarness(mockFetch) {
  /** @type {{ cmd: string, args: readonly string[] }[]} */
  const calls = [];
  const registry = new ActionRegistry();
  for (const h of createMediaActions({ fetchFn: mockFetch })) {
    registry.register(h);
  }
  const assistant = new WednesdayAssistant({
    brain: new LocalRuleBrain(),
    registry,
    safetyGuard: new SafetyGuard(async () => true),
    runCommand: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "osascript" && args[1]?.includes("player state as string")) {
        return { code: 0, stdout: "playing|Kesariya", stderr: "" };
      }
      return { code: 0, stdout: "ok", stderr: "" };
    }
  });
  return { assistant, calls };
}

describe("MediaActions", () => {
  it("plays Spotify directly for generic 'play something on spotify'", async () => {
    const { assistant, calls } = createMediaHarness();
    const res = await assistant.handleInput("play something on spotify");

    assert.equal(res[0]?.ok, true);
    assert.equal(res[0]?.message, "Playing Spotify.");
    assert.deepEqual(calls[0], { cmd: "open", args: ["-a", "Spotify"] });
    assert.deepEqual(calls[1], { cmd: "osascript", args: ["-e", 'tell application "Spotify" to play'] });
  });

  it("returns truthful failure instead of false success when Spotify search opens without playback", async () => {
    /** @type {typeof fetch} */
    const mockFetch = async () => {
      throw new Error("Offline");
    };
    const registry = new ActionRegistry();
    for (const h of createMediaActions({ fetchFn: mockFetch })) {
      registry.register(h);
    }
    const assistant = new WednesdayAssistant({
      brain: new LocalRuleBrain(),
      registry,
      safetyGuard: new SafetyGuard(async () => true),
      runCommand: async (cmd, args) => {
        if (cmd === "osascript" && args[1]?.includes("player state as string")) {
          return { code: 0, stdout: "paused|", stderr: "" };
        }
        return { code: 0, stdout: "ok", stderr: "" };
      }
    });
    const res = await assistant.handleInput("play kesariya on spotify");

    assert.equal(res[0]?.ok, false);
    assert.match(res[0]?.message ?? "", /playback did not start/i);
  });

  it("extracts artists and genres ('Play Arijit Singh.', 'Play some lofi music.', 'Play the next song.')", async () => {
    /** @type {typeof fetch} */
    const mockFetch = async () =>
      new Response('<a href="https://open.spotify.com/artist/4YRxDV8wJFPHPTeXepOstw">Arijit Singh</a>', {
        status: 200
      });
    const { assistant, calls } = createMediaHarness(mockFetch);

    const artist = await assistant.handleInput("Play Arijit Singh.");
    assert.equal(artist[0]?.ok, true);
    assert.equal(calls[1]?.args[1], 'tell application "Spotify" to play track "spotify:artist:4YRxDV8wJFPHPTeXepOstw"');

    const genre = await assistant.handleInput("Play some lofi music.");
    assert.equal(genre[0]?.ok, true);

    const next = await assistant.handleInput("Play the next song.");
    assert.equal(next[0]?.ok, true);
    assert.match(next[0]?.message ?? "", /Playing next song on Spotify/i);
  });

  it("plays resolved Spotify track URI directly when search finds track", async () => {
    /** @type {typeof fetch} */
    const mockFetch = async () =>
      new Response('<a href="https://open.spotify.com/track/6VBhH7CyP56BXjp8VsDFPZ">Kesariya</a>', {
        status: 200
      });
    const { assistant, calls } = createMediaHarness(mockFetch);
    const res = await assistant.handleInput("play kesariya");

    assert.equal(res[0]?.ok, true);
    assert.match(res[0]?.message ?? "", /Playing Kesariya on Spotify\./);
    assert.deepEqual(calls[0], { cmd: "open", args: ["-a", "Spotify"] });
    assert.deepEqual(calls[1], {
      cmd: "osascript",
      args: ["-e", 'tell application "Spotify" to play track "spotify:track:6VBhH7CyP56BXjp8VsDFPZ"']
    });
  });

  it("skips to next song on 'play some other song'", async () => {
    const { assistant, calls } = createMediaHarness();
    const res = await assistant.handleInput("play some other song");

    assert.equal(res[0]?.ok, true);
    assert.match(res[0]?.message ?? "", /Playing next song on Spotify/);
    assert.deepEqual(calls[0], { cmd: "open", args: ["-a", "Spotify"] });
    assert.match(calls[1]?.args[1] ?? "", /next track/);
  });

  it("collapses 'open yt and play a video on <topic>' and auto-plays top YouTube video", async () => {
    /** @type {typeof fetch} */
    const mockFetch = async () =>
      new Response('<html>{"videoId":"dQw4w9WgXcQ"}</html>', { status: 200 });

    const { assistant, calls } = createMediaHarness(mockFetch);
    const res = await assistant.handleInput("open yt and play a video on react hooks");

    assert.equal(res.length, 1);
    assert.equal(res[0]?.ok, true);
    assert.equal(res[0]?.message, "Playing react hooks on YouTube.");
    assert.deepEqual(calls[0], {
      cmd: "open",
      args: ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&autoplay=1"]
    });
  });

  it("falls back to YouTube search URL when offline", async () => {
    /** @type {typeof fetch} */
    const mockFetch = async () => {
      throw new Error("Offline");
    };

    const { assistant, calls } = createMediaHarness(mockFetch);
    const res = await assistant.handleInput("youtube par lofi beats chalao");

    assert.equal(res[0]?.ok, true);
    assert.equal(res[0]?.message, "Opened YouTube search results for 'lofi beats' (autoplay not confirmed).");
    assert.deepEqual(calls[0], {
      cmd: "open",
      args: ["https://www.youtube.com/results?search_query=lofi%20beats"]
    });
  });

  it("pauses media on 'pause music'", async () => {
    const { assistant, calls } = createMediaHarness();
    const res = await assistant.handleInput("pause music");

    assert.equal(res[0]?.ok, true);
    assert.equal(calls[0]?.cmd, "osascript");
    assert.match(calls[0]?.args[1] ?? "", /Spotify/);
  });

  it("plays Spotify directly when LLM passes 'play song' or 'play a song' as query", async () => {
    const { assistant, calls } = createMediaHarness();
    const res1 = await assistant.executeIntent({ action: "play_spotify", params: { query: "play song" } });
    assert.equal(res1.ok, true);
    assert.equal(res1.message, "Playing Spotify.");
    assert.deepEqual(calls[0], { cmd: "open", args: ["-a", "Spotify"] });
    assert.match(calls[1]?.args[1] ?? "", /tell application "Spotify" to play/);

    const res2 = await assistant.executeIntent({ action: "play_spotify", params: { query: "play a song" } });
    assert.equal(res2.ok, true);
    assert.equal(res2.message, "Playing Spotify.");
  });
});
