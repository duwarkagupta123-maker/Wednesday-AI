/**
 * Persistent JSON-backed personal memory and task store for Wednesday.
 * @module memory/memory-store
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_MEMORY_PATH = join(homedir(), ".wednesday", "memory.json");

/**
 * @typedef {Object} MemoryNote
 * @property {string} id
 * @property {string} text
 * @property {string} createdAt
 */

/**
 * @typedef {Object} PersistentTask
 * @property {string} id
 * @property {string} title
 * @property {boolean} completed
 * @property {string} createdAt
 */

/**
 * @typedef {Object} MemoryState
 * @property {MemoryNote[]} notes
 * @property {PersistentTask[]} tasks
 */

/**
 * Encapsulated persistent store for user memories and tasks.
 */
export class MemoryStore {
  /** @type {string} */
  #filePath;
  /** @type {() => Date} */
  #now;
  /** @type {MemoryState} */
  #state;

  /**
   * @param {string} [filePath]
   * @param {() => Date} [nowProvider]
   */
  constructor(filePath = process.env["WEDNESDAY_MEMORY_PATH"] || DEFAULT_MEMORY_PATH, nowProvider = () => new Date()) {
    this.#filePath = filePath;
    this.#now = nowProvider;
    this.#state = this.#load();
  }

  /**
   * Save a personal memory note.
   * @param {string} text
   * @returns {MemoryNote}
   */
  remember(text) {
    const clean = text.trim();
    if (!clean) {
      throw new Error("Memory text must be non-empty.");
    }
    const existing = this.#state.notes.find((n) => n.text.toLowerCase() === clean.toLowerCase());
    if (existing) {
      return existing;
    }
    /** @type {MemoryNote} */
    const note = Object.freeze({
      id: `mem-${Date.now()}-${this.#state.notes.length + 1}`,
      text: clean,
      createdAt: this.#now().toISOString()
    });
    this.#state.notes.push(note);
    this.#save();
    return note;
  }

  /**
   * Search saved memories by keyword, or return all when query is blank.
   * @param {string} [query]
   * @returns {readonly MemoryNote[]}
   */
  recall(query = "") {
    const q = query.trim().toLowerCase();
    if (!q) {
      return Object.freeze([...this.#state.notes]);
    }
    const tokens = q.split(/\s+/).filter((t) => t.length > 1);
    const matches = this.#state.notes.filter((n) => {
      const lower = n.text.toLowerCase();
      return lower.includes(q) || (tokens.length > 0 && tokens.some((tok) => lower.includes(tok)));
    });
    return Object.freeze(matches);
  }

  /**
   * Delete memories matching a query.
   * @param {string} query
   * @returns {number} Count of removed notes
   */
  forget(query) {
    const q = query.trim().toLowerCase();
    if (!q) {
      throw new Error("Forget query must be non-empty.");
    }
    const before = this.#state.notes.length;
    this.#state.notes = this.#state.notes.filter((n) => !n.text.toLowerCase().includes(q));
    const removed = before - this.#state.notes.length;
    if (removed > 0) {
      this.#save();
    }
    return removed;
  }

  /**
   * Add a persistent task.
   * @param {string} title
   * @returns {PersistentTask}
   */
  addTask(title) {
    const clean = title.trim();
    if (!clean) {
      throw new Error("Task title must be non-empty.");
    }
    /** @type {PersistentTask} */
    const task = Object.freeze({
      id: `task-${Date.now()}-${this.#state.tasks.length + 1}`,
      title: clean,
      completed: false,
      createdAt: this.#now().toISOString()
    });
    this.#state.tasks.push(task);
    this.#save();
    return task;
  }

  /**
   * List tasks, optionally filtering out completed tasks.
   * @param {boolean} [includeCompleted]
   * @returns {readonly PersistentTask[]}
   */
  listTasks(includeCompleted = true) {
    const items = includeCompleted ? this.#state.tasks : this.#state.tasks.filter((t) => !t.completed);
    return Object.freeze([...items]);
  }

  /**
   * Mark the first matching task as completed.
   * @param {string} query
   * @returns {PersistentTask | null}
   */
  completeTask(query) {
    const q = query.trim().toLowerCase();
    if (!q) {
      return null;
    }
    const idx = this.#state.tasks.findIndex((t) => !t.completed && t.title.toLowerCase().includes(q));
    if (idx === -1) {
      return null;
    }
    const existing = this.#state.tasks[idx];
    if (!existing) {
      return null;
    }
    const updated = Object.freeze({ ...existing, completed: true });
    this.#state.tasks[idx] = updated;
    this.#save();
    return updated;
  }

  /**
   * Format a compact context block for AI Brain system prompts.
   * @returns {string}
   */
  getPromptContext() {
    const recentNotes = this.#state.notes.slice(-10).map((n) => `- ${n.text}`);
    const openTasks = this.#state.tasks.filter((t) => !t.completed).slice(-8).map((t) => `- [ ] ${t.title}`);
    const sections = [];
    if (recentNotes.length > 0) {
      sections.push(`Saved User Memories:\n${recentNotes.join("\n")}`);
    }
    if (openTasks.length > 0) {
      sections.push(`Pending User Tasks:\n${openTasks.join("\n")}`);
    }
    return sections.join("\n\n");
  }

  /**
   * @returns {MemoryState}
   */
  #load() {
    if (!existsSync(this.#filePath)) {
      return { notes: [], tasks: [] };
    }
    try {
      const raw = JSON.parse(readFileSync(this.#filePath, "utf8"));
      return {
        notes: Array.isArray(raw?.notes) ? raw.notes : [],
        tasks: Array.isArray(raw?.tasks) ? raw.tasks : []
      };
    } catch {
      return { notes: [], tasks: [] };
    }
  }

  #save() {
    mkdirSync(dirname(this.#filePath), { recursive: true });
    writeFileSync(this.#filePath, JSON.stringify(this.#state, null, 2), "utf8");
  }
}
