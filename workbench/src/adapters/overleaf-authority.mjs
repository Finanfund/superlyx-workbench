import { randomUUID } from "node:crypto";
import { access, cp, mkdir, readFile, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripLyxExportMetadataTree } from "../core/lyx-export-normalizer.mjs";
import { synchronizedTreeDifferences } from "../core/publish-content-alignment.mjs";
import { automaticallyMergeTextConflicts } from "../overleaf-authority/mcp/src/workspace/automatic-text-merge.mjs";
import { SnapshotStore } from "../overleaf-authority/mcp/src/workspace/snapshot-store.mjs";
import { digestObject, digestTree } from "../core/digest.mjs";
import { SyncTransportSettings } from "../core/sync-transport-settings.mjs";
import { workbenchRuntimeRoot } from "../core/runtime-paths.mjs";
import { GitTransport } from "../overleaf-authority/mcp/src/git/git-transport.mjs";
import { TransportRouter } from "../overleaf-authority/mcp/src/git/transport-router.mjs";

const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
const defaultAuthoritySourceRoot = path.resolve(moduleDirectory, "..", "overleaf-authority");

function normalizeTransaction(value) {
  if (!value || typeof value !== "object") return value;
  const normalized = value.operation === "both" && value.prepared && typeof value.prepared === "object"
    ? { ...value, ...value.prepared, operation: value.prepared.operation || "sync" }
    : { ...value };
  if (!normalized.transactionId && normalized.id) normalized.transactionId = normalized.id;
  if (normalized.transaction) normalized.transaction = normalizeTransaction(normalized.transaction);
  if (normalized.prepared) normalized.prepared = normalizeTransaction(normalized.prepared);
  return normalized;
}

