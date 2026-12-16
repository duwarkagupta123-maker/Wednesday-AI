/**
 * Native macOS Media Playback ActionHandlers (Spotify, YouTube, Pause).
 * @module actions/media-actions
 */

const GENERIC_QUERIES = new Set([
  "",
  "something",
  "music",
  "song",
  "songs",
  "gaana",
  "anything",
  "a song",
  "some music"
]);

/**
 * Extract first non-empty string parameter.
 * @param {Record<string, unknown>} params
 * @param {readonly string[]} keys
 * @returns {string}
 */
function pickQuery(params, keys) {
  for (const key of keys) {
    const val = params[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

/**
 * Resolve the top YouTube videoId for a search query using YouTube search HTML.
 * Returns null when offline or no videoId is found.
 * @param {string} query
 * @param {typeof fetch} fetchFn
 * @returns {Promise<string | null>}
 */
async function findTopYoutubeVideoId(query, fetchFn) {
  const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
  try {
    const res = await fetchFn(searchUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9"
      },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      return null;
    }
    const html = await res.text();
    const match = html.match(/"videoId"\s*:\s*"([A-Za-z0-9_-]{11})"/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * Create Spotify, YouTube, and media-control ActionHandlers.
 * @param {{ fetchFn?: typeof fetch }} [options]
 * @returns {readonly import("../core/types.mjs").ActionHandler[]}
 */
export function createMediaActions(options = {}) {
  const fetchFn = options.fetchFn ?? fetch;

  return [
    {
      name: "play_spotify",
      description: "Play music or search/play a song or artist on the Spotify desktop app.",
      riskLevel: "safe",
      async execute(params, ctx) {
        const query = pickQuery(params, ["query", "song", "track", "artist", "topic", "text"]);
        if (GENERIC_QUERIES.has(query.toLowerCase())) {
          const openOut = await ctx.runCommand("open", ["-a", "Spotify"]);
          if (openOut.code !== 0) {
            return { ok: false, message: openOut.stderr || "Spotify is not installed." };
          }
          const playOut = await ctx.runCommand("osascript", ["-e", 'tell application "Spotify" to play']);
          if (playOut.code !== 0) {
            return { ok: true, message: "Opened Spotify." };
          }
          return { ok: true, message: "Playing Spotify." };
        }

        const uri = `spotify:search:${encodeURIComponent(query)}`;
        const out = await ctx.runCommand("open", [uri]);
        if (out.code !== 0) {
          return { ok: false, message: out.stderr || "Unable to open Spotify search." };
        }
        await ctx.runCommand("osascript", [
          "-e",
          'tell application "Spotify" to activate\ndelay 1.2\ntry\n  tell application "System Events" to tell process "Spotify" to click (first button of front window whose description contains "Play")\nend try'
        ]);
        return { ok: true, message: `Playing ${query} on Spotify.`, data: { uri } };
      }
    },
    {
      name: "play_youtube",
      description: "Search YouTube for a topic or song and play the top video.",
      riskLevel: "safe",
      async execute(params, ctx) {
        const query = pickQuery(params, ["query", "topic", "video", "song", "text"]);
        if (!query || GENERIC_QUERIES.has(query.toLowerCase())) {
          const out = await ctx.runCommand("open", ["https://www.youtube.com"]);
          if (out.code !== 0) {
            return { ok: false, message: out.stderr || "Unable to open YouTube." };
          }
          return { ok: true, message: "Opened YouTube." };
        }

        const videoId = await findTopYoutubeVideoId(query, fetchFn);
        const targetUrl = videoId
          ? `https://www.youtube.com/watch?v=${videoId}&autoplay=1`
          : `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;

        const out = await ctx.runCommand("open", [targetUrl]);
        if (out.code !== 0) {
          return { ok: false, message: out.stderr || "Unable to open YouTube." };
        }
        return {
          ok: true,
          message: videoId ? `Playing ${query} on YouTube.` : `Searched ${query} on YouTube.`,
          data: { url: targetUrl, videoId }
        };
      }
    },
    {
      name: "pause_media",
      description: "Pause Spotify or Apple Music if currently playing.",
      riskLevel: "safe",
      async execute(_params, ctx) {
        const script = [
          'if application "Spotify" is running then',
          '  tell application "Spotify" to if player state is playing then pause',
          "end if",
          'if application "Music" is running then',
          '  tell application "Music" to if player state is playing then pause',
          "end if"
        ].join("\n");
        const out = await ctx.runCommand("osascript", ["-e", script]);
        if (out.code !== 0) {
          return { ok: false, message: out.stderr || "Unable to pause media." };
        }
        return { ok: true, message: "Paused media." };
      }
    }
  ];
}
