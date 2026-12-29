import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildManifest, manifestDigest, readState } from "../core/tree-state.mjs";
import { readLedger } from "../core/recovery-ledger.mjs";
import { cacheSize } from "./cache-size.mjs";
import { DraftStore } from "./draft-store.mjs";
import { EditLeaseManager } from "./edit-lease.mjs";
import { GitHistory } from "./git-history.mjs";
import { ProjectRegistry } from "./registry.mjs";

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function safeProjectFile(mirrorPath, relativePath) {
  const normalized = String(relativePath || "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.split("/").some((segment) => !segment || segment === "..")) {
    throw new Error("Invalid project file path.");
  }
  if ([".git", ".overleaf-sync", ".overleaf-preview"].includes(normalized.split("/")[0])) {
    throw new Error("Reserved local state cannot be edited.");
  }
  const root = path.resolve(mirrorPath);
  const candidate = path.resolve(root, ...normalized.split("/"));
  if (!candidate.startsWith(root + path.sep)) throw new Error("Project file path escaped the mirror.");
  return { normalized, candidate };
}

const TEXT_EXTENSIONS = new Set([
  ".bib", ".cfg", ".cls", ".csv", ".json", ".md", ".sty", ".tex", ".txt", ".yaml", ".yml"
]);

async function walkProjectTree(root, current = root, output = []) {
  const entries = await readdir(current, { withFileTypes: true });
  entries.sort((left, right) => {
    if (left.isDirectory() !== right.isDirectory()) return left.isDirectory() ? -1 : 1;
    return left.name.localeCompare(right.name);
  });
  for (const entry of entries) {
    if ([".git", ".overleaf-sync", ".overleaf-preview", "node_modules"].includes(entry.name)) continue;
    const fullPath = path.join(current, entry.name);
    const relativePath = path.relative(root, fullPath).split(path.sep).join("/");
    if (entry.isDirectory()) {
      output.push({ path: relativePath, name: entry.name, kind: "directory" });
      await walkProjectTree(root, fullPath, output);
    } else if (entry.isFile()) {
      const info = await stat(fullPath);
      output.push({
        path: relativePath,
        name: entry.name,
        kind: "file",
        bytes: info.size,
        text: TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
      });
    }
  }
  return output;
}

export class WorkspaceService {
  constructor({ registry = null, git = null, leases = null, drafts = null } = {}) {
    this.registry = registry || new ProjectRegistry();
    this.git = git || new GitHistory();
    this.leases = leases || new EditLeaseManager();
    this.drafts = drafts || new DraftStore();
  }

  async adoptMirror({ mirrorPath, projectId = null, origin = null, name = null, aliases = [] }) {
    const state = await readState(mirrorPath);
    const resolvedProjectId = projectId || state.projectId;
    await this.git.ensureRepository(mirrorPath, { initialMessage: "Initialize Overleaf mirror baseline" });
    return this.registry.register({
      projectId: resolvedProjectId,
      origin: origin || state.origin || "https://cn.overleaf.com",
      mirrorPath,
      name: name || resolvedProjectId,
      aliases,
      rootFile: state.preview?.rootFile || null,
      engine: state.preview?.engine || null
    });
  }

  async listProjects() { return this.registry.list(); }
  async resolveProject(query) { return this.registry.resolve(query); }
  async selectProject(projectId) { return this.registry.select(projectId); }
  async updateProjectCompileSettings(projectId, settings) { return this.registry.updateCompileSettings(projectId, settings); }

  async fileTree(projectQuery = "") {
    const project = await this.registry.resolve(projectQuery);
    return { projectId: project.projectId, files: await walkProjectTree(project.mirrorPath) };
  }

  async readText({ projectQuery = "", filePath }) {
    const project = await this.registry.resolve(projectQuery);
    const safe = safeProjectFile(project.mirrorPath, filePath);
    if (!TEXT_EXTENSIONS.has(path.extname(safe.normalized).toLowerCase())) {
      const error = new Error("The selected file is not supported by the text editor.");
      error.code = "EDITOR_BINARY_FILE";
      throw error;
    }
    const content = await readFile(safe.candidate, "utf8");
    if (Buffer.byteLength(content, "utf8") > 4 * 1024 * 1024) {
      const error = new Error("Text file exceeds the 4 MiB editor limit.");
      error.code = "EDITOR_FILE_TOO_LARGE";
      throw error;
    }
    return { path: safe.normalized, content, sha256: sha256(Buffer.from(content, "utf8")) };
  }

  async projectStatus(projectQuery = "") {
    const project = await this.registry.resolve(projectQuery);
    const state = await readState(project.mirrorPath);
    const localManifest = await buildManifest(project.mirrorPath);
    const [git, lease, drafts, cache] = await Promise.all([
      this.git.status(project.mirrorPath),
      this.leases.read(project.mirrorPath),
      this.drafts.list(project.mirrorPath),
      cacheSize(project.mirrorPath)
    ]);
    return {
      project,
      baseline: state.baseline,
      localDigest: manifestDigest(localManifest),
      localMatchesBaseline: Boolean(state.baseline?.digest) && manifestDigest(localManifest) === state.baseline.digest,
      git,
      lease,
      drafts,
      cache,
      lastVerifiedWriteback: state.lastVerifiedWriteback
    };
  }

