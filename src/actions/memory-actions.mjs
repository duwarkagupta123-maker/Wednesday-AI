/**
 * ActionHandlers for persistent personal memory and productivity tasks.
 * @module actions/memory-actions
 */

/**
 * Extract first non-empty string parameter.
 * @param {Record<string, unknown>} params
 * @param {readonly string[]} keys
 * @returns {string}
 */
function pickText(params, keys) {
  for (const k of keys) {
    const val = params[k];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

/**
 * Create memory & task ActionHandlers backed by a MemoryStore.
 * @param {import("../memory/memory-store.mjs").MemoryStore} store
 * @returns {readonly import("../core/types.mjs").ActionHandler[]}
 */
export function createMemoryActions(store) {
  return [
    {
      name: "remember_note",
      description: "Save a personal fact, note, or preference to persistent memory.",
      riskLevel: "safe",
      async execute(params) {
        const text = pickText(params, ["text", "note", "fact", "memory"]);
        if (!text) {
          return { ok: false, message: "Missing 'text' parameter to remember." };
        }
        const saved = store.remember(text);
        return { ok: true, message: `Remembered: ${saved.text}`, data: saved };
      }
    },
    {
      name: "recall_notes",
      description: "Search or list saved personal memories.",
      riskLevel: "safe",
      async execute(params) {
        const query = pickText(params, ["query", "topic", "text"]);
        const notes = store.recall(query);
        if (notes.length === 0) {
          return {
            ok: true,
            message: query ? `No saved memory matching '${query}'.` : "No memories saved yet.",
            data: []
          };
        }
        const summary = notes.map((n) => n.text).join("; ");
        return { ok: true, message: summary, data: notes };
      }
    },
    {
      name: "forget_note",
      description: "Delete saved memories matching a keyword (requires confirmation).",
      riskLevel: "moderate",
      async execute(params) {
        const query = pickText(params, ["query", "text", "topic"]);
        if (!query) {
          return { ok: false, message: "Missing 'query' parameter to forget." };
        }
        const removed = store.forget(query);
        if (removed === 0) {
          return { ok: false, message: `No memory matched '${query}'.` };
        }
        return { ok: true, message: `Forgot ${removed} memory item(s).`, data: { removed } };
      }
    },
    {
      name: "add_task",
      description: "Add a persistent to-do task.",
      riskLevel: "safe",
      async execute(params) {
        const title = pickText(params, ["title", "task", "text"]);
        if (!title) {
          return { ok: false, message: "Missing 'title' parameter for task." };
        }
        const task = store.addTask(title);
        return { ok: true, message: `Added task: ${task.title}`, data: task };
      }
    },
    {
      name: "list_tasks",
      description: "List pending to-do tasks.",
      riskLevel: "safe",
      async execute() {
        const pending = store.listTasks(false);
        if (pending.length === 0) {
          return { ok: true, message: "You have no pending tasks.", data: [] };
        }
        const summary = pending.map((t, i) => `${i + 1}. ${t.title}`).join("; ");
        return { ok: true, message: `Pending tasks: ${summary}`, data: pending };
      }
    },
    {
      name: "complete_task",
      description: "Mark a pending task as completed by title keyword.",
      riskLevel: "safe",
      async execute(params) {
        const query = pickText(params, ["title", "query", "task", "text"]);
        if (!query) {
          return { ok: false, message: "Missing 'title' parameter to complete task." };
        }
        const done = store.completeTask(query);
        if (!done) {
          return { ok: false, message: `No pending task matched '${query}'.` };
        }
        return { ok: true, message: `Completed task: ${done.title}`, data: done };
      }
    }
  ];
}
