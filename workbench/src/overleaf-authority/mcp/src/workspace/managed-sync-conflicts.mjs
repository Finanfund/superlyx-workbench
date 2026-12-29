import crypto from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { manifestDigest, planThreeWayMerge } from "../core/tree-state.mjs";

const CONFLICT_ID = /^[a-f0-9]{24}$/i;
const RESERVED = new Set([".git", ".overleaf-sync", ".overleaf-preview", "node_modules"]);

function rootFor(mirrorPath) {
  return path.join(path.resolve(mirrorPath), ".overleaf-sync", "managed-sync-conflicts");
}

function idFor() {
  return crypto.randomBytes(12).toString("hex");
}

const conflictQueues = new Map();

async function withConflictLock(file, callback) {
  const previous = conflictQueues.get(file) || Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    const lock = `${file}.lock`;
    let handle;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      try {
        handle = await open(lock, "wx");
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        try {
          const info = await stat(lock);
          if (Date.now() - info.mtimeMs > 30_000) await rm(lock, { force: true });
        } catch (inspectError) {
          if (inspectError.code !== "ENOENT") throw inspectError;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    if (!handle) throw new Error("Timed out acquiring the conflict record lock.");
    try {
      return await callback();
    } finally {
      await handle.close();
      await rm(lock, { force: true });
    }
  });
  conflictQueues.set(file, operation);
  try {
    return await operation;
  } finally {
    if (conflictQueues.get(file) === operation) conflictQueues.delete(file);
  }
}

async function atomicRecord(file, record) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  await rename(temporary, file);
  return record;
}

export function assertManagedConflictId(conflictId) {
  if (!CONFLICT_ID.test(String(conflictId))) throw new Error("Invalid managed conflict ID.");
  return String(conflictId);
}

export function isActionableManagedSyncConflict(conflict) {
  return ["open", "resolved"].includes(String(conflict?.status || "").toLowerCase());
}

export function assertManagedSyncConflictEditable(conflict) {
  if (isActionableManagedSyncConflict(conflict)) return;
  const applied = conflict?.status === "applied";
  throw Object.assign(new Error(applied
    ? "冲突决定已经应用，不能重复提交。请刷新状态后继续。"
    : "该冲突已结束或被替代。请刷新状态并使用最新证据。"), {
    code: applied ? "CONFLICT_ALREADY_APPLIED" : "CONFLICT_NOT_ACTIONABLE",
    statusCode: 409,
    details: { conflictId: conflict?.id || null, status: conflict?.status || null }
  });
}

