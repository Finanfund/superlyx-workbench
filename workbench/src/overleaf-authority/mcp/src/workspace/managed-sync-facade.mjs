import crypto from "node:crypto";
import { mergeLatexThreeWay, resolveLatexThreeWayReview } from "../../../../core/latex-semantic-diff.mjs";
import { cp, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { installFileWithDigestCas, removeCreatedFileIfOwned, removeFileWithDigestCas, restoreFileIfOwned } from "../../../../core/file-cas.mjs";
import { buildManifest, diffManifests, manifestDigest, planThreeWayMerge, readState, writeState } from "../core/tree-state.mjs";
import { filterSynchronizedManifest, isSynchronizedProjectPath } from "../core/sync-path-policy.mjs";
import { materializeCapture } from "../bridge/materialize-capture.mjs";
import { extractZipSafely } from "../bridge/safe-extract.mjs";
import { prepareWritebackTransaction, getExecutionPlan, getTextOperationPayload } from "../writeback/prepare-transaction.mjs";
import { reconcileInterruptedTransaction } from "../writeback/reconcile-transaction.mjs";
import { markWritebackExecuted, verifyWritebackTransaction } from "../writeback/verify-transaction.mjs";
import { updateTransaction } from "../writeback/transaction-store.mjs";
import { SnapshotStore } from "./snapshot-store.mjs";
import { automaticallyMergeTextConflicts } from "./automatic-text-merge.mjs";
import {
  assertManagedConflictId,
  assertManagedSyncConflictEditable,
  getManagedSyncConflict,
  isActionableManagedSyncConflict,
  listManagedSyncConflicts,
  saveOrReuseManagedSyncConflict,
  retireManagedSyncConflicts,
  safeManagedProjectPath,
  updateManagedSyncConflict
} from "./managed-sync-conflicts.mjs";

const RESERVED = new Set([".git", ".overleaf-sync", ".overleaf-preview", "node_modules"]);
const SHA256 = /^[a-f0-9]{64}$/i;
const MANUAL_CONFLICT_TEXT_EXTENSIONS = new Set([".tex", ".ltx", ".bib", ".cfg", ".cls", ".clo", ".sty", ".bst", ".bbx", ".cbx", ".def", ".csv", ".json", ".md", ".txt", ".yaml", ".yml", ".xml", ".svg", ".eps", ".asy", ".gnuplot"]);
const LOCAL_PROMOTION_JOURNAL = "local-promotion.json";

export function normalizeConflictWorkflowContext(value) {
  if (value?.schemaVersion !== 1
      || !new Set(["overleaf-to-lyx", "lyx-to-overleaf-prepare", "bidirectional"]).has(value.workflow)
      || !SHA256.test(value.sessionBindingHash || "")
      || !SHA256.test(value.frozenCanonicalDigest || "")
      || (value.frozenSourceTreeDigest != null && !SHA256.test(value.frozenSourceTreeDigest))
      || !Number.isFinite(Date.parse(value.expiresAt || ""))) return null;
  return {
    schemaVersion: 1,
    workflow: value.workflow,
    sessionBindingHash: value.sessionBindingHash,
    frozenCanonicalDigest: value.frozenCanonicalDigest,
    frozenSourceTreeDigest: value.frozenSourceTreeDigest || null,
    ...(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.generatedRevisionId || "") ? { generatedRevisionId: value.generatedRevisionId } : {}),
    ...(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.exportId || "") ? { exportId: value.exportId } : {}),
    ...(/^[a-f0-9]{24}$/i.test(value.resumeConflictId || "") ? { resumeConflictId: value.resumeConflictId } : {}),
    expiresAt: value.expiresAt
  };
}

async function persistWritebackFailure({ mirrorPath, transactionId, stage, error, remoteMutationAttempted }) {
  const failure = {
    at: new Date().toISOString(),
    stage,
    code: error?.code || (stage === "browser-execution" ? "WRITEBACK_EXECUTION_FAILED" : "POST_WRITE_FINALIZATION_FAILED"),
    message: String(error?.message || "Unknown writeback failure").slice(0, 2000),
    remoteMutationAttempted: Boolean(remoteMutationAttempted),
    partialResults: Array.isArray(error?.partialResults) ? error.partialResults.slice(0, 100) : [],
    failedOperation: error?.failedOperation || null
  };
  await updateTransaction(mirrorPath, transactionId, (current) => ({
    ...current,
    lastExecutionFailure: failure,
    executionFailures: [...(current.executionFailures || []), failure].slice(-10)
  }));
  return failure;
}

async function walkFiles(root, current = root, output = []) {
  for (const entry of await readdir(current, { withFileTypes: true })) {
    if (current === root && RESERVED.has(entry.name)) continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) await walkFiles(root, full, output);
    else if (entry.isFile()) output.push(full);
  }
  return output;
}

