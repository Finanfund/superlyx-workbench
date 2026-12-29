import { readdir, stat } from "node:fs/promises";
import path from "node:path";

async function directoryBytes(root) {
  let bytes = 0;
  try {
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(root, entry.name);
      if (entry.isDirectory()) bytes += await directoryBytes(fullPath);
      else if (entry.isFile()) bytes += (await stat(fullPath)).size;
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return bytes;
}

export async function cacheSize(mirrorPath) {
  const mirror = path.resolve(mirrorPath);
  const seen = new Set();
  const categories = { git: 0, stateAndSnapshots: 0, preview: 0, source: 0 };
  let logicalBytes = 0; let fileCount = 0;
  async function visit(directory, category = null) {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      const bucket = category || ({ ".git": "git", ".overleaf-sync": "stateAndSnapshots", ".overleaf-preview": "preview" }[entry.name] || "source");
      if (entry.isDirectory()) await visit(full, bucket);
      else if (entry.isFile()) {
        const info = await stat(full, { bigint: true });
        const bytes = Number(info.size);
        fileCount++; logicalBytes += bytes;
        const identity = info.ino ? `${info.dev}:${info.ino}` : full;
        if (!seen.has(identity)) { seen.add(identity); categories[bucket] += bytes; }
      }
    }
  }
  await visit(mirror);
  const totalBytes = Object.values(categories).reduce((sum, bytes) => sum + bytes, 0);
  return { mirrorPath: mirror, totalBytes, logicalBytes, sharedBytes: logicalBytes - totalBytes, fileCount, uniqueFiles: seen.size, categories };
}

