import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { statePaths } from "../core/tree-state.mjs";

const transactionUpdateQueues = new Map();

async function withTransactionFileLock(transactionFile, callback) {
  const lockFile = `${transactionFile}.lock`;
  await mkdir(path.dirname(lockFile), { recursive: true });
  let handle;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      handle = await open(lockFile, "wx");
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        const info = await stat(lockFile);
        if (Date.now() - info.mtimeMs > 60_000) await rm(lockFile, { force: true });
      } catch (inspectError) {
        if (inspectError.code !== "ENOENT") throw inspectError;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  if (!handle) throw new Error("Timed out acquiring the transaction update lock.");
  try {
    await handle.writeFile(`${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`);
    return await callback();
  } finally {
    await handle.close();
    await rm(lockFile, { force: true });
  }
}

function assertTransactionId(transactionId) {
  if (!/^[0-9a-f-]{36}$/i.test(transactionId)) {
    throw new Error("Invalid write-back transaction ID.");
  }
}

export function transactionPaths(mirrorPath, transactionId = null) {
  const state = statePaths(mirrorPath);
  const directory = path.join(state.stateDirectory, "transactions");
  return {
    directory,
    file: transactionId ? path.join(directory, transactionId + ".json") : null
  };
}

async function writeTransactionFile(mirrorPath, transaction) {
  assertTransactionId(transaction.id);
  const paths = transactionPaths(mirrorPath, transaction.id);
  await mkdir(paths.directory, { recursive: true });
  const temporary = paths.file + "." + randomUUID() + ".tmp";
  await writeFile(temporary, JSON.stringify(transaction, null, 2) + "\n", "utf8");
  await rename(temporary, paths.file);
  return transaction;
}

export async function createTransaction(mirrorPath, input) {
  const now = new Date().toISOString();
  const transaction = {
    ...input,
    id: input.id || randomUUID(),
    version: 1,
    createdAt: now,
    updatedAt: now
  };
  return writeTransactionFile(mirrorPath, transaction);
}

export async function readTransaction(mirrorPath, transactionId) {
  assertTransactionId(transactionId);
  const paths = transactionPaths(mirrorPath, transactionId);
  return JSON.parse(await readFile(paths.file, "utf8"));
}

export async function updateTransaction(mirrorPath, transactionId, updater) {
  const options = arguments.length >= 4 ? (arguments[3] || {}) : {};
  const queueKey = transactionPaths(mirrorPath, transactionId).file;
  const previous = transactionUpdateQueues.get(queueKey) || Promise.resolve();
  const operation = previous.catch(() => {}).then(() => withTransactionFileLock(queueKey, async () => {
      const current = await readTransaction(mirrorPath, transactionId);
      if (options.expectedVersion !== undefined && current.version !== options.expectedVersion) {
        const error = new Error("Transaction version no longer matches the expected version.");
        error.code = "TRANSACTION_VERSION_CONFLICT";
        error.expectedVersion = options.expectedVersion;
        error.currentVersion = current.version;
        throw error;
      }
      const replacement = await updater(structuredClone(current));
      if (!replacement || replacement.id !== current.id) {
        throw new Error("Transaction updater returned an invalid replacement.");
      }
      replacement.version = current.version + 1;
      replacement.updatedAt = new Date().toISOString();
      return writeTransactionFile(mirrorPath, replacement);
    }));
  transactionUpdateQueues.set(queueKey, operation);
  try {
    return await operation;
  } finally {
    if (transactionUpdateQueues.get(queueKey) === operation) {
      transactionUpdateQueues.delete(queueKey);
    }
  }
}
