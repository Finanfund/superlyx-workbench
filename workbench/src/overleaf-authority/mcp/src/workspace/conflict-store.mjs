import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

function conflictId() {
  return `${new Date().toISOString().replace(/[-:.TZ]/g, "")}-${crypto.randomBytes(6).toString("hex")}`;
}

async function atomicJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value, null, 2), "utf8");
  await fs.rename(temporary, file);
}

export class ConflictStore {
  constructor(mirrorRoot) {
    this.root = path.join(mirrorRoot, ".overleaf-sync", "conflicts");
  }

  file(id) {
    if (!/^[a-zA-Z0-9-]+$/.test(String(id))) throw new Error("Invalid conflict id");
    return path.join(this.root, `${id}.json`);
  }

  async create({ projectId, baselineSnapshot, localSnapshot, remoteSnapshot, plan, remoteDigest }) {
    const id = conflictId();
    const record = {
      id,
      projectId,
      state: "open",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      remoteDigest,
      snapshots: {
        baseline: baselineSnapshot,
        local: localSnapshot,
        remote: remoteSnapshot,
      },
      actions: plan.actions,
      conflicts: plan.conflicts.map((item) => ({ ...item, resolution: null })),
    };
    await atomicJson(this.file(id), record);
    return record;
  }

  async get(id) {
    return JSON.parse(await fs.readFile(this.file(id), "utf8"));
  }

  async list({ state, limit = 100 } = {}) {
    let entries;
    try {
      entries = await fs.readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    const records = [];
    for (const entry of entries.filter((item) => item.isFile() && item.name.endsWith(".json"))) {
      const record = JSON.parse(await fs.readFile(path.join(this.root, entry.name), "utf8"));
      if (!state || record.state === state) records.push(record);
    }
    return records
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(1, Math.min(Number(limit) || 100, 1000)));
  }

  async resolvePath(id, relativePath, resolution) {
    const record = await this.get(id);
    if (record.state !== "open") throw new Error("Conflict is not open");
    const conflict = record.conflicts.find((item) => item.path === relativePath);
    if (!conflict) throw new Error(`Unknown conflict path: ${relativePath}`);
    if (!["local", "remote", "delete", "manual"].includes(resolution?.choice)) {
      throw new Error("Resolution must be local, remote, delete, or manual");
    }
    if (resolution.choice === "manual" && typeof resolution.content !== "string") {
      throw new Error("Manual resolution requires text content");
    }
    conflict.resolution = resolution;
    record.updatedAt = new Date().toISOString();
    await atomicJson(this.file(id), record);
    return record;
  }

  async markResolved(id, metadata = {}) {
    const record = await this.get(id);
    if (record.conflicts.some((item) => !item.resolution)) throw new Error("Unresolved conflict paths remain");
    record.state = "resolved";
    record.resolvedAt = new Date().toISOString();
    record.updatedAt = record.resolvedAt;
    record.resolutionMetadata = metadata;
    await atomicJson(this.file(id), record);
    return record;
  }
}
