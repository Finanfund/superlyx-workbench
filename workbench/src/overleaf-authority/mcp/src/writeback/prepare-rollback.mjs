import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { retainProjectArchive } from "../workspace/content-store.mjs";
import path from "node:path";
import { extractZipSafely } from "../bridge/safe-extract.mjs";
import {
  buildManifest,
  manifestDigest,
  planThreeWayMerge,
  readState,
  statePaths
} from "../core/tree-state.mjs";
import { readLedger } from "../core/recovery-ledger.mjs";
import {
  buildBrowserOperations,
  transactionIntentDigest
} from "./prepare-transaction.mjs";
import { createTransaction } from "./transaction-store.mjs";
import { filterSynchronizedManifest } from "../core/sync-path-policy.mjs";

export async function prepareRollbackTransaction({
  mirrorPath,
  ledgerRecordId,
  currentRemoteRoot,
  currentRemoteZipPath,
  entityMap,
  userConfirmedRollback
}) {
  if (userConfirmedRollback !== true) {
    const error = new Error("An explicit user rollback confirmation is required.");
    error.code = "ROLLBACK_CONFIRMATION_REQUIRED";
    throw error;
  }

  const records = await readLedger(mirrorPath);
  const record = records.find((candidate) => candidate.id === ledgerRecordId);
  if (!record) {
    throw new Error("Recovery ledger record was not found.");
  }
  if (!record.beforeRemoteManifest || !record.afterRemoteManifest) {
    throw new Error("Recovery ledger record does not contain complete manifests.");
  }

  const state = await readState(mirrorPath);
  const transactionId = randomUUID();
  const locations = statePaths(mirrorPath);
  const recoveryDirectory = path.join(
    locations.stateDirectory,
    "recovery",
    transactionId
  );
  const targetRoot = path.join(recoveryDirectory, "target");
  await mkdir(targetRoot, { recursive: true });
  await extractZipSafely(record.preWriteZipPath, targetRoot);
  const targetManifest = filterSynchronizedManifest(await buildManifest(targetRoot));
  if (manifestDigest(targetManifest) !== record.beforeRemoteDigest) {
    throw new Error("Retained pre-write ZIP does not match its recovery ledger digest.");
  }

  const remoteRoot = path.resolve(currentRemoteRoot);
  const currentRemoteManifest = filterSynchronizedManifest(await buildManifest(remoteRoot));
  const plan = planThreeWayMerge(
    record.afterRemoteManifest,
    record.beforeRemoteManifest,
    currentRemoteManifest
  );
  const preRollbackZipPath = path.join(
    locations.snapshotsDirectory,
    "pre-rollback-" + transactionId + ".zip"
  );
  await mkdir(locations.snapshotsDirectory, { recursive: true });
  await retainProjectArchive(path.resolve(currentRemoteZipPath), preRollbackZipPath);

  const operations = plan.canApply
    ? buildBrowserOperations({
        changes: plan.operations,
        entityMap,
        sourceRoot: targetRoot,
        remoteRoot
      })
    : [];
  const transaction = {
    id: transactionId,
    kind: "rollback",
    status: plan.canApply ? "prepared" : "conflicted",
    projectId: state.projectId,
    mirrorPath: path.resolve(mirrorPath),
    remoteRoot,
    sourceRoot: targetRoot,
    sourceDigest: manifestDigest(targetManifest),
    preWriteZipPath: preRollbackZipPath,
    parentLedgerRecordId: ledgerRecordId,
    baselineDigest: record.afterRemoteDigest,
    localDigest: manifestDigest(targetManifest),
    remoteDigest: manifestDigest(currentRemoteManifest),
    desiredDigest: plan.canApply ? manifestDigest(plan.desiredManifest) : null,
    desiredManifest: plan.desiredManifest,
    operations,
    conflicts: plan.conflicts,
    remoteOnlyChanges: plan.remoteChanges.filter(
      (remoteChange) => !plan.changedOnBothSides.includes(remoteChange.path)
    ),
    converged: plan.converged,
    userConfirmedRollback: true,
    automatic: manifestDigest(currentRemoteManifest) === record.afterRemoteDigest
  };
  transaction.intentDigest = transactionIntentDigest(transaction);
  const saved = await createTransaction(mirrorPath, transaction);
  return {
    transactionId: saved.id,
    status: saved.status,
    automatic: saved.automatic,
    intentDigest: saved.intentDigest,
    desiredDigest: saved.desiredDigest,
    operations: saved.operations,
    conflicts: saved.conflicts,
    preRollbackZipPath
  };
}
