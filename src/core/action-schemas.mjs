/**
 * Action parameter schemas, runtime validator, and Gemini function-declaration adapter.
 * Ensures AI tool calls are validated strictly before SafetyGuard and ActionHandler execution.
 * @module core/action-schemas
 */

/**
 * @typedef {Object} PropertySchema
 * @property {"string" | "number" | "integer" | "boolean" | "object"} type
 * @property {string} [description]
 * @property {readonly string[]} [enum]
 * @property {number} [minimum]
 * @property {number} [maximum]
 */

/**
 * @typedef {Object} ActionParameterSchema
 * @property {"object"} type
 * @property {Readonly<Record<string, PropertySchema>>} properties
 * @property {readonly string[]} [required]
 */

/** @type {Readonly<Record<string, ActionParameterSchema>>} */
export const DEFAULT_ACTION_SCHEMAS = Object.freeze({
  open_app: {
    type: "object",
    properties: {
      app: { type: "string", description: "Application name or alias (e.g. Chrome, VS Code, Spotify)." }
    },
    required: ["app"]
  },
  close_app: {
    type: "object",
    properties: {
      app: { type: "string", description: "Application name to quit." }
    },
    required: ["app"]
  },
  open_folder: {
    type: "object",
    properties: {
      folder: { type: "string", enum: ["downloads", "download", "desktop", "documents", "document"] }
    },
    required: ["folder"]
  },
  open_url: {
    type: "object",
    properties: {
      url: { type: "string", description: "http/https URL or known site alias (youtube, github, gmail, etc.)." }
    },
    required: ["url"]
  },
  set_volume: {
    type: "object",
    properties: {
      level: { type: "number", minimum: 0, maximum: 100, description: "Output volume percentage (0-100)." }
    },
    required: ["level"]
  },
  get_volume: { type: "object", properties: {} },
  get_time: { type: "object", properties: {} },
  toggle_dark_mode: {
    type: "object",
    properties: {
      enabled: { type: "boolean", description: "True for dark mode, false for light mode. Omit to toggle." }
    }
  },
  take_screenshot: {
    type: "object",
    properties: {
      path: { type: "string", description: "Optional destination path." }
    }
  },
  system_info: { type: "object", properties: {} },
  reply: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: "Natural, concise plain-text spoken answer matching the user's language (English, Hindi, or Hinglish)."
      }
    },
    required: ["text"]
  },
  say: {
    type: "object",
    properties: {
      text: { type: "string", description: "Text to speak aloud." }
    },
    required: ["text"]
  },
  lock_screen: { type: "object", properties: {} },
  run_routine: {
    type: "object",
    properties: {
      routine: { type: "string", enum: ["coding_mode", "study_mode", "chill_mode"] }
    },
    required: ["routine"]
  },
  run_shell: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command requiring explicit user confirmation." }
    },
    required: ["command"]
  },
  remember_note: {
    type: "object",
    properties: {
      text: { type: "string", description: "Personal fact, preference, or note to remember (no secrets)." }
    },
    required: ["text"]
  },
  recall_notes: {
    type: "object",
    properties: {
      query: { type: "string", description: "Keyword or topic to search in saved memories. Empty lists all." }
    }
  },
  forget_note: {
    type: "object",
    properties: {
      query: { type: "string", description: "Keyword matching saved notes to delete." }
    },
    required: ["query"]
  },
  add_task: {
    type: "object",
    properties: {
      title: { type: "string", description: "To-do task title." }
    },
    required: ["title"]
  },
  list_tasks: { type: "object", properties: {} },
  complete_task: {
    type: "object",
    properties: {
      title: { type: "string", description: "Keyword matching the pending task to mark complete." }
    },
    required: ["title"]
  },
  play_spotify: {
    type: "object",
    properties: {
      query: { type: "string", description: "Song, artist, playlist, or 'next song'." }
    }
  },
  play_youtube: {
    type: "object",
    properties: {
      query: { type: "string", description: "Video topic or song to play on YouTube." }
    }
  },
  pause_media: { type: "object", properties: {} },
  type_text: {
    type: "object",
    properties: {
      text: { type: "string", description: "Text to type into the focused app." }
    },
    required: ["text"]
  },
  press_key: {
    type: "object",
    properties: {
      key: { type: "string", description: "Key or shortcut such as enter, escape, cmd+c, ctrl+tab." }
    },
    required: ["key"]
  },
  click_at: {
    type: "object",
    properties: {
      x: { type: "number", minimum: -16384, maximum: 16384 },
      y: { type: "number", minimum: -16384, maximum: 16384 },
      button: { type: "string", enum: ["left", "right"] }
    },
    required: ["x", "y"]
  },
  scroll_screen: {
    type: "object",
    properties: {
      direction: { type: "string", enum: ["up", "down", "left", "right"] },
      amount: { type: "integer", minimum: 1, maximum: 50 }
    }
  },
  active_window: { type: "object", properties: {} },
  see_screen: {
    type: "object",
    properties: {
      question: { type: "string", description: "Question about what is currently visible on screen." }
    }
  },
  move_pointer: {
    type: "object",
    properties: {
      x: { type: "number", minimum: -16384, maximum: 16384 },
      y: { type: "number", minimum: -16384, maximum: 16384 }
    },
    required: ["x", "y"]
  },
  left_click: {
    type: "object",
    properties: {
      x: { type: "number", minimum: -16384, maximum: 16384 },
      y: { type: "number", minimum: -16384, maximum: 16384 }
    },
    required: ["x", "y"]
  },
  right_click: {
    type: "object",
    properties: {
      x: { type: "number", minimum: -16384, maximum: 16384 },
      y: { type: "number", minimum: -16384, maximum: 16384 }
    },
    required: ["x", "y"]
  },
  double_click: {
    type: "object",
    properties: {
      x: { type: "number", minimum: -16384, maximum: 16384 },
      y: { type: "number", minimum: -16384, maximum: 16384 }
    },
    required: ["x", "y"]
  },
  drag_and_drop: {
    type: "object",
    properties: {
      startX: { type: "number", minimum: -16384, maximum: 16384 },
      startY: { type: "number", minimum: -16384, maximum: 16384 },
      endX: { type: "number", minimum: -16384, maximum: 16384 },
      endY: { type: "number", minimum: -16384, maximum: 16384 }
    },
    required: ["startX", "startY", "endX", "endY"]
  },
  scroll_at: {
    type: "object",
    properties: {
      x: { type: "number", minimum: -16384, maximum: 16384 },
      y: { type: "number", minimum: -16384, maximum: 16384 },
      direction: { type: "string", enum: ["up", "down", "left", "right"] },
      amount: { type: "integer", minimum: 1, maximum: 50 }
    },
    required: ["x", "y"]
  },
  mouse_position: { type: "object", properties: {} },
  screenshot_display: { type: "object", properties: {} },
  locate_screen_element: {
    type: "object",
    properties: {
      description: { type: "string", description: "Visible label or description of the UI element." }
    },
    required: ["description"]
  },
  interact_with_screen: {
    type: "object",
    properties: {
      description: { type: "string", description: "Visible UI element to locate and click." }
    },
    required: ["description"]
  },
  screen_task: {
    type: "object",
    properties: {
      goal: { type: "string", description: "Visual screen goal to complete step by step." }
    },
    required: ["goal"]
  }
});

