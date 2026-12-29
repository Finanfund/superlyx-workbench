import { randomUUID } from "node:crypto";
import path from "node:path";
import { mutateJson, readJson, writeJsonAtomic } from "./atomic-json.mjs";
import { validateProjectId } from "./identifiers.mjs";

function emptyIndex(projectId) {
  return { schemaVersion: 1, projectId, conflicts: [] };
}

export class ConflictStore {
  constructor({ runtimeRoot }) {
    this.runtimeRoot = path.resolve(runtimeRoot);
  }

  indexPath(projectId) {
    validateProjectId(projectId);
    return path.join(this.runtimeRoot, "projects", projectId, "conflicts", "index.json");
  }

  recordPath(projectId, conflictId) {
    validateProjectId(projectId);
    if (!/^[a-f0-9-]{36}$/i.test(String(conflictId))) throw new Error("Invalid conflict ID.");
    return path.join(this.runtimeRoot, "projects", projectId, "conflicts", `${conflictId}.json`);
  }

  async create({ projectId, kind, baselineDigest, currentDigest, candidateDigest = null, baselineRevisionId = null, currentRevisionId = null, candidateRevisionId = null, paths = [], details = {} }) {
    const conflict = {
      schemaVersion: 2,
      conflictId: randomUUID(),
      projectId,
      kind,
      status: "open",
      baselineDigest,
      currentDigest,
      candidateDigest,
      baselineRevisionId,
      currentRevisionId,
      candidateRevisionId,
      paths,
      details,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
      resolution: null
    };
    await writeJsonAtomic(this.recordPath(projectId, conflict.conflictId), conflict);
    await mutateJson(this.indexPath(projectId), () => emptyIndex(projectId), (index) => {
      index.conflicts.push(conflict.conflictId);
      return index;
    });
    return conflict;
  }

  async createOrGetOpen({ projectId, kind, baselineDigest, currentDigest, candidateDigest = null, baselineRevisionId = null, currentRevisionId = null, candidateRevisionId = null, paths = [], details = {} }) {
    let selected;
    await mutateJson(this.indexPath(projectId), () => emptyIndex(projectId), async (index) => {
      for (const conflictId of index.conflicts) {
        const record = await this.get(projectId, conflictId).catch(() => null);
        if (record?.status === "open" && record.kind === kind && record.baselineDigest === baselineDigest && record.currentDigest === currentDigest && record.candidateDigest === candidateDigest) {
          selected = record;
          return index;
        }
      }
      selected = {
        schemaVersion: 2,
        conflictId: randomUUID(),
        projectId,
        kind,
        status: "open",
        baselineDigest,
        currentDigest,
        candidateDigest,
        baselineRevisionId,
        currentRevisionId,
        candidateRevisionId,
        paths,
        details,
        createdAt: new Date().toISOString(),
        resolvedAt: null,
        resolution: null
      };
      await writeJsonAtomic(this.recordPath(projectId, selected.conflictId), selected);
      index.conflicts.push(selected.conflictId);
      return index;
    });
    return selected;
  }

  async get(projectId, conflictId) {
    return readJson(this.recordPath(projectId, conflictId));
  }

  async list(projectId, { status = null } = {}) {
    const index = await readJson(this.indexPath(projectId), () => emptyIndex(projectId));
    const records = [];
    for (const conflictId of index.conflicts.slice().reverse()) {
      const record = await this.get(projectId, conflictId);
      if (!status || record.status === status) records.push(record);
    }
    return records;
  }

  async resolve(projectId, conflictId, resolution) {
    const target = this.recordPath(projectId, conflictId);
    let resolved;
    await mutateJson(target, undefined, (record) => {
      if (record.projectId !== projectId) throw new Error("Conflict project mismatch.");
      if (record.status !== "open") throw new Error("Conflict is already resolved.");
      resolved = { ...record, status: "resolved", resolution, resolvedAt: new Date().toISOString() };
      return resolved;
    });
    return resolved;
  }

  async reconcile(projectId) {
    validateProjectId(projectId);
    const directory = path.dirname(this.recordPath(projectId, "00000000-0000-0000-0000-000000000000"));
    let names = [];
    try {
      const { readdir } = await import("node:fs/promises");
      names = (await readdir(directory)).filter((name) => /^[a-f0-9-]{36}\.json$/i.test(name) && name !== "index.json");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const records = [];
    for (const name of names) {
      const record = await readJson(path.join(directory, name));
      if (record.projectId === projectId) records.push(record);
    }
    records.sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)));
    const index = emptyIndex(projectId);
    index.conflicts = records.map((record) => record.conflictId);
    await writeJsonAtomic(this.indexPath(projectId), index);
    return index;
  }
}
