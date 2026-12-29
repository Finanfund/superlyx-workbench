import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  buildManifest,
  manifestDigest,
  planThreeWayMerge,
  readState,
  statePaths
} from "../core/tree-state.mjs";
import { createTransaction, readTransaction, transactionPaths } from "./transaction-store.mjs";
import { automaticallyMergeTextConflicts } from "../workspace/automatic-text-merge.mjs";
import { filterSynchronizedManifest } from "../core/sync-path-policy.mjs";
import { retainProjectArchive } from "../workspace/content-store.mjs";

const TEXT_EXTENSIONS = new Set([
  ".bbl",
  ".bib",
  ".bst",
  ".cfg",
  ".clo",
  ".cls",
  ".csv",
  ".def",
  ".json",
  ".ltx",
  ".md",
  ".sty",
  ".tex",
  ".txt",
  ".yaml",
  ".yml"
]);

function normalizedPath(value) {
  return value.split(path.sep).join("/");
}

function assertInside(rootPath, candidatePath) {
  const root = path.resolve(rootPath);
  const candidate = path.resolve(candidatePath);
  if (candidate !== root && !candidate.startsWith(root + path.sep)) {
    throw new Error("Operation path escaped its project root.");
  }
  return candidate;
}

export function normalizeEntityMap(entityMap) {
  const values = Array.isArray(entityMap)
    ? entityMap
    : Object.entries(entityMap || {}).map(([entityPath, value]) => ({ path: entityPath, ...value }));
  const map = new Map();
  for (const entity of values) {
    if (!entity || typeof entity.path !== "string") {
      throw new Error("Entity map contains an invalid entry.");
    }
    const entityPath = entity.path.replace(/\\/g, "/").replace(/^\.\//, "");
    if (map.has(entityPath)) {
      throw new Error("Entity map contains a duplicate path: " + entityPath);
    }
    map.set(entityPath, {
      path: entityPath,
      id: entity.id || null,
      kind: entity.kind || null,
      parentId: entity.parentId || null
    });
  }
  return map;
}

function operationMode(filePath) {
  return TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase()) ? "text" : "binary";
}

export function normalizeOverleafText(value) {
  return String(value).replace(/\r\n?/g, "\n");
}

async function stageCanonicalTextOperations({
  mirrorPath,
  transactionId,
  operations,
  desiredManifest
}) {
  const stagingRoot = path.join(
    statePaths(mirrorPath).stateDirectory,
    "transactions",
    `${transactionId}.staged-text`
  );
  const canonicalizedTextPaths = [];

  for (const operation of operations) {
    if (operation.mode !== "text" || operation.after == null) continue;
    const sourceBytes = await readFile(operation.localFilePath);
    if (sha256(sourceBytes) !== operation.after.sha256) {
      throw new Error(`Local text changed while preparing ${operation.path}.`);
    }
    const canonicalBytes = Buffer.from(normalizeOverleafText(sourceBytes.toString("utf8")), "utf8");
    const canonicalEntry = {
      bytes: canonicalBytes.length,
      sha256: sha256(canonicalBytes)
    };
    const stagedPath = assertInside(
      stagingRoot,
      path.join(stagingRoot, ...operation.path.split("/"))
    );
    await mkdir(path.dirname(stagedPath), { recursive: true });
    await writeFile(stagedPath, canonicalBytes);

    operation.sourceAfter = operation.after;
    operation.after = canonicalEntry;
    operation.localFilePath = stagedPath;
    desiredManifest[operation.path] = canonicalEntry;
    if (operation.sourceAfter.sha256 !== canonicalEntry.sha256) {
      canonicalizedTextPaths.push(operation.path);
    }
  }
  return canonicalizedTextPaths;
}

function operationEntity(change, mode, entityMap) {
  const existing = entityMap.get(change.path) || null;
  if (change.before != null) {
    const acceptedKinds = mode === "text" ? new Set(["doc", "file"]) : new Set(["file"]);
    if (!existing || !existing.id || !acceptedKinds.has(existing.kind)) {
      const error = new Error("Exact Overleaf file identity is missing for " + change.path + ".");
      error.code = "ENTITY_IDENTITY_REQUIRED";
      throw error;
    }
    return existing;
  }

  const parentPath = normalizedPath(path.posix.dirname(change.path));
  const normalizedParent = parentPath === "." ? "" : parentPath;
  return entityMap.get(normalizedParent) || {
    path: normalizedParent,
    id: null,
    kind: normalizedParent ? "folder" : "root",
    parentId: null
  };
}