async function mirrorTree(source, target) {
  const resolvedSource = path.resolve(source);
  const resolvedTarget = path.resolve(target);
  await mkdir(resolvedTarget, { recursive: true });
  const sourceFiles = await walkFiles(resolvedSource);
  const targetFiles = await walkFiles(resolvedTarget);
  const sourceRel = new Set(sourceFiles.map((file) => path.relative(resolvedSource, file)));
  for (const file of targetFiles) {
    if (!sourceRel.has(path.relative(resolvedTarget, file))) await rm(file, { force: true });
  }
  for (const file of sourceFiles) {
    const relative = path.relative(resolvedSource, file);
    const destination = path.join(resolvedTarget, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(file, destination, { force: true });
  }
}

function materializedRoot(materialized) {
  const root = materialized.treePath || materialized.extractedPath || materialized.extractedRoot || materialized.rootPath || materialized.path;
  if (!root) throw new Error("Materialized capture did not provide a complete tree root.");
  return path.resolve(root);
}

async function readEntityMap(snapshot) {
  if (!snapshot.entityMapPath) throw new Error("Capture did not provide the complete entity map path.");
  const captured = JSON.parse(await readFile(path.resolve(snapshot.entityMapPath), "utf8"));
  const entities = captured?.entities || captured?.items;
  if (captured?.fullTree !== true || !Array.isArray(entities) || entities.length === 0) {
    throw new Error("A complete captured Overleaf entity map is required.");
  }
  return entities;
}

function planConflicts(plan) {
  return (plan.conflicts || []).map((item) => ({ ...item, path: String(item.path) }));
}

function sameManifestEntry(left, right) {
  if (left == null || right == null) return left == null && right == null;
  return left.sha256 === right.sha256 && (left.bytes ?? left.size) === (right.bytes ?? right.size);
}

function manifestContainsOnlyExpectedVersions(current, before, expected) {
  const paths = new Set([...Object.keys(current || {}), ...Object.keys(before || {}), ...Object.keys(expected || {})]);
  return [...paths].every((filePath) => {
    const observed = current[filePath] || null;
    const previous = before[filePath] || null;
    const target = expected[filePath] || null;
    return sameManifestEntry(observed, previous)
      || sameManifestEntry(observed, target)
      || (observed === null && previous !== null && target !== null && !sameManifestEntry(previous, target));
  });
}

function changedManifestPaths(before, expected) {
  return [...new Set([...Object.keys(before || {}), ...Object.keys(expected || {})])]
    .filter((filePath) => !sameManifestEntry(before[filePath] || null, expected[filePath] || null));
}

// Direction only. The merge, compare-and-swap and publication proofs still
// use the exact manifests, including the original line endings.
export async function onlySyncLineEndingsChanged(root, before, stagedRoot, after) {
  const changes = diffManifests(before, after);
  if (!changes.length || changes.some(change => change.type !== "modified"
    || !/\.(tex|ltx|sty|cls|clo|def|bib|bst|bbl|cfg|md|txt)$/i.test(change.path))) return false;
  for (const change of changes) {
    const [left, right] = await Promise.all([root, stagedRoot].map(dir =>
      readFile(safeManagedProjectPath(dir, change.path).absolute)));
    for (const [bytes, entry] of [[left, change.before], [right, change.after]]) {
      if (bytes.length !== entry.bytes || bytes.includes(0)
        || crypto.createHash("sha256").update(bytes).digest("hex") !== entry.sha256) return false;
    }
    // Compare byte-for-byte apart from CRLF, even for non-UTF8 sources.
    if (left.toString("latin1").replace(/\r\n/g, "\n") !== right.toString("latin1").replace(/\r\n/g, "\n")) return false;
  }
  return true;
}

function deepestFirst(left, right) {
  return right.split("/").length - left.split("/").length || right.localeCompare(left);
}

function shallowestFirst(left, right) {
  return left.split("/").length - right.split("/").length || left.localeCompare(right);
}

async function removeEmptyDirectoryAtFilePath(targetPath) {
  try {
    await rmdir(targetPath);
  } catch (error) {
    if (!new Set(["ENOENT", "ENOTDIR"]).has(error.code)) throw error;
  }
}

async function applyManifestWithDigestCas({ sourceRoot, targetRoot, beforeManifest, expectedManifest, backupRoot }) {
  const changed = changedManifestPaths(beforeManifest, expectedManifest);
  for (const filePath of changed.filter((item) => !expectedManifest[item]).sort(deepestFirst)) {
    const target = safeManagedProjectPath(targetRoot, filePath).absolute;
    const backup = safeManagedProjectPath(backupRoot, filePath).absolute;
    await removeFileWithDigestCas({ targetPath: target, expectedCurrentDigest: beforeManifest[filePath].sha256, backupPath: backup });
  }
  for (const filePath of changed.filter((item) => expectedManifest[item]).sort(shallowestFirst)) {
    const source = safeManagedProjectPath(sourceRoot, filePath).absolute;
    const target = safeManagedProjectPath(targetRoot, filePath).absolute;
    const previous = beforeManifest[filePath] || null;
    await mkdir(path.dirname(target), { recursive: true });
    if (!previous) await removeEmptyDirectoryAtFilePath(target);
    const backup = previous ? safeManagedProjectPath(backupRoot, filePath).absolute : null;
    await installFileWithDigestCas({
      targetPath: target,
      stagedPath: source,
      expectedCurrentDigest: previous?.sha256 || "absent",
      desiredDigest: expectedManifest[filePath].sha256,
      backupPath: backup
    });
  }
}

async function restoreManifestWithDigestCas({ targetRoot, currentManifest, beforeManifest, expectedManifest, recoveryRoot }) {
  const changed = changedManifestPaths(beforeManifest, expectedManifest);
  for (const filePath of changed.filter((item) => !beforeManifest[item]).sort(deepestFirst)) {
    const observed = currentManifest[filePath] || null;
    if (!observed) continue;
    const target = safeManagedProjectPath(targetRoot, filePath).absolute;
    await removeCreatedFileIfOwned({ targetPath: target, replacementDigest: expectedManifest[filePath].sha256 });
  }
  for (const filePath of changed.filter((item) => beforeManifest[item]).sort(shallowestFirst)) {
    const observed = currentManifest[filePath] || null;
    if (sameManifestEntry(observed, beforeManifest[filePath])) continue;
    const target = safeManagedProjectPath(targetRoot, filePath).absolute;
    const backup = safeManagedProjectPath(recoveryRoot, filePath).absolute;
    await mkdir(path.dirname(target), { recursive: true });
    if (!observed) await removeEmptyDirectoryAtFilePath(target);
    await restoreFileIfOwned({
      targetPath: target,
      replacementDigest: expectedManifest[filePath]?.sha256 || null,
      backupPath: backup,
      backupDigest: beforeManifest[filePath].sha256
    });
  }
}

function localPromotionJournalPath(mirrorPath) {
  return path.join(path.resolve(mirrorPath), ".overleaf-sync", LOCAL_PROMOTION_JOURNAL);
}

async function writeLocalPromotionJournal(mirrorPath, record) {
  const journalPath = localPromotionJournalPath(mirrorPath);
  const temporary = `${journalPath}.${crypto.randomUUID()}.tmp`;
  try {
    await mkdir(path.dirname(journalPath), { recursive: true });
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(temporary, journalPath);
  } finally {
    await rm(temporary, { force: true });
  }
  return journalPath;
}

async function readLocalPromotionJournal(mirrorPath) {
  try {
    const record = JSON.parse(await readFile(localPromotionJournalPath(mirrorPath), "utf8"));
    if (record?.schemaVersion !== 1 || !record.recoverySnapshotId || !record.expectedSnapshotId || !SHA256.test(record.beforeDigest || "") || !SHA256.test(record.expectedDigest || "")) {
      const error = new Error("Local promotion journal is invalid; the mirror was left untouched.");
      error.code = "LOCAL_PROMOTION_JOURNAL_INVALID";
      throw error;
    }
    return record;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export class ManagedSyncFacade {
  constructor({ edge, workspaces, pluginRoot }) {
    this.edge = edge;
    this.workspaces = workspaces;
    this.pluginRoot = pluginRoot;
    this.codexAuthorizations = new Map();
    this.latestCaptures = new Map();
  }

  async normalizeInput(input) {
    const project = await this.workspaces.resolveProject(input.projectId || input.projectQuery || "");
    return {
      ...input,
      projectId: project.projectId,
      mirrorPath: path.resolve(project.mirrorPath),
      origin: input.origin || project.origin || "https://cn.overleaf.com"
    };
  }

  async checkWritebackCompatibility(rawInput) {
    const input = await this.normalizeInput(rawInput);
    return this.edge.checkWritebackCompatibility({ projectId: input.projectId, origin: input.origin, operations: Array.isArray(input.operations) ? input.operations : null });
  }

  async verifyRemoteBinaryOperationCurrent(input, operation) {
    const action = operation.action || operation.type;
    if (typeof this.edge.assertRemoteCurrent === "function") {
      await this.edge.assertRemoteCurrent({ projectId: input.projectId, origin: input.origin,
        manifest: { [operation.path]: operation.before }, entities: [{ path: operation.path, id: operation.entity.id, kind: operation.entity.kind }], paths: [operation.path] });
      return { checkedPath: operation.path };
    }
    const latest = await this.capture(input, `pre-${action}`);
    const expected = operation.before || null;
    const observed = latest.manifest[operation.path] || null;
    if (!sameManifestEntry(expected, observed)) {
      const error = new Error(`Remote path changed before operation: ${operation.path}`);
      error.code = "REMOTE_PATH_CHANGED_DURING_EXECUTION";
      throw error;
    }
    return latest;
  }

  async capture(rawInput, purpose) {
    const input = await this.normalizeInput(rawInput);
    const snapshotRoot = path.join(input.mirrorPath, ".overleaf-sync", "remote-snapshots");
    const snapshot = await this.edge.captureProject({
      projectId: input.projectId,
      origin: input.origin,
      snapshotRoot,
      purpose,
      onProgress: input.onProgress,
      inMemory: true,
      transport: input.transport || null
    });
    const compileSettingsUpdate = snapshot.compileSettings?.available
      ? await this.workspaces.updateProjectCompileSettings(input.projectId, snapshot.compileSettings)
      : null;
    const materialized = snapshot.extractedRoot ? { extractedRoot: snapshot.extractedRoot, zipPath: snapshot.zipPath } : await materializeCapture({
      projectId: input.projectId,
      captureZipPath: snapshot.zipPath,
      captureZipBytes: snapshot.zipBytes,
      captureHistoryPath: snapshot.historyPath,
      workspaceRoot: input.mirrorPath,
      extractSafely: extractZipSafely
    });
    delete snapshot.zipBytes;
    snapshot.zipPath = materialized.zipPath;
    snapshot.extractedRoot = materialized.extractedRoot;
    if (snapshot.descriptorPath) {
      const temporary = `${snapshot.descriptorPath}.${crypto.randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
      await rename(temporary, snapshot.descriptorPath);
    }
    const root = materializedRoot(materialized);
    const captured = {
      input,
      snapshot,
      materialized,
      root,
      manifest: await buildManifest(root),
      mirrorPath: input.mirrorPath,
      compileSettingsUpdate
    };
    this.latestCaptures.set(input.projectId, { captured, at: Date.now() });
    return captured;
  }

  async withSyncLease(rawInput, callback, owner = "sync") {
    const input = await this.normalizeInput(rawInput);
    const sessionId = input.sessionId || `managed-sync-${crypto.randomUUID()}`;
    await this.workspaces.beginEdit({ projectQuery: input.projectId, owner, sessionId });
    let callbackError = null;
    try {
      await this.recoverLocalPromotionInput(input);
      return await callback(input, sessionId);
    } catch (error) {
      callbackError = error;
      throw error;
    } finally {
      try {
        await this.workspaces.finishEdit({ projectQuery: input.projectId, owner, sessionId, discardDirty: callbackError === null });
      } catch (cleanupError) {
        if (callbackError === null) throw cleanupError;
      }
    }
  }

  async recoverLocalPromotion(rawInput) {
    const input = await this.normalizeInput(rawInput);
    return this.recoverLocalPromotionInput(input);
  }

  async recoverLocalPromotionInput(input) {
    const journal = await readLocalPromotionJournal(input.mirrorPath);
    if (!journal) return { recovered: false };
    if (journal.projectId !== input.projectId) {
      const error = new Error("Local promotion journal belongs to another project; the mirror was left untouched.");
      error.code = "LOCAL_PROMOTION_JOURNAL_PROJECT_MISMATCH";
      throw error;
    }
    const snapshots = new SnapshotStore(input.mirrorPath);
    const recovery = await snapshots.get(journal.recoverySnapshotId);
    if (recovery.digest !== journal.beforeDigest) {
      const error = new Error("Local promotion recovery snapshot failed its recorded digest; the mirror was left untouched.");
      error.code = "LOCAL_PROMOTION_RECOVERY_INVALID";
      throw error;
    }
    const expected = await snapshots.get(journal.expectedSnapshotId);
    if (expected.digest !== journal.expectedDigest) {
      const error = new Error("Local promotion target snapshot failed its recorded digest; the mirror was left untouched.");
      error.code = "LOCAL_PROMOTION_TARGET_INVALID";
      throw error;
    }
    const current = await buildManifest(input.mirrorPath);
    const currentDigest = manifestDigest(current);
    let interruptedEvidence = null;
    if (currentDigest === journal.expectedDigest) {
      await rm(localPromotionJournalPath(input.mirrorPath), { force: true });
      return { recovered: true, restored: false, completed: true, interruptedSnapshotId: null };
    }
    if (currentDigest !== journal.beforeDigest) {
      interruptedEvidence = await snapshots.create("interrupted-local-promotion", input.mirrorPath, {
        projectId: input.projectId,
        journalStartedAt: journal.startedAt,
        observedDigest: currentDigest
      });
      if (!manifestContainsOnlyExpectedVersions(current, recovery.manifest, expected.manifest)) {
        await rm(localPromotionJournalPath(input.mirrorPath), { force: true });
        return {
          recovered: true,
          restored: false,
          completed: false,
          preservedExternal: true,
          interruptedSnapshotId: interruptedEvidence.id,
          observedDigest: currentDigest
        };
      }
      await restoreManifestWithDigestCas({
        targetRoot: input.mirrorPath,
        currentManifest: current,
        beforeManifest: recovery.manifest,
        expectedManifest: expected.manifest,
        recoveryRoot: recovery.treeRoot
      });
      const restoredDigest = manifestDigest(await buildManifest(input.mirrorPath));
      if (restoredDigest !== journal.beforeDigest) {
        const error = new Error("Interrupted local promotion could not be restored completely.");
        error.code = "LOCAL_PROMOTION_RECOVERY_FAILED";
        error.details = { interruptedSnapshotId: interruptedEvidence.id, restoredDigest, expectedDigest: journal.beforeDigest };
        throw error;
      }
    }
    await rm(localPromotionJournalPath(input.mirrorPath), { force: true });
    return { recovered: true, restored: currentDigest !== journal.beforeDigest, completed: false, interruptedSnapshotId: interruptedEvidence?.id || null };
  }

  async applyStagedTree({ input, sourceRoot, expectedManifest, expectedCurrentManifest = null, checkpointMessage }) {
    await this.recoverLocalPromotionInput(input);
    const stateRoot = path.join(input.mirrorPath, ".overleaf-sync");
    const stagingRoot = path.join(stateRoot, "staging", crypto.randomUUID(), "tree");
    const promotionBackupRoot = path.join(stateRoot, "local-promotion-backups", crypto.randomUUID());
    const snapshots = new SnapshotStore(input.mirrorPath);
    const beforeManifest = await buildManifest(input.mirrorPath);
    const beforeDigest = manifestDigest(beforeManifest);
    if (expectedCurrentManifest && beforeDigest !== manifestDigest(expectedCurrentManifest)) {
      const error = new Error("Local project changed after merge planning; the staged tree was not applied.");
      error.code = "LOCAL_CHANGED_BEFORE_PROMOTION";
      throw error;
    }
    const recovery = await snapshots.create("pre-local-reconcile", input.mirrorPath, {
      projectId: input.projectId,
      reason: checkpointMessage
    });
    if (recovery.digest !== beforeDigest) {
      const error = new Error("Local project changed while the recovery snapshot was being created; the staged tree was not applied.");
      error.code = "LOCAL_CHANGED_DURING_PROMOTION_SNAPSHOT";
      throw error;
    }
    const expectedDigest = manifestDigest(expectedManifest);
    let promotionStarted = false;
    try {
      await mirrorTree(sourceRoot, stagingRoot);
      const stagedManifest = await buildManifest(stagingRoot);
      if (manifestDigest(stagedManifest) !== expectedDigest) {
        throw new Error("Staged project tree does not match the expected complete manifest.");
      }
      const expected = await snapshots.create("target-local-reconcile", stagingRoot, {
        projectId: input.projectId,
        reason: checkpointMessage
      });
      if (expected.digest !== expectedDigest) throw new Error("Local promotion target snapshot failed its complete-manifest verification.");
      const currentDigest = manifestDigest(await buildManifest(input.mirrorPath));
      if (currentDigest !== beforeDigest) {
        const error = new Error("Local project changed immediately before promotion; the staged tree was not applied.");
        error.code = "LOCAL_CHANGED_BEFORE_PROMOTION";
        throw error;
      }
      await writeLocalPromotionJournal(input.mirrorPath, {
        schemaVersion: 1,
        projectId: input.projectId,
        recoverySnapshotId: recovery.id,
        expectedSnapshotId: expected.id,
        beforeDigest,
        expectedDigest,
        startedAt: new Date().toISOString()
      });
      promotionStarted = true;
      await applyManifestWithDigestCas({
        sourceRoot: stagingRoot,
        targetRoot: input.mirrorPath,
        beforeManifest,
        expectedManifest,
        backupRoot: promotionBackupRoot
      });
      const applied = await buildManifest(input.mirrorPath);
      if (manifestDigest(applied) !== expectedDigest) {
        throw new Error("Applied project tree failed complete-manifest verification.");
      }
      const checkpoint = await this.workspaces.createCheckpoint({
        projectQuery: input.projectId,
        message: checkpointMessage,
        source: "sync"
      });
      await rm(localPromotionJournalPath(input.mirrorPath), { force: true });
      await rm(promotionBackupRoot, { recursive: true, force: true });
      return checkpoint;
    } catch (error) {
      if (!promotionStarted) {
        await rm(localPromotionJournalPath(input.mirrorPath), { force: true });
        throw error;
      }
      const recoveryResult = await this.recoverLocalPromotionInput(input);
      await rm(promotionBackupRoot, { recursive: true, force: true });
      if (recoveryResult.preservedExternal) {
        const failure = new Error("Local files changed after promotion; the external content was preserved and automatic rollback was stopped.", { cause: error });
        failure.code = "LOCAL_PROMOTION_EXTERNAL_CHANGE";
        failure.statusCode = 409;
        failure.details = recoveryResult;
        throw failure;
      }
      error.localPromotionRecovery = recoveryResult;
      throw error;
    } finally {
      await rm(path.dirname(stagingRoot), { recursive: true, force: true });
    }
  }

  async buildMergedStage(input, remote, plan, decisions = null, manualText = {}) {
    const stagingRoot = path.join(input.mirrorPath, ".overleaf-sync", "staging", crypto.randomUUID(), "tree");
    const frozenLocalRoot = plan.localRoot || input.mirrorPath;
    await mirrorTree(frozenLocalRoot, stagingRoot);
    const stagedManifest = await buildManifest(stagingRoot);
    for (const filePath of Object.keys(stagedManifest).filter(isSynchronizedProjectPath)) {
      await rm(safeManagedProjectPath(stagingRoot, filePath).absolute, { force: true });
    }
    for (const filePath of Object.keys(filterSynchronizedManifest(remote.manifest))) {
      const source = safeManagedProjectPath(remote.root, filePath).absolute;
      const destination = safeManagedProjectPath(stagingRoot, filePath).absolute;
      await mkdir(path.dirname(destination), { recursive: true });
      await cp(source, destination, { force: true });
    }
    for (const operation of plan.operations || []) {
      const destination = safeManagedProjectPath(stagingRoot, operation.path).absolute;
      if (operation.after == null) {
        await rm(destination, { force: true });
      } else {
        if (typeof operation.automaticText === "string") {
          const bytes = Buffer.from(operation.automaticText, "utf8");
          if (bytes.length !== operation.after.bytes || crypto.createHash("sha256").update(bytes).digest("hex") !== operation.after.sha256) throw new Error("Automatic merge content failed integrity verification.");
          await mkdir(path.dirname(destination), { recursive: true });
          await writeFile(destination, bytes);
          continue;
        }
        const source = operation.localFilePath
          ? path.resolve(operation.localFilePath)
          : safeManagedProjectPath(frozenLocalRoot, operation.path).absolute;
        if (operation.localFilePath) {
          const stagingRoot = path.resolve(input.mirrorPath, ".overleaf-sync", "staging");
          if (!source.startsWith(`${stagingRoot}${path.sep}`)) throw new Error("Automatic merge source escaped managed staging.");
        }
        await mkdir(path.dirname(destination), { recursive: true });
        await cp(source, destination, { force: true });
      }
    }
    for (const conflict of plan.conflicts || []) {
      const filePath = conflict.path;
      const decision = decisions?.[filePath];
      if (!decision) throw new Error(`Conflict path has no explicit decision: ${filePath}`);
      const destination = safeManagedProjectPath(stagingRoot, filePath).absolute;
      if (decision === "keep-remote") continue;
      if (decision === "delete") {
        await rm(destination, { force: true });
      } else if (decision === "keep-local") {
        const source = safeManagedProjectPath(frozenLocalRoot, filePath).absolute;
        try {
          await mkdir(path.dirname(destination), { recursive: true });
          await cp(source, destination, { force: true });
        } catch (error) {
          if (error.code === "ENOENT") await rm(destination, { force: true });
          else throw error;
        }
      } else if (decision === "manual") {
        if (!MANUAL_CONFLICT_TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
          const error = new Error(`Binary conflict cannot use manual text: ${filePath}`);
          error.code = "CONFLICT_DECISION_INVALID";
          error.statusCode = 400;
          throw error;
        }
        if (typeof manualText[filePath] !== "string") throw new Error(`Manual conflict text is missing: ${filePath}`);
        await mkdir(path.dirname(destination), { recursive: true });
        await writeFile(destination, manualText[filePath], "utf8");
      } else {
        throw new Error(`Invalid conflict decision for ${filePath}`);
      }
    }
    return stagingRoot;
  }

  async refresh(rawInput) {
    const remote = await this.capture(rawInput, "refresh");
    const state = await readState(remote.mirrorPath);
    const baseline = filterSynchronizedManifest(state.baseline?.manifest || state.baselineManifest || {});
    const local = filterSynchronizedManifest(await buildManifest(remote.mirrorPath));
    const remoteManifest = filterSynchronizedManifest(remote.manifest);
    const remoteSyncDigest = manifestDigest(remoteManifest);
    return {
      operation: "refresh",
      projectId: remote.input.projectId,
      remoteDigest: remoteSyncDigest,
      remoteSyncDigest,
      baselineDigest: manifestDigest(baseline),
      localDigest: manifestDigest(local),
      changed: manifestDigest(baseline) !== remoteSyncDigest,
      changes: diffManifests(baseline, remoteManifest),
      compileSettings: remote.snapshot.compileSettings,
      compileSettingsChanged: remote.compileSettingsUpdate?.changed === true,
      snapshot: remote.snapshot
    };
  }

  async pullCaptured(input, remote) {
      input.onProgress?.({ nativePhase: "remote-merge", message: "正在比较 Overleaf 与本地 LyX 的项目文件" });
      const state = await readState(input.mirrorPath);
      const baselineRoot = input.baselineRoot ? path.resolve(input.baselineRoot) : null;
      const baseline = baselineRoot
        ? filterSynchronizedManifest(await buildManifest(baselineRoot))
        : filterSynchronizedManifest(state.baseline?.manifest || state.baselineManifest || {});
      const displacedBaselineManifest = baselineRoot && input.displacedBaselineRoot
        ? filterSynchronizedManifest(await buildManifest(input.displacedBaselineRoot)) : null;
      const completeLocal = await buildManifest(input.mirrorPath);
      const local = filterSynchronizedManifest(completeLocal);
      const remoteManifest = filterSynchronizedManifest(remote.manifest);
      let mergeBaseline = baseline;
      let mergeLocal = local;
      if (input.compiledPdfPath) {
        const { relative: pdfPath } = safeManagedProjectPath(input.mirrorPath, input.compiledPdfPath);
        const remotePdf = remoteManifest[pdfPath];
        const ancestorPdf = baseline[pdfPath];
        if (input.guardRemoteEntryPdf && remotePdf
          && (remotePdf.sha256 !== ancestorPdf?.sha256 || remotePdf.bytes !== ancestorPdf?.bytes)) {
          throw Object.assign(new Error(`Overleaf 的 ${pdfPath} 在共同基线后有变化，无法确认它是编译产物，本轮维持云端文件。`), {
            code: "REMOTE_ENTRY_PDF_CHANGED", statusCode: 409, details: { path: pdfPath }
          });
        }
        mergeBaseline = { ...baseline };
        mergeLocal = { ...local };
        // Treat the entry PDF as a local deletion against the freshly captured
        // remote tree, even if it was uploaded after the last common baseline.
        // The complete capture and baseline still record that remote file.
        if (remoteManifest[pdfPath]) mergeBaseline[pdfPath] = remoteManifest[pdfPath];
        else delete mergeBaseline[pdfPath];
        delete mergeLocal[pdfPath];
      }
      let plan = planThreeWayMerge(mergeBaseline, mergeLocal, remoteManifest);
      const automaticMerge = await automaticallyMergeTextConflicts({
        mirrorPath: input.mirrorPath,
        baselineZipPath: baselineRoot ? null : state.baseline?.zipPath,
        baselineRoot,
        localRoot: input.mirrorPath,
        remoteRoot: remote.root,
        remoteManifest,
        plan,
        reviewConcurrentChanges: input.reviewConcurrentChanges === true
      });
      plan = automaticMerge.plan;
      const conflicts = planConflicts(plan);
      if (conflicts.length) {
        const snapshotStore = new SnapshotStore(input.mirrorPath);
        const localSnapshot = await snapshotStore.create("sync-conflict-local", input.mirrorPath, {
          projectId: input.projectId,
          remoteDigest: manifestDigest(remoteManifest)
        });
        if (manifestDigest(filterSynchronizedManifest(localSnapshot.manifest)) !== manifestDigest(local)) {
          const error = new Error("Local files changed while the conflict snapshot was being created; retry the merge.");
          error.code = "LOCAL_CHANGED_DURING_CONFLICT_CAPTURE";
          throw error;
        }
        const baselineSnapshot = baselineRoot
          ? await snapshotStore.create("sync-conflict-baseline", baselineRoot, {
              projectId: input.projectId,
              baselineDigest: manifestDigest(baseline)
            })
          : null;
        if (baselineSnapshot && manifestDigest(filterSynchronizedManifest(baselineSnapshot.manifest)) !== manifestDigest(baseline)) {
          const error = new Error("Baseline files changed while the conflict snapshot was being created; retry the merge.");
          error.code = "BASELINE_CHANGED_DURING_CONFLICT_CAPTURE";
          throw error;
        }
        const remoteSnapshot = await snapshotStore.create("sync-conflict-remote", remote.root, {
          projectId: input.projectId,
          remoteDigest: manifestDigest(remoteManifest)
        });
        if (manifestDigest(filterSynchronizedManifest(remoteSnapshot.manifest)) !== manifestDigest(remoteManifest)) {
          const error = new Error("Remote files changed while the conflict snapshot was being created; retry the merge.");
          error.code = "REMOTE_CHANGED_DURING_CONFLICT_CAPTURE";
          throw error;
        }
        const conflict = await saveOrReuseManagedSyncConflict(input.mirrorPath, {
          projectId: input.projectId,
          baselineManifest: baseline,
          localManifest: local,
          remoteManifest,
          baselineDigest: manifestDigest(baseline),
          baselineZipPath: baselineRoot ? null : state.baseline?.zipPath || null,
          baselineRoot: baselineSnapshot?.treeRoot || null,
          localDigest: localSnapshot.digest,
          localSyncDigest: manifestDigest(local),
          remoteDigest: manifestDigest(remoteManifest),
          localSnapshotId: localSnapshot.id,
          localRoot: localSnapshot.treeRoot,
          remoteSnapshotId: remoteSnapshot.id,
          conflicts,
          operations: plan.operations || [],
          remoteRoot: remoteSnapshot.treeRoot,
          remoteZipPath: remote.snapshot.zipPath,
          workflowContext: normalizeConflictWorkflowContext(input.conflictContext)
        });
        if (automaticMerge.stagingRoot) await rm(automaticMerge.stagingRoot, { recursive: true, force: true });
        return { operation: "pull", status: "conflict", conflict };
      }
      const stagingRoot = await this.buildMergedStage(input, remote, plan);
      try {
        const desiredManifest = await buildManifest(stagingRoot);
        const appliedManifest = filterSynchronizedManifest(desiredManifest);
        const lineEndingsOnly = input.conflictContext?.workflow === "bidirectional" ? {
          local: await onlySyncLineEndingsChanged(input.mirrorPath, mergeLocal, stagingRoot, appliedManifest),
          remote: await onlySyncLineEndingsChanged(remote.root, remoteManifest, stagingRoot, appliedManifest)
        } : null;
        const checkpoint = await this.applyStagedTree({
          input,
          sourceRoot: stagingRoot,
          expectedManifest: desiredManifest,
          expectedCurrentManifest: completeLocal,
          checkpointMessage: input.message || "Pull and merge Overleaf changes"
        });
        state.baseline = {
          manifest: remote.manifest,
          digest: manifestDigest(remote.manifest),
          zipPath: remote.snapshot.zipPath
        };
        state.baselineManifest = remote.manifest;
        state.lastManagedSync = new Date().toISOString();
        await writeState(input.mirrorPath, state);
        await retireManagedSyncConflicts(input.mirrorPath, {
          projectId: input.projectId,
          displacedBaselineManifest,
          reconciledEvidence: {
            projectId: input.projectId,
            baselineManifest: baseline,
            localManifest: local,
            remoteManifest,
            localDigest: manifestDigest(completeLocal),
            appliedManifest: filterSynchronizedManifest(desiredManifest)
          }
        });
        return {
          operation: "pull", status: "applied", remoteDigest: state.baseline.digest,
          ...(lineEndingsOnly ? { lineEndingsOnly } : {}),
          remoteSyncDigest: manifestDigest(remoteManifest), localSyncDigest: manifestDigest(mergeLocal),
          snapshot: remote.snapshot, checkpoint, plan, appliedManifest, appliedDigest: manifestDigest(appliedManifest)
        };
      } finally {
        await rm(path.dirname(stagingRoot), { recursive: true, force: true });
        if (automaticMerge.stagingRoot) await rm(automaticMerge.stagingRoot, { recursive: true, force: true });
      }
  }

  async pull(rawInput) {
    return this.withSyncLease(rawInput, async (input) => {
      const remote = await this.capture(input, "pull");
      return this.pullCaptured(input, remote);
    });
  }

  async prepareCommitCaptured(input, remote) {
      const openConflicts = (await listManagedSyncConflicts(input.mirrorPath)).filter(isActionableManagedSyncConflict);
      if (openConflicts.length) {
        const error = new Error("Unresolved synchronization conflicts block writeback preparation.");
        error.code = "OVERLEAF_UNRESOLVED_CONFLICTS";
        error.details = { conflictKind: "authority", conflictId: openConflicts[0].id };
        throw error;
      }
      const entityMap = await readEntityMap(remote.snapshot);
      try {
        return await prepareWritebackTransaction({
          mirrorPath: input.mirrorPath,
          freshRemoteRoot: remote.root,
          freshRemoteZipPath: remote.snapshot.zipPath,
          entityMap,
          remoteProof: remote.snapshot.remoteProof || { transport: "browser" },
          userConfirmedSync: true
        });
      } catch (error) {
        if (error.code !== "SYNC_CONFLICT" || !error.plan) throw error;
        const state = await readState(input.mirrorPath);
        const baseline = filterSynchronizedManifest(state.baseline?.manifest || state.baselineManifest || {});
        const local = filterSynchronizedManifest(await buildManifest(input.mirrorPath));
        const remoteManifest = filterSynchronizedManifest(remote.manifest);
        const localSnapshot = await new SnapshotStore(input.mirrorPath).create("sync-conflict-local", input.mirrorPath, {
          projectId: input.projectId,
          remoteDigest: manifestDigest(remoteManifest)
        });
        if (manifestDigest(filterSynchronizedManifest(localSnapshot.manifest)) !== manifestDigest(local)) {
          const changed = new Error("Local files changed while the conflict snapshot was being created; retry the merge.");
          changed.code = "LOCAL_CHANGED_DURING_CONFLICT_CAPTURE";
          throw changed;
        }
        const conflict = await saveOrReuseManagedSyncConflict(input.mirrorPath, {
          projectId: input.projectId,
          baselineManifest: baseline,
          localManifest: local,
          remoteManifest,
          baselineDigest: manifestDigest(baseline),
          baselineZipPath: state.baseline?.zipPath || null,
          localDigest: localSnapshot.digest,
          localSyncDigest: manifestDigest(local),
          remoteDigest: manifestDigest(remoteManifest),
          localSnapshotId: localSnapshot.id,
          localRoot: localSnapshot.treeRoot,
          conflicts: planConflicts(error.plan),
          operations: error.plan.operations || [],
          remoteRoot: remote.root,
          remoteZipPath: remote.snapshot.zipPath,
          workflowContext: normalizeConflictWorkflowContext(input.conflictContext)
        });
        return { operation: "commit", status: "conflict", conflict };
      }
  }

  async prepareCommit(rawInput) {
    return this.withSyncLease(rawInput, async (input) => {
      const recent = this.latestCaptures.get(input.projectId);
      let remote;
      if (recent && Date.now() - recent.at < 10 * 60 * 1000 && typeof this.edge.assertRemoteCurrent === "function") {
        remote = recent.captured;
        input.onProgress?.({ nativePhase: "writeback-preflight", message: "正在重新核对最新 Overleaf 版本" });
        await this.edge.assertRemoteCurrent({ projectId: input.projectId, origin: input.origin, manifest: filterSynchronizedManifest(remote.manifest), entities: await readEntityMap(remote.snapshot), proof: remote.snapshot.remoteProof });
        if (manifestDigest(await buildManifest(remote.root)) !== manifestDigest(remote.manifest)) throw new Error("Retained pre-write snapshot changed.");
      } else remote = await this.capture(input, "pre-write");
      input.onProgress?.({ nativePhase: "writeback-plan", message: "正在冻结并核验本次发布计划" });
      return this.prepareCommitCaptured(input, remote);
    });
  }

  async authorizeCodex(rawInput) {
    const input = await this.normalizeInput(rawInput);
    if (!input.taskId || !input.transactionId || !input.intentDigest || input.explicitUserInstruction !== true) {
      throw new Error("Codex authorization requires explicit current-task scope and a frozen transaction.");
    }
    await getExecutionPlan({ mirrorPath: input.mirrorPath, transactionId: input.transactionId, intentDigest: input.intentDigest });
    const token = crypto.randomBytes(32).toString("hex");
    this.codexAuthorizations.set(token, {
      projectId: input.projectId,
      mirrorPath: input.mirrorPath,
      taskId: input.taskId,
      transactionId: input.transactionId,
      intentDigest: input.intentDigest,
      expiresAt: Date.now() + 30 * 60 * 1000
    });
    return { authorized: true, scope: "one-shot-current-task-transaction", authorizationToken: token };
  }

  assertCodexAuthorization(input) {
    const authorization = this.codexAuthorizations.get(input.authorizationToken);
    if (!authorization || authorization.expiresAt <= Date.now()) throw new Error("Codex one-shot authorization is missing or expired.");
    for (const key of ["projectId", "mirrorPath", "taskId", "transactionId", "intentDigest"]) {
      if (authorization[key] !== input[key]) throw new Error("Codex one-shot authorization scope mismatch.");
    }
    return authorization;
  }

  consumeCodexAuthorization(input) {
    this.assertCodexAuthorization(input);
    this.codexAuthorizations.delete(input.authorizationToken);
  }

  async executeManual(input) {
    if (input.confirmed !== true) throw new Error("Manual execution requires exact Dashboard confirmation.");
    return this.execute({ ...input, channel: "dashboard-manual" });
  }

  async executeCodex(input) {
    return this.execute({ ...input, channel: "codex" });
  }

  async execute(rawInput) {
    return this.withSyncLease(rawInput, async (input) => {
      input.onProgress?.({ nativePhase: "writeback-preflight", message: "正在核对冻结的发布计划和 Overleaf 版本" });
      if (input.channel === "codex") this.assertCodexAuthorization(input);
      const planResult = await getExecutionPlan({
        mirrorPath: input.mirrorPath,
        transactionId: input.transactionId,
        intentDigest: input.intentDigest
      });
      const transaction = planResult.transaction || planResult;
      if (transaction.projectId !== input.projectId) throw new Error("Transaction belongs to another project.");
      const currentLocal = await buildManifest(input.mirrorPath);
      const currentLocalSync = filterSynchronizedManifest(currentLocal);
      if (transaction.localManifest && manifestDigest(currentLocalSync) !== manifestDigest(transaction.localManifest)) {
        throw new Error("Local project changed after transaction preparation; prepare a new transaction.");
      }
      const openConflicts = (await listManagedSyncConflicts(input.mirrorPath)).filter(isActionableManagedSyncConflict);
      if (openConflicts.length) {
        const error = new Error("Unresolved synchronization conflicts block writeback.");
        error.code = "OVERLEAF_UNRESOLVED_CONFLICTS";
        error.details = { conflictKind: "authority", conflictId: openConflicts[0].id };
        throw error;
      }
      const pre = typeof this.edge.assertRemoteCurrent === "function" ? null : await this.capture(input, "pre-write");
      if (pre && manifestDigest(filterSynchronizedManifest(pre.manifest)) !== transaction.remoteDigest) {
        const error = new Error("The complete remote project changed after transaction approval.");
        error.code = "REMOTE_CHANGED_AFTER_APPROVAL";
        throw error;
      }
      if (!pre) await this.edge.assertRemoteCurrent({ projectId: input.projectId, origin: input.origin,
        proof: transaction.remoteProof, manifest: transaction.remoteManifest, entities: transaction.remoteEntities, forExecution: true });
      if (input.channel === "codex") this.consumeCodexAuthorization(input);
      else if (input.channel !== "dashboard-manual") throw new Error("Writeback execution channel is not authorized.");

      transaction.origin = input.origin;
      let execution;
      try {
        execution = await this.edge.executeTransaction({
          transaction,
          ...(input.onProgress ? { onProgress: input.onProgress } : {}),
          vendorPaths: [
            path.join(this.pluginRoot, "bridge", "browser", "vendor", "projectFiles.js"),
            path.join(this.pluginRoot, "bridge", "browser", "vendor", "treeOperations.js"),
            path.join(this.pluginRoot, "bridge", "browser", "vendor", "saveState.js")
          ],
          getTextPayload: (operation, position) => getTextOperationPayload({
            mirrorPath: input.mirrorPath,
            transactionId: input.transactionId,
            intentDigest: input.intentDigest,
            operationIndex: operation.index ?? position
          }),
          beforeOperation: async (operation) => {
            const action = operation.action || operation.type;
            const binaryTarget = action === "replace-binary"
              || (action === "delete" && operation.mode === "binary");
            if (!binaryTarget || transaction.remoteProof?.transport === "git") return;
            await this.verifyRemoteBinaryOperationCurrent(input, operation);
          }
        });
      } catch (error) {
        const partialResults = Array.isArray(error?.partialResults) ? error.partialResults : [];
        const remoteMutationAttempted = Boolean(error?.remoteMutationAttempted || partialResults.length);
        let recovery = null;
        try {
          const failure = await this.capture({ ...input, transport: transaction.remoteProof?.transport }, "reconcile");
          recovery = await reconcileInterruptedTransaction({
            mirrorPath: input.mirrorPath,
            transactionId: input.transactionId,
            intentDigest: input.intentDigest,
            currentRoot: failure.root,
            currentZipPath: failure.snapshot.zipPath,
            partialResults,
            remoteMutationAttempted
          });
        } catch (recoveryError) {
          recovery = { recoveryError: recoveryError.message };
        }
        const persistedFailure = await persistWritebackFailure({
          mirrorPath: input.mirrorPath,
          transactionId: input.transactionId,
          stage: "browser-execution",
          error,
          remoteMutationAttempted
        }).catch(() => null);
        return {
          executed: false,
          remoteMutationAttempted,
          error: {
            code: error.code || "WRITEBACK_EXECUTION_FAILED",
            message: error.message,
            partialResults,
            failedOperation: error.failedOperation || null,
            persisted: Boolean(persistedFailure)
          },
          recovery
        };
      }

      try {
        await markWritebackExecuted({
          mirrorPath: input.mirrorPath,
          transactionId: input.transactionId,
          intentDigest: input.intentDigest,
          operationResults: execution.results
        });
        let post;
        let observedDigest;
        const attempts = 1;
        post = await this.capture({ ...input, transport: transaction.remoteProof?.transport }, "post-write");
        observedDigest = manifestDigest(filterSynchronizedManifest(post.manifest));
        if (observedDigest !== transaction.desiredDigest) {
          throw new Error("Complete post-write capture did not converge to the frozen desired digest.");
        }
        const convergenceLocal = await buildManifest(input.mirrorPath);
        if (manifestDigest(filterSynchronizedManifest(convergenceLocal)) !== transaction.localDigest) {
          const error = new Error("Synchronized local files changed during writeback; the remote result was retained for guarded recovery.");
          error.code = "LOCAL_SYNC_FILES_CHANGED_DURING_WRITEBACK";
          throw error;
        }
        const convergenceRoot = await this.buildMergedStage(input, post, {
          operations: [],
          conflicts: [],
          localRoot: input.mirrorPath
        });
        let checkpoint;
        try {
          checkpoint = await this.applyStagedTree({
            input,
            sourceRoot: convergenceRoot,
            expectedManifest: await buildManifest(convergenceRoot),
            expectedCurrentManifest: convergenceLocal,
            checkpointMessage: `Converge local mirror after verified writeback ${input.transactionId}`
          });
        } finally {
          await rm(path.dirname(convergenceRoot), { recursive: true, force: true });
        }
        const verification = await verifyWritebackTransaction({
          mirrorPath: input.mirrorPath,
          transactionId: input.transactionId,
          postWriteZipPath: post.snapshot.zipPath,
          postWriteRoot: post.root
        });
        return {
          executed: true,
          execution,
          postSnapshot: post.snapshot,
          verification,
          postWriteAttempts: attempts,
          observedDigest,
          checkpoint
        };
      } catch (error) {
        let recovery = null;
        try {
          const failure = await this.capture({ ...input, transport: transaction.remoteProof?.transport }, "reconcile");
          recovery = await reconcileInterruptedTransaction({
            mirrorPath: input.mirrorPath,
            transactionId: input.transactionId,
            intentDigest: input.intentDigest,
            currentRoot: failure.root,
            currentZipPath: failure.snapshot.zipPath
          });
          recovery.snapshot = failure.snapshot;
        } catch (recoveryError) {
          recovery = { recoveryError: recoveryError.message };
        }
        const persistedFailure = await persistWritebackFailure({
          mirrorPath: input.mirrorPath,
          transactionId: input.transactionId,
          stage: "post-write-finalization",
          error,
          remoteMutationAttempted: true
        }).catch(() => null);
        return {
          executed: false,
          remoteMutationAttempted: true,
          error: { code: error.code || "POST_WRITE_FINALIZATION_FAILED", message: error.message, persisted: Boolean(persistedFailure) },
          recovery
        };
      } finally {
        await this.edge.releaseTransactionPage();
        await this.edge.close();
      }
    });
  }

  async listConflicts(rawInput) {
    const input = await this.normalizeInput(rawInput);
    return listManagedSyncConflicts(input.mirrorPath);
  }

  async getConflict(rawInput) {
    const input = await this.normalizeInput(rawInput);
    return getManagedSyncConflict(input.mirrorPath, input.conflictId);
  }

  async resolveConflictPath(rawInput) {
    return this.withSyncLease(rawInput, async (input) => {
      const conflict = await getManagedSyncConflict(input.mirrorPath, input.conflictId);
      assertManagedSyncConflictEditable(conflict);
      const filePath = safeManagedProjectPath(input.mirrorPath, input.filePath).relative;
      if (!(conflict.conflicts || []).some((item) => item.path === filePath)) throw new Error("Path is not part of this conflict.");
      const decision = input.decision;
      if (!["keep-local", "keep-remote", "delete", "manual"].includes(decision)) throw new Error("Invalid conflict decision.");
      if (decision === "manual" && !MANUAL_CONFLICT_TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
        const error = new Error("Binary conflicts cannot use manual text resolution.");
        error.code = "CONFLICT_DECISION_INVALID";
        error.statusCode = 400;
        throw error;
      }
      if (decision === "manual" && typeof input.content !== "string") throw new Error("Manual resolution requires text content.");
      let reviewProof = decision === "manual" && input.content === conflict.manualText?.[filePath] ? conflict.reviewProofs?.[filePath] || null : null;
      if (input.reviewDecisions !== undefined) {
        const evidence = conflict.conflicts.find((item) => item.path === filePath)?.text;
        if (!/\.(tex|ltx)$/i.test(filePath) || !evidence || ![evidence.baseline, evidence.local, evidence.remote].every((value) => typeof value === "string")) throw new Error("Three-way review evidence is unavailable.");
        if (!Array.isArray(input.reviewDecisions)) throw new Error("Invalid review decisions.");
        const analysis = mergeLatexThreeWay({ filePath, ...evidence });
        const resolved = resolveLatexThreeWayReview(analysis, input.reviewDecisions);
        if (decision !== "manual" || resolved !== input.content) throw new Error("Review text differs from the frozen three-way decisions.");
        reviewProof = { schemaVersion: 1, inputDigest: crypto.createHash("sha256").update(JSON.stringify(evidence)).digest("hex"), decisions: input.reviewDecisions, resultDigest: crypto.createHash("sha256").update(resolved).digest("hex") };
      }
      return updateManagedSyncConflict(input.mirrorPath, input.conflictId, (current) => {
        assertManagedSyncConflictEditable(current);
        const decisions = { ...(current.decisions || {}), [filePath]: decision };
        const manualText = { ...(current.manualText || {}) };
        if (decision === "manual") manualText[filePath] = input.content;
        else delete manualText[filePath];
        current.decisions = decisions;
        current.manualText = manualText;
        current.reviewProofs = { ...(current.reviewProofs || {}), [filePath]: reviewProof };
        current.status = (current.conflicts || []).every((item) => decisions[item.path]) ? "resolved" : "open";
        return current;
      }, { expectedVersion: conflict.version });
    }, "conflict");
  }

  async resolveConflict(rawInput) {
    const input = await this.normalizeInput(rawInput);
    let conflict = await getManagedSyncConflict(input.mirrorPath, input.conflictId);
    for (const [filePath, decision] of Object.entries(input.decisions || {})) {
      conflict = await this.resolveConflictPath({
        ...input,
        filePath,
        decision,
        content: input.manualText?.[filePath]
      });
    }
    if ((conflict.conflicts || []).some((item) => !conflict.decisions?.[item.path])) {
      throw new Error("Every conflict path requires an explicit decision.");
    }
    return conflict;
  }

  async supersedeConflict(rawInput) {
    return this.withSyncLease(rawInput, async (input) => {
      assertManagedConflictId(input.conflictId);
      const conflict = await getManagedSyncConflict(input.mirrorPath, input.conflictId);
      if (!["open", "resolved"].includes(String(conflict.status || "").toLowerCase())) {
        const error = new Error("Conflict is no longer actionable.");
        error.code = "CONFLICT_NOT_ACTIONABLE";
        throw error;
      }
      return updateManagedSyncConflict(input.mirrorPath, input.conflictId, (current) => ({
        ...current,
        status: "superseded",
        supersededAt: new Date().toISOString(),
        supersededReason: String(input.reason || "conflict-evidence-stale").slice(0, 200)
      }), { expectedVersion: conflict.version });
    }, "conflict");
  }

  async applyConflict(rawInput) {
    return this.withSyncLease(rawInput, async (input) => {
      assertManagedConflictId(input.conflictId);
      const conflict = await getManagedSyncConflict(input.mirrorPath, input.conflictId);
      assertManagedSyncConflictEditable(conflict);
      if (conflict.status !== "resolved") throw new Error("Every conflict decision must be resolved before apply.");
      if ((conflict.conflicts || []).some((item) => !conflict.decisions?.[item.path])) {
        throw new Error("Every conflict path requires an explicit decision.");
      }
      if (!conflict.localSnapshotId || !conflict.localRoot) {
        const error = new Error("Legacy conflict has no immutable local snapshot; refresh and merge again.");
        error.code = "CONFLICT_LOCAL_SNAPSHOT_MISSING";
        throw error;
      }
      const frozenLocal = await new SnapshotStore(input.mirrorPath).get(conflict.localSnapshotId);
      if (path.resolve(frozenLocal.treeRoot) !== path.resolve(conflict.localRoot) || frozenLocal.digest !== conflict.localDigest) {
        const error = new Error("Conflict local snapshot failed integrity verification.");
        error.code = "CONFLICT_LOCAL_SNAPSHOT_INVALID";
        throw error;
      }
      const currentLocalManifest = await buildManifest(input.mirrorPath);
      const currentLocalDigest = manifestDigest(currentLocalManifest);
      if (currentLocalDigest !== conflict.localDigest) {
        const error = new Error("Local files changed after the conflict was captured; refresh and merge again without overwriting later edits.");
        error.code = "CONFLICT_LOCAL_CHANGED";
        throw error;
      }
      const remote = await this.capture(input, "refresh");
      if (manifestDigest(filterSynchronizedManifest(remote.manifest)) !== conflict.remoteDigest) {
        const error = new Error("Overleaf changed after the conflict was captured; refresh and merge again.");
        error.code = "CONFLICT_REMOTE_CHANGED";
        throw error;
      }
      const plan = {
        operations: conflict.operations || [],
        conflicts: conflict.conflicts || [],
        localRoot: frozenLocal.treeRoot
      };
      const stagingRoot = await this.buildMergedStage(input, remote, plan, conflict.decisions, conflict.manualText || {});
      try {
        const desiredManifest = await buildManifest(stagingRoot);
        const checkpoint = await this.applyStagedTree({
          input,
          sourceRoot: stagingRoot,
          expectedManifest: desiredManifest,
          expectedCurrentManifest: frozenLocal.manifest,
          checkpointMessage: input.message || `Resolve Overleaf conflict ${input.conflictId}`
        });
        const state = await readState(input.mirrorPath);
        state.baseline = {
          manifest: remote.manifest,
          digest: conflict.remoteDigest,
          zipPath: remote.snapshot.zipPath
        };
        state.baselineManifest = remote.manifest;
        await writeState(input.mirrorPath, state);
        const applied = await updateManagedSyncConflict(input.mirrorPath, input.conflictId, (current) => {
          if (current.status !== "resolved") throw new Error("Conflict changed before it could be applied.");
          current.status = "applied";
          current.appliedAt = new Date().toISOString();
          current.checkpoint = checkpoint.commit || checkpoint;
          current.appliedManifest = filterSynchronizedManifest(desiredManifest);
          current.appliedDigest = manifestDigest(current.appliedManifest);
          current.appliedRemoteSnapshot = {
            zipPath: remote.snapshot.zipPath,
            capturedAt: remote.snapshot.capturedAt,
            digest: manifestDigest(remote.manifest)
          };
          return current;
        }, { expectedVersion: conflict.version });
        await retireManagedSyncConflicts(input.mirrorPath, {
          projectId: input.projectId,
          appliedConflict: applied,
          reason: "reconciled-by-applied-conflict"
        });
        return { applied: true, conflict: applied, checkpoint };
      } finally {
        await rm(path.dirname(stagingRoot), { recursive: true, force: true });
      }
    }, "conflict");
  }

  async both(rawInput) {
    return this.withSyncLease(rawInput, async (input) => {
      const remote = await this.capture(input, "pre-write");
      const pulled = await this.pullCaptured(input, remote);
      if (pulled.status === "conflict") return pulled;
      const prepared = await this.prepareCommitCaptured(input, remote);
      if (prepared.status === "conflict") return { operation: "both", status: "conflict", pulled, conflict: prepared.conflict };
      return { operation: "both", pulled, prepared, execution: "awaiting-explicit-execute" };
    });
  }

  async restoreToOverleaf(rawInput) {
    const input = await this.normalizeInput(rawInput);
    const restored = await this.workspaces.restoreLocal({
      projectQuery: input.projectId,
      commit: input.targetCommit,
      userConfirmedRestore: true,
      message: `Restore complete local tree to ${input.targetCommit}`
    });
    const prepared = await this.prepareCommit(input);
    return { restoredLocally: true, restored, prepared, execution: "awaiting-explicit-execute" };
  }
}
