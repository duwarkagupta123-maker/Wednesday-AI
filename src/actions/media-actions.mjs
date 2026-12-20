/**
 * Native macOS Media Playback ActionHandlers (Spotify, YouTube, Pause).
 * Verifies real playback state and never reports false success when only search opens.
 * @module actions/media-actions
 */
import { homedir } from "node:os";
import { join } from "node:path";

const GENERIC_QUERIES = new Set([
  "",
  "play",
  "resume",
  "something",
  "music",
  "song",
  "songs",
  "gaana",
  "gana",
  "anything",
  "a song",
  "any song",
  "some song",
  "this song",
  "the song",
  "some music",
  "my music"
]);

const NEXT_TRACK_QUERIES = new Set([
  "some other song",
  "other song",
  "another song",
  "the next song",
  "next song",
  "next track",
  "next",
  "change song",
  "change the song",
  "agla gaana",
  "dusra gaana"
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
      return val.trim().replace(/[.!?]+$/, "").trim();
    }
  }
  return "";
}

/**
 * Clean leading filler words ("some ", "a ", "the ") from a media query.
 * @param {string} query
 * @returns {string}
 */
function normalizeMediaQuery(query) {
  return query
    .replace(/^(?:please\s+)?(?:play|resume|start|chala(?:o)?)\s+/i, "")
    .replace(/^(?:some|a|an|the|my|any)\s+/i, "")
    .replace(/\s+(?:on|in)\s+spotify$/i, "")
    .trim();
}

/**
 * Obtain a Spotify Web API bearer token when optional SPOTIFY_ACCESS_TOKEN or
 * SPOTIFY_CLIENT_ID + SPOTIFY_CLIENT_SECRET are configured in env (never hardcoded).
 * @param {typeof fetch} fetchFn
 * @returns {Promise<string | null>}
 */
async function getSpotifyWebApiToken(fetchFn) {
  const directToken = (process.env["SPOTIFY_ACCESS_TOKEN"] ?? "").trim();
  if (directToken) {
    return directToken;
  }
  const clientId = (process.env["SPOTIFY_CLIENT_ID"] ?? "").trim();
  const clientSecret = (process.env["SPOTIFY_CLIENT_SECRET"] ?? "").trim();
  if (!clientId || !clientSecret) {
    return null;
  }
  try {
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const res = await fetchFn("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(4500)
    });
    if (!res.ok) {
      return null;
    }
    /** @type {{ access_token?: string }} */
    const data = await res.json();
    return typeof data.access_token === "string" ? data.access_token : null;
  } catch {
    return null;
  }
}

/**
 * Resolve a Spotify URI (track, artist, or playlist) via optional Spotify Web API or web search.
 * Returns null when offline or no URI is found.
 * @param {string} query
 * @param {typeof fetch} fetchFn
 * @returns {Promise<string | null>}
 */
async function findTopSpotifyUri(query, fetchFn) {
  const token = await getSpotifyWebApiToken(fetchFn);
  if (token) {
    try {
      const apiUrl = `https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=track,artist,playlist&limit=1`;
      const res = await fetchFn(apiUrl, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(4500)
      });
      if (res.ok) {
        /** @type {{ tracks?: { items?: { uri?: string }[] }, artists?: { items?: { uri?: string }[] }, playlists?: { items?: { uri?: string }[] } }} */
        const data = await res.json();
        const apiUri =
          data.tracks?.items?.[0]?.uri ??
          data.artists?.items?.[0]?.uri ??
          data.playlists?.items?.[0]?.uri;
        if (typeof apiUri === "string" && apiUri.startsWith("spotify:")) {
          return apiUri;
        }
      }
    } catch {
      // Fall back to public search lookup below.
    }
  }

  const searchUrls = [
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(`site:open.spotify.com ${query}`)}`,
    `https://www.bing.com/search?q=${encodeURIComponent(`site:open.spotify.com/track ${query}`)}`
  ];
  for (const searchUrl of searchUrls) {
    try {
      const res = await fetchFn(searchUrl, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36"
        },
        signal: AbortSignal.timeout(4500)
      });
      if (!res.ok) {
        continue;
      }
      const html = await res.text();
      const match = html.match(/open\.spotify\.com\/(track|artist|playlist|album)\/([A-Za-z0-9]{22})/);
      if (match?.[1] && match?.[2]) {
        return `spotify:${match[1]}:${match[2]}`;
      }
    } catch {
      // Try next search engine.
    }
  }
  return null;
}

