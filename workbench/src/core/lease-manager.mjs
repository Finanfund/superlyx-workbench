import { randomBytes, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { readJson, withFileGuard, writeJsonAtomic } from "./atomic-json.mjs";
import { validateProjectId } from "./identifiers.mjs";

const OWNERS = new Set(["human", "codex", "sync", "conflict"]);
const CLIENT_MANAGED_OWNERS = new Set(["human", "codex"]);
const MAX_HEARTBEAT_INTERVAL_MS = 30000;

export function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function idleLease(extra = {}) {
  return { state: "idle", owner: null, dirty: false, ...extra };
}

export function publicLease(lease) {
  if (!lease || lease.state === "idle") return lease || idleLease();
  const { leaseToken, pid, ...view } = lease;
  return view;
}

export class LeaseManager {
  constructor({ runtimeRoot, serviceInstanceId = randomUUID(), staleAfterMs = 120000 }) {
    this.runtimeRoot = path.resolve(runtimeRoot);
    this.serviceInstanceId = serviceInstanceId;
    this.staleAfterMs = staleAfterMs;
  }

  leasePath(projectId) {
    validateProjectId(projectId);
    return path.join(this.runtimeRoot, "projects", projectId, "lease.json");
  }

  debugLeasePath(projectId) {
    validateProjectId(projectId);
    return path.join(this.runtimeRoot, "projects", projectId, "debug-leases.json");
  }

  #staleReason(current, now = Date.now()) {
    if (!current || current.state === "idle") return null;
    const updated = Date.parse(current.updatedAt || current.acquiredAt || "");
    if (current.schemaVersion >= 2 && current.clientManaged === true && Date.parse(current.expiresAt || "") <= now) return "client-expired";
    if (current.clientManaged !== true && current.serviceInstanceId !== this.serviceInstanceId && Number.isFinite(updated) && now - updated > this.staleAfterMs) return "service-stale";
    if (current.schemaVersion !== 2 && !processIsAlive(current.pid)) return "legacy-process-exited";
    return null;
  }

  async #readWithinGuard(projectId) {
    const target = this.leasePath(projectId);
    const current = await readJson(target, idleLease());
    const recoveredReason = this.#staleReason(current);
    if (!recoveredReason) return current;
    await rm(target, { force: true });
    return idleLease({
      recoveredStaleLease: true,
      recoveredOwner: current.owner,
      recoveredLeaseId: current.leaseId || null,
      recoveredReason
    });
  }

  #assertLease(current, { owner, sessionId }) {
    if (current.owner !== owner || current.sessionId !== sessionId || current.serviceInstanceId !== this.serviceInstanceId) {
      const error = new Error("Operation does not own the active project lease.");
      error.code = "LEASE_MISMATCH";
      error.lease = publicLease(current);
      throw error;
    }
    return current;
  }

  async read(projectId) {
    const target = this.leasePath(projectId);
    const observed = await readJson(target, idleLease());
    if (!this.#staleReason(observed)) return observed;
    return withFileGuard(target, () => this.#readWithinGuard(projectId));
  }

  #heartbeatWithoutRenewal(current, { owner, sessionId, leaseId, whenDue }, now) {
    if (current.state === "idle" || (owner && current.owner !== owner) || (leaseId && current.leaseId !== leaseId)) {
      return { updated: false };
    }
    const sameService = current.serviceInstanceId === this.serviceInstanceId;
    if (current.clientManaged ? !sessionId || current.sessionId !== sessionId : !sameService) {
      return { updated: false };
    }
    if (whenDue && sameService) {
      const lastRenewedAt = current.clientManaged
        ? Date.parse(current.expiresAt) - this.staleAfterMs
        : Date.parse(current.updatedAt);
      const age = now - lastRenewedAt;
      const interval = Math.min(MAX_HEARTBEAT_INTERVAL_MS, this.staleAfterMs / 4);
      if (age >= 0 && age < interval) return { updated: false, lease: publicLease(current) };
    }
    return null;
  }

  async heartbeat(projectId, options = {}) {
    const target = this.leasePath(projectId);
    if (options.whenDue) {
      // Read the current lease without creating a guard file. Recover stale
      // leases and recheck any renewal under the guard before modifying it.
      const observed = await readJson(target, idleLease());
      const now = Date.now();
      if (!this.#staleReason(observed, now)) {
        const result = this.#heartbeatWithoutRenewal(observed, options, now);
        if (result) return result;
      }
    }
    return withFileGuard(target, async () => {
      const current = await this.#readWithinGuard(projectId);
      const now = Date.now();
      const result = this.#heartbeatWithoutRenewal(current, options, now);
      if (result) return result;
      if (current.clientManaged) {
        current.serviceInstanceId = this.serviceInstanceId;
        current.expiresAt = new Date(now + this.staleAfterMs).toISOString();
      }
      current.updatedAt = new Date(now).toISOString();
      await writeJsonAtomic(target, current);
      return { updated: true, lease: publicLease(current) };
    });
  }

  async acquire(projectId, { owner, sessionId = randomUUID(), baselineDigest = null, baselineProvider = null, purpose = null }) {
    if (!OWNERS.has(owner)) throw new Error("Invalid lease owner.");
    const target = this.leasePath(projectId);
    return withFileGuard(target, async () => {
      const current = await this.#readWithinGuard(projectId);
      if (current.state !== "idle") {
        const error = new Error("Project already has an active lease.");
        error.code = "LEASE_BUSY";
        error.lease = publicLease(current);
        throw error;
      }
      const acquiredBaseline = baselineProvider ? await baselineProvider() : baselineDigest;
      const now = new Date();
      const clientManaged = CLIENT_MANAGED_OWNERS.has(owner);
      const lease = {
        schemaVersion: 2,
        state: `${owner}-active`,
        owner,
        mode: "write",
        purpose,
        leaseId: randomUUID(),
        leaseToken: randomBytes(32).toString("hex"),
        sessionId,
        serviceInstanceId: this.serviceInstanceId,
        pid: process.pid,
        clientManaged,
        baselineDigest: acquiredBaseline,
        dirty: false,
        acquiredAt: now.toISOString(),
        updatedAt: now.toISOString(),
        expiresAt: clientManaged ? new Date(now.getTime() + this.staleAfterMs).toISOString() : null
      };
      await writeJsonAtomic(target, lease);
      return publicLease(lease);
    });
  }

  async runIfIdle(projectId, callback) {
    const target = this.leasePath(projectId);
    return withFileGuard(target, async () => {
      const current = await this.#readWithinGuard(projectId);
      if (current.state !== "idle") return { executed: false, lease: publicLease(current) };
      return { executed: true, value: await callback() };
    });
  }

  async assert(projectId, { owner, sessionId }) {
    const current = await this.read(projectId);
    return this.#assertLease(current, { owner, sessionId });
  }

  async update(projectId, { owner, sessionId, dirty, baselineDigest = undefined }) {
    const target = this.leasePath(projectId);
    return withFileGuard(target, async () => {
      const current = this.#assertLease(await this.#readWithinGuard(projectId), { owner, sessionId });
      current.dirty = Boolean(dirty);
      if (baselineDigest !== undefined) current.baselineDigest = baselineDigest;
      current.updatedAt = new Date().toISOString();
      if (current.clientManaged) current.expiresAt = new Date(Date.now() + this.staleAfterMs).toISOString();
      await writeJsonAtomic(target, current);
      return publicLease(current);
    });
  }

  async release(projectId, { owner, sessionId, discardDirty = false }) {
    const target = this.leasePath(projectId);
    return withFileGuard(target, async () => {
      const current = this.#assertLease(await this.#readWithinGuard(projectId), { owner, sessionId });
      if (current.dirty && !discardDirty) {
        const error = new Error("Dirty lease must be saved or explicitly discarded.");
        error.code = "LEASE_DIRTY";
        throw error;
      }
      await rm(target, { force: true });
      return { released: true, owner, sessionId };
    });
  }

  async releaseIfMatches(projectId, { owner, sessionId, leaseId }) {
    if (!leaseId) throw new Error("Exact leaseId is required.");
    const target = this.leasePath(projectId);
    return withFileGuard(target, async () => {
      const current = await this.#readWithinGuard(projectId);
      if (current.state === "idle" || current.owner !== owner || current.sessionId !== sessionId || current.leaseId !== leaseId) {
        return { released: false, lease: publicLease(current) };
      }
      await rm(target, { force: true });
      return { released: true, lease: publicLease(current) };
    });
  }

  async forceRelease(projectId, { expectedLeaseId = null } = {}) {
    const target = this.leasePath(projectId);
    const debugTarget = this.debugLeasePath(projectId);
    const leaseResult = await withFileGuard(target, async () => {
      const current = await this.#readWithinGuard(projectId);
      const currentLeaseId = current.state === "idle" ? null : current.leaseId;
      if (expectedLeaseId && currentLeaseId !== expectedLeaseId) {
        throw Object.assign(new Error("项目占用已变化，请重新读取当前状态后再解除。"), { code: "LEASE_CHANGED", statusCode: 409 });
      }
      const released = current.state !== "idle";
      if (released) await rm(target, { force: true });
      return { released, lease: publicLease(current) };
    });
    const debugResult = await withFileGuard(debugTarget, async () => {
      const state = await readJson(debugTarget, { schemaVersion: 1, leases: {} });
      const leases = Object.values(state.leases || {}).map(publicLease);
      if (expectedLeaseId && !leaseResult.released && !leases.some((lease) => lease.leaseId === expectedLeaseId)) {
        throw Object.assign(new Error("项目调试占用已变化，请重新读取当前状态后再解除。"), { code: "LEASE_CHANGED", statusCode: 409 });
      }
      if (leases.length) await rm(debugTarget, { force: true });
      return { released: leases.length > 0, leases };
    });
    return {
      released: leaseResult.released || debugResult.released,
      lease: leaseResult.lease,
      debugLeases: debugResult.leases
    };
  }

  async readDebug(projectId) {
    const target = this.debugLeasePath(projectId);
    return withFileGuard(target, async () => {
      const state = await readJson(target, { schemaVersion: 1, leases: {} });
      const now = Date.now();
      let changed = false;
      for (const [sessionId, lease] of Object.entries(state.leases || {})) {
        if (Date.parse(lease.expiresAt || "") <= now) {
          delete state.leases[sessionId];
          changed = true;
        }
      }
      if (changed) await writeJsonAtomic(target, state);
      return Object.values(state.leases || {}).map(publicLease);
    });
  }

  async acquireDebug(projectId, { sessionId, purpose = "conflict-inspection" }) {
    if (!sessionId) throw new Error("Debug lease requires an authenticated client session.");
    const target = this.debugLeasePath(projectId);
    return withFileGuard(target, async () => {
      const state = await readJson(target, { schemaVersion: 1, leases: {} });
      const now = new Date();
      const lease = {
        schemaVersion: 1,
        state: "debug-active",
        owner: "debug",
        mode: "read",
        purpose,
        leaseId: randomUUID(),
        sessionId,
        acquiredAt: now.toISOString(),
        updatedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + this.staleAfterMs).toISOString()
      };
      state.leases[sessionId] = lease;
      await writeJsonAtomic(target, state);
      return lease;
    });
  }

  async heartbeatDebug(projectId, { sessionId }) {
    const target = this.debugLeasePath(projectId);
    return withFileGuard(target, async () => {
      const state = await readJson(target, { schemaVersion: 1, leases: {} });
      const lease = state.leases?.[sessionId];
      if (!lease) throw Object.assign(new Error("Debug lease is not active."), { code: "LEASE_MISMATCH" });
      lease.updatedAt = new Date().toISOString();
      lease.expiresAt = new Date(Date.now() + this.staleAfterMs).toISOString();
      await writeJsonAtomic(target, state);
      return lease;
    });
  }

  async releaseDebug(projectId, { sessionId }) {
    const target = this.debugLeasePath(projectId);
    return withFileGuard(target, async () => {
      const state = await readJson(target, { schemaVersion: 1, leases: {} });
      const released = Boolean(state.leases?.[sessionId]);
      delete state.leases?.[sessionId];
      await writeJsonAtomic(target, state);
      return { released, owner: "debug", sessionId };
    });
  }
}