/**
 * Retrieve the parameter schema for an action descriptor or handler.
 * @param {{ name: string, parameters?: Record<string, unknown> }} action
 * @returns {ActionParameterSchema | null}
 */
export function getActionSchema(action) {
  if (action.parameters && typeof action.parameters === "object") {
    return /** @type {ActionParameterSchema} */ (action.parameters);
  }
  return DEFAULT_ACTION_SCHEMAS[action.name] ?? null;
}

/**
 * Validate action parameters against a schema before SafetyGuard and execution.
 * @param {ActionParameterSchema | null} schema
 * @param {Record<string, unknown>} params
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validateActionParams(schema, params) {
  if (!schema || !schema.properties) {
    return { ok: true };
  }

  for (const key of schema.required ?? []) {
    const val = params[key];
    if (val === undefined || val === null || (typeof val === "string" && !val.trim())) {
      return { ok: false, reason: `Missing required parameter '${key}'` };
    }
  }

  for (const [key, prop] of Object.entries(schema.properties)) {
    const val = params[key];
    if (val === undefined || val === null) {
      continue;
    }

    if (prop.type === "string" && typeof val !== "string") {
      return { ok: false, reason: `Parameter '${key}' must be a string` };
    }
    if (prop.type === "boolean" && typeof val !== "boolean") {
      return { ok: false, reason: `Parameter '${key}' must be a boolean` };
    }
    if (prop.type === "number" && (typeof val !== "number" || !Number.isFinite(val))) {
      return { ok: false, reason: `Parameter '${key}' must be a finite number` };
    }
    if (prop.type === "integer" && (typeof val !== "number" || !Number.isInteger(val))) {
      return { ok: false, reason: `Parameter '${key}' must be an integer` };
    }
    if (prop.type === "object" && (typeof val !== "object" || Array.isArray(val))) {
      return { ok: false, reason: `Parameter '${key}' must be an object` };
    }
    if (prop.enum && typeof val === "string" && !prop.enum.includes(val.toLowerCase()) && !prop.enum.includes(val)) {
      return { ok: false, reason: `Parameter '${key}' must be one of: ${prop.enum.join(", ")}` };
    }
    if (typeof val === "number") {
      if (prop.minimum !== undefined && val < prop.minimum) {
        return { ok: false, reason: `Parameter '${key}' must be >= ${prop.minimum}` };
      }
      if (prop.maximum !== undefined && val > prop.maximum) {
        return { ok: false, reason: `Parameter '${key}' must be <= ${prop.maximum}` };
      }
    }
  }

  return { ok: true };
}

/**
 * Convert a PropertySchema into Gemini REST functionDeclaration schema format.
 * @param {PropertySchema} prop
 * @returns {Record<string, unknown>}
 */
function toGeminiProperty(prop) {
  /** @type {Record<string, unknown>} */
  const out = { type: prop.type.toUpperCase() };
  if (prop.description) {
    out["description"] = prop.description;
  }
  if (prop.enum) {
    out["enum"] = [...prop.enum];
  }
  return out;
}

/**
 * Build Gemini REST `functionDeclarations` from registered actions.
 * @param {readonly { name: string, description: string, parameters?: Record<string, unknown> }[]} actions
 * @returns {readonly Record<string, unknown>[]}
 */
export function toGeminiFunctionDeclarations(actions) {
  return actions.map((action) => {
    const schema = getActionSchema(action) ?? { type: "object", properties: {} };
    /** @type {Record<string, Record<string, unknown>>} */
    const properties = {};
    for (const [key, prop] of Object.entries(schema.properties ?? {})) {
      properties[key] = toGeminiProperty(prop);
    }
    /** @type {Record<string, unknown>} */
    const parameters = {
      type: "OBJECT",
      properties
    };
    if (schema.required && schema.required.length > 0) {
      parameters["required"] = [...schema.required];
    }
    return {
      name: action.name,
      description: action.description,
      parameters
    };
  });
}
