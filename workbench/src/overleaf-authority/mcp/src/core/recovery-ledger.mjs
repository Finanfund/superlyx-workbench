import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { manifestDigest, statePaths } from "./tree-state.mjs";

function inverseOperation(operation) {
  if (operation.before == null) {
    return {
      path: operation.path,
      type: "delete",
      before: operation.after,
      after: null
    };
  }
  return {
    path: operation.path,
    type: "write",
    before: operation.after,
    after: operation.before
  };
}

export function createWritebackRecord({
  kind = "writeback",
  projectId,
  beforeRemote,
  afterRemote,
  operations,
  preWriteZipPath,
  postWriteZipPath
}) {
  return {
    id: randomUUID(),
    kind,
    projectId,
    createdAt: new Date().toISOString(),
    beforeRemoteDigest: manifestDigest(beforeRemote),
    afterRemoteDigest: manifestDigest(afterRemote),
    beforeRemoteManifest: beforeRemote,
    afterRemoteManifest: afterRemote,
    operations,
    inverseOperations: [...operations].reverse().map(inverseOperation),
    preWriteZipPath,
    postWriteZipPath
  };
}

export async function appendLedgerRecord(mirrorPath, record) {
  const paths = statePaths(mirrorPath);
  await mkdir(paths.stateDirectory, { recursive: true });
  await appendFile(paths.ledgerFile, JSON.stringify(record) + "\n", "utf8");
}

export async function readLedger(mirrorPath) {
  const paths = statePaths(mirrorPath);
  try {
    const content = await readFile(paths.ledgerFile, "utf8");
    return content
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

export function assertRollbackSafe(record, currentRemoteManifest) {
  const currentDigest = manifestDigest(currentRemoteManifest);
  if (currentDigest !== record.afterRemoteDigest) {
    const error = new Error("Remote project changed after the recorded write-back; automatic rollback is unsafe.");
    error.code = "REMOTE_CHANGED_AFTER_WRITEBACK";
    error.expectedDigest = record.afterRemoteDigest;
    error.actualDigest = currentDigest;
    throw error;
  }
  return true;
}
