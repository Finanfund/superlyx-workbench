import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { buildManifest, manifestDigest } from "../core/tree-state.mjs";
import { ContentStore, objectRootFor } from "./content-store.mjs";

function snapshotId(kind) {
  return `${new Date().toISOString().replace(/[-:.TZ]/g, "")}-${kind}-${crypto.randomBytes(5).toString("hex")}`;
}

export class SnapshotStore {
  constructor(mirrorRoot) {
    this.root = path.join(path.resolve(mirrorRoot), ".overleaf-sync", "snapshots");
    this.contents = new ContentStore(objectRootFor(mirrorRoot));
  }

  async create(kind, sourceRoot, metadata = {}) {
    const id = snapshotId(kind);
    const snapshotRoot = path.join(this.root, id);
    const stagingRoot = path.join(this.root, `.${id}.${crypto.randomUUID()}.tmp`);
    const stagingTree = path.join(stagingRoot, "tree");
    await fs.mkdir(this.root, { recursive: true });
    try {
      const manifest = await this.contents.ingestTree(path.resolve(sourceRoot));
      await this.contents.materialize(manifest, stagingTree, { immutable: true });
      const digest = manifestDigest(manifest);
      const record = {
        schemaVersion: 2,
        storage: "content-addressed",
        id,
        kind,
        createdAt: new Date().toISOString(),
        treeRoot: path.join(snapshotRoot, "tree"),
        manifest,
        digest,
        metadata
      };
      await fs.writeFile(path.join(stagingRoot, "snapshot.json"), JSON.stringify(record, null, 2), "utf8");
      await fs.rename(stagingRoot, snapshotRoot);
      return record;
    } catch (error) {
      await fs.rm(stagingRoot, { recursive: true, force: true });
      throw error;
    }
  }

  async get(id) {
    if (!/^[a-zA-Z0-9-]+$/.test(String(id))) throw new Error("Invalid snapshot id");
    const record = JSON.parse(await fs.readFile(path.join(this.root, id, "snapshot.json"), "utf8"));
    const expected = path.resolve(this.root, id, "tree");
    if (path.resolve(record.treeRoot) !== expected) throw new Error("Snapshot tree path is invalid");
    const manifest = await buildManifest(expected);
    const digest = manifestDigest(manifest);
    if (digest !== record.digest || JSON.stringify(manifest) !== JSON.stringify(record.manifest)) {
      const error = new Error("Snapshot content failed immutable manifest verification.");
      error.code = "SNAPSHOT_INTEGRITY_FAILED";
      throw error;
    }
    return record;
  }
}
