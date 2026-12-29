import { randomUUID } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { mutateJson, readJson, withFileGuard, writeJsonAtomic } from "./atomic-json.mjs";
import { validateProjectId } from "./identifiers.mjs";

export const REVISION_LAYERS = new Set(["authoring", "generated", "figure-preview", "publish", "remote"]);

function emptyIndex(projectId) {
  return { schemaVersion: 1, projectId, latest: {}, revisions: [], lookupVersion: 1, entries: {} };
}

function emptySupersessions(projectId) {
  return { schemaVersion: 1, projectId, replacements: {} };
}

function indexEntry(record) {
  return { layer: record.layer, hasPdf: Boolean(record.pdfPath), createdAt: record.createdAt };
}

function assertIndex(index, projectId) {
  if (index.schemaVersion !== 1 || index.projectId !== projectId || !Array.isArray(index.revisions)) {
    throw new Error("Unsupported revision index schema.");
  }
}

function hasLookup(index) {
  return index.lookupVersion === 1 && index.entries && index.revisions.every((id) => (
    index.entries[id]?.unavailable === true || REVISION_LAYERS.has(index.entries[id]?.layer)
  ));
}

function updateHeads(index) {
  index.latest = {};
  for (const id of index.revisions) {
    const entry = index.entries[id];
    if (REVISION_LAYERS.has(entry?.layer)) index.latest[entry.layer] = id;
  }
}

async function mapBounded(values, callback) {
  const results = [];
  for (let start = 0; start < values.length; start += 16) {
    results.push(...await Promise.all(values.slice(start, start + 16).map(callback)));
  }
  return results;
}

export class RevisionStore {
  constructor({ runtimeRoot }) {
    this.runtimeRoot = path.resolve(runtimeRoot);
  }

  indexPath(projectId) {
    validateProjectId(projectId);
    return path.join(this.runtimeRoot, "projects", projectId, "revisions", "index.json");
  }

  recordPath(projectId, revisionId) {
    validateProjectId(projectId);
    if (!/^[a-f0-9-]{36}$/i.test(String(revisionId))) throw new Error("Invalid revision ID.");
    return path.join(this.runtimeRoot, "projects", projectId, "revisions", "records", `${revisionId}.json`);
  }

  supersessionPath(projectId) {
    validateProjectId(projectId);
    return path.join(this.runtimeRoot, "projects", projectId, "revisions", "supersessions.json");
  }

  async availableRecord(projectId, revisionId) {
    try {
      return await this.get(projectId, revisionId);
    } catch (error) {
      // A missing or damaged history record must not hide the previous valid
      // preview. Permission and I/O errors still need to be reported.
      if (error.code === "ENOENT" || error.code === "INVALID_REVISION_RECORD" || error instanceof SyntaxError) return null;
      throw error;
    }
  }

  async populateLookup(projectId, index) {
    assertIndex(index, projectId);
    if (hasLookup(index)) return index;
    // One-time upgrade for old indexes, which stored only IDs. Thereafter even
    // a restarted process can find the current versions without opening old
    // record files. The immutable records and their full history are retained.
    const records = await mapBounded(index.revisions, (id) => this.availableRecord(projectId, id));
    index.entries = Object.fromEntries(index.revisions.map((id, offset) => [
      id, records[offset] ? indexEntry(records[offset]) : { unavailable: true }
    ]));
    index.lookupVersion = 1;
    updateHeads(index);
    return index;
  }

  async readIndex(projectId) {
    let index;
    try {
      index = await readJson(this.indexPath(projectId), () => emptyIndex(projectId));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return this.reconcile(projectId);
    }
    assertIndex(index, projectId);
    if (hasLookup(index)) return index;
    return mutateJson(this.indexPath(projectId), () => emptyIndex(projectId), (current) => this.populateLookup(projectId, current));
  }

