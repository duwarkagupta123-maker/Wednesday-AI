/**
 * Native macOS ActionHandlers for Wednesday.
 * Uses injectable CommandRunner (DIP) and validates all untrusted inputs.
 * @module actions/macos-actions
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** @type {Readonly<Record<string, string>>} */
const APP_ALIASES = Object.freeze({
  chrome: "Google Chrome",
  "google chrome": "Google Chrome",
  vscode: "Visual Studio Code",
  "vs code": "Visual Studio Code",
  code: "Visual Studio Code",
  safari: "Safari",
  spotify: "Spotify",
  terminal: "Terminal",
  finder: "Finder",
  notes: "Notes",
  music: "Music",
  slack: "Slack",
  messages: "Messages",
  settings: "System Settings"
});

/** @type {Readonly<Record<string, string>>} */
const SITE_ALIASES = Object.freeze({
  youtube: "https://www.youtube.com",
  google: "https://www.google.com",
  gmail: "https://mail.google.com",
  github: "https://github.com",
  chatgpt: "https://chatgpt.com",
  whatsapp: "https://web.whatsapp.com",
  netflix: "https://www.netflix.com"
});

/** @type {Readonly<Record<string, string>>} */
const FOLDER_ALIASES = Object.freeze({
  downloads: "Downloads",
  download: "Downloads",
  desktop: "Desktop",
  documents: "Documents",
  document: "Documents"
});

/** @type {Readonly<Record<string, readonly import("../core/types.mjs").ActionIntent[]>>} */
const ROUTINES = Object.freeze({
  coding_mode: [
    { action: "open_app", params: { app: "Visual Studio Code" } },
    { action: "open_app", params: { app: "Terminal" } },
    { action: "set_volume", params: { level: 30 } }
  ],
  study_mode: [
    { action: "open_app", params: { app: "Notes" } },
    { action: "toggle_dark_mode", params: { enabled: true } },
    { action: "set_volume", params: { level: 20 } }
  ],
  chill_mode: [
    { action: "open_app", params: { app: "Spotify" } },
    { action: "set_volume", params: { level: 50 } }
  ]
});

/**
 * Format CommandOutput into a standard ActionResult.
 * @param {import("../core/types.mjs").CommandOutput} out
 * @param {string} successMessage
 * @param {unknown} [data]
 * @returns {import("../core/types.mjs").ActionResult}
 */
function fromCommand(out, successMessage, data) {
  if (out.code !== 0) {
    return {
      ok: false,
      message: out.stderr || `Command exited with code ${out.code}`
    };
  }
  return { ok: true, message: successMessage, data };
}

/**
 * Extract first non-empty string value from candidate parameter keys.
 * @param {Record<string, unknown>} params
 * @param {readonly string[]} keys
 * @returns {string}
 */
