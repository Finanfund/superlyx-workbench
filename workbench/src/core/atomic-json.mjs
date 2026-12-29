import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { acquireFileLock } from "./file-lock.mjs";

const localQueues = new Map();
const TRANSIENT_RENAME_ERRORS = new Set(["EACCES", "EBUSY", "EMFILE", "ENFILE", "EPERM"]);

export async function renameWithTransientRetry(operation, { attempts = 10, initialDelayMs = 15, maximumDelayMs = 250 } = {}) {
  let delayMs = initialDelayMs;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!TRANSIENT_RENAME_ERRORS.has(error?.code) || attempt === attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(maximumDelayMs, Math.max(delayMs + 1, delayMs * 2));
    }
  }
}

async function withLocalQueue(key, callback) {
  const previous = localQueues.get(key) || Promise.resolve();
  const operation = previous.catch(() => {}).then(callback);
  localQueues.set(key, operation);
  try {
    return await operation;
  } finally {
    if (localQueues.get(key) === operation) localQueues.delete(key);
  }
}

export async function withFileGuard(filePath, callback) {
  const target = path.resolve(filePath);
  return withLocalQueue(target, async () => {
    const lock = await acquireFileLock(target);
    try {
      return await callback();
    } finally {
      await lock.release();
    }
  });
}

export async function readJson(filePath, fallback = undefined) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" && fallback !== undefined) {
      return typeof fallback === "function" ? fallback() : structuredClone(fallback);
    }
    throw error;
  }
}

export async function writeJsonAtomic(filePath, value, { backupPath = null } = {}) {
  const target = path.resolve(filePath);
  await mkdir(path.dirname(target), { recursive: true });
  if (backupPath) {
    try {
      await copyFile(target, backupPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  let installed = false;
  try {
    await renameWithTransientRetry(() => rename(temporary, target));
    installed = true;
  } finally {
    if (!installed) await rm(temporary, { force: true }).catch(() => {});
  }
  return value;
}

export async function mutateJson(filePath, fallback, mutate, options = {}) {
  return withFileGuard(filePath, async () => {
    const current = await readJson(filePath, fallback);
    const result = await mutate(current);
    const next = result === undefined ? current : result;
    await writeJsonAtomic(filePath, next, options);
    return next;
  });
}
