import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function ownershipLost(message) {
  const error = new Error(message);
  error.code = "FILE_LOCK_OWNERSHIP_LOST";
  return error;
}

async function staleLock(lockPath, staleAfterMs) {
  try {
    const [raw, info] = await Promise.all([readFile(lockPath, "utf8").catch(() => ""), stat(lockPath)]);
    const record = raw ? JSON.parse(raw) : null;
    if (record?.pid && !processIsAlive(record.pid)) return true;
    return !record?.pid && Date.now() - info.mtimeMs > staleAfterMs;
  } catch (error) {
    if (error.code === "ENOENT") return true;
    return false;
  }
}

export async function acquireFileLock(targetPath, { timeoutMs = 5000, staleAfterMs = 30000, persistent = false, metadata = {} } = {}) {
  const lockPath = `${path.resolve(targetPath)}.lock`;
  await mkdir(path.dirname(lockPath), { recursive: true });
  const started = Date.now();
  const ownerId = randomUUID();
  while (Date.now() - started <= timeoutMs) {
    let handle;
    try {
      handle = await open(lockPath, "wx");
      const record = { schemaVersion: 1, ownerId, pid: process.pid, acquiredAt: new Date().toISOString(), persistent, ...metadata };
      await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
      let released = false;
      async function readOwnedRecord() {
        let current;
        try {
          current = JSON.parse(await readFile(lockPath, "utf8"));
        } catch (error) {
          if (error.code === "ENOENT") throw ownershipLost("File lock disappeared.");
          throw error;
        }
        if (current.ownerId !== ownerId) throw ownershipLost("File lock ownership changed.");
        return current;
      }
      return {
        lockPath,
        ownerId,
        async release() {
          if (released) return;
          released = true;
          await handle.close().catch(() => {});
          try {
            const current = JSON.parse(await readFile(lockPath, "utf8"));
            if (current.ownerId === ownerId) await rm(lockPath, { force: true });
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        },
        async verifyOwnership() {
          if (released) return false;
          await readOwnedRecord();
          return true;
        },
        async heartbeat(extra = {}) {
          if (released) return false;
          const current = await readOwnedRecord();
          await writeFile(lockPath, `${JSON.stringify({ ...current, ...extra, heartbeatAt: new Date().toISOString() })}\n`, "utf8");
          return true;
        }
      };
    } catch (error) {
      await handle?.close().catch(() => {});
      if (error.code !== "EEXIST") throw error;
      if (await staleLock(lockPath, staleAfterMs)) {
        await rm(lockPath, { force: true }).catch(() => {});
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }
  const error = new Error(persistent ? "Workbench service is already running." : "Timed out acquiring a cross-process file lock.");
  error.code = persistent ? "SERVICE_ALREADY_RUNNING" : "FILE_LOCK_TIMEOUT";
  throw error;
}