export class OverleafAuthorityAdapter {
  async recoverSharedSyncBaseline(project, { digest, completedAt }) {
    const store = new SnapshotStore(project.publishRoot);
    const entries = await readdir(store.root, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return []; throw error;
    });
    for (const entry of entries.sort((a, b) => b.name.localeCompare(a.name))) {
      if (!entry.isDirectory() || !/^[a-zA-Z0-9-]+$/.test(entry.name)) continue;
      const record = await readFile(path.join(store.root, entry.name, "snapshot.json"), "utf8").then(JSON.parse).catch((error) => {
        if (error.code === "ENOENT" || error instanceof SyntaxError) return null; throw error;
      });
      if (!record || !Number.isFinite(Date.parse(record.createdAt)) || !Number.isFinite(Date.parse(completedAt))
        || Date.parse(record.createdAt) > Date.parse(completedAt)) continue;
      const manifest = Object.entries(record.manifest || {}).sort(([a], [b]) => a.localeCompare(b))
        .map(([filePath, file]) => ({ path: filePath, size: file.bytes, sha256: file.sha256 }));
      if (digestObject(manifest) !== digest) continue;
      const snapshot = await store.get(entry.name);
      const rootPath = path.join(project.dataRoot, "sync-baselines", randomUUID());
      await cp(snapshot.treeRoot, rootPath, { recursive: true, errorOnExist: true });
      if ((await digestTree(rootPath)).digest !== digest) throw new Error("Recovered shared baseline changed during copy.");
      return { rootPath, digest, sourceSnapshotId: snapshot.id };
    }
    return null;
  }

  constructor({
    runtimeRoot = null,
    facade = null,
    workspaces = null,
    gitOnly = true
  } = {}) {
    this.runtimeRoot = path.resolve(runtimeRoot || workbenchRuntimeRoot());
    this.authorityRuntimeRoot = path.join(this.runtimeRoot, "overleaf-authority");
    this.transportSettings = new SyncTransportSettings(this.authorityRuntimeRoot, { gitOnly: true });
    this.gitOnly = true;
    this.authoritySourceRoot = defaultAuthoritySourceRoot;
    this.facade = facade;
    this.workspaces = workspaces;
    this.loading = null;
    this.extractZipSafely = null;
    this.treeState = null;
    this.initializeFromCapture = null;
  }


  async load() {
    if (this.facade && this.workspaces) return this;
    if (!this.loading) {
      this.loading = (async () => {

        const workspacesPath = path.join(this.authoritySourceRoot, "mcp", "src", "workspace", "workspace-service.mjs");
        const registryPath = path.join(this.authoritySourceRoot, "mcp", "src", "workspace", "registry.mjs");
        const facadePath = path.join(this.authoritySourceRoot, "mcp", "src", "workspace", "managed-sync-facade.mjs");
        const extractorPath = path.join(this.authoritySourceRoot, "mcp", "src", "bridge", "safe-extract.mjs");
        const treeStatePath = path.join(this.authoritySourceRoot, "mcp", "src", "core", "tree-state.mjs");
        const initializerPath = path.join(this.authoritySourceRoot, "mcp", "src", "bridge", "initialize-capture.mjs");
        await mkdir(this.authorityRuntimeRoot, { recursive: true });
        const [browser, { WorkspaceService }, { ProjectRegistry }, { ManagedSyncFacade }, { extractZipSafely }, treeState, { initializeFromCapture }] = await Promise.all([
          null,
          import(pathToFileURL(workspacesPath).href),
          import(pathToFileURL(registryPath).href),
          import(pathToFileURL(facadePath).href),
          import(pathToFileURL(extractorPath).href),
          import(pathToFileURL(treeStatePath).href),
          import(pathToFileURL(initializerPath).href)
        ]);
        this.workspaces = new WorkspaceService({ registry: new ProjectRegistry({ runtimeRoot: this.authorityRuntimeRoot }) });
        this.facade = new ManagedSyncFacade({
          edge: new TransportRouter({ browser, gitOnly: this.gitOnly,
            git: new GitTransport({ runtimeRoot: this.authorityRuntimeRoot, settings: this.transportSettings }), settings: this.transportSettings }),
          workspaces: this.workspaces,
          pluginRoot: this.authoritySourceRoot
        });
        this.extractZipSafely = extractZipSafely;
        this.treeState = treeState;
        this.initializeFromCapture = initializeFromCapture;
      })().catch((error) => {
        this.loading = null;
        throw error;
      });
    }
    await this.loading;
    return this;
  }

  async initializeProject({ projectId, origin, mirrorPath, gitToken }) {
    await this.load();
    if (this.gitOnly && gitToken !== undefined) await this.transportSettings.save(projectId, { token: gitToken });
    try {
      const registeredProject = await this.workspaces.resolveProject(projectId);
      return { initialized: false, registeredProject, snapshot: null };
    } catch (error) {
      if (error.code !== "PROJECT_NOT_FOUND") throw error;
    }

    try {
      await access(path.join(mirrorPath, ".overleaf-sync", "state.json"));
      const registeredProject = await this.workspaces.adoptMirror({ mirrorPath, projectId, origin });
      return { initialized: false, registeredProject, snapshot: null, adoptedExistingMirror: true };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    const snapshot = await this.facade.edge.captureProject({ projectId, origin, purpose: "initialize", inMemory: true });
    const initialized = await this.initializeFromCapture({
      session: {
        projectId: snapshot.projectId,
        origin: snapshot.origin,
        zipCaptured: Boolean(snapshot.zipPath || snapshot.zipBytes),
        historyCaptured: Boolean(snapshot.historyPath || snapshot.transport === "git"),
        zipPath: snapshot.zipPath,
        zipBytes: snapshot.zipBytes,
        historyPath: snapshot.historyPath,
        ...(snapshot.transport === "git" ? { history: { capturedAt: snapshot.capturedAt, transport: "git", commit: snapshot.remoteProof.commit } } : {})
      },
      mirrorPath
    });
    delete snapshot.zipBytes;
    snapshot.zipPath = initialized.baselineZipPath;
    const adoptedProject = await this.workspaces.adoptMirror({
      mirrorPath: initialized.mirrorPath,
      projectId,
      origin,
      name: snapshot.projectName || projectId
    });
    const compileSettingsUpdate = snapshot.compileSettings?.available
      ? await this.workspaces.updateProjectCompileSettings(projectId, snapshot.compileSettings)
      : null;
    return {
      initialized: true,
      initializedMirror: initialized,
      registeredProject: compileSettingsUpdate?.project || adoptedProject,
      snapshot
    };
  }

  async binding(project) {
    if (!project.overleafProjectId) return { available: false, bound: false, reason: "项目尚未绑定 Overleaf 项目 ID。" };
    try {
      await this.load();
      let authorityProject;
      try {
        authorityProject = await this.workspaces.resolveProject(project.overleafProjectId);
      } catch (error) {
        if (error.code !== "PROJECT_NOT_FOUND") throw error;
        await access(path.join(project.publishRoot, ".overleaf-sync", "state.json"));
        authorityProject = await this.workspaces.adoptMirror({
          mirrorPath: project.publishRoot,
          projectId: project.overleafProjectId,
          origin: "https://cn.overleaf.com",
          name: project.name
        });
      }
      if (path.resolve(authorityProject.mirrorPath) !== path.resolve(project.publishRoot)) {
        return { available: true, bound: false, authorityProjectId: authorityProject.projectId, reason: "Workbench 本地 TeX 目录与 Overleaf 项目镜像不一致。" };
      }
      return {
        available: true,
        bound: true,
        authority: "workbench-overleaf",
        authorityProjectId: authorityProject.projectId,
        origin: authorityProject.origin,
        mirrorVerified: true,
        operations: ["refresh", "pull", "prepare-commit", "prepare-both", "execute", "conflicts"]
      };
    } catch (error) {
      return { available: false, bound: false, reason: error.message };
    }
  }

  async #input(project, extra = {}) {
    const binding = await this.binding(project);
    if (!binding.available || !binding.bound) {
      const error = new Error(binding.reason || "Overleaf 受保护连接不可用。");
      error.code = "SYNC_AUTHORITY_UNAVAILABLE";
      error.statusCode = 409;
      throw error;
    }
    return { projectId: binding.authorityProjectId, ...extra };
  }

  async syncTransportSettings(project, input = null) {
    if (!project.overleafProjectId) throw new Error("项目尚未绑定 Overleaf。");
    if (input) {
      await this.transportSettings.save(project.overleafProjectId, input);
      this.facade?.latestCaptures?.delete(project.overleafProjectId);
      this.facade?.edge?.selections?.delete(project.overleafProjectId);
    }
    return this.transportSettings.public(project.overleafProjectId);
  }
  async testGitConnection(project, options) { await this.load(); return this.facade.edge.testConnection(project.overleafProjectId, options); }
  async refresh(project, options = {}) { const input = await this.#input(project, options); return this.facade.refresh(input); }
  async recoverLogin(project, { finish = false } = {}) {
    const input = await this.#input(project);
    const registered = await this.workspaces.resolveProject(input.projectId);
    return this.recoverProjectLogin({ projectId: input.projectId, origin: registered.origin }, { finish });
  }
  async recoverProjectLogin({ projectId, origin }, { finish = false } = {}) {
    await this.load();
    const options = { projectId, origin };
    return finish ? this.facade.edge.finishLogin(options) : this.facade.edge.openLogin(options);
  }
  async recoverLocalPromotion(project) { const input = await this.#input(project); return this.facade.recoverLocalPromotion(input); }
  async checkWritebackCompatibility(project, options = {}) { const input = await this.#input(project, options); return this.facade.checkWritebackCompatibility(input); }
  async pull(project, options = {}) { const input = await this.#input(project, options); return this.facade.pull(input); }
  async prepareCommit(project, options = {}) { const input = await this.#input(project, options); return normalizeTransaction(await this.facade.prepareCommit(input)); }
  async prepareBoth(project, options = {}) { const input = await this.#input(project, { ...options, execute: false }); return normalizeTransaction(await this.facade.both(input)); }
  async execute(project, options = {}) { const input = await this.#input(project, { ...options, confirmed: options.confirmed === true }); return this.facade.executeManual(input); }
  async listConflicts(project) { const input = await this.#input(project); return this.facade.listConflicts(input); }
  async getConflict(project, conflictId) { const input = await this.#input(project, { conflictId }); return this.facade.getConflict(input); }
  async resolveConflictPath(project, options) { const input = await this.#input(project, options); return this.facade.resolveConflictPath(input); }
  async supersedeConflict(project, conflictId, reason) { const input = await this.#input(project, { conflictId, reason }); return this.facade.supersedeConflict(input); }
  async applyConflict(project, conflictId) { const input = await this.#input(project, { conflictId }); return this.facade.applyConflict(input); }
  async close() { await this.facade?.edge?.close?.(); }

  async conflictEvidenceRoot(project, conflictId, side) {
    await this.load();
    const input = await this.#input(project, { conflictId });
    const conflict = await this.facade.getConflict(input);
    if (side === "local") return conflict.localRoot || null;
    if (side === "remote") return conflict.remoteRoot || null;
    if (side !== "baseline") throw new Error("Unknown conflict evidence side.");
    if (conflict.baselineRoot) return conflict.baselineRoot;
    if (!conflict.baselineZipPath) return null;
    const root = path.join(this.authorityRuntimeRoot, "conflict-evidence", String(project.overleafProjectId), String(conflictId), "baseline");
    try {
      await access(root);
      return root;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const staging = `${root}.${randomUUID()}.staging`;
    await mkdir(path.dirname(root), { recursive: true });
    try {
      await this.extractZipSafely(path.resolve(conflict.baselineZipPath), staging);
      await rename(staging, root);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    return root;
  }

  async manifestDigest(rootPath) {
    await this.load();
    return this.treeState.manifestDigest(await this.treeState.buildManifest(path.resolve(rootPath)));
  }

  async extractSnapshot(project, zipPath, destination) {
    await this.#input(project);
    await this.load();
    return this.extractZipSafely(path.resolve(zipPath), path.resolve(destination));
  }

  async reconcileLocalTree(project, {
    baselineRoot,
    incomingRoot,
    message = "Apply LyX export to local TeX",
    decisions = null,
    manualText = {},
    reviewIncomingDifferences = false,
    incomingReviewPaths = []
  }) {
    await this.load();
    const rawInput = await this.#input(project);
    return this.facade.withSyncLease(rawInput, async (input) => {
      const [baseline, local, incoming] = await Promise.all([
        this.treeState.buildManifest(path.resolve(baselineRoot)),
        this.treeState.buildManifest(input.mirrorPath),
        this.treeState.buildManifest(path.resolve(incomingRoot))
      ]);
      const rawPlan = this.treeState.planThreeWayMerge(baseline, local, incoming);
      // A local-only change can be an unsaved manual edit or damage from an old
      // merge. Neither may silently replace unchanged canonical content.
      const forcedPaths = new Set(incomingReviewPaths);
      if (reviewIncomingDifferences) {
        const [differentFromIncoming, changedInIncoming] = await Promise.all([
          synchronizedTreeDifferences(input.mirrorPath, incomingRoot),
          synchronizedTreeDifferences(baselineRoot, incomingRoot)
        ]);
        const incomingChanges = new Set(changedInIncoming);
        for (const filePath of differentFromIncoming) if (!incomingChanges.has(filePath)) forcedPaths.add(filePath);
      }
      for (const filePath of forcedPaths) {
        if (!rawPlan.conflicts.some((item) => item.path === filePath)) {
          rawPlan.conflicts.push({ path: filePath, baseline: baseline[filePath] || null, local: local[filePath] || null, remote: incoming[filePath] || null });
        }
      }
      if (forcedPaths.size) rawPlan.canApply = false;
      if (forcedPaths.size) rawPlan.operations = (rawPlan.operations || []).filter((operation) => !forcedPaths.has(operation.path));
      const explicit = rawPlan.conflicts.filter((conflict) => decisions?.[conflict.path]);
      const forced = rawPlan.conflicts.filter((conflict) => forcedPaths.has(conflict.path) && !decisions?.[conflict.path]);
      const automatic = await automaticallyMergeTextConflicts({
        mirrorPath: input.mirrorPath, baselineRoot, localRoot: input.mirrorPath,
        remoteRoot: incomingRoot, remoteManifest: incoming,
        plan: { ...rawPlan, conflicts: rawPlan.conflicts.filter((conflict) => !decisions?.[conflict.path] && !forcedPaths.has(conflict.path)) }
      });
      const plan = { ...automatic.plan, conflicts: [...automatic.plan.conflicts, ...explicit, ...forced] };
      plan.canApply = plan.conflicts.length === 0;
      if (automatic.stagingRoot) await rm(automatic.stagingRoot, { recursive: true, force: true });
      const unresolvedConflicts = plan.conflicts.filter((conflict) => !decisions?.[conflict.path]);
      if (!plan.canApply && unresolvedConflicts.length) {
        return {
          status: "conflict",
          conflicts: unresolvedConflicts,
          incomingReviewPaths: [...forcedPaths],
          changedOnBothSides: plan.changedOnBothSides,
          baselineDigest: this.treeState.manifestDigest(baseline),
          localDigest: this.treeState.manifestDigest(local),
          incomingDigest: this.treeState.manifestDigest(incoming)
        };
      }
      const stagingRoot = await this.facade.buildMergedStage(
        input,
        { root: path.resolve(incomingRoot), manifest: incoming },
        { ...plan, localRoot: input.mirrorPath },
        decisions,
        manualText
      );
      try {
        const metadataCleanup = await stripLyxExportMetadataTree(stagingRoot);
        const normalizedManifest = await this.treeState.buildManifest(stagingRoot);
        const checkpoint = await this.facade.applyStagedTree({
          input,
          sourceRoot: stagingRoot,
          expectedManifest: normalizedManifest,
          expectedCurrentManifest: local,
          checkpointMessage: message
        });
        return {
          status: "applied",
          checkpoint,
          metadataCleanup,
          resolvedConflicts: plan.conflicts.map((conflict) => conflict.path),
          localOnlyChangesPreserved: plan.localChanges.length,
          incomingChangesApplied: plan.remoteChanges.length,
          digest: this.treeState.manifestDigest(normalizedManifest)
        };
      } finally {
        await rm(path.dirname(stagingRoot), { recursive: true, force: true });
      }
    });
  }
}
