import { mkdir } from "node:fs/promises";
import { retainProjectArchive } from "../workspace/content-store.mjs";
import path from "node:path";
import {
  buildManifest,
  manifestDigest,
  readState,
  statePaths,
  writeState
} from "../core/tree-state.mjs";
import {
  appendLedgerRecord,
  createWritebackRecord,
  readLedger
} from "../core/recovery-ledger.mjs";
import {
  readTransaction,
  updateTransaction
} from "./transaction-store.mjs";
import { filterSynchronizedManifest } from "../core/sync-path-policy.mjs";

export async function markWritebackExecuted({
  mirrorPath,
  transactionId,
  intentDigest,
  operationResults
}) {
  return updateTransaction(mirrorPath, transactionId, (transaction) => {
    if (transaction.status !== "prepared") {
      throw new Error("Only a prepared transaction can be marked executed.");
    }
    if (transaction.intentDigest !== intentDigest) {
      throw new Error("Execution result does not match the reviewed intent digest.");
    }
    if (!Array.isArray(operationResults) ||
        operationResults.length !== transaction.operations.length ||
        operationResults.some((item, index) =>
          item.index !== index || item.ok !== true || item.path !== transaction.operations[index].path)) {
      throw new Error("Browser operation results are incomplete or out of order.");
    }
    transaction.status = "executed";
    transaction.executedAt = new Date().toISOString();
    transaction.operationResults = operationResults;
    return transaction;
  });
}

export async function verifyWritebackTransaction({
  mirrorPath,
  transactionId,
  postWriteRoot,
  postWriteZipPath
}) {
  let transaction = await readTransaction(mirrorPath, transactionId);
  if (!["executed", "finalizing"].includes(transaction.status)) {
    throw new Error("Transaction must be executed or finalizing before post-write verification.");
  }

  const completeObservedManifest = await buildManifest(postWriteRoot);
  const observedManifest = filterSynchronizedManifest(completeObservedManifest);
  const observedDigest = manifestDigest(observedManifest);
  const stateLocation = statePaths(mirrorPath);
  await mkdir(stateLocation.snapshotsDirectory, { recursive: true });

  if (observedDigest !== transaction.desiredDigest) {
    const failedZipPath = path.join(
      stateLocation.snapshotsDirectory,
      "failed-post-write-" + transaction.id + ".zip"
    );
    await retainProjectArchive(path.resolve(postWriteZipPath), failedZipPath);
    await updateTransaction(mirrorPath, transactionId, (current) => {
      current.status = "verification-failed";
      current.observedDigest = observedDigest;
      current.failedPostWriteZipPath = failedZipPath;
      current.verificationFailedAt = new Date().toISOString();
      return current;
    });
    const error = new Error("Full post-write project manifest does not match the reviewed desired manifest.");
    error.code = "POST_WRITE_VERIFICATION_FAILED";
    error.expectedDigest = transaction.desiredDigest;
    error.actualDigest = observedDigest;
    throw error;
  }

  const postWriteSnapshot = path.join(
    stateLocation.snapshotsDirectory,
    "post-write-" + transaction.id + ".zip"
  );
  await retainProjectArchive(path.resolve(postWriteZipPath), postWriteSnapshot);
  const state = await readState(mirrorPath);
  let ledgerRecord = transaction.finalizeLedgerRecord;
  if (!ledgerRecord) {
    ledgerRecord = createWritebackRecord({
      kind: transaction.kind,
      projectId: state.projectId,
      beforeRemote: transaction.remoteManifest,
      afterRemote: observedManifest,
      operations: transaction.operations.map((operation) => ({
        path: operation.path,
        type: operation.after == null ? "delete" : "write",
        before: operation.before,
        after: operation.after
      })),
      preWriteZipPath: transaction.preWriteZipPath,
      postWriteZipPath: postWriteSnapshot
    });
    transaction = await updateTransaction(mirrorPath, transactionId, (current) => {
      if (current.status !== "executed") throw new Error("Transaction changed before finalization began.");
      current.status = "finalizing";
      current.finalizingAt = new Date().toISOString();
      current.finalizeLedgerRecord = ledgerRecord;
      current.observedDigest = observedDigest;
      current.postWriteZipPath = postWriteSnapshot;
      return current;
    });
  }
  const ledger = await readLedger(mirrorPath);
  if (!ledger.some((record) => record.id === ledgerRecord.id)) {
    await appendLedgerRecord(mirrorPath, ledgerRecord);
  }

  state.baseline = {
    manifest: completeObservedManifest,
    digest: manifestDigest(completeObservedManifest),
    zipPath: postWriteSnapshot
  };
  state.lastVerifiedWriteback = ledgerRecord.id;
  await writeState(mirrorPath, state);

  const verified = await updateTransaction(mirrorPath, transactionId, (current) => {
    if (current.status !== "finalizing") throw new Error("Transaction is not in the recoverable finalizing state.");
    current.status = "verified";
    current.verifiedAt = new Date().toISOString();
    current.observedDigest = observedDigest;
    current.postWriteZipPath = postWriteSnapshot;
    current.ledgerRecordId = ledgerRecord.id;
    return current;
  });
  return {
    transactionId,
    status: verified.status,
    observedDigest,
    postWriteZipPath: postWriteSnapshot,
    ledgerRecordId: ledgerRecord.id
  };
}
