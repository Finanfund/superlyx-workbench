import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, chmod, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { readJson, writeJsonAtomic } from "./atomic-json.mjs";

const STATE_VERSION = 1;
const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000;

function hashCapability(capability) {
  return createHash("sha256").update(String(capability)).digest("hex");
}

function publicLaunch(record) {
  if (!record) return null;
  const { capabilityHash, contextFilePath, processId, ...view } = record;
  return view;
}

function confinedContextPath(contextRoot, candidate) {
  const root = path.resolve(contextRoot);
  const resolved = path.resolve(String(candidate || ""));
  const relative = path.relative(root, resolved);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return resolved;
}

async function removeContextFile(contextRoot, candidate) {
  const confined = confinedContextPath(contextRoot, candidate);
  if (confined) await rm(confined, { force: true });
}

export class NativeLaunchStore {
  #savedLaunches = "{}";
  #saveQueue = Promise.resolve();

  constructor({ runtimeRoot, ttlMs = DEFAULT_TTL_MS } = {}) {
    this.runtimeRoot = path.resolve(runtimeRoot);
    this.statePath = path.join(this.runtimeRoot, "native-launches.json");
    this.contextRoot = path.join(this.runtimeRoot, "native-context");
    this.ttlMs = ttlMs;
    this.loaded = false;
    this.records = new Map();
  }