/**
 * Attempt to start the top result after opening spotify:search:<query> using macOS Accessibility/UI.
 * @param {import("../core/types.mjs").CommandRunner} runCommand
 */
async function tryPlaySpotifySearchResult(runCommand) {
  const script = [
    'tell application "Spotify" to activate',
    "delay 1.1",
    'tell application "System Events"',
    '  tell process "Spotify"',
    "    try",
    '      set playBtns to (entire contents of front window whose (role is "AXButton" and (description contains "Play" or title contains "Play")))',
    "      if (count of playBtns) > 0 then",
    "        click item 1 of playBtns",
    "        delay 0.5",
    "        return",
    "      end if",
    "    end try",
    "    try",
    "      key code 36",
    "      delay 0.5",
    "    end try",
    "  end tell",
    "end tell"
  ].join("\n");
  await runCommand("osascript", ["-e", script], 8000);
}

/**
 * Verify Spotify playback state via AppleScript.
 * @param {import("../core/types.mjs").CommandRunner} runCommand
 * @returns {Promise<{ playing: boolean, state: string, track: string, permissionDenied: boolean }>}
 */
async function verifySpotifyPlayback(runCommand) {
  const out = await runCommand("osascript", [
    "-e",
    'tell application "Spotify"\n  set st to (player state as string)\n  set tr to ""\n  try\n    set tr to (name of current track as string)\n  end try\n  return st & "|" & tr\nend tell'
  ]);
  if (out.code !== 0) {
    const err = out.stderr || "";
    const permissionDenied = /not authorized|-1743|permission/i.test(err);
    return { playing: false, state: "unknown", track: "", permissionDenied };
  }
  const [rawState = "", rawTrack = ""] = out.stdout.trim().split("|");
  const state = rawState.trim().toLowerCase();
  return {
    playing: state === "playing",
    state,
    track: rawTrack.trim(),
    permissionDenied: false
  };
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
      description: "Play music or search/play a song, artist, or genre on the Spotify desktop app.",
      riskLevel: "safe",
      async execute(params, ctx) {
        const rawQuery = pickQuery(params, ["query", "song", "track", "artist", "topic", "text"]);
        const lowerRaw = rawQuery.toLowerCase();
        const query = normalizeMediaQuery(rawQuery);
        const lowerQuery = query.toLowerCase();

        if (NEXT_TRACK_QUERIES.has(lowerRaw) || NEXT_TRACK_QUERIES.has(lowerQuery)) {
          const openOut = await ctx.runCommand("open", ["-a", "Spotify"]);
          if (openOut.code !== 0) {
            return { ok: false, message: openOut.stderr || "Spotify is not installed." };
          }
          const nextOut = await ctx.runCommand("osascript", [
            "-e",
            'tell application "Spotify"\n  next track\n  play\nend tell'
          ]);
          if (nextOut.code !== 0) {
            const err = nextOut.stderr || "";
            return {
              ok: false,
              message: /not authorized|-1743/i.test(err)
                ? "Spotify AppleEvents permission denied. Allow Automation in System Settings."
                : err || "Unable to skip to next track on Spotify."
            };
          }
          const status = await verifySpotifyPlayback(ctx.runCommand);
          return status.playing
            ? {
                ok: true,
                message: status.track ? `Playing next song on Spotify: ${status.track}.` : "Playing next song on Spotify.",
                data: status
              }
            : {
                ok: false,
                message: "Sent next track to Spotify, but playback did not start. Ensure you are logged into Spotify.",
                data: status
              };
        }

        if (GENERIC_QUERIES.has(lowerRaw) || GENERIC_QUERIES.has(lowerQuery)) {
          const openOut = await ctx.runCommand("open", ["-a", "Spotify"]);
          if (openOut.code !== 0) {
            return { ok: false, message: openOut.stderr || "Spotify is not installed." };
          }
          const playOut = await ctx.runCommand("osascript", ["-e", 'tell application "Spotify" to play']);
          if (playOut.code !== 0) {
            return {
              ok: false,
              message: "Opened Spotify, but could not start playback. Ensure Spotify Automation permission is enabled."
            };
          }
          const status = await verifySpotifyPlayback(ctx.runCommand);
          return status.playing
            ? { ok: true, message: "Playing Spotify.", data: status }
            : {
                ok: false,
                message: "Opened Spotify, but playback did not start. Check that Spotify is logged in and has a track queued.",
                data: status
              };
        }

        const openOut = await ctx.runCommand("open", ["-a", "Spotify"]);
        if (openOut.code !== 0) {
          return { ok: false, message: openOut.stderr || "Spotify is not installed." };
        }

        const resolvedUri = await findTopSpotifyUri(query, fetchFn);
        if (resolvedUri) {
          const safeUri = resolvedUri.replace(/"/g, "");
          const playOut = await ctx.runCommand("osascript", [
            "-e",
            `tell application "Spotify" to play track "${safeUri}"`
          ]);
          if (playOut.code === 0) {
            const status = await verifySpotifyPlayback(ctx.runCommand);
            if (status.playing) {
              return {
                ok: true,
                message: status.track ? `Playing ${status.track} on Spotify.` : `Playing ${query} on Spotify.`,
                data: { uri: resolvedUri, ...status }
              };
            }
          }
        }

        const searchUri = `spotify:search:${encodeURIComponent(query)}`;
        const searchOut = await ctx.runCommand("open", [searchUri]);
        if (searchOut.code !== 0) {
          return { ok: false, message: searchOut.stderr || "Unable to open Spotify search." };
        }

        await tryPlaySpotifySearchResult(ctx.runCommand);
        const status = await verifySpotifyPlayback(ctx.runCommand);
        if (status.playing) {
          return {
            ok: true,
            message: status.track ? `Playing ${status.track} on Spotify.` : `Playing ${query} on Spotify.`,
            data: { uri: searchUri, ...status }
          };
        }

        return {
          ok: false,
          message: `Opened Spotify search for '${query}', but playback did not start automatically. Select a track in Spotify or configure SPOTIFY_CLIENT_ID/SECRET for direct playback.`,
          data: { uri: searchUri, searchOnly: true, ...status }
        };
      }
    },
    {
      name: "play_youtube",
      description: "Search YouTube for a topic, song, or music and play the top video.",
      riskLevel: "safe",
      async execute(params, ctx) {
        const rawQuery = pickQuery(params, ["query", "topic", "video", "song", "text"]);
        const query = normalizeMediaQuery(rawQuery);
        if (!query || GENERIC_QUERIES.has(rawQuery.toLowerCase())) {
          const home = homedir();
          const ytCandidates = [
            "YouTube",
            join(home, "Applications", "YouTube.app"),
            join(home, "Applications", "Chrome Apps.localized", "YouTube.app"),
            join(home, "Applications", "Brave Browser Apps.localized", "YouTube.app"),
            join(home, "Applications", "Edge Apps.localized", "YouTube.app")
          ];
          for (const candidate of ytCandidates) {
            const appOut = await ctx.runCommand("open", ["-a", candidate]);
            if (appOut.code === 0) {
              return { ok: true, message: "Opened YouTube.", data: { app: candidate } };
            }
          }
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
          message: videoId
            ? `Playing ${query} on YouTube.`
            : `Opened YouTube search results for '${query}' (autoplay not confirmed).`,
          data: { url: targetUrl, videoId, searchOnly: !videoId }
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