  async record({ projectId, layer, digest, sourceRevisionId = null, parentRevisionId = null, pdfPath = null, synctexPath = null, rootPath = null, metadata = {} }) {
    if (!REVISION_LAYERS.has(layer)) throw new Error("Invalid revision layer.");
    if (!/^[a-f0-9]{64}$/i.test(String(digest))) throw new Error("Revision digest must be SHA-256.");
    const revision = {
      schemaVersion: 2,
      revisionId: randomUUID(),
      projectId,
      layer,
      digest: String(digest).toLowerCase(),
      sourceRevisionId,
      parentRevisionId,
      rootPath: rootPath ? path.resolve(rootPath) : null,
      pdfPath: pdfPath ? path.resolve(pdfPath) : null,
      synctexPath: synctexPath ? path.resolve(synctexPath) : null,
      metadata,
      createdAt: new Date().toISOString()
    };
    await mkdir(path.dirname(this.recordPath(projectId, revision.revisionId)), { recursive: true });
    await writeJsonAtomic(this.recordPath(projectId, revision.revisionId), revision);
    await mutateJson(this.indexPath(projectId), () => emptyIndex(projectId), async (index) => {
      await this.populateLookup(projectId, index);
      if (!index.revisions.includes(revision.revisionId)) index.revisions.push(revision.revisionId);
      index.entries[revision.revisionId] = indexEntry(revision);
      index.latest[layer] = revision.revisionId;
      return index;
    });
    return revision;
  }

  async get(projectId, revisionId) {
    const record = await readJson(this.recordPath(projectId, revisionId));
    if (!record || record.projectId !== projectId || record.revisionId !== revisionId || !REVISION_LAYERS.has(record.layer)) {
      throw Object.assign(new Error("Revision identity or layer mismatch."), { code: "INVALID_REVISION_RECORD" });
    }
    return record;
  }

  async replacementFor(projectId, revisionId) {
    this.recordPath(projectId, revisionId);
    const supersessions = await readJson(this.supersessionPath(projectId), () => emptySupersessions(projectId));
    if (supersessions.schemaVersion !== 1 || supersessions.projectId !== projectId) throw new Error("Unsupported revision supersession schema.");
    return supersessions.replacements[revisionId] || null;
  }

  async supersede(projectId, revisionId, replacementRevisionId) {
    const [current, replacement] = await Promise.all([
      this.get(projectId, revisionId),
      this.get(projectId, replacementRevisionId)
    ]);
    if (current.layer !== replacement.layer) throw new Error("Revision replacement must use the same layer.");
    await mutateJson(this.supersessionPath(projectId), () => emptySupersessions(projectId), (supersessions) => {
      if (supersessions.schemaVersion !== 1 || supersessions.projectId !== projectId) throw new Error("Unsupported revision supersession schema.");
      supersessions.replacements[revisionId] = replacementRevisionId;
      return supersessions;
    });
    await mutateJson(this.indexPath(projectId), () => emptyIndex(projectId), async (index) => {
      await this.populateLookup(projectId, index);
      index.revisions = index.revisions.filter((selected) => selected !== revisionId);
      delete index.entries[revisionId];
      if (!index.revisions.includes(replacementRevisionId)) index.revisions.push(replacementRevisionId);
      index.entries[replacementRevisionId] = indexEntry(replacement);
      updateHeads(index);
      return index;
    });
    return { revisionId, replacementRevisionId };
  }

  async latest(projectId, layer) {
    if (!REVISION_LAYERS.has(layer)) throw new Error("Invalid revision layer.");
    const index = await this.readIndex(projectId);
    const head = index.latest?.[layer] ? await this.availableRecord(projectId, index.latest[layer]) : null;
    if (head?.layer === layer) return head;
    return (await this.list(projectId, { layer, limit: 1 }))[0] || null;
  }