  async #load() {
    if (this.loaded) return;
    const state = await readJson(this.statePath, { schemaVersion: STATE_VERSION, launches: {} });
    if (this.loaded) return;
    if (state?.schemaVersion !== STATE_VERSION || typeof state.launches !== "object") {
      throw new Error("Unsupported native launch state schema.");
    }
    this.records = new Map(Object.entries(state.launches));
    this.#savedLaunches = JSON.stringify(state.launches);
    this.loaded = true;
    await this.#expire();
  }

  #save() {
    const operation = this.#saveQueue.catch(() => {}).then(async () => {
      const launches = JSON.stringify(Object.fromEntries(this.records));
      if (launches === this.#savedLaunches) return;
      await writeJsonAtomic(this.statePath, { schemaVersion: STATE_VERSION, launches: JSON.parse(launches) });
      this.#savedLaunches = launches;
    });
    this.#saveQueue = operation;
    return operation;
  }

  async #expire() {
    const now = Date.now();
    let changed = false;
    for (const [launchId, record] of this.records) {
      if (Date.parse(record.expiresAt || "") > now) continue;
      this.records.delete(launchId);
      await removeContextFile(this.contextRoot, record.contextFilePath);
      changed = true;
    }
    if (changed) await this.#save();
  }

  async create({ projectId, sessionId, leaseId, baselineDigest, mode, baseUrl = null, canonicalLyxPath, rootTexFile, engine, expectedTexLiveVersion }) {
    await this.#load();
    const launchId = randomUUID();
    const capability = randomBytes(32).toString("hex");
    const issuedAt = new Date();
    const expiresAt = new Date(issuedAt.getTime() + this.ttlMs);
    const contextFilePath = path.join(this.contextRoot, `${launchId}.json`);
    const context = { schema: "lyx-workbench/native-launch/v1", schemaVersion: 1, baseUrl, projectId, launchId, canonicalLyxPath };
    await mkdir(this.contextRoot, { recursive: true });
    await writeFile(contextFilePath, `${JSON.stringify(context, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await chmod(contextFilePath, 0o600).catch(() => {});
    const record = {
      schemaVersion: 1,
      launchId,
      projectId,
      sessionId,
      leaseId,
      baselineDigest,
      mode,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      capabilityHash: hashCapability(capability),
      contextFilePath
    };
    this.records.set(launchId, record);
    try {
      await this.#save();
    } catch (error) {
      this.records.delete(launchId);
      await rm(contextFilePath, { force: true });
      throw error;
    }
    return { internal: record, public: publicLaunch(record), capability };
  }

  async setProcessId(launchId, processId) {
    await this.#load();
    const normalizedProcessId = Number(processId);
    if (!Number.isInteger(normalizedProcessId) || normalizedProcessId <= 0) throw new Error("Native launch processId must be a positive integer.");
    const record = this.records.get(String(launchId));
    if (!record) throw Object.assign(new Error("Native launch is missing or expired."), { code: "NATIVE_LAUNCH_EXPIRED", statusCode: 401 });
    const previousProcessId = record.processId;
    record.processId = normalizedProcessId;
    try {
      await this.#save();
    } catch (error) {
      if (previousProcessId === undefined) delete record.processId;
      else record.processId = previousProcessId;
      throw error;
    }
    return record;
  }

  async get(launchId) {
    await this.#load();
    await this.#expire();
    return this.records.get(String(launchId)) || null;
  }

  async list() {
    await this.#load();
    await this.#expire();
    return [...this.records.values()].map((record) => ({ ...record }));
  }

  // Managed editors retain the launch URL, even when the dashboard starts
  // a replacement service with port 0. Reuse only a live local context.
  async preferredLoopbackPort() {
    const launches = (await this.list()).sort((a, b) => Date.parse(b.issuedAt) - Date.parse(a.issuedAt));
    for (const launch of launches) {
      if (!Number.isInteger(launch.processId) || launch.processId <= 0) continue;
      const file = confinedContextPath(this.contextRoot, launch.contextFilePath);
      if (!file) continue;
      const context = await readJson(file, null).catch(() => null);
      if (context?.schema !== "lyx-workbench/native-launch/v1"
          || context.launchId !== launch.launchId || context.projectId !== launch.projectId) continue;
      const port = Number(/^http:\/\/127\.0\.0\.1:(\d{4,5})$/.exec(context.baseUrl)?.[1]);
      if (port >= 1024 && port <= 65535 && port !== 32180) return port;
    }
    return 0;
  }

  async cleanup({ maxEntries = 256 } = {}) {
    await this.#load();
    await this.#expire();
    const active = new Set([...this.records.values()].map((record) => confinedContextPath(this.contextRoot, record.contextFilePath)).filter(Boolean));
    const entries = await readdir(this.contextRoot).catch(() => []);
    for (const entry of entries.slice(0, Math.max(1, maxEntries))) {
      if (!entry.endsWith(".json")) continue;
      const candidate = path.resolve(this.contextRoot, entry);
      if (!active.has(candidate)) await rm(candidate, { force: true });
    }
    for (const [launchId, record] of this.records) {
      await access(record.contextFilePath).catch(() => this.records.delete(launchId));
    }
    await this.#save();
  }

  async authorize(launchId, capability) {
    const record = await this.get(launchId);
    if (!record) throw Object.assign(new Error("Native launch is missing or expired."), { code: "NATIVE_LAUNCH_EXPIRED", statusCode: 401 });
    if (!capability) throw Object.assign(new Error("Native launch capability is required."), { code: "NATIVE_CAPABILITY_REQUIRED", statusCode: 401 });
    if (hashCapability(capability) !== record.capabilityHash) {
      throw Object.assign(new Error("Native launch capability was rejected."), { code: "NATIVE_CAPABILITY_REJECTED", statusCode: 403 });
    }
    // A running editor proves its identity with the capability, not its PID,
    // which can be reused. Keep active sessions alive beyond the initial TTL.
    const now = Date.now();
    if (Date.parse(record.expiresAt) - now <= this.ttlMs / 2) {
      record.expiresAt = new Date(now + this.ttlMs).toISOString();
      await this.#save();
    }
    return record;
  }

  async assertSession(launchId, { projectId, sessionId, leaseId = null } = {}) {
    const record = await this.get(launchId);
    if (!record || record.projectId !== projectId || record.sessionId !== sessionId || (leaseId && record.leaseId !== leaseId)) {
      throw Object.assign(new Error("Native launch does not belong to the current project session."), { code: "NATIVE_LAUNCH_MISMATCH", statusCode: 409 });
    }
    return record;
  }

  async revoke(launchId) {
    await this.#load();
    const record = this.records.get(String(launchId));
    if (!record) return { revoked: false };
    this.records.delete(String(launchId));
    await removeContextFile(this.contextRoot, record.contextFilePath);
    await this.#save();
    return { revoked: true, launchId: record.launchId };
  }

  async revokeForSession(sessionId) {
    await this.#load();
    const revoked = [];
    for (const [launchId, record] of this.records) {
      if (record.sessionId !== sessionId) continue;
      this.records.delete(launchId);
      await removeContextFile(this.contextRoot, record.contextFilePath);
      revoked.push(launchId);
    }
    if (revoked.length) await this.#save();
    return revoked;
  }

  async revokeForLease(projectId, leaseId) {
    await this.#load();
    const revoked = [];
    for (const [launchId, record] of this.records) {
      if (record.projectId !== projectId || record.leaseId !== leaseId) continue;
      this.records.delete(launchId);
      await removeContextFile(this.contextRoot, record.contextFilePath);
      revoked.push(launchId);
    }
    if (revoked.length) await this.#save();
    return revoked;
  }

  async revokeForProject(projectId) {
    await this.#load();
    const revoked = [];
    for (const [launchId, record] of this.records) {
      if (record.projectId !== projectId) continue;
      this.records.delete(launchId);
      await removeContextFile(this.contextRoot, record.contextFilePath);
      revoked.push(launchId);
    }
    if (revoked.length) await this.#save();
    return revoked;
  }

  async revokeAll() {
    await this.#load();
    for (const record of this.records.values()) await removeContextFile(this.contextRoot, record.contextFilePath);
    const count = this.records.size;
    this.records.clear();
    if (count) await this.#save();
    return { revoked: count };
  }

  public(record) {
    return publicLaunch(record);
  }
}
