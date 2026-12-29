import { randomUUID } from "node:crypto";
import path from "node:path";
import { mutateJson, readJson, writeJsonAtomic } from "./atomic-json.mjs";
import { validateProjectId } from "./identifiers.mjs";

function emptyIndex(projectId) {
  return { schemaVersion: 1, projectId, tasks: [] };
}

export class TaskStore {
  constructor({ runtimeRoot }) {
    this.runtimeRoot = path.resolve(runtimeRoot);
  }

  indexPath(projectId) {
    validateProjectId(projectId);
    return path.join(this.runtimeRoot, "projects", projectId, "tasks", "index.json");
  }

  recordPath(projectId, taskId) {
    validateProjectId(projectId);
    if (!/^[a-f0-9-]{36}$/i.test(String(taskId))) throw new Error("Invalid task ID.");
    return path.join(this.runtimeRoot, "projects", projectId, "tasks", `${taskId}.json`);
  }

  async create(projectId, input) {
    const now = new Date().toISOString();
    const terminal = new Set(["complete", "ready", "error", "blocked", "interrupted", "cancelled"]).has(input.status);
    const task = {
      schemaVersion: 1,
      taskId: randomUUID(),
      projectId,
      type: input.type,
      source: input.source,
      status: input.status || "queued",
      digest: input.digest || null,
      message: input.message || null,
      reason: input.reason || null,
      createdAt: now,
      updatedAt: now,
      startedAt: input.startedAt || now,
      completedAt: input.completedAt || (terminal ? now : null),
      recovery: input.recovery || null
    };
    await writeJsonAtomic(this.recordPath(projectId, task.taskId), task);
    await mutateJson(this.indexPath(projectId), () => emptyIndex(projectId), (index) => {
      index.tasks.push(task.taskId);
      return index;
    });
    return task;
  }

  async update(projectId, taskId, patch) {
    let updated;
    await mutateJson(this.recordPath(projectId, taskId), undefined, (current) => {
      if (current.projectId !== projectId) throw new Error("Task project mismatch.");
      updated = { ...current, ...patch, taskId, projectId, updatedAt: new Date().toISOString() };
      return updated;
    });
    return updated;
  }

  async get(projectId, taskId) {
    return readJson(this.recordPath(projectId, taskId));
  }

  async list(projectId, { limit = 100 } = {}) {
    const index = await readJson(this.indexPath(projectId), () => emptyIndex(projectId));
    const tasks = [];
    for (const taskId of index.tasks.slice().reverse().slice(0, Math.max(1, Math.min(Number(limit) || 100, 1000)))) {
      tasks.push(await this.get(projectId, taskId));
    }
    return tasks;
  }
}