  async summary(projectId) {
    const index = await this.readIndex(projectId);
    const newestFirst = index.revisions.slice().reverse();
    const reads = new Map();
    const select = async (layer, requirePdf = false) => {
      const head = !requirePdf ? index.latest?.[layer] : null;
      for (const id of head ? [head, ...newestFirst.filter((id) => id !== head)] : newestFirst) {
        const entry = index.entries[id];
        if (entry?.layer !== layer || (requirePdf && !entry.hasPdf)) continue;
        if (!reads.has(id)) reads.set(id, this.availableRecord(projectId, id));
        const record = await reads.get(id);
        if (record?.layer === layer && (!requirePdf || record.pdfPath)) return record;
      }
      return null;
    };
    const fields = [["authoring", "authoring"], ["generated", "generated"], ["publish", "publish"], ["remote", "remote"],
      ["authoringPdf", "generated", true], ["publishPdf", "publish", true], ["remotePdf", "remote", true]];
    return Object.fromEntries(await Promise.all(fields.map(async ([key, layer, requirePdf]) => [key, await select(layer, requirePdf)])));
  }

  async list(projectId, { layer = null, limit = 100 } = {}) {
    if (layer && !REVISION_LAYERS.has(layer)) throw new Error("Invalid revision layer.");
    const index = await this.readIndex(projectId);
    const maximum = Math.max(1, Math.min(Number(limit) || 100, 1000));
    const records = [];
    for (const id of index.revisions.slice().reverse()) {
      if (index.entries[id]?.unavailable || (layer && index.entries[id]?.layer !== layer)) continue;
      const record = await this.availableRecord(projectId, id);
      if (record && (!layer || record.layer === layer)) records.push(record);
      if (records.length >= maximum) break;
    }
    return records;
  }

  async listAll(projectId, { layer = null } = {}) {
    if (layer && !REVISION_LAYERS.has(layer)) throw new Error("Invalid revision layer.");
    const index = await this.readIndex(projectId);
    const selected = index.revisions.slice().reverse().filter((id) => (
      !index.entries[id]?.unavailable && (!layer || index.entries[id]?.layer === layer)
    ));
    return (await mapBounded(selected, (id) => this.availableRecord(projectId, id))).filter((record) => record && (!layer || record.layer === layer));
  }

  async reconcile(projectId) {
    validateProjectId(projectId);
    const recordsDirectory = path.dirname(this.recordPath(projectId, "00000000-0000-0000-0000-000000000000"));
    return withFileGuard(this.indexPath(projectId), async () => {
      const supersessions = await readJson(this.supersessionPath(projectId), () => emptySupersessions(projectId));
      const superseded = new Set(Object.keys(supersessions.replacements || {}));
      let index;
      try {
        index = await readJson(this.indexPath(projectId), () => emptyIndex(projectId));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        index = emptyIndex(projectId);
      }
      let names = [];
      try {
        names = (await readdir(recordsDirectory)).filter((name) => /^[a-f0-9-]{36}\.json$/i.test(name));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const existingIds = new Set(names.map((name) => name.slice(0, -5)).filter((id) => !superseded.has(id)));
      await this.populateLookup(projectId, index);
      index.revisions = index.revisions.filter((id) => existingIds.has(id));
      const known = new Set(index.revisions);
      const unknownIds = [...existingIds].filter((id) => !known.has(id) || index.entries[id]?.unavailable);
      const recovered = await mapBounded(unknownIds, (id) => this.availableRecord(projectId, id));
      for (const record of recovered.filter(Boolean)) {
        if (!known.has(record.revisionId)) index.revisions.push(record.revisionId);
        index.entries[record.revisionId] = indexEntry(record);
      }
      index.entries = Object.fromEntries(index.revisions.map((id) => [id, index.entries[id]]));
      index.revisions.sort((left, right) => String(index.entries[left]?.createdAt || "").localeCompare(String(index.entries[right]?.createdAt || "")));
      updateHeads(index);
      await writeJsonAtomic(this.indexPath(projectId), index);
      return index;
    });
  }
}
