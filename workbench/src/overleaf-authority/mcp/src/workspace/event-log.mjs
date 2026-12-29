import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

function eventId() {
  return `${new Date().toISOString().replace(/[-:.TZ]/g, "")}-${crypto.randomBytes(6).toString("hex")}`;
}

export class WorkspaceEventLog {
  constructor(mirrorRoot) {
    this.file = path.join(mirrorRoot, ".overleaf-sync", "history", "events.jsonl");
  }

  async append(type, details = {}) {
    const event = {
      id: eventId(),
      type,
      createdAt: new Date().toISOString(),
      ...details,
    };
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.appendFile(this.file, `${JSON.stringify(event)}\n`, "utf8");
    return event;
  }

  async list({ limit = 100, type } = {}) {
    let text;
    try {
      text = await fs.readFile(this.file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    const events = text
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const filtered = type ? events.filter((event) => event.type === type) : events;
    return filtered.slice(-Math.max(1, Math.min(Number(limit) || 100, 1000))).reverse();
  }
}