export function transactionIntentDigest(transaction) {
  const hashInput = {
    projectId: transaction.projectId,
    baselineDigest: transaction.baselineDigest,
    localDigest: transaction.localDigest,
    remoteDigest: transaction.remoteDigest,
    desiredDigest: transaction.desiredDigest,
    remoteProof: transaction.remoteProof,
    remoteEntities: transaction.remoteProof ? transaction.remoteEntities : undefined,
    operations: transaction.operations
  };
  return createHash("sha256").update(JSON.stringify(hashInput)).digest("hex");
}

export function buildBrowserOperations({
  changes,
  entityMap,
  sourceRoot,
  remoteRoot
}) {
  const entities = normalizeEntityMap(entityMap);
  const requiredFolders = new Set();
  for (const change of changes) {
    if (change.after == null) continue;
    let parent = normalizedPath(path.posix.dirname(change.path));
    if (parent === ".") parent = "";
    while (parent) {
      if (!entities.has(parent)) requiredFolders.add(parent);
      const next = normalizedPath(path.posix.dirname(parent));
      parent = next === "." || next === parent ? "" : next;
    }
  }
  const virtualEntities = new Map(entities);
  const folderOperations = [...requiredFolders]
    .sort((left, right) => left.split("/").length - right.split("/").length || left.localeCompare(right))
    .map((folderPath) => {
      const parentPath = normalizedPath(path.posix.dirname(folderPath));
      const normalizedParent = parentPath === "." ? "" : parentPath;
      const parent = virtualEntities.get(normalizedParent) || {
        path: normalizedParent,
        id: null,
        kind: normalizedParent ? "folder" : "root",
        parentId: null
      };
      virtualEntities.set(folderPath, { path: folderPath, id: null, kind: "folder", parentId: parent.id || null });
      return {
        id: randomUUID(),
        path: folderPath,
        action: "create-folder",
        mode: "folder",
        before: null,
        after: { kind: "folder" },
        entity: parent,
        localFilePath: null,
        remoteFilePath: null
      };
    });
  const fileOperations = changes.map((change) => {
    const mode = operationMode(change.path);
    const entity = operationEntity(change, mode, virtualEntities);
    const localFilePath = change.after == null
      ? null
      : change.localFilePath
        ? assertInside(sourceRoot, change.localFilePath)
        : assertInside(sourceRoot, path.join(sourceRoot, ...change.path.split("/")));
    const remoteFilePath = change.before == null
      ? null
      : assertInside(remoteRoot, path.join(remoteRoot, ...change.path.split("/")));
    return {
      id: randomUUID(),
      path: change.path,
      action: change.after == null
        ? "delete"
        : change.before == null
          ? "create"
          : mode === "binary"
            ? "replace-binary"
            : "replace-text",
      mode,
      before: change.before,
      after: change.after,
      entity,
      localFilePath,
      remoteFilePath
    };
  });
  const rootUploadBlockers = new Set(fileOperations
    .filter((operation) => operation.mode === "binary" && operation.after != null && operation.path.includes("/"))
    .map((operation) => path.posix.basename(operation.path)));
  return [...folderOperations, ...fileOperations]
    .map((operation, originalIndex) => ({ operation, originalIndex }))
    .sort((left, right) => {
      const priority = (entry) => entry.operation.action === "create-folder"
        ? 0
        : entry.operation.action === "delete" && rootUploadBlockers.has(entry.operation.path)
          ? 1
          : 2;
      return priority(left) - priority(right) || left.originalIndex - right.originalIndex;
    })
    .map(({ operation }, index) => ({ ...operation, index }));
}

