import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { extractZipSafely } from "./safe-extract.mjs";
import { ContentStore, objectRootFor } from "../workspace/content-store.mjs";
import {
  buildManifest,
  manifestDigest,
  statePaths,
  writeState
} from "../core/tree-state.mjs";

function defaultMirrorPath(projectId) {
  return path.join(
    homedir(),
    "Documents",
    "LatexMultimodeWorkbenchData",
    "overleaf-projects",
    projectId
  );
}

async function assertTargetAbsent(target) {
  try {
    await stat(target);
    const error = new Error("Mirror path already exists; read-only P1 will not overwrite it.");
    error.code = "MIRROR_ALREADY_EXISTS";
    throw error;
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

export async function initializeFromCapture({
  session,
  mirrorPath = null
}) {
  if (!session.zipCaptured || !session.historyCaptured) {
    throw new Error("Capture is incomplete; project ZIP and history are both required.");
  }

  const target = path.resolve(mirrorPath || defaultMirrorPath(session.projectId));
  await assertTargetAbsent(target);
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true });

  const staging = path.join(
    parent,
    "." + path.basename(target) + ".initializing-" + randomUUID()
  );
  if (!staging.startsWith(parent + path.sep)) {
    throw new Error("Invalid staging path.");
  }

  try {
    const extraction = await extractZipSafely(session.zipBytes || session.zipPath, staging);
    const manifest = await buildManifest(staging);
    const digest = manifestDigest(manifest);
    const history = session.history || JSON.parse(await readFile(session.historyPath, "utf8"));
    const stagingPaths = statePaths(staging);
    const finalPaths = statePaths(target);
    await mkdir(stagingPaths.snapshotsDirectory, { recursive: true });
    const stagingBaselineZip = path.join(stagingPaths.snapshotsDirectory, "baseline.zip");
    const contents = new ContentStore(objectRootFor(staging));
    await contents.ingestTree(staging);
    await contents.archive(stagingBaselineZip, manifest);
    const historyDirectory = path.join(stagingPaths.stateDirectory, "history");
    await mkdir(historyDirectory, { recursive: true });
    await writeFile(path.join(historyDirectory, "index.json"), `${JSON.stringify(history, null, 2)}\n`);

    const state = {
      formatVersion: 2,
      mode: "managed-workspace",
      projectId: session.projectId,
      origin: session.origin || "https://cn.overleaf.com",
      mirrorPath: target,
      initializedAt: new Date().toISOString(),
      baseline: {
        manifest,
        digest,
        zipPath: path.join(finalPaths.snapshotsDirectory, "baseline.zip")
      },
      history: {
        indexPath: path.join(finalPaths.stateDirectory, "history", "index.json"),
        capturedAt: history.capturedAt || new Date().toISOString()
      },
      preview: null,
      lastVerifiedWriteback: null
    };
    await writeState(staging, state);
    await rename(staging, target);

    return {
      projectId: session.projectId,
      mirrorPath: target,
      fileCount: Object.keys(manifest).length,
      totalUncompressedBytes: extraction.totalBytes,
      baselineDigest: digest,
      baselineZipPath: state.baseline.zipPath,
      historyIndexPath: state.history.indexPath,
      readOnly: false
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}
