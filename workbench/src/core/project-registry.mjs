import { randomUUID } from "node:crypto";
import { mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { mutateJson, readJson } from "./atomic-json.mjs";
import { normalizeRelativeTexPath, validateProjectId } from "./identifiers.mjs";

const SYNC_MODES = new Set(["save", "manual"]);
const ENGINES = new Set(["pdflatex", "xelatex", "lualatex"]);
export const ADAPTIVE_PREVIEW_ENGINE = "adaptive";
export const PREVIEW_ENGINES = Object.freeze([...ENGINES, ADAPTIVE_PREVIEW_ENGINE]);

function emptyRegistry() {
  return { schemaVersion: 1, activeProjectId: null, projects: {}, closedProjects: {} };
}

function normalizePath(input, field) {
  if (!input) throw new Error(`${field} is required.`);
  const target = path.resolve(String(input));
  if (!path.isAbsolute(target)) throw new Error(`${field} must be absolute.`);
  return target;
}

function samePath(left, right) {
  return path.resolve(left).toLocaleLowerCase("en-US") === path.resolve(right).toLocaleLowerCase("en-US");
}

function inside(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function duplicateRoot(message, conflictingProjectId = null) {
  const error = new Error(message);
  error.code = "DUPLICATE_PROJECT_ROOT";
  error.statusCode = 409;
  error.conflictingProjectId = conflictingProjectId;
  return error;
}

async function assertRootsAvailable(registry, projectId, canonicalLyxPath, publishRoot) {
  for (const existing of Object.values(registry.projects)) {
    if (existing.projectId === projectId) continue;
    const existingCanonical = await realpath(existing.canonicalLyxPath).catch(() => path.resolve(existing.canonicalLyxPath));
    const existingPublish = await realpath(existing.publishRoot).catch(() => path.resolve(existing.publishRoot));
    if (samePath(existingCanonical, canonicalLyxPath)) throw duplicateRoot("Canonical LyX file is already registered by another project.", existing.projectId);
    if (samePath(existingPublish, publishRoot)) throw duplicateRoot("Publish mirror is already registered by another project.", existing.projectId);
  }
  for (const existing of Object.values(registry.closedProjects)) {
    const sameCanonical = samePath(existing.canonicalLyxPath, canonicalLyxPath);
    const samePublish = samePath(existing.publishRoot, publishRoot);
    if (existing.projectId === projectId && (!sameCanonical || !samePublish)) {
      throw duplicateRoot("Closed project ID is already registered with different roots.", existing.projectId);
    }
    if (existing.projectId !== projectId && (sameCanonical || samePublish)) {
      throw duplicateRoot("Canonical LyX file or publish mirror is already registered by a closed project.", existing.projectId);
    }
  }
}

async function assertFile(filePath, field) {
  const info = await stat(filePath);
  if (!info.isFile()) throw new Error(`${field} must reference a file.`);
}

async function assertDirectory(directory, field) {
  const info = await stat(directory);
  if (!info.isDirectory()) throw new Error(`${field} must reference a directory.`);
}

function validateRegistry(registry) {
  if (registry?.schemaVersion !== 1 || typeof registry.projects !== "object" || registry.projects === null) {
    throw new Error("Unsupported Workbench project registry schema.");
  }
  if (!registry.closedProjects || typeof registry.closedProjects !== "object") registry.closedProjects = {};
  for (const project of [...Object.values(registry.projects), ...Object.values(registry.closedProjects)]) {
    if (project.syncMode === undefined) project.syncMode = "manual";
    if (project.syncMode === "timed") project.syncMode = "manual";
    delete project.authoringBuildIntervalMs;
    if (!SYNC_MODES.has(project.syncMode)) throw new Error("Unsupported project authoring mode.");
  }
  return registry;
}

function validatePreviewEngine(engine) {
  if (engine !== null && !PREVIEW_ENGINES.includes(engine)) throw new Error("Unsupported preview compiler.");
}

export class ProjectRegistry {
  constructor({ runtimeRoot }) {
    this.runtimeRoot = path.resolve(runtimeRoot);
    this.filePath = path.join(this.runtimeRoot, "projects.json");
    this.backupPath = path.join(this.runtimeRoot, "projects.previous.json");
  }

  async read() {
    return validateRegistry(await readJson(this.filePath, emptyRegistry));
  }

  async register(input) {
    let projectId = validateProjectId(input.projectId || randomUUID());
    let canonicalLyxPath = normalizePath(input.canonicalLyxPath, "canonicalLyxPath");
    let publishRoot = normalizePath(input.publishRoot, "publishRoot");
    if (path.extname(canonicalLyxPath).toLowerCase() !== ".lyx") throw new Error("canonicalLyxPath must reference a .lyx file.");
    await assertFile(canonicalLyxPath, "canonicalLyxPath");
    await assertDirectory(publishRoot, "publishRoot");
    canonicalLyxPath = await realpath(canonicalLyxPath);
    publishRoot = await realpath(publishRoot);
    const authoringRoot = path.dirname(canonicalLyxPath);
    if (inside(publishRoot, authoringRoot) || inside(authoringRoot, publishRoot)) {
      throw duplicateRoot("Canonical LyX authoring root and publish mirror must be separate directories.");
    }
    const syncMode = input.syncMode || "manual";
    const engine = input.engine || "pdflatex";
    if (!SYNC_MODES.has(syncMode)) throw new Error("syncMode must be save or manual.");
    if (!ENGINES.has(engine)) throw new Error("Unsupported LaTeX engine.");
    if (Object.hasOwn(input, "previewEngine")) validatePreviewEngine(input.previewEngine);
    const registryBefore = await this.read();
    const closedMatch = !input.projectId
      ? Object.values(registryBefore.closedProjects).find((existing) => samePath(existing.canonicalLyxPath, canonicalLyxPath) && samePath(existing.publishRoot, publishRoot))
      : null;
    if (closedMatch) projectId = closedMatch.projectId;
    const dataRoot = path.join(this.runtimeRoot, "projects", projectId);
    if (inside(publishRoot, dataRoot) || inside(dataRoot, publishRoot) || inside(authoringRoot, dataRoot) || inside(dataRoot, authoringRoot)) {
      throw duplicateRoot("Project authoring, publish, and Workbench runtime roots must not overlap.");
    }
    await assertRootsAvailable(registryBefore, projectId, canonicalLyxPath, publishRoot);
    const remoteSnapshotRoot = path.join(dataRoot, "remote-snapshots");
    const project = {
      projectId,
      name: String(input.name || path.basename(canonicalLyxPath, ".lyx")).trim(),
      canonicalLyxPath,
      publishRoot,
      remoteSnapshotRoot,
      dataRoot,
      generatedRoot: path.join(dataRoot, "generated"),
      authoringSnapshotsRoot: path.join(dataRoot, "authoring-snapshots"),
      revisionsRoot: path.join(dataRoot, "revisions"),
      pdfRoot: path.join(dataRoot, "pdf"),
      stagingRoot: path.join(dataRoot, "staging"),
      rootTexFile: normalizeRelativeTexPath(input.rootTexFile || `${path.basename(canonicalLyxPath, ".lyx")}.tex`),
      engine,
      ...(Object.hasOwn(input, "previewEngine") ? { previewEngine: input.previewEngine } : {}),
      syncMode,
      authoringModeVersion: input.authoringModeVersion === 2 ? 2 : 0,
      overleafProjectId: input.overleafProjectId ? String(input.overleafProjectId) : null,
      lyxExecutable: input.lyxExecutable ? path.resolve(String(input.lyxExecutable)) : null,
      expectedTexLiveVersion: input.expectedTexLiveVersion ? String(input.expectedTexLiveVersion) : null,
      initialLyxReviewRequired: input.initialLyxReviewRequired === true
    };
    if (!project.name) throw new Error("Project name is required.");
    for (const directory of [project.dataRoot, project.generatedRoot, project.authoringSnapshotsRoot, project.revisionsRoot, project.pdfRoot, project.stagingRoot, project.remoteSnapshotRoot]) {
      await mkdir(directory, { recursive: true });
    }
    let saved;
    await mutateJson(this.filePath, emptyRegistry, async (registry) => {
      validateRegistry(registry);
      // Another registration may have committed since the preflight read.
      await assertRootsAvailable(registry, projectId, canonicalLyxPath, publishRoot);
      const previous = registry.projects[projectId] || registry.closedProjects[projectId] || {};
      const now = new Date().toISOString();
      saved = {
        ...previous,
        ...project,
        registeredAt: previous.registeredAt || now,
        updatedAt: now
      };
      delete saved.closedAt;
      delete registry.closedProjects[projectId];
      registry.projects[projectId] = saved;
      registry.activeProjectId = projectId;
      return registry;
    }, { backupPath: this.backupPath });
    return saved;
  }

  async list() {
    const registry = await this.read();
    return {
      activeProjectId: registry.activeProjectId,
      projects: Object.values(registry.projects).sort((left, right) => left.name.localeCompare(right.name))
    };
  }

  async get(projectId) {
    validateProjectId(projectId);
    const registry = await this.read();
    const project = registry.projects[projectId];
    if (!project) {
      const error = new Error("Workbench project was not found.");
      error.code = "PROJECT_NOT_FOUND";
      throw error;
    }
    return project;
  }

  async select(projectId) {
    validateProjectId(projectId);
    let selected;
    await mutateJson(this.filePath, emptyRegistry, (registry) => {
      validateRegistry(registry);
      selected = registry.projects[projectId];
      if (!selected) throw new Error("Workbench project was not found.");
      registry.activeProjectId = projectId;
      return registry;
    }, { backupPath: this.backupPath });
    return selected;
  }

  async close(projectId) {
    validateProjectId(projectId);
    let closed;
    await mutateJson(this.filePath, emptyRegistry, (registry) => {
      validateRegistry(registry);
      const current = registry.projects[projectId];
      if (!current) {
        const error = new Error("Workbench project was not found.");
        error.code = "PROJECT_NOT_FOUND";
        throw error;
      }
      const now = new Date().toISOString();
      closed = { ...current, closedAt: now, updatedAt: now };
      registry.closedProjects[projectId] = closed;
      delete registry.projects[projectId];
      if (registry.activeProjectId === projectId) {
        registry.activeProjectId = Object.keys(registry.projects)[0] || null;
      }
      return registry;
    }, { backupPath: this.backupPath });
    return closed;
  }

  async update(projectId, patch) {
    validateProjectId(projectId);
    const allowed = new Set(["name", "syncMode", "authoringModeVersion", "engine", "previewEngine", "rootTexFile", "lyxExecutable", "expectedTexLiveVersion", "initialLyxReviewRequired"]);
    for (const key of Object.keys(patch)) if (!allowed.has(key)) throw new Error(`Project field cannot be updated: ${key}`);
    if (patch.syncMode && !SYNC_MODES.has(patch.syncMode)) throw new Error("syncMode must be save or manual.");
    if (patch.authoringModeVersion !== undefined && patch.authoringModeVersion !== 2) throw new Error("Unsupported authoring mode version.");
    if (patch.engine && !ENGINES.has(patch.engine)) throw new Error("Unsupported LaTeX engine.");
    if (Object.hasOwn(patch, "previewEngine")) validatePreviewEngine(patch.previewEngine);
    if (patch.rootTexFile) patch = { ...patch, rootTexFile: normalizeRelativeTexPath(patch.rootTexFile) };
    let updated;
    await mutateJson(this.filePath, emptyRegistry, (registry) => {
      validateRegistry(registry);
      const current = registry.projects[projectId];
      if (!current) throw new Error("Workbench project was not found.");
      updated = { ...current, ...patch, updatedAt: new Date().toISOString() };
      registry.projects[projectId] = updated;
      return registry;
    }, { backupPath: this.backupPath });
    return updated;
  }
}