export function identifyRecoverableMisplacedUploads({ transactions, localManifest: _localManifest, remoteManifest }) {
  const recoveries = [];
  const claimedRootPaths = new Set();
  const ordered = [...(transactions || [])].sort((left, right) => String(right.updatedAt || "").localeCompare(String(left.updatedAt || "")));
  for (const transaction of ordered) {
    if (transaction?.status !== "interrupted-partial" || transaction?.lastExecutionFailure?.remoteMutationAttempted !== true) continue;
    const failed = transaction.operations?.find((operation) => operation.id === transaction.lastExecutionFailure?.failedOperation?.id);
    if (!failed || failed.action !== "create" || failed.mode !== "binary" || !failed.path.includes("/") || !failed.after?.sha256) continue;
    const rootPath = path.posix.basename(failed.path);
    if (claimedRootPaths.has(rootPath) || transaction.desiredManifest?.[rootPath]) continue;
    const current = remoteManifest[rootPath];
    const before = transaction.remoteManifest?.[rootPath];
    const preserved = transaction.reconciliation?.preservedRemoteOnly || [];
    if (before || !preserved.includes(rootPath) || current?.sha256 !== failed.after.sha256 || current?.bytes !== failed.after.bytes) continue;
    recoveries.push({ transactionId: transaction.id, rootPath, intendedPath: failed.path, entry: current });
    claimedRootPaths.add(rootPath);
  }
  return recoveries;
}

async function readRecentTransactions(mirrorPath) {
  const directory = transactionPaths(mirrorPath).directory;
  let entries = [];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const records = await Promise.all(entries
    .filter((entry) => entry.isFile() && /^[0-9a-f-]{36}\.json$/i.test(entry.name))
    .map(async (entry) => {
      try {
        return JSON.parse(await readFile(path.join(directory, entry.name), "utf8"));
      } catch {
        return null;
      }
    }));
  return records.filter(Boolean).sort((left, right) => String(right.updatedAt || "").localeCompare(String(left.updatedAt || ""))).slice(0, 50);
}

export async function prepareWritebackTransaction({
  mirrorPath,
  freshRemoteRoot,
  freshRemoteZipPath,
  entityMap,
  remoteProof = undefined,
  userConfirmedSync
}) {
  if (userConfirmedSync !== true) {
    const error = new Error("An explicit user sync confirmation is required.");
    error.code = "SYNC_CONFIRMATION_REQUIRED";
    throw error;
  }

  const mirror = path.resolve(mirrorPath);
  const remoteRoot = path.resolve(freshRemoteRoot);
  const state = await readState(mirror);
  const [completeLocalManifest, completeRemoteManifest] = await Promise.all([
    buildManifest(mirror),
    buildManifest(remoteRoot)
  ]);
  const localManifest = filterSynchronizedManifest(completeLocalManifest);
  const remoteManifest = filterSynchronizedManifest(completeRemoteManifest);
  const baselineManifest = filterSynchronizedManifest(state.baseline.manifest);
  let plan = planThreeWayMerge(
    baselineManifest,
    localManifest,
    remoteManifest
  );
  const automaticMerge = await automaticallyMergeTextConflicts({
    mirrorPath: mirror,
    baselineZipPath: state.baseline.zipPath,
    localRoot: mirror,
    remoteRoot,
    remoteManifest,
    plan
  });
  plan = automaticMerge.plan;

  try {
    if (!plan.canApply) {
      const error = new Error("Local and remote changes overlap; review the saved conflict before writeback.");
      error.code = "SYNC_CONFLICT";
      error.conflicts = plan.conflicts;
      error.plan = plan;
      throw error;
    }
    const recoveredMisplacedUploads = identifyRecoverableMisplacedUploads({
      transactions: await readRecentTransactions(mirror),
      localManifest,
      remoteManifest
    });
    for (const recovery of recoveredMisplacedUploads) {
      if (plan.desiredManifest[recovery.rootPath]?.sha256 !== recovery.entry.sha256) continue;
      delete plan.desiredManifest[recovery.rootPath];
      if (!plan.operations.some((operation) => operation.path === recovery.rootPath)) {
        plan.operations.push({ path: recovery.rootPath, before: recovery.entry, after: null });
      }
    }

    const transactionId = randomUUID();
    const stateLocation = statePaths(mirror);
    await mkdir(stateLocation.snapshotsDirectory, { recursive: true });
    const preWriteZipPath = path.join(
      stateLocation.snapshotsDirectory,
      "pre-write-" + transactionId + ".zip"
    );
    await retainProjectArchive(path.resolve(freshRemoteZipPath), preWriteZipPath);

    const operations = buildBrowserOperations({
      changes: plan.operations,
      entityMap,
      sourceRoot: mirror,
      remoteRoot
    });
    const canonicalizedTextPaths = await stageCanonicalTextOperations({
      mirrorPath: mirror,
      transactionId,
      operations,
      desiredManifest: plan.desiredManifest
    });

    const transaction = {
      id: transactionId,
      kind: "writeback",
      status: "prepared",
      projectId: state.projectId,
      mirrorPath: mirror,
      remoteRoot,
      preWriteZipPath,
      baselineDigest: manifestDigest(baselineManifest),
      localDigest: manifestDigest(localManifest),
      localManifest,
      remoteDigest: manifestDigest(remoteManifest),
      remoteManifest,
      remoteProof,
      remoteEntities: Array.isArray(entityMap) ? entityMap : [...normalizeEntityMap(entityMap).values()],
      desiredDigest: manifestDigest(plan.desiredManifest),
      desiredManifest: plan.desiredManifest,
      operations,
      canonicalizedTextPaths,
      autoMergedPaths: plan.autoMergedPaths || [],
      remoteOnlyChanges: plan.remoteChanges.filter(
        (remoteChange) => !plan.changedOnBothSides.includes(remoteChange.path)
          && !recoveredMisplacedUploads.some((recovery) => recovery.rootPath === remoteChange.path)
      ),
      recoveredMisplacedUploads,
      converged: plan.converged,
      userConfirmedSync: true
    };
    transaction.sourceRoot = mirror;
    transaction.sourceDigest = transaction.localDigest;
    transaction.intentDigest = transactionIntentDigest(transaction);
    return await createTransaction(mirror, transaction);
  } finally {
    if (automaticMerge.stagingRoot) await rm(automaticMerge.stagingRoot, { recursive: true, force: true });
  }
}

