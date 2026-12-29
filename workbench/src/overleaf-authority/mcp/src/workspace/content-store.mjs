import { createHash, randomUUID } from "node:crypto";
import { copyFile, link, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildManifest, manifestDigest } from "../core/tree-state.mjs";

export const ARCHIVE_FORMAT = "overleaf-content-manifest-v1";
const HASH = /^[a-f0-9]{64}$/;
const RESERVED = new Set([".git", ".overleaf-sync", ".overleaf-preview", "node_modules"]);

export function contentPath(root, relative) {
  const parts = String(relative).split("/");
  if (!relative || parts.some((part) => !part || part === "." || part === ".." || part.includes("\\") || /[:\0]/.test(part)) || parts.some((part) => RESERVED.has(part))) {
    throw new Error("Invalid content manifest path.");
  }
  const target = path.resolve(root, ...parts);
  if (!target.startsWith(path.resolve(root) + path.sep)) throw new Error("Content path escaped its root.");
  return target;
}

export function objectRootFor(mirrorRoot) {
  return path.join(path.resolve(mirrorRoot), ".overleaf-sync", "objects", "sha256");
}

export class ContentStore {
  constructor(objectRoot) { this.root = path.resolve(objectRoot); }

  objectPath(hash) {
    if (!HASH.test(String(hash))) throw new Error("Invalid object digest.");
    return path.join(this.root, hash.slice(0, 2), hash.slice(2));
  }

  async read(entry) {
    if (!Number.isSafeInteger(entry?.bytes) || entry.bytes < 0) throw new Error("Invalid object size.");
    const file = this.objectPath(entry.sha256);
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Invalid content object.");
    const data = await readFile(file);
    if (data.length !== entry.bytes || createHash("sha256").update(data).digest("hex") !== entry.sha256) {
      throw Object.assign(new Error("Content object failed SHA-256 verification."), { code: "SNAPSHOT_INTEGRITY_FAILED" });
    }
    return data;
  }

  async put(data) {
    const bytes = Buffer.from(data);
    const entry = { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    const target = this.objectPath(entry.sha256);
    try {
      await this.read(entry);
      return entry;
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    await mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, bytes, { flag: "wx" });
      try { await link(temporary, target); }
      catch (error) {
        if (["ENOTSUP", "EOPNOTSUPP", "EPERM"].includes(error.code)) await rename(temporary, target);
        else if (error.code !== "EEXIST") throw error;
      }
      await this.read(entry);
    } finally { await rm(temporary, { force: true }); }
    return entry;
  }

  async ingestTree(sourceRoot) {
    const manifest = await buildManifest(sourceRoot);
    for (const [relative, expected] of Object.entries(manifest)) {
      const actual = await this.put(await readFile(contentPath(sourceRoot, relative)));
      if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) throw new Error("Source changed during snapshot capture.");
    }
    return manifest;
  }

  async materialize(manifest, destination, { immutable = false } = {}) {
    await mkdir(destination, { recursive: true });
    for (const [relative, entry] of Object.entries(manifest)) {
      const target = contentPath(destination, relative);
      await this.read(entry);
      await mkdir(path.dirname(target), { recursive: true });
      // Only immutable historical views share inodes. Mutable project/staging
      // trees always receive separate files and can never alter stored history.
      if (immutable) await this.linkImmutable(entry, target);
      else await copyFile(this.objectPath(entry.sha256), target, 1);
    }
  }

  async linkImmutable(entry, target) {
    const original = this.objectPath(entry.sha256);
    for (let replica = 0; ; replica++) {
      const source = replica ? `${original}.links-${replica}` : original;
      if (replica) {
        try { await copyFile(original, source, 1); }
        catch (error) { if (error.code !== "EEXIST") throw error; }
        const bytes = await readFile(source);
        if (bytes.length !== entry.bytes || createHash("sha256").update(bytes).digest("hex") !== entry.sha256) throw new Error("Immutable link replica failed verification.");
      }
      if (process.platform === "win32" && (await lstat(source)).nlink >= 1024) continue;
      try { await link(source, target); return; }
      catch (error) {
        // NTFS caps hard links per inode. A verified replica serves the next
        // group; storage remains roughly one copy per thousand history views.
        if (error.code === "EMLINK") continue;
        if (["EXDEV", "ENOTSUP", "EOPNOTSUPP", "EPERM"].includes(error.code)) { await copyFile(source, target, 1); return; }
        throw error;
      }
    }
  }

  async archive(file, manifest) {
    for (const relative of Object.keys(manifest)) contentPath(path.dirname(file), relative);
    const record = { format: ARCHIVE_FORMAT, objectRoot: path.relative(path.dirname(file), this.root).split(path.sep).join("/"), manifest, digest: manifestDigest(manifest) };
    await mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(record)}\n`, { flag: "wx" });
      await rename(temporary, file);
    } finally { await rm(temporary, { force: true }); }
    return record;
  }
}

export async function readContentArchive(file) {
  const bytes = await readFile(file);
  if (bytes[0] !== 123) return null;
  const record = JSON.parse(bytes.toString("utf8"));
  if (record.format !== ARCHIVE_FORMAT) throw new Error("Unknown project archive format.");
  if (!record.manifest || manifestDigest(record.manifest) !== record.digest) throw new Error("Archive manifest digest mismatch.");
  // References stay in the same project's internal store, even after copying
  // the small archive descriptor for a transaction or recovery ledger.
  const directory = path.dirname(path.resolve(file));
  const marker = `${path.sep}.overleaf-sync${path.sep}`;
  const position = directory.lastIndexOf(marker);
  const stateRoot = position >= 0 ? directory.slice(0, position + marker.length - 1) : null;
  const objectRoot = path.resolve(directory, record.objectRoot);
  if (!stateRoot || objectRoot !== path.join(stateRoot, "objects", "sha256")) throw new Error("Archive object store escaped its project.");
  for (const relative of Object.keys(record.manifest)) contentPath(directory, relative);
  return { ...record, store: new ContentStore(objectRoot) };
}

export async function retainProjectArchive(source, destination) {
  const archive = await readContentArchive(source);
  if (archive) await archive.store.archive(destination, archive.manifest);
  else await copyFile(source, destination);
}
