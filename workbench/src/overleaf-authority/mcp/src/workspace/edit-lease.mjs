import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { statePaths } from "../core/tree-state.mjs";

const OWNERS = new Set(["human", "codex", "sync", "conflict"]);
const leaseQueues = new Map();

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    return null;
  }
}

function leaseIsStale(lease) {
  const alive = processIsAlive(lease.pid);
  if (alive === false) return true;
  if (alive === true) return false;
  const updated = Date.parse(lease.updatedAt || lease.acquiredAt || "");
  return Number.isFinite(updated) && Date.now() - updated > 60 * 60 * 1000;
}

async function withLeaseGuard(target, callback) {
  const previous = leaseQueues.get(target) || Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    const guard = `${target}.guard`;
    await mkdir(path.dirname(guard), { recursive: true });
    let handle;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      try {
        handle = await open(guard, "wx");
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        try {
          const info = await stat(guard);
          if (Date.now() - info.mtimeMs > 30_000) await rm(guard, { force: true });
        } catch (inspectError) {
          if (inspectError.code !== "ENOENT") throw inspectError;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    if (!handle) throw new Error("Timed out acquiring the cooperative edit lease guard.");
    try {
      await handle.writeFile(`${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`);
      return await callback();
    } finally {
      await handle.close();
      await rm(guard, { force: true });
    }
  });
  leaseQueues.set(target, operation);
  try {
    return await operation;
  } finally {
    if (leaseQueues.get(target) === operation) leaseQueues.delete(target);
  }
}

export class EditLeaseManager {
  constructor() {
    this.serviceInstanceId = randomUUID();
  }

  leasePath(mirrorPath) {
    return path.join(statePaths(mirrorPath).stateDirectory, "edit-lease.json");
  }

  async read(mirrorPath) {
    try {
      return JSON.parse(await readFile(this.leasePath(mirrorPath), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return { state: "idle", owner: null, dirty: false };
      throw error;
    }
  }

  async write(mirrorPath, lease) {
    const target = this.leasePath(mirrorPath);
    await mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(lease, null, 2)}\n`, "utf8");
    await rename(temporary, target);
    return lease;
  }

  async acquire(mirrorPath, { owner, sessionId = randomUUID(), baselineDigest }) {
    if (!OWNERS.has(owner)) throw new Error("Invalid edit lease owner.");
    const target = this.leasePath(mirrorPath);
    return withLeaseGuard(target, async () => {
      const current = await this.read(mirrorPath);
      if (current.state !== "idle" && leaseIsStale(current)) {
        await rm(target, { force: true });
        current.state = "idle";
        current.owner = null;
      }
      if (current.state !== "idle") {
        const error = new Error("The project already has an active edit lease.");
        error.code = "EDIT_LEASE_BUSY";
        error.lease = current;
        throw error;
      }
      const now = new Date().toISOString();
      return this.write(mirrorPath, {
        version: 1,
        state: owner === "sync" ? "syncing" : owner === "conflict" ? "conflict" : `${owner}-editing`,
        owner,
        sessionId,
        serviceInstanceId: this.serviceInstanceId,
        pid: process.pid,
        dirty: false,
        baselineDigest,
        acquiredAt: now,
        updatedAt: now
      });
    });
  }

  async assert(mirrorPath, { owner, sessionId }) {
    const current = await this.read(mirrorPath);
    if (current.owner !== owner || current.sessionId !== sessionId || current.serviceInstanceId !== this.serviceInstanceId) {
      const error = new Error("The requested operation does not own the current edit lease.");
      error.code = "EDIT_LEASE_MISMATCH";
      error.lease = current;
      throw error;
    }
    return current;
  }

  async update(mirrorPath, { owner, sessionId, dirty, baselineDigest = undefined }) {
    const target = this.leasePath(mirrorPath);
    return withLeaseGuard(target, async () => {
      const current = await this.assert(mirrorPath, { owner, sessionId });
      current.dirty = Boolean(dirty);
      current.state = owner === "sync" ? "syncing" : owner === "conflict" ? "conflict" : current.dirty ? `${owner}-dirty` : `${owner}-editing`;
      if (baselineDigest !== undefined) current.baselineDigest = baselineDigest;
      current.updatedAt = new Date().toISOString();
      return this.write(mirrorPath, current);
    });
  }

  async release(mirrorPath, { owner, sessionId, discardDirty = false }) {
    const target = this.leasePath(mirrorPath);
    return withLeaseGuard(target, async () => {
      const current = await this.assert(mirrorPath, { owner, sessionId });
      if (current.dirty && !discardDirty) {
        const error = new Error("Dirty edits must be saved or explicitly discarded before releasing the lease.");
        error.code = "EDIT_LEASE_DIRTY";
        throw error;
      }
      await rm(target, { force: true });
      return { released: true, owner, sessionId };
    });
  }
}