export async function getExecutionPlan({
  mirrorPath,
  transactionId,
  intentDigest: expectedIntentDigest
}) {
  const transaction = await readTransaction(mirrorPath, transactionId);
  if (transaction.status !== "prepared") {
    throw new Error("Write-back transaction is not in prepared state.");
  }
  if (transaction.intentDigest !== expectedIntentDigest) {
    throw new Error("Write-back intent digest does not match the reviewed plan.");
  }

  const currentSourceManifest = filterSynchronizedManifest(await buildManifest(transaction.sourceRoot || mirrorPath));
  if (manifestDigest(currentSourceManifest) !== transaction.sourceDigest) {
    const error = new Error("Transaction source files changed after the plan was prepared.");
    error.code = "SOURCE_CHANGED_AFTER_PREPARE";
    throw error;
  }
  return transaction;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function getTextOperationPayload({
  mirrorPath,
  transactionId,
  intentDigest: expectedIntentDigest,
  operationIndex
}) {
  const transaction = await getExecutionPlan({
    mirrorPath,
    transactionId,
    intentDigest: expectedIntentDigest
  });
  const operation = transaction.operations[operationIndex];
  if (!operation || operation.index !== operationIndex || operation.mode !== "text") {
    throw new Error("Requested operation is not a text operation.");
  }
  let nextText = null;
  if (operation.action !== "delete") {
    const nextBytes = await readFile(operation.localFilePath);
    if (sha256(nextBytes) !== operation.after.sha256) {
      throw new Error("Desired text file no longer matches its prepared SHA-256.");
    }
    nextText = nextBytes.toString("utf8");
  }
  let expectedText = "";
  if (operation.remoteFilePath) {
    const expectedBytes = await readFile(operation.remoteFilePath);
    if (sha256(expectedBytes) !== operation.before.sha256) {
      throw new Error("Fresh remote text snapshot no longer matches its prepared SHA-256.");
    }
    expectedText = expectedBytes.toString("utf8");
  }
  return {
    transactionId,
    intentDigest: transaction.intentDigest,
    operationIndex,
    projectId: transaction.projectId,
    path: operation.path,
    entity: operation.entity,
    action: operation.action,
    expectedText,
    nextText
  };
}