export function safeManagedProjectPath(rootPath, relativePath) {
  const relative = String(relativePath || "").replaceAll("\\", "/").replace(/^\.\//, "");
  const parts = relative.split("/");
  if (!relative || parts.some((part) => !part || part === "." || part === "..") || RESERVED.has(parts[0])) {
    throw new Error("Invalid managed project path.");
  }
  const root = path.resolve(rootPath);
  const absolute = path.resolve(root, ...parts);
  if (!absolute.startsWith(`${root}${path.sep}`)) throw new Error("Managed project path escaped its root.");
  return { relative, absolute };
}

function validateRecord(mirrorPath, record) {
  assertManagedConflictId(record.id);
  for (const item of record.conflicts || []) safeManagedProjectPath(mirrorPath, item.path);
  for (const item of record.operations || []) safeManagedProjectPath(mirrorPath, item.path);
  if (record.remoteRoot) {
    const stateRoot = path.resolve(mirrorPath, ".overleaf-sync");
    const remoteRoot = path.resolve(record.remoteRoot);
    if (!remoteRoot.startsWith(`${stateRoot}${path.sep}`)) throw new Error("Conflict remote tree is outside managed state.");
  }
  if (record.localRoot) {
    const stateRoot = path.resolve(mirrorPath, ".overleaf-sync");
    const localRoot = path.resolve(record.localRoot);
    if (!localRoot.startsWith(`${stateRoot}${path.sep}`)) throw new Error("Conflict local tree is outside managed state.");
  }
  if (record.baselineRoot) {
    const stateRoot = path.resolve(mirrorPath, ".overleaf-sync");
    const baselineRoot = path.resolve(record.baselineRoot);
    if (!baselineRoot.startsWith(`${stateRoot}${path.sep}`)) throw new Error("Conflict baseline tree is outside managed state.");
  }
  return record;
}

function normalizeLegacyAppliedRecord(record) {
  if (record.status === "open" && record.appliedAt && record.checkpoint
      && (record.conflicts || []).every((item) => record.decisions?.[item.path])) {
    return { ...record, status: "applied", recoveredLegacyStatus: true };
  }
  return record;
}

export async function saveManagedSyncConflict(mirrorPath, input) {
  const record = validateRecord(mirrorPath, {
    id: input.id || idFor(),
    version: input.version || 1,
    status: input.status || "open",
    createdAt: input.createdAt || new Date().toISOString(),
    ...input,
    updatedAt: new Date().toISOString()
  });
  const root = rootFor(mirrorPath);
  await mkdir(root, { recursive: true });
  return atomicRecord(path.join(root, `${record.id}.json`), record);
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  return value;
}

function completeThreeWayEvidenceKey(record) {
  if (typeof record.projectId !== "string" || !/^[a-f0-9]{64}$/i.test(record.localDigest || "")) return null;
  for (const key of ["baselineManifest", "localManifest", "remoteManifest"]) {
    const manifest = record[key];
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return null;
    if (Object.values(manifest).some((entry) => !entry || !Number.isInteger(entry.bytes) || entry.bytes < 0 || !/^[a-f0-9]{64}$/i.test(entry.sha256 || ""))) return null;
  }
  return JSON.stringify(stableValue({
    projectId: record.projectId,
    baselineManifest: record.baselineManifest,
    localManifest: record.localManifest,
    remoteManifest: record.remoteManifest,
    localDigest: record.localDigest
  }));
}

function sameCompleteThreeWayEvidence(left, right) {
  const key = completeThreeWayEvidenceKey(left);
  return key !== null && key === completeThreeWayEvidenceKey(right);
}

function convergedConflictEvidence(record, evidence) {
  if (!completeThreeWayEvidenceKey(record) || !completeThreeWayEvidenceKey(evidence)
      || !Array.isArray(record.conflicts) || !record.conflicts.length
      || !evidence.appliedManifest || typeof evidence.appliedManifest !== "object" || Array.isArray(evidence.appliedManifest)) return false;
  if (record.projectId !== evidence.projectId
      || JSON.stringify(stableValue(record.baselineManifest)) !== JSON.stringify(stableValue(evidence.baselineManifest))
      || JSON.stringify(stableValue(record.remoteManifest)) !== JSON.stringify(stableValue(evidence.remoteManifest))) return false;
  const equalEntry = (left, right) => (!left && !right)
    || Boolean(left && right && left.sha256 === right.sha256 && left.bytes === right.bytes);
  return record.conflicts.every(({ path }) => typeof path === "string" && path
    && equalEntry(evidence.localManifest[path], evidence.remoteManifest[path])
    && equalEntry(evidence.appliedManifest[path], evidence.remoteManifest[path]));
}

export function managedSyncConflictEvidenceKey(record) {
  // Paths of immutable snapshots change on a retry. Compare their contents and
  // the review plan, including draft text, instead of storage locations.
  const operations = (record.operations || []).map(({ localFilePath, ...operation }) => operation);
  return JSON.stringify(stableValue({
    projectId: record.projectId,
    baselineManifest: record.baselineManifest,
    localManifest: record.localManifest,
    remoteManifest: record.remoteManifest,
    localDigest: record.localDigest,
    conflicts: record.conflicts || [],
    operations
  }));
}

function sameReviewOwner(left, right) {
  const owner = (record) => {
    const context = record.workflowContext;
    return context ? {
      workflow: context.workflow,
      sessionBindingHash: context.sessionBindingHash,
      frozenCanonicalDigest: context.frozenCanonicalDigest,
      frozenSourceTreeDigest: context.frozenSourceTreeDigest || null
    } : null;
  };
  return JSON.stringify(stableValue(owner(left))) === JSON.stringify(stableValue(owner(right)));
}

async function supersedeRecords(mirrorPath, records, replacement, reason) {
  for (const record of records) {
    if (record.id === replacement?.id || !isActionableManagedSyncConflict(record)) continue;
    await updateManagedSyncConflict(mirrorPath, record.id, (current) => {
      if (!isActionableManagedSyncConflict(current)) return current;
      return {
        ...current,
        status: "superseded",
        supersededAt: new Date().toISOString(),
        supersededBy: replacement?.id || null,
        supersededReason: reason
      };
    });
  }
}

export async function saveOrReuseManagedSyncConflict(mirrorPath, input) {
  const root = rootFor(mirrorPath);
  await mkdir(root, { recursive: true });
  return withConflictLock(path.join(root, "active"), async () => {
    const active = (await listManagedSyncConflicts(mirrorPath)).filter((record) => record.projectId === input.projectId && isActionableManagedSyncConflict(record));
    const key = managedSyncConflictEvidenceKey(input);
    const existing = active.find((record) => managedSyncConflictEvidenceKey(record) === key && sameReviewOwner(record, input));
    // Never copy a previous session's review authorization into a new session.
    // A same-owner retry retains the exact ID, choices, manual text and proofs.
    const record = existing
      ? await updateManagedSyncConflict(mirrorPath, existing.id, (current) => ({
          ...current,
          workflowContext: input.workflowContext || current.workflowContext || null,
          lastObservedAt: new Date().toISOString()
        }))
      : await saveManagedSyncConflict(mirrorPath, input);
    const covered = active.filter((previous) => sameCompleteThreeWayEvidence(previous, record));
    await supersedeRecords(mirrorPath, covered, record, existing ? "duplicate-conflict-evidence" : "replaced-by-identical-three-way-evidence");
    return record;
  });
}

export async function retireManagedSyncConflicts(mirrorPath, { projectId, appliedConflict = null, reconciledEvidence = null, displacedBaselineManifest = null, reason = "reconciled-by-identical-three-way-evidence" } = {}) {
  const evidence = appliedConflict || reconciledEvidence;
  if (!evidence || evidence.projectId !== projectId) return;
  const active = (await listManagedSyncConflicts(mirrorPath)).filter((record) => record.projectId === projectId
    && isActionableManagedSyncConflict(record));
  await supersedeRecords(mirrorPath, active.filter((record) => sameCompleteThreeWayEvidence(record, evidence)), appliedConflict, reason);
  if (reconciledEvidence) {
    for (const record of active.filter((item) => convergedConflictEvidence(item, reconciledEvidence))) {
      await updateManagedSyncConflict(mirrorPath, record.id, (current) => {
        if (!isActionableManagedSyncConflict(current) || !convergedConflictEvidence(current, reconciledEvidence)) return current;
        return { ...current, status: "superseded", supersededAt: new Date().toISOString(),
          supersededBy: null, supersededReason: "reconciled-by-converged-conflict-paths" };
      });
    }
  }
  if (displacedBaselineManifest && completeThreeWayEvidenceKey(evidence)) {
    const previousDigest = manifestDigest(displacedBaselineManifest);
    const remoteDigest = manifestDigest(evidence.remoteManifest);
    // Prove that the retained conflict itself is clean under the corrected
    // ancestor, with the same project and unchanged complete remote evidence.
    const superseded = active.filter((record) => record.workflowContext && completeThreeWayEvidenceKey(record)
      && manifestDigest(record.baselineManifest) === previousDigest
      && manifestDigest(record.remoteManifest) === remoteDigest
      && planThreeWayMerge(evidence.baselineManifest, record.localManifest, record.remoteManifest).canApply);
    await supersedeRecords(mirrorPath, superseded, null, "reconciled-with-verified-remote-ancestor");
  }
}

export async function updateManagedSyncConflict(mirrorPath, conflictId, updater, { expectedVersion } = {}) {
  const id = assertManagedConflictId(conflictId);
  const file = path.join(rootFor(mirrorPath), `${id}.json`);
  return withConflictLock(file, async () => {
    const current = validateRecord(mirrorPath, JSON.parse(await readFile(file, "utf8")));
    if (expectedVersion !== undefined && current.version !== expectedVersion) {
      const error = new Error("Conflict record version changed; reload before saving the decision.");
      error.code = "CONFLICT_VERSION_CHANGED";
      throw error;
    }
    const replacement = validateRecord(mirrorPath, await updater(structuredClone(current)));
    if (replacement.id !== current.id) throw new Error("Conflict updater changed the record identity.");
    replacement.version = current.version + 1;
    replacement.createdAt = current.createdAt;
    replacement.updatedAt = new Date().toISOString();
    return atomicRecord(file, replacement);
  });
}

export async function listManagedSyncConflicts(mirrorPath) {
  const root = rootFor(mirrorPath);
  let names;
  try {
    names = await readdir(root);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const records = [];
  for (const name of names.filter((value) => CONFLICT_ID.test(value.replace(/\.json$/, "")) && value.endsWith(".json"))) {
    records.push(normalizeLegacyAppliedRecord(validateRecord(mirrorPath, JSON.parse(await readFile(path.join(root, name), "utf8")))));
  }
  return records.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

export async function getManagedSyncConflict(mirrorPath, conflictId) {
  const id = assertManagedConflictId(conflictId);
  return normalizeLegacyAppliedRecord(validateRecord(mirrorPath, JSON.parse(await readFile(path.join(rootFor(mirrorPath), `${id}.json`), "utf8"))));
}