  async beginEdit({ projectQuery = "", owner, sessionId = randomUUID() }) {
    const project = await this.registry.resolve(projectQuery);
    const digest = manifestDigest(await buildManifest(project.mirrorPath));
    const lease = await this.leases.acquire(project.mirrorPath, { owner, sessionId, baselineDigest: digest });
    return { project, lease };
  }

  async saveDraft({ projectQuery = "", sessionId, filePath, content, baseSha256 = null }) {
    const project = await this.registry.resolve(projectQuery);
    await this.leases.assert(project.mirrorPath, { owner: "human", sessionId });
    const safe = safeProjectFile(project.mirrorPath, filePath);
    const draft = await this.drafts.save(project.mirrorPath, {
      sessionId,
      filePath: safe.normalized,
      content,
      baseSha256
    });
    const lease = await this.leases.update(project.mirrorPath, { owner: "human", sessionId, dirty: true });
    return { draft, lease };
  }

  async saveText({ projectQuery = "", sessionId, filePath, content, message = null }) {
    const project = await this.registry.resolve(projectQuery);
    const lease = await this.leases.assert(project.mirrorPath, { owner: "human", sessionId });
    const currentDigest = manifestDigest(await buildManifest(project.mirrorPath));
    if (currentDigest !== lease.baselineDigest) {
      const error = new Error("Project files changed outside the human edit lease; reload or merge before saving.");
      error.code = "EXTERNAL_PROJECT_CHANGE";
      error.expectedDigest = lease.baselineDigest;
      error.actualDigest = currentDigest;
      throw error;
    }
    const safe = safeProjectFile(project.mirrorPath, filePath);
    await mkdir(path.dirname(safe.candidate), { recursive: true });
    const temporary = `${safe.candidate}.${randomUUID()}.tmp`;
    await writeFile(temporary, String(content), "utf8");
    await rename(temporary, safe.candidate);
    const checkpoint = await this.git.checkpoint(project.mirrorPath, {
      message: message || `Manual save: ${safe.normalized}`,
      source: "human"
    });
    await this.drafts.remove(project.mirrorPath, safe.normalized);
    const nextDigest = manifestDigest(await buildManifest(project.mirrorPath));
    const nextLease = await this.leases.update(project.mirrorPath, {
      owner: "human",
      sessionId,
      dirty: false,
      baselineDigest: nextDigest
    });
    return { path: safe.normalized, sha256: sha256(Buffer.from(String(content), "utf8")), checkpoint, lease: nextLease };
  }

  async finishEdit({ projectQuery = "", owner, sessionId, message = null, discardDirty = false }) {
    const project = await this.registry.resolve(projectQuery);
    await this.leases.assert(project.mirrorPath, { owner, sessionId });
    let checkpoint = null;
    if (owner === "codex") {
      checkpoint = await this.git.checkpoint(project.mirrorPath, {
        message: message || "Codex editing checkpoint",
        source: "codex"
      });
    }
    const released = await this.leases.release(project.mirrorPath, { owner, sessionId, discardDirty });
    return { checkpoint, released };
  }

  async createCheckpoint({ projectQuery = "", message, source = "manual" }) {
    const project = await this.registry.resolve(projectQuery);
    return this.git.checkpoint(project.mirrorPath, { message, source });
  }

  async history({ projectQuery = "", limit = 100 }) {
    const project = await this.registry.resolve(projectQuery);
    const [commits, ledger] = await Promise.all([
      this.git.list(project.mirrorPath, limit),
      readLedger(project.mirrorPath)
    ]);
    const state = await readState(project.mirrorPath);
    let remoteHistory = null;
    try { remoteHistory = JSON.parse(await readFile(state.history.indexPath, "utf8")); } catch {}
    const events = [
      ...commits.map((commit) => ({ type: "git-commit", createdAt: commit.createdAt, ...commit })),
      ...ledger.map((record) => ({ type: record.kind || "writeback", createdAt: record.createdAt, ...record }))
    ].sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
    return { project, events, remoteHistory };
  }

  async showCommit({ projectQuery = "", commit }) {
    const project = await this.registry.resolve(projectQuery);
    return this.git.show(project.mirrorPath, commit);
  }

  async diffCommits({ projectQuery = "", fromCommit, toCommit = "HEAD" }) {
    const project = await this.registry.resolve(projectQuery);
    return this.git.diff(project.mirrorPath, fromCommit, toCommit);
  }

  async restoreLocal({ projectQuery = "", commit, userConfirmedRestore, message = null }) {
    if (userConfirmedRestore !== true) throw new Error("Explicit local restore confirmation is required.");
    const project = await this.registry.resolve(projectQuery);
    const lease = await this.leases.read(project.mirrorPath);
    if (lease.state !== "idle") {
      const error = new Error("Local restore requires an idle edit lease.");
      error.code = "EDIT_LEASE_BUSY";
      error.lease = lease;
      throw error;
    }
    return this.git.restoreTree(project.mirrorPath, { commit, message });
  }
}
