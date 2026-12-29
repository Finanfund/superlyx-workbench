import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { ContentStore, objectRootFor } from "../workspace/content-store.mjs";

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function assertWithin(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Capture materialization escaped its workspace: ${child}`);
  }
}

/**
 * Converts a completed capture into an immutable, transaction-scoped snapshot.
 * extractSafely is the existing bounded ZIP extractor and is injected by the
 * MCP server so this module does not duplicate archive policy.
 */
export async function materializeCapture({
  projectId,
  captureZipPath,
  captureZipBytes = null,
  captureHistoryPath = null,
  workspaceRoot,
  extractSafely,
}) {
  if (!projectId || (!captureZipPath && !captureZipBytes) || !workspaceRoot || typeof extractSafely !== "function") {
    throw new Error("projectId, captureZipPath, workspaceRoot and extractSafely are required");
  }
  const zipBytes = captureZipBytes || await readFile(captureZipPath);
  if (zipBytes.length < 4 || zipBytes.subarray(0, 2).toString("ascii") !== "PK") {
    throw new Error("Captured project is not a ZIP archive");
  }

  const id = `${Date.now()}-${randomUUID()}`;
  const snapshotsRoot = path.join(workspaceRoot, ".overleaf-sync", "remote-snapshots");
  const finalRoot = path.join(snapshotsRoot, id);
  const stagingRoot = `${finalRoot}.staging`;
  assertWithin(workspaceRoot, finalRoot);
  await mkdir(stagingRoot, { recursive: true });

  try {
    const retainedZip = path.join(stagingRoot, "project.archive.json");
    const extractedRoot = path.join(stagingRoot, "project");
    const contents = new ContentStore(objectRootFor(workspaceRoot));
    const manifest = {};
    await extractSafely(zipBytes, extractedRoot, { onFile: async (relative, bytes) => {
      manifest[relative] = await contents.put(bytes);
    } });
    await contents.materialize(manifest, extractedRoot, { immutable: true });
    await contents.archive(retainedZip, manifest);

    let historyPath = null;
    if (captureHistoryPath) {
      const historyBytes = await readFile(captureHistoryPath);
      JSON.parse(historyBytes.toString("utf8"));
      historyPath = path.join(stagingRoot, "history.json");
      await writeFile(historyPath, historyBytes);
    }

    const metadata = {
      schemaVersion: 2,
      storage: "content-addressed",
      id,
      projectId,
      createdAt: new Date().toISOString(),
      zipSha256: sha256(zipBytes),
      zipBytes: zipBytes.length,
      extractedDirectory: "project",
      manifest,
      historyFile: historyPath ? "history.json" : null,
    };
    await writeFile(path.join(stagingRoot, "snapshot.json"), `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
    await rename(stagingRoot, finalRoot);
    return {
      ...metadata,
      snapshotRoot: finalRoot,
      zipPath: path.join(finalRoot, "project.archive.json"),
      extractedRoot: path.join(finalRoot, "project"),
      historyPath: historyPath ? path.join(finalRoot, "history.json") : null,
    };
  } catch (error) {
    await rm(stagingRoot, { recursive: true, force: true });
    throw error;
  }
}

export async function releaseMaterializedCapture({ workspaceRoot, snapshotRoot }) {
  assertWithin(path.join(workspaceRoot, ".overleaf-sync", "remote-snapshots"), snapshotRoot);
  const metadataPath = path.join(snapshotRoot, "snapshot.json");
  const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
  const snapshotStat = await stat(snapshotRoot);
  if (!snapshotStat.isDirectory() || ![1, 2].includes(metadata.schemaVersion)) {
    throw new Error("Refusing to release an invalid materialized capture");
  }
  await rm(snapshotRoot, { recursive: true, force: false });
  return { released: true, id: metadata.id, projectId: metadata.projectId };
}