function pickStringParam(params, keys) {
  for (const key of keys) {
    const val = params[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

/**
 * Resolve friendly app aliases to macOS application names.
 * @param {unknown} rawApp
 * @returns {string}
 */
function resolveAppName(rawApp) {
  if (typeof rawApp !== "string") {
    return "";
  }
  const trimmed = rawApp.trim().replace(/[.!?]+$/, "").trim();
  if (!trimmed) {
    return "";
  }
  return APP_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

/**
 * Create all built-in macOS ActionHandlers.
 * @returns {readonly import("../core/types.mjs").ActionHandler[]}
 */
export function createMacosActions() {
  return [
    {
      name: "open_app",
      description: "Open a macOS application by name (e.g. Chrome, VS Code, Spotify).",
      riskLevel: "safe",
      async execute(params, ctx) {
        const appName = resolveAppName(
          pickStringParam(params, ["app", "application", "name", "appName", "target"])
        );
        if (!appName) {
          return { ok: false, message: "Missing 'app' parameter." };
        }
        const out = await ctx.runCommand("open", ["-a", appName]);
        if (out.code === 0) {
          return { ok: true, message: `Opened ${appName}.`, data: { app: appName } };
        }
        const home = homedir();
        const pwaCandidates = [
          join(home, "Applications", `${appName}.app`),
          join(home, "Applications", "Chrome Apps.localized", `${appName}.app`),
          join(home, "Applications", "Brave Browser Apps.localized", `${appName}.app`),
          join(home, "Applications", "Edge Apps.localized", `${appName}.app`)
        ];
        for (const candidate of pwaCandidates) {
          if (!existsSync(candidate)) {
            continue;
          }
          const pwaOut = await ctx.runCommand("open", ["-a", candidate]);
          if (pwaOut.code === 0) {
            return { ok: true, message: `Opened ${appName}.`, data: { app: candidate } };
          }
        }
        const fallbackSite = SITE_ALIASES[appName.toLowerCase()];
        if (fallbackSite) {
          const webOut = await ctx.runCommand("open", [fallbackSite]);
          return fromCommand(webOut, `Opened ${appName}.`, { url: fallbackSite });
        }
        return fromCommand(out, `Opened ${appName}.`, { app: appName });
      }
    },
    {
      name: "close_app",
      description: "Quit a running macOS application by name.",
      riskLevel: "safe",
      async execute(params, ctx) {
        const appName = resolveAppName(
          pickStringParam(params, ["app", "application", "name", "appName", "target"])
        );
        if (!appName) {
          return { ok: false, message: "Missing 'app' parameter." };
        }
        const safeApp = appName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        const out = await ctx.runCommand("osascript", ["-e", `tell application "${safeApp}" to quit`]);
        return fromCommand(out, `Closed ${appName}.`, { app: appName });
      }
    },
    {
      name: "open_folder",
      description: "Open Downloads, Desktop, or Documents in Finder.",
      riskLevel: "safe",
      async execute(params, ctx) {
        const raw = typeof params["folder"] === "string" ? params["folder"].trim().toLowerCase() : "";
        const mapped = FOLDER_ALIASES[raw];
        if (!mapped) {
          return { ok: false, message: `Unknown folder '${raw}'.` };
        }
        const target = join(homedir(), mapped);
        const out = await ctx.runCommand("open", [target]);
        return fromCommand(out, `Opened ${mapped} folder.`, { path: target });
      }
    },
    {
      name: "get_time",
      description: "Tell the current local time and date.",
      riskLevel: "safe",
      async execute() {
        const now = new Date();
        const formatted = now.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
        return { ok: true, message: `It is ${formatted}.` };
      }
    },
    {
      name: "open_url",
      description: "Open an http/https URL or popular site in the default browser.",
      riskLevel: "safe",
      async execute(params, ctx) {
        const rawInput = typeof params["url"] === "string" ? params["url"].trim().replace(/[.!?]+$/, "") : "";
        const rawUrl = SITE_ALIASES[rawInput.toLowerCase()] ?? rawInput;
        if (!rawUrl) {
          return { ok: false, message: "Missing 'url' parameter." };
        }
        let parsed;
        try {
          const hasScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(rawUrl);
          parsed = new URL(hasScheme ? rawUrl : `https://${rawUrl}`);
        } catch {
          return { ok: false, message: `Invalid URL: '${rawUrl}'.` };
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return { ok: false, message: "Only http and https URLs are allowed." };
        }
        const out = await ctx.runCommand("open", [parsed.toString()]);
        const shortHost = parsed.hostname.replace(/^www\./i, "");
        const label = SITE_ALIASES[rawInput.toLowerCase()] ? rawInput : shortHost;
        return fromCommand(out, `Opened ${label}.`, { url: parsed.toString() });
      }
    },
    {
      name: "set_volume",
      description: "Set macOS output volume (0-100).",
      riskLevel: "safe",
      async execute(params, ctx) {
        const level = Number(params["level"]);
        if (!Number.isFinite(level) || level < 0 || level > 100) {
          return { ok: false, message: "Volume level must be a number between 0 and 100." };
        }
        const rounded = Math.round(level);
        const out = await ctx.runCommand("osascript", ["-e", `set volume output volume ${rounded}`]);
        return fromCommand(out, `Volume set to ${rounded}%.`, { level: rounded });
      }
    },
    {
      name: "get_volume",
      description: "Read current macOS output volume.",
      riskLevel: "safe",
      async execute(_params, ctx) {
        const out = await ctx.runCommand("osascript", ["-e", "output volume of (get volume settings)"]);
        return fromCommand(out, `Current volume is ${out.stdout}%.`, { level: Number(out.stdout) });
      }
    },
    {
      name: "toggle_dark_mode",
      description: "Enable, disable, or toggle macOS Dark Mode.",
      riskLevel: "safe",
      async execute(params, ctx) {
        const enabled = params["enabled"];
        const script =
          typeof enabled === "boolean"
            ? `tell application "System Events" to tell appearance preferences to set dark mode to ${enabled}`
            : `tell application "System Events" to tell appearance preferences to set dark mode to not dark mode`;
        const out = await ctx.runCommand("osascript", ["-e", script]);
        const stateText = typeof enabled === "boolean" ? (enabled ? "enabled" : "disabled") : "toggled";
        return fromCommand(out, `Dark mode ${stateText}.`);
      }
    },
    {
      name: "take_screenshot",
      description: "Capture a screenshot to ~/Desktop.",
      riskLevel: "safe",
      async execute(params, ctx) {
        const customPath = typeof params["path"] === "string" ? params["path"].trim() : "";
        const targetPath =
          customPath || join(homedir(), "Desktop", `wednesday-screenshot-${Date.now()}.png`);
        const out = await ctx.runCommand("screencapture", ["-x", targetPath]);
        return fromCommand(out, "Screenshot saved.", { path: targetPath });
      }
    },
    {
      name: "system_info",
      description: "Check Mac battery and macOS version.",
      riskLevel: "safe",
      async execute(_params, ctx) {
        const [batt, ver] = await Promise.all([
          ctx.runCommand("pmset", ["-g", "batt"]),
          ctx.runCommand("sw_vers", [])
        ]);
        if (batt.code !== 0 && ver.code !== 0) {
          return { ok: false, message: "Unable to read system info." };
        }
        const summary = [ver.stdout, batt.stdout].filter(Boolean).join("\n");
        return { ok: true, message: summary, data: { battery: batt.stdout, os: ver.stdout } };
      }
    },
    {
      name: "reply",
      description: "Return a short conversational answer to the user.",
      riskLevel: "safe",
      async execute(params) {
        const text = pickStringParam(params, ["text", "message", "reply", "answer"]);
        if (!text) {
          return { ok: false, message: "Missing 'text' parameter for reply." };
        }
        return { ok: true, message: text };
      }
    },
    {
      name: "say",
      description: "Speak a message aloud using macOS built-in voice.",
      riskLevel: "safe",
      async execute(params, ctx) {
        const text = typeof params["text"] === "string" ? params["text"].trim() : "";
        if (!text) {
          return { ok: false, message: "Missing 'text' parameter for say." };
        }
        const out = await ctx.runCommand("say", [text]);
        return fromCommand(out, text, { spoken: true });
      }
    },
    {
      name: "lock_screen",
      description: "Put display to sleep / lock screen.",
      riskLevel: "moderate",
      async execute(_params, ctx) {
        const out = await ctx.runCommand("pmset", ["displaysleepnow"]);
        return fromCommand(out, "Display put to sleep / locked.");
      }
    },
    {
      name: "run_routine",
      description: "Run a named multi-step routine (coding_mode, study_mode, chill_mode).",
      riskLevel: "moderate",
      async execute(params, ctx) {
        const routineName = typeof params["routine"] === "string" ? params["routine"].trim().toLowerCase() : "";
        const steps = ROUTINES[routineName];
        if (!steps) {
          const available = Object.keys(ROUTINES).join(", ");
          return { ok: false, message: `Unknown routine '${routineName}'. Available: ${available}` };
        }
        const results = [];
        for (const step of steps) {
          results.push(await ctx.executeIntent(step));
        }
        const allOk = results.every((r) => r.ok);
        return {
          ok: allOk,
          message: `Routine '${routineName}' finished (${results.filter((r) => r.ok).length}/${results.length} succeeded).`,
          data: results
        };
      }
    },
    {
      name: "run_shell",
      description: "Execute a shell command on macOS (requires confirmation).",
      riskLevel: "destructive",
      async execute(params, ctx) {
        const command = typeof params["command"] === "string" ? params["command"].trim() : "";
        if (!command) {
          return { ok: false, message: "Missing 'command' parameter." };
        }
        const out = await ctx.runCommand("/bin/zsh", ["-lc", command]);
        return fromCommand(out, out.stdout || "Shell command executed.", {
          stdout: out.stdout,
          stderr: out.stderr
        });
      }
    }
  ];
}
