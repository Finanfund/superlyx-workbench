import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const PROJECT_ID = /^[a-f0-9]{24}$/i;
const ORIGINS = new Set(["https://www.overleaf.com", "https://cn.overleaf.com"]);
const PREVIEW_ENGINES = new Set(["pdflatex", "xelatex", "lualatex"]);

function normalizeAlias(value) {
  return String(value || "").trim().toLocaleLowerCase("zh-CN");
}

function uniqueAliases(values) {
  return [...new Set((values || []).map((value) => String(value).trim()).filter(Boolean))];
}

function emptyRegistry() {
  return { schemaVersion: 1, activeProjectId: null, projects: {} };
}

function validateProject(input) {
  const projectId = String(input.projectId || "");
  if (!PROJECT_ID.test(projectId)) throw new Error("Invalid Overleaf project ID.");
  const origin = String(input.origin || "https://cn.overleaf.com").replace(/\/$/, "");
  if (!ORIGINS.has(origin)) throw new Error("Invalid Overleaf origin.");
  const mirrorPath = path.resolve(String(input.mirrorPath || ""));
  if (!path.isAbsolute(mirrorPath)) throw new Error("Project mirror path must be absolute.");
  return {
    projectId,
    origin,
    mirrorPath,
    name: String(input.name || projectId).trim() || projectId,
    aliases: uniqueAliases(input.aliases),
    rootFile: input.rootFile ? String(input.rootFile) : null,
    engine: input.engine ? String(input.engine) : null
  };
}

export class ProjectRegistry {
  constructor({ runtimeRoot = null } = {}) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    this.runtimeRoot = path.resolve(runtimeRoot || path.join(localAppData, "SuperLyXCommunity", "Workbench", "overleaf-authority"));
    this.filePath = path.join(this.runtimeRoot, "projects.json");
    this.backupPath = path.join(this.runtimeRoot, "projects.previous.json");
  }

  async read() {
    try {
      const registry = JSON.parse(await readFile(this.filePath, "utf8"));
      if (registry.schemaVersion !== 1 || typeof registry.projects !== "object") {
        throw new Error("Unsupported project registry schema.");
      }
      return registry;
    } catch (error) {
      if (error?.code === "ENOENT") return emptyRegistry();
      throw error;
    }
  }

  async write(registry) {
    await mkdir(this.runtimeRoot, { recursive: true });
    try {
      await copyFile(this.filePath, this.backupPath);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
    await rename(temporary, this.filePath);
    return registry;
  }

  async register(input) {
    const project = validateProject(input);
    const registry = await this.read();
    const previous = registry.projects[project.projectId] || {};
    registry.projects[project.projectId] = {
      ...previous,
      ...project,
      aliases: uniqueAliases([...(previous.aliases || []), ...project.aliases]),
      registeredAt: previous.registeredAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    registry.activeProjectId = project.projectId;
    await this.write(registry);
    return registry.projects[project.projectId];
  }

  async updateCompileSettings(projectId, settings) {
    const registry = await this.read();
    const previousProject = registry.projects[projectId];
    if (!previousProject) throw new Error("Project was not found.");
    if (settings?.available !== true) return { project: previousProject, changed: false, skipped: true };
    const compiler = String(settings.compiler || "").toLowerCase();
    if (!["latex", ...PREVIEW_ENGINES].includes(compiler)) throw new Error("Unsupported Overleaf compiler setting.");
    const rootFile = String(settings.rootDocPath || "").replace(/\\/g, "/").replace(/^\.\//, "");
    if (!rootFile || rootFile.split("/").some((segment) => !segment || segment === "..")) {
      throw new Error("Overleaf main document path is invalid.");
    }
    const patch = {
      compiler,
      engine: PREVIEW_ENGINES.has(compiler) ? compiler : null,
      rootFile,
      rootDocId: String(settings.rootDocId || ""),
      texLiveImage: String(settings.imageName || ""),
      texLiveVersion: settings.texLiveVersion ? String(settings.texLiveVersion) : null,
      compileSettingsCapturedAt: String(settings.capturedAt || new Date().toISOString()),
      compileSettingsSource: String(settings.source || "overleaf")
    };
    const changed = Object.entries(patch).some(([key, value]) => previousProject[key] !== value);
    registry.projects[projectId] = { ...previousProject, ...patch, updatedAt: new Date().toISOString() };
    await this.write(registry);
    return { project: registry.projects[projectId], changed, skipped: false };
  }

  async list() {
    const registry = await this.read();
    return {
      activeProjectId: registry.activeProjectId,
      projects: Object.values(registry.projects).sort((left, right) => left.name.localeCompare(right.name))
    };
  }

  async resolve(query = "") {
    const registry = await this.read();
    const projects = Object.values(registry.projects);
    const normalized = normalizeAlias(query);
    if (!normalized) {
      if (projects.length === 1) return projects[0];
      if (registry.activeProjectId && registry.projects[registry.activeProjectId]) {
        return registry.projects[registry.activeProjectId];
      }
      const error = new Error("Project selection is ambiguous.");
      error.code = "PROJECT_SELECTION_AMBIGUOUS";
      error.candidates = projects.map(({ projectId, name, aliases }) => ({ projectId, name, aliases }));
      throw error;
    }
    const matches = projects.filter((project) => [project.projectId, project.name, ...(project.aliases || [])]
      .some((value) => normalizeAlias(value) === normalized));
    if (matches.length !== 1) {
      const error = new Error(matches.length ? "Project alias is ambiguous." : "Project was not found.");
      error.code = matches.length ? "PROJECT_SELECTION_AMBIGUOUS" : "PROJECT_NOT_FOUND";
      error.candidates = matches.map(({ projectId, name, aliases }) => ({ projectId, name, aliases }));
      throw error;
    }
    return matches[0];
  }

  async select(projectId) {
    const registry = await this.read();
    if (!registry.projects[projectId]) throw new Error("Project was not found.");
    registry.activeProjectId = projectId;
    await this.write(registry);
    return registry.projects[projectId];
  }

  async unregister(projectId) {
    const registry = await this.read();
    if (!registry.projects[projectId]) return { removed: false, projectId };
    delete registry.projects[projectId];
    if (registry.activeProjectId === projectId) registry.activeProjectId = null;
    await this.write(registry);
    return { removed: true, projectId, mirrorPreserved: true };
  }
}
