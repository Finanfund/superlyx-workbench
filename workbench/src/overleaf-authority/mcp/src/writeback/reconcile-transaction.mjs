import { mkdir } from "node:fs/promises";
import { retainProjectArchive } from "../workspace/content-store.mjs";
import path from "node:path";
import { buildManifest, manifestDigest } from "../core/tree-state.mjs";
import { filterSynchronizedManifest } from "../core/sync-path-policy.mjs";
import { readTransaction, transactionPaths, updateTransaction } from "./transaction-store.mjs";

function indexManifest(manifest) {
  const files = manifest?.files ?? manifest ?? {};
  if (Array.isArray(files)) return new Map(files.map((file) => [file.path, file]));
  return new Map(Object.entries(files).map(([pathname, file]) => [pathname, { path: pathname, ...file }]));
}

function sameFile(left, right) {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return (left.kind ?? null) === (right.kind ?? null)
    && left.sha256 === right.sha256
    && (left.size ?? left.bytes ?? null) === (right.size ?? right.bytes ?? null);
}

export function classifyInterruptedWriteback({ beforeManifest, desiredManifest, currentManifest }) {
  const before = indexManifest(beforeManifest);
  const desired = indexManifest(desiredManifest);
  const current = indexManifest(currentManifest);
  const paths = [...new Set([...before.keys(), ...desired.keys(), ...current.keys()])].sort();
  const applied = [];
  const pending = [];
  const preservedRemoteOnly = [];
  const conflicts = [];

  for (const filePath of paths) {
    const oldFile = before.get(filePath);
    const wantedFile = desired.get(filePath);
    const remoteFile = current.get(filePath);
    const localChanged = !sameFile(oldFile, wantedFile);
    const remoteChanged = !sameFile(oldFile, remoteFile);

    if (!localChanged && remoteChanged) {
      preservedRemoteOnly.push(filePath);
    } else if (localChanged && sameFile(remoteFile, wantedFile)) {
      applied.push(filePath);
    } else if (localChanged && !remoteChanged) {
      pending.push(filePath);
    } else if (localChanged && remoteChanged) {
      conflicts.push(filePath);
    }
  }

  return {
    state: conflicts.length
      ? "conflicted"
      : pending.length && applied.length
        ? "partial"
        : pending.length
          ? "no-change"
          : "complete",
    applied,
    pending,
    preservedRemoteOnly,
    conflicts,
  };
}

/**
 * Reconciles a writeback whose Browser result was lost. The caller supplies
 * the freshly built current manifest and immutable ZIP. No new remote write is
 * performed here.
 */
export async function reconcileInterruptedTransaction({
  mirrorPath,
  transactionId,
  intentDigest,
  currentRoot,
  currentZipPath,
  partialResults = [],
  remoteMutationAttempted = false,
}) {
  if (!mirrorPath || !transactionId || !intentDigest || !currentRoot || !currentZipPath) {
    throw new Error("mirrorPath, transactionId, intentDigest, currentRoot and currentZipPath are required");
  }
  const transaction = await readTransaction(mirrorPath, transactionId);
  if (transaction.intentDigest !== intentDigest) throw new Error("Interrupted recovery intent digest does not match the frozen transaction.");
  if (!["prepared", "executed", "recovery-required"].includes(transaction.status)) {
    throw new Error(`Transaction status cannot be reconciled: ${transaction.status}`);
  }
  const currentManifest = filterSynchronizedManifest(await buildManifest(currentRoot));
  const currentDigest = manifestDigest(currentManifest);
  const beforeDigest = transaction.remoteDigest ?? transaction.sourceDigest;
  const desiredDigest = transaction.desiredDigest;
  const successfulPartialResults = partialResults.filter((result) => result?.ok || result?.status === "executed");
  const successfulIds = new Set(successfulPartialResults.map((result) => result.id).filter(Boolean));
  const successfulPaths = new Set(successfulPartialResults.map((result) => result.path).filter(Boolean));

  if (currentDigest === beforeDigest) {
    if (remoteMutationAttempted || successfulPartialResults.length) {
      const retainedDirectory = path.join(transactionPaths(mirrorPath, transactionId).directory, `${transactionId}.reconciliation`);
      await mkdir(retainedDirectory, { recursive: true });
      const retainedZip = path.join(retainedDirectory, `remote-${Date.now()}.zip`);
      await retainProjectArchive(currentZipPath, retainedZip);
      const appliedOperationIds = transaction.operations
        .filter((operation) => successfulIds.has(operation.id) || successfulPaths.has(operation.path))
        .map((operation) => operation.id);
      const pendingOperationIds = transaction.operations
        .filter((operation) => !appliedOperationIds.includes(operation.id))
        .map((operation) => operation.id);
      return updateTransaction(mirrorPath, transactionId, (current) => ({
        ...current,
        status: "interrupted-partial",
        reconciledAt: new Date().toISOString(),
        reconciliation: {
          state: successfulPartialResults.length ? "partial-entity-only" : "mutation-attempted-unrepresented",
          currentDigest,
          retainedZip,
          applied: [...successfulPaths].sort(),
          pending: transaction.operations.filter((operation) => pendingOperationIds.includes(operation.id)).map((operation) => operation.path),
          appliedOperationIds,
          pendingOperationIds,
          requiresUserDecision: true,
          nextAction: "prepare-new-transaction-from-current-remote-after-user-confirmation",
        },
      }), { expectedVersion: transaction.version });
    }
    return updateTransaction(mirrorPath, transactionId, (current) => ({
      ...current,
      status: "aborted-no-change",
      reconciledAt: new Date().toISOString(),
      reconciliation: { state: "no-change", currentDigest },
    }), { expectedVersion: transaction.version });
  }

  const classification = classifyInterruptedWriteback({
    beforeManifest: transaction.remoteManifest,
    desiredManifest: transaction.desiredManifest,
    currentManifest,
  });
  const retainedDirectory = path.join(transactionPaths(mirrorPath, transactionId).directory, `${transactionId}.reconciliation`);
  await mkdir(retainedDirectory, { recursive: true });
  const retainedZip = path.join(retainedDirectory, `remote-${Date.now()}.zip`);
  await retainProjectArchive(currentZipPath, retainedZip);
  const appliedOperationIds = transaction.operations
    .filter((operation) => classification.applied.includes(operation.path) || successfulIds.has(operation.id) || successfulPaths.has(operation.path))
    .map((operation) => operation.id);
  const pendingOperationIds = transaction.operations
    .filter((operation) => classification.pending.includes(operation.path) && !appliedOperationIds.includes(operation.id))
    .map((operation) => operation.id);

  return updateTransaction(mirrorPath, transactionId, (current) => ({
    ...current,
    status: classification.state === "complete" && currentDigest === desiredDigest
      ? "executed"
      : classification.state === "conflicted"
        ? "recovery-conflicted"
        : "interrupted-partial",
    reconciledAt: new Date().toISOString(),
    reconciliation: {
      ...classification,
      currentDigest,
      retainedZip,
      appliedOperationIds,
      pendingOperationIds,
      canVerifyAsDesired: currentDigest === desiredDigest,
      requiresUserDecision: classification.state !== "complete",
      nextAction: classification.state === "complete"
        ? "verify-current-snapshot"
        : classification.state === "conflicted"
          ? "resolve-conflicts-with-user"
          : "prepare-new-transaction-from-current-remote-after-user-confirmation",
    },
  }), { expectedVersion: transaction.version });
}
