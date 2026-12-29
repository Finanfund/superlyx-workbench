import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { mutateJson, readJson, writeJsonAtomic } from "./atomic-json.mjs";
import { validateProjectId } from "./identifiers.mjs";

function emptyIndex(projectId) {
  return { schemaVersion: 1, projectId, candidates: [] };
}

export class ReconciliationCandidateStore {
  constructor({ runtimeRoot }) {
    this.runtimeRoot = path.resolve(runtimeRoot);
  }

  indexPath(projectId) {
    validateProjectId(projectId);
    return path.join(this.runtimeRoot, "projects", projectId, "tex-to-lyx", "index.json");
  }

  recordPath(projectId, candidateId) {
    validateProjectId(projectId);
    if (!/^[a-f0-9-]{36}$/i.test(String(candidateId))) throw new Error("Invalid TeX-to-LyX candidate ID.");
    return path.join(this.runtimeRoot, "projects", projectId, "tex-to-lyx", "records", `${candidateId}.json`);
  }

  async create(projectId, input) {
    const candidateId = randomUUID();
    const now = new Date().toISOString();
    const record = {
      schemaVersion: 2,
      candidateId,
      projectId,
      state: input.state || "review",
      sourcePublishDigest: input.sourcePublishDigest,
      baselineCanonicalDigest: input.baselineCanonicalDigest,
      candidateDigest: input.candidateDigest,
      rootPath: path.resolve(input.rootPath),
      lyxPath: path.resolve(input.lyxPath),
      originalTexPath: input.originalTexPath ? path.resolve(input.originalTexPath) : null,
      roundTripTexPath: path.resolve(input.roundTripTexPath),
      fixedPointLyxPath: input.fixedPointLyxPath ? path.resolve(input.fixedPointLyxPath) : null,
      fixedPointTexPath: input.fixedPointTexPath ? path.resolve(input.fixedPointTexPath) : null,
      originalPdfPath: input.originalPdfPath ? path.resolve(input.originalPdfPath) : null,
      roundTripPdfPath: input.roundTripPdfPath ? path.resolve(input.roundTripPdfPath) : null,
      report: input.report,
      metadata: input.metadata || {},
      createdAt: now,
      updatedAt: now,
      adoptedAt: null
    };
    await writeJsonAtomic(this.recordPath(projectId, candidateId), record);
    await mutateJson(this.indexPath(projectId), () => emptyIndex(projectId), (index) => {
      index.candidates.push(candidateId);
      return index;
    });
    return record;
  }

  async get(projectId, candidateId) {
    let record;
    try {
      record = await readJson(this.recordPath(projectId, candidateId));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      throw Object.assign(new Error("TeX-to-LyX review candidate is no longer available. Generate a fresh candidate and review it again."), {
        code: "CANDIDATE_NOT_FOUND",
        statusCode: 409,
        details: { candidateId }
      });
    }
    if (record.projectId !== projectId) throw new Error("TeX-to-LyX candidate project mismatch.");
    return record;
  }

  async latest(projectId) {
    const index = await readJson(this.indexPath(projectId), () => emptyIndex(projectId));
    for (const candidateId of index.candidates.slice().reverse()) {
      try {
        return await this.get(projectId, candidateId);
      } catch (error) {
        if (error.code !== "CANDIDATE_NOT_FOUND") throw error;
        await this.reconcile(projectId);
        return this.latest(projectId);
      }
    }
    return null;
  }

  async list(projectId, { limit = 20 } = {}) {
    const records = await this.listAll(projectId);
    return records.slice(0, Math.max(1, Math.min(Number(limit) || 20, 100)));
  }

  async listAll(projectId) {
    const index = await readJson(this.indexPath(projectId), () => emptyIndex(projectId));
    const records = [];
    for (const candidateId of index.candidates.slice().reverse()) {
      try {
        records.push(await this.get(projectId, candidateId));
      } catch (error) {
        if (error.code !== "CANDIDATE_NOT_FOUND") throw error;
        await this.reconcile(projectId);
        return this.listAll(projectId);
      }
    }
    return records;
  }

  async reconcile(projectId) {
    validateProjectId(projectId);
    const recordsDirectory = path.dirname(this.recordPath(projectId, "00000000-0000-0000-0000-000000000000"));
    let names = [];
    try {
      names = (await readdir(recordsDirectory)).filter((name) => /^[a-f0-9-]{36}\.json$/i.test(name));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const records = [];
    for (const name of names) {
      const record = await readJson(path.join(recordsDirectory, name));
      if (record.projectId === projectId && record.candidateId === name.slice(0, -5)) records.push(record);
    }
    records.sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)) || left.candidateId.localeCompare(right.candidateId));
    const index = emptyIndex(projectId);
    index.candidates = records.map((record) => record.candidateId);
    await writeJsonAtomic(this.indexPath(projectId), index);
    return index;
  }

  async update(projectId, candidateId, patch) {
    let updated;
    await mutateJson(this.recordPath(projectId, candidateId), undefined, (current) => {
      if (current.projectId !== projectId) throw new Error("TeX-to-LyX candidate project mismatch.");
      updated = { ...current, ...patch, candidateId, projectId, updatedAt: new Date().toISOString() };
      return updated;
    });
    return updated;
  }
}
