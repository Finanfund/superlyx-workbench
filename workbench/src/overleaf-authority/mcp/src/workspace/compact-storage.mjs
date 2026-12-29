import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { ContentStore, objectRootFor, readContentArchive } from "./content-store.mjs";
import { extractZipSafely } from "../bridge/safe-extract.mjs";
import { cacheSize } from "./cache-size.mjs";

// No versions/recovery records are removed. All old paths remain resolvable.
export async function compactSyncStorage(mirrorPath, { dryRun = true, onProgress = null } = {}) {
  const mirror = await realpath(mirrorPath);
  const stateRoot = path.join(mirror, ".overleaf-sync");
  const before = await cacheSize(mirror);
  const contents = new ContentStore(objectRootFor(mirror));
  const result = { dryRun, convertedArchives: 0, linkedFiles: 0, retainedVersions: true, before };
  let visited = 0;
  async function visit(directory, inSnapshotTree = false) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      const relative = path.relative(stateRoot, file);
      if (relative.startsWith("..") || path.isAbsolute(relative) || entry.isSymbolicLink()) throw new Error("Unsafe managed storage path; compaction stopped.");
      if (directory === stateRoot && ["objects", "staging", "migration", "local-promotion-backups"].includes(entry.name)) continue;
      if (entry.name.startsWith(".") || /\.staging$/.test(entry.name)) continue;
      const tree = inSnapshotTree || entry.isDirectory() && ["tree", "project"].includes(entry.name) && /^(?:snapshots|remote-snapshots)[\\/]/.test(relative);
      if (entry.isDirectory()) { await visit(file, tree); continue; }
      if (!entry.isFile()) continue;
      if (++visited % 100 === 0) onProgress?.({ visited, convertedArchives: result.convertedArchives, linkedFiles: result.linkedFiles });
      if (inSnapshotTree) {
        if (dryRun) { result.linkedFiles++; continue; }
        const bytes = await readFile(file);
        const record = await contents.put(bytes);
        const object = contents.objectPath(record.sha256);
        const [a, b] = await Promise.all([lstat(file, { bigint: true }), lstat(object, { bigint: true })]);
        if (a.dev === b.dev && a.ino === b.ino) continue;
        let alreadyShared = false;
        if (a.nlink > 1n) for (let index = 1; ; index++) {
          const replica = await lstat(`${object}.links-${index}`, { bigint: true }).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
          if (!replica) break;
          if (a.dev === replica.dev && a.ino === replica.ino) { alreadyShared = true; break; }
        }
        if (alreadyShared) continue;
        const temporary = `${file}.${randomUUID()}.compact`;
        try {
          await contents.linkImmutable(record, temporary);
          if (createHash("sha256").update(await readFile(file)).digest("hex") !== record.sha256) throw new Error("Snapshot changed during compaction; original preserved.");
          await rename(temporary, file);
          result.linkedFiles++;
        } finally { await rm(temporary, { force: true }); }
      } else if (/\.zip$/i.test(file)) {
        if (await readContentArchive(file)) continue;
        if (dryRun) { result.convertedArchives++; continue; }
        const bytes = await readFile(file);
        if (bytes.length > 512 * 1024 * 1024 || bytes.subarray(0, 2).toString("ascii") !== "PK") throw new Error("Historical archive is invalid or too large; original preserved.");
        const manifest = {};
        await extractZipSafely(bytes, path.join(stateRoot, "migration", randomUUID()), { onFile: async (name, data) => { manifest[name] = await contents.put(data); } });
        for (const item of Object.values(manifest)) await contents.read(item);
        // Atomically replace compressed duplicates only after verifying every
        // recovered file. A crash leaves either the old ZIP or a valid manifest.
        await contents.archive(file, manifest);
        result.convertedArchives++;
      }
    }
  }
  await visit(stateRoot);
  result.after = dryRun ? before : await cacheSize(mirror);
  result.savedBytes = before.totalBytes - result.after.totalBytes;
  return result;
}
