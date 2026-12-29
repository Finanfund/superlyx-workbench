import { createSimpleConflictStudio } from "./simple-conflict.js";
import { nextSimpleConflictContinuation } from "./simple-conflict-continuation.js";
import { conflictErrorRecovery } from "./conflict-state.js";
import { setupSyncSettings } from "./simple-sync-settings.js";

const PREF_KEY = "latex-workbench-simple-v1";
const TEXT_EXTENSIONS = new Set([".tex", ".ltx", ".lyx", ".bib", ".bibtex", ".cls", ".clo", ".sty", ".md", ".txt", ".csv", ".tsv", ".json", ".yaml", ".yml", ".xml", ".svg", ".eps", ".asy", ".gnuplot", ".log", ".cfg", ".ini", ".bst", ".bbx", ".cbx", ".def", ".mk", ""]);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
let previewRequestId = 0;
let treeRequestId = 0;
let previewText = "";
let importLoginPending = false;
const layerConfig = { lyx: { api: "lyx", title: "LyX 本地项目" }, remote: { api: "working", title: "Overleaf 项目副本" } };
const state = { projects: [], selectedId: null, selected: null, sessionId: null, activeLayer: "lyx", theme: "light", files: [], selectedPath: null, openTabs: [], activeTabPath: null, paneWidths: { file: 310, info: 300 }, busy: false, syncIntent: null, attention: null, nativeLaunchId: null, compatibility: null, compatibilityProjectId: null, compatibilityRequestId: 0, compatibilityPromise: null, compatibilityController: null, pollTimer: null, progressTimer: null, toastTimer: null, pendingAuthorityDecisionCarryover: null, pendingPublishResumeConflictId: null };
const elements = Object.fromEntries([
  "projectDialog", "projectForm", "closeProjectDialog", "cancelProjectDialog", "importProject", "projectImportError", "projectSelect", "addProject", "themeLight", "themeDark", "lyxEndpoint", "overleafEndpoint", "localPath", "remotePath", "localState", "remoteState", "localVersionTime", "remoteVersionTime", "refreshRemote", "writebackCompatibility", "writebackCompatibilityText", "updateFromOverleaf", "publishToOverleaf", "syncProgress", "syncProgressTitle", "syncProgressStep", "syncProgressBar", "syncProgressMessage", "treeTitle", "openProjectFolder", "unusedFilesButton", "refreshTree", "fileTree", "filePreviewSplitter", "previewInfoSplitter", "previewTabs", "previewKind", "previewEmpty", "textPreview", "mediaPreview", "imagePreview", "pdfPreview", "infoPath", "infoType", "infoSize", "infoDigest", "infoEncoding", "syncState", "conflictCount", "differenceCount", "openConflictStudio", "openLyxEditor", "lostLeaseRow", "forceReleaseLease", "manualCompile", "manualBuildPreviewRow", "previewManualBuild", "lastBuild", "buildResult", "footerState", "footerConflicts", "footerDifferences", "lastSync", "currentPath", "attentionDialog", "attentionTitle", "attentionMessage", "attentionDetails", "openConflictReview", "unusedFilesDialog", "unusedFilesSummary", "unusedFilesList", "deleteUnusedFiles", "toast"
].map((id) => [id, document.getElementById(id)]));
const importLoginHint = document.getElementById("projectImportLoginHint");
const openImportLoginButton = document.getElementById("openImportLogin");
const importUrlField = elements.projectForm.elements.overleafUrl;
const conflictStudio = createSimpleConflictStudio({ api, getProject: () => state.selected, onClose: () => { if (!state.busy) void loadProjects().catch(() => {}); }, onChanged: async (_result, context) => { await loadProjects(); await loadTree({ reopen: false }); const continuation = nextSimpleConflictContinuation(context); if (continuation?.operation === "overleaf-to-lyx") await updateFromOverleaf({ resumeConflictId: continuation.resumeConflictId, decisionCarryover: continuation.decisionCarryover }); else if (continuation?.operation === "lyx-to-overleaf-prepare") await preparePublish({ resumeConflictId: continuation.resumeConflictId, decisionCarryover: continuation.decisionCarryover }); }, showToast });

setupSyncSettings({ api, getProject: () => state.selected, isBusy: () => state.busy, changed: () => { state.compatibility = null; state.compatibilityProjectId = null; } });

function preferences() { try { return JSON.parse(localStorage.getItem(PREF_KEY) || "{}") || {}; } catch { return {}; } }
function savePreferences() { localStorage.setItem(PREF_KEY, JSON.stringify({ selectedId: state.selectedId, activeLayer: state.activeLayer, selectedPath: state.selectedPath, theme: state.theme })); }
function applyTheme(theme, { persist = true } = {}) {
  state.theme = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = state.theme;
  elements.themeLight.classList.toggle("active", state.theme === "light");
  elements.themeDark.classList.toggle("active", state.theme === "dark");
  elements.themeLight.setAttribute("aria-pressed", String(state.theme === "light"));
  elements.themeDark.setAttribute("aria-pressed", String(state.theme === "dark"));
  if (persist) savePreferences();
}

async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(`/api${path}`, { ...options, credentials: "same-origin", headers: { "Content-Type": "application/json", ...(options.headers || {}) } });
  } catch (cause) {
    const error = new Error("工作台服务连接已中断。无法确认当前操作是否已提交；请恢复服务并刷新状态后再决定是否重试。");
    error.code = "SERVICE_UNREACHABLE";
    error.cause = cause;
    throw error;
  }
  const body = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(body?.error?.message || `请求失败：${response.status}`);
    error.code = body?.error?.code || null;
    error.details = body?.error?.details || null;
    throw error;
  }
  return body;
}

function extension(filePath = "") { const name = filePath.split("/").pop() || ""; const dot = name.lastIndexOf("."); return dot > 0 ? name.slice(dot).toLowerCase() : ""; }
function formatBytes(value) { const bytes = Number(value) || 0; if (bytes < 1024) return `${bytes} B`; if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`; return `${(bytes / 1024 / 1024).toFixed(1)} MiB`; }
function formatDate(value) { if (!value) return "—"; const date = new Date(value); return Number.isNaN(date.valueOf()) ? String(value) : date.toLocaleString("zh-CN", { hour12: false }); }
function shortDigest(value) { return value ? `${String(value).slice(0, 12)}…` : "—"; }
function showToast(message, error = false) { clearTimeout(state.toastTimer); elements.toast.textContent = message; elements.toast.className = `toast visible${error ? " error" : ""}`; state.toastTimer = setTimeout(() => { elements.toast.className = "toast"; }, 3800); }

function setBusy(busy, message = "") {
  state.busy = busy;
  for (const button of [elements.updateFromOverleaf, elements.publishToOverleaf, elements.refreshRemote, elements.openLyxEditor, elements.forceReleaseLease, elements.manualCompile, elements.unusedFilesButton, elements.openProjectFolder, elements.refreshTree]) button.disabled = busy || !state.selectedId;
  elements.addProject.disabled = busy; elements.projectSelect.disabled = busy || !state.projects.length;
  if (!busy && state.compatibility?.status === "checking") elements.publishToOverleaf.disabled = true;
  if (message) { elements.footerState.textContent = message; elements.syncState.textContent = message; elements.syncState.className = ""; }
}

const progressStages = {
  "overleaf-refresh": ["starting", "browser", "history", "zip-download", "snapshot-cache", "snapshot-write", "complete"],
  "overleaf-to-lyx": ["canonical-export", "local-stage", "remote-refresh", "browser", "history", "zip-download", "snapshot-cache", "snapshot-write", "candidate-create", "candidate-adopt", "review-required", "complete"],
  "lyx-to-overleaf-prepare": ["continuation-check", "lyx-export", "starting", "browser", "history", "zip-download", "snapshot-cache", "snapshot-write", "compatibility-check", "confirmation-required", "complete"],
  "lyx-to-overleaf-execute": ["starting", "backup", "browser", "writeback", "post-write", "verify", "complete"]
};
function progressIndex(operation, phase) { const stages = progressStages[operation] || [phase || "starting", "complete"]; const index = stages.indexOf(phase); return { stages, index: index < 0 ? Math.max(0, stages.length - 2) : index }; }
function renderSyncProgress(operation, status = {}) {
  if (!operation) { elements.syncProgress.hidden = true; return; }
  const normalizedOperation = operation === "execute" ? "lyx-to-overleaf-execute" : operation === "prepare-both" ? "lyx-to-overleaf-prepare" : operation;
  const { stages, index } = progressIndex(normalizedOperation, status.phase);
  const terminal = status.status === "complete" || status.status === "error";
  const progress = status.status === "error" ? Math.max(8, index / Math.max(1, stages.length - 1) * 100) : terminal ? 100 : Math.max(8, (index + .42) / Math.max(1, stages.length - 1) * 100);
  const titles = { "overleaf-refresh": "正在刷新 Overleaf 线上版本", "overleaf-to-lyx": "从 Overleaf 更新 LyX", "lyx-to-overleaf-prepare": "正在准备发布", "lyx-to-overleaf-execute": "正在写回 Overleaf" };
  elements.syncProgress.hidden = false; elements.syncProgress.className = `sync-progress ${status.status || "running"}`; elements.syncProgress.style.setProperty("--sync-progress", `${Math.min(100, progress)}%`);
  elements.syncProgressTitle.textContent = titles[normalizedOperation] || "正在同步"; elements.syncProgressStep.textContent = `${Math.min(index + 1, stages.length)} / ${stages.length}`;
  const elapsed = Number(status.elapsedMs); elements.syncProgressMessage.textContent = `${status.message || "正在准备同步"}${Number.isFinite(elapsed) && elapsed > 0 ? ` · ${(elapsed / 1000).toFixed(1)} 秒` : ""}`;
}
async function pollSyncProgress(operation) {
  clearInterval(state.progressTimer); renderSyncProgress(operation, { status: "running", phase: progressStages[operation]?.[0], message: "正在启动任务" });
  const poll = async () => {
    const result = await api(`/projects/${encodeURIComponent(state.selectedId)}/sync`);
    const current = result.operation || {};
    renderSyncProgress(operation === "lyx-to-overleaf-prepare" && current.operation === "execute" ? "execute" : operation, current);
  };
  await poll().catch(() => {}); state.progressTimer = setInterval(() => void poll().catch(() => {}), 450);
  return async () => { clearInterval(state.progressTimer); state.progressTimer = null; await poll().catch(() => {}); setTimeout(() => { if (!state.busy) elements.syncProgress.hidden = true; }, 2800); };
}

function projectRemoteUrl(project) { return project?.overleafProjectId ? `${project.syncAuthority?.origin || "https://www.overleaf.com"}/project/${project.overleafProjectId}` : "尚未绑定 Overleaf"; }
function ownsNativeLyxLease(project = state.selected) { return Boolean(project?.lease?.owner === "human" && project.lease.sessionId === state.sessionId && project.lease.purpose === "native-lyx-edit"); }
function renderCompatibility() {
  const current = state.compatibilityProjectId === state.selectedId ? state.compatibility : null;
  const checking = current?.status === "checking";
  const ready = current?.compatible === true;
  const blocked = current && current.compatible === false;
  elements.writebackCompatibility.className = `compatibility-state ${checking ? "checking" : ready ? "ready" : blocked ? "blocked" : "idle"}`;
  const needsLogin = ["OVERLEAF_LOGIN_REQUIRED", "OVERLEAF_LOGIN_IN_PROGRESS"].includes(current?.code);
  elements.writebackCompatibilityText.textContent = checking ? "正在检查写回兼容性" : ready ? current.transport === "git" ? "Git 连接可用" : "非 Git 通道可用" : needsLogin ? "需要登录 Overleaf" : blocked ? "写回暂不可用" : "待检查写回兼容性";
  const issueLabels = (current?.issues || []).map((issue) => issue.label).filter(Boolean);
  elements.writebackCompatibility.title = checking ? "正在对当前 Overleaf 页面执行只读能力检查" : ready ? `只读检查通过 · ${formatDate(current.checkedAt)}` : blocked ? `未通过：${issueLabels.join("、") || "页面能力不完整"}` : "尚未检查";
  elements.publishToOverleaf.disabled = state.busy || !state.selected || checking;
}
function renderProjectSummary() {
  const project = state.selected;
  const conflicts = Number(project?.conflicts) || 0;
  const sync = project?.syncOperation || null;
  const busy = sync?.status === "running" || state.busy;
  const stateText = !project ? "尚未选择项目" : conflicts > 0 ? "需要处理冲突" : busy ? (sync?.message || "正在处理") : sync?.status === "error" ? "上次同步失败" : "当前无待处理冲突";
  const folderPath = lyxProjectFolder(project);
  const pathLabel = folderPath || "尚未选择项目";
  if (elements.localPath.textContent !== pathLabel) elements.localPath.textContent = pathLabel;
  elements.localPath.disabled = !folderPath;
  elements.localPath.title = folderPath ? `点击复制项目目录：${folderPath}` : "尚未选择项目";
  elements.remotePath.textContent = projectRemoteUrl(project);
  elements.localState.textContent = stateText; elements.remoteState.textContent = stateText; elements.syncState.textContent = stateText;
  elements.localVersionTime.textContent = `文件修改：${formatDate(project?.versionTimestamps?.lyxModifiedAt)}`;
  const remoteEditedAt = project?.versionTimestamps?.overleafEditedAt;
  elements.remoteVersionTime.textContent = remoteEditedAt ? `最后编辑：${formatDate(remoteEditedAt)}` : "最后编辑：尚未获取";
  elements.remoteVersionTime.title = remoteEditedAt ? "Overleaf 线上项目最后一次编辑时间" : "点击“刷新线上版本”获取 Overleaf 最后编辑时间";
  elements.syncState.className = conflicts || busy ? "" : "good";
  elements.conflictCount.textContent = String(conflicts); elements.footerConflicts.textContent = String(conflicts);
  elements.differenceCount.textContent = "尚未检查差异";
  elements.footerDifferences.textContent = "尚未检查";
  if (!state.busy) elements.footerState.textContent = stateText;
  elements.lastSync.textContent = formatDate(sync?.completedAt || project?.remoteMetadata?.checkedAt);
  const lastGeneration = project?.build?.generatedRevision || project?.revisions?.generated;
  const lastWasCompiled = Boolean(lastGeneration?.pdfPath);
  if (elements.lastBuild.previousElementSibling) elements.lastBuild.previousElementSibling.textContent = lastWasCompiled ? "上次编译：" : "上次导出：";
  elements.lastBuild.textContent = formatDate(project?.build?.completedAt || project?.build?.requestedAt);
  elements.buildResult.textContent = project?.build?.status === "ready" ? (lastWasCompiled ? "编译成功" : "导出成功") : project?.build?.status === "error" ? "处理失败" : (lastWasCompiled ? "尚未编译" : "尚未导出");
  elements.buildResult.className = project?.build?.status === "ready" ? "good" : "";
  const generatedPdf = project?.revisions?.generated;
  elements.manualBuildPreviewRow.hidden = !generatedPdf?.pdfPath;
  elements.previewManualBuild.disabled = state.busy || !generatedPdf?.pdfPath;
  const editingInLyx = ownsNativeLyxLease(project);
  const forceableLease = Boolean(project?.lease?.leaseId && ["human", "codex"].includes(project.lease.owner) && !editingInLyx);
  elements.openLyxEditor.textContent = editingInLyx ? "完成 LyX 编辑" : "在 LyX 中打开编辑";
  elements.openLyxEditor.title = editingInLyx ? "结束当前 Workbench LyX 编辑会话，不自动编译" : "用项目固定的 LyX 打开 canonical 文档";
  elements.lostLeaseRow.hidden = !forceableLease;
  elements.forceReleaseLease.disabled = state.busy || !forceableLease;
  elements.forceReleaseLease.title = forceableLease ? "仅清除当前精确匹配的工作台占用记录；不修改 LyX、TeX、PDF 或 Overleaf" : "当前没有可解除的失联占用";
  const candidateReview = project?.initialLyxReviewRequired || pendingTexCandidate(project);
  elements.openConflictStudio.hidden = conflicts === 0 && !candidateReview;
  elements.openConflictStudio.disabled = state.busy;
  elements.openConflictStudio.textContent = conflicts > 0 ? "处理冲突" : pendingTexCandidate(project) ? "继续审阅 LyX 候选" : "生成初始 LyX 候选";
  for (const button of [elements.updateFromOverleaf, elements.publishToOverleaf, elements.refreshRemote, elements.openLyxEditor, elements.manualCompile]) button.disabled = state.busy || !project;
  elements.openProjectFolder.disabled = state.busy || !project;
  elements.openProjectFolder.title = state.activeLayer === "lyx" ? "在文件资源管理器中打开 LyX 项目文件夹" : "在文件资源管理器中打开 Overleaf 本地副本文件夹";
  renderCompatibility();
}

async function checkWritebackCompatibility({ announceFailure = false } = {}) {
  const projectId = state.selectedId;
  if (!projectId) return null;
  if (state.compatibilityProjectId === projectId && state.compatibility?.status === "checking" && state.compatibilityPromise) return state.compatibilityPromise;
  state.compatibilityController?.abort();
  const controller = new AbortController();
  const requestId = ++state.compatibilityRequestId;
  state.compatibilityController = controller;
  state.compatibilityProjectId = projectId;
  state.compatibility = { status: "checking", compatible: null, issues: [] };
  renderCompatibility();
  const timeout = setTimeout(() => controller.abort(), 65000);
  const request = (async () => {
    try {
      const result = await api(`/projects/${encodeURIComponent(projectId)}/sync/compatibility-check`, { method: "POST", body: "{}", signal: controller.signal });
      if (requestId !== state.compatibilityRequestId || projectId !== state.selectedId) return result;
      state.compatibility = { ...result, status: "complete" };
      renderCompatibility();
      if (!result.compatible && announceFailure) {
        if (["OVERLEAF_LOGIN_REQUIRED", "OVERLEAF_LOGIN_IN_PROGRESS"].includes(result.code)) handleOperationError({ code: result.code });
        else showAttention({ title: "Overleaf 写回暂不可用", message: "当前 Overleaf 页面未通过只读兼容性检查，发布操作已被安全阻止。", details: (result.issues || []).map((issue) => issue.label).join("、") || "请稍后重试，并查看当前操作的错误提示。", handoff: {} });
      }
      return result;
    } catch (error) {
      if (requestId !== state.compatibilityRequestId || projectId !== state.selectedId) return null;
      const failure = error?.name === "AbortError"
        ? Object.assign(new Error("Overleaf 写回兼容性检查超时，请再次点击发布重试。"), { code: "OVERLEAF_COMPATIBILITY_CHECK_TIMEOUT" })
        : error;
      state.compatibility = { status: "complete", compatible: false, checkedAt: new Date().toISOString(), issues: [{ id: failure.code || "check-failed", label: failure.code === "OVERLEAF_COMPATIBILITY_CHECK_TIMEOUT" ? "兼容性检查超时，请重试" : "只读检查未完成" }] };
      renderCompatibility();
      if (announceFailure) handleOperationError(failure);
      return state.compatibility;
    } finally {
      clearTimeout(timeout);
      if (state.compatibilityController === controller) state.compatibilityController = null;
    }
  })();
  state.compatibilityPromise = request;
  try {
    return await request;
  } finally {
    if (state.compatibilityPromise === request) state.compatibilityPromise = null;
  }
}

function renderProjectSelect() {
  elements.projectSelect.replaceChildren();
  if (!state.projects.length) { elements.projectSelect.add(new Option("暂无项目", "")); elements.projectSelect.disabled = true; return; }
  elements.projectSelect.disabled = false;
  for (const project of state.projects) elements.projectSelect.add(new Option(project.name, project.projectId));
  elements.projectSelect.value = state.selectedId;
}

function compiledPreviewVersion(project) { return JSON.stringify([project?.revisions?.authoringPdf?.revisionId, project?.build?.completedAt, project?.canonicalDigest]); }

async function loadProjects({ preserve = true } = {}) {
  const previousId = state.selectedId;
  const previousVersion = compiledPreviewVersion(state.selected);
  const result = await api("/projects");
  const saved = preferences().selectedId;
  const requested = new URL(window.location.href).searchParams.get("projectId");
  state.projects = Array.isArray(result.projects) ? result.projects : [];
  state.selectedId = [preserve ? state.selectedId : null, requested, saved, result.activeProjectId, state.projects[0]?.projectId].find((id) => id && state.projects.some((project) => project.projectId === id)) || null;
  state.selected = state.projects.find((project) => project.projectId === state.selectedId) || null;
  renderProjectSelect(); renderProjectSummary();
  if (preserve && previousId === state.selectedId && state.activeLayer === "lyx" && state.files.length && previousVersion !== compiledPreviewVersion(state.selected)) await loadTree();
}

function treeFromFiles(files) {
  const root = { folders: new Map(), files: [] };
  for (const file of files) {
    const filePath = String(file.path || file.filePath || file.name || "").replaceAll("\\", "/");
    if (!filePath || !isVisibleSource(filePath, file)) continue;
    const parts = filePath.split("/").filter(Boolean); let node = root;
    for (const part of parts.slice(0, -1)) { if (!node.folders.has(part)) node.folders.set(part, { folders: new Map(), files: [] }); node = node.folders.get(part); }
    node.files.push({ ...file, path: filePath, name: parts.at(-1) });
  }
  return root;
}

function isUiAuxiliary(filePath) { const name = String(filePath || "").split("/").at(-1) || ""; return extension(name) === ".tx" || /^#.*#$/.test(name) || /(?:~|\.bak|\.lyx\.emergency)$/i.test(name); }
function isVisibleSource(filePath, file = {}) {
  if (isUiAuxiliary(filePath)) return false;
  return true;
}
function isSyncFile(file) {
  const filePath = String(file.path || file.filePath || "").replaceAll("\\", "/");
  const rootTex = String(state.selected?.rootTexFile || "main.tex").replaceAll("\\", "/");
  const canonicalLyx = String(state.selected?.canonicalLyxPath || "").replaceAll("\\", "/").split("/").at(-1)?.toLowerCase();
  return state.activeLayer === "lyx" ? filePath.toLowerCase() === (canonicalLyx || "main.lyx") : filePath === rootTex;
}
function renderTreeNode(node, target) {
  for (const [name, child] of [...node.folders].sort(([a], [b]) => a.localeCompare(b, "zh-CN"))) {
    const details = document.createElement("details"); details.className = "tree-folder"; details.open = true;
    const summary = document.createElement("summary"); summary.innerHTML = '<span class="tree-label"></span>'; summary.querySelector(".tree-label").textContent = name;
    const children = document.createElement("div"); children.className = "tree-children"; renderTreeNode(child, children); details.append(summary, children); target.append(details);
  }
  for (const file of [...node.files].filter((entry) => !isUiAuxiliary(entry.path)).sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))) {
    const button = document.createElement("button"); button.className = `tree-file${file.path === state.selectedPath ? " selected" : ""}${isSyncFile(file) ? " sync-source" : ""}`; button.type = "button"; button.title = file.path;
    const label = document.createElement("span"); label.className = "tree-label"; label.textContent = file.name;
    button.append(label); button.addEventListener("click", () => void openFile(file)); target.append(button);
  }
}

function renderFileTree() {
  elements.fileTree.replaceChildren();
  if (!state.selected) { elements.fileTree.textContent = "请先添加或选择项目。"; return; }
  if (!state.files.length) { elements.fileTree.textContent = "当前端点没有可预览文件。"; return; }
  const root = document.createElement("div"); root.className = "tree-root";
  const heading = document.createElement("details"); heading.className = "tree-folder"; heading.open = true;
  const summary = document.createElement("summary"); summary.innerHTML = '<span class="tree-label"></span>'; summary.querySelector(".tree-label").textContent = state.selected.name;
  const children = document.createElement("div"); children.className = "tree-children"; renderTreeNode(treeFromFiles(state.files), children); heading.append(summary, children); root.append(heading); elements.fileTree.append(root);
}

async function loadTree({ reopen = true } = {}) {
  const requestId = ++treeRequestId;
  const projectId = state.selectedId;
  const layer = state.activeLayer;
  if (!state.selectedId) { state.files = []; renderFileTree(); return; }
  elements.treeTitle.textContent = layerConfig[state.activeLayer].title;
  const result = await api(`/projects/${encodeURIComponent(state.selectedId)}/sources?layer=${encodeURIComponent(layerConfig[state.activeLayer].api)}`);
  if (requestId !== treeRequestId || projectId !== state.selectedId || layer !== state.activeLayer) return;
  state.files = (Array.isArray(result) ? result : Array.isArray(result.files) ? result.files : [])
    .filter((file) => isVisibleSource(String(file.path || file.filePath || "").replaceAll("\\", "/"), file));
  const visiblePaths = new Set(state.files.map((file) => file.path || file.filePath));
  state.openTabs = state.openTabs.filter((tab) => visiblePaths.has(tab.path));
  if (!reopen || !state.files.some((file) => (file.path || file.filePath) === state.selectedPath)) state.selectedPath = null;
  state.activeTabPath = state.selectedPath;
  renderFileTree();
  if (state.selectedPath) { const file = state.files.find((item) => (item.path || item.filePath) === state.selectedPath); if (file) await openFile(file, { rerender: false }); }
  else resetPreview();
}

function renderPreviewTabs() {
  elements.previewTabs.replaceChildren();
  for (const tab of state.openTabs) {
    const item = document.createElement("div"); item.className = `preview-tab${tab.path === state.activeTabPath ? " active" : ""}`; item.draggable = true; item.dataset.path = tab.path; item.setAttribute("role", "tab"); item.setAttribute("aria-selected", String(tab.path === state.activeTabPath));
    const main = document.createElement("button"); main.type = "button"; main.className = "preview-tab-main"; main.title = tab.path; main.textContent = tab.path.split("/").at(-1); main.addEventListener("click", () => { const file = state.files.find((entry) => (entry.path || entry.filePath) === tab.path); if (file) void openFile(file, { addTab: false }); });
    const close = document.createElement("button"); close.type = "button"; close.className = "preview-tab-close"; close.setAttribute("aria-label", `关闭 ${tab.path}`); close.textContent = "×"; close.addEventListener("click", (event) => {
      event.stopPropagation();
      const index = state.openTabs.findIndex((entry) => entry.path === tab.path);
      if (index < 0) return;
      state.openTabs.splice(index, 1);
      if (state.activeTabPath !== tab.path) { renderPreviewTabs(); return; }
      const next = state.openTabs[Math.max(0, index - 1)] || state.openTabs[0];
      state.activeTabPath = next?.path || null;
      state.selectedPath = next?.path || null;
      savePreferences(); renderPreviewTabs(); renderFileTree();
      if (next) { const file = state.files.find((entry) => (entry.path || entry.filePath) === next.path); if (file) void openFile(file, { rerender: false, addTab: false }); }
      else resetPreview();
    });
    item.append(main, close); item.addEventListener("dragstart", (event) => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", tab.path); item.classList.add("dragging"); }); item.addEventListener("dragend", () => item.classList.remove("dragging")); item.addEventListener("dragover", (event) => { event.preventDefault(); item.classList.add("drop-target"); }); item.addEventListener("dragleave", () => item.classList.remove("drop-target")); item.addEventListener("drop", (event) => { event.preventDefault(); item.classList.remove("drop-target"); const from = state.openTabs.findIndex((entry) => entry.path === event.dataTransfer.getData("text/plain")); const to = state.openTabs.findIndex((entry) => entry.path === tab.path); if (from < 0 || to < 0 || from === to) return; const [moved] = state.openTabs.splice(from, 1); state.openTabs.splice(to, 0, moved); renderPreviewTabs(); }); elements.previewTabs.append(item);
  }
}

function bindPaneSplitter(button, side) {
  const isFile = side === "file";
  const pane = isFile ? button.previousElementSibling : button.nextElementSibling;
  button.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    button.setPointerCapture(event.pointerId);
    const start = event.clientX;
    const initial = pane.getBoundingClientRect().width;
    const move = (moveEvent) => {
      const delta = moveEvent.clientX - start;
      const value = isFile ? Math.max(220, Math.min(560, initial + delta)) : Math.max(230, Math.min(460, initial - delta));
      state.paneWidths[side] = value;
      document.documentElement.style.setProperty(`--${side}-pane-width`, `${value}px`);
    };
    const end = () => {
      button.releasePointerCapture?.(event.pointerId);
      button.removeEventListener("pointermove", move);
      button.removeEventListener("pointerup", end);
      button.removeEventListener("pointercancel", end);
      localStorage.setItem("latex-workbench-pane-widths", JSON.stringify(state.paneWidths));
    };
    button.addEventListener("pointermove", move);
    button.addEventListener("pointerup", end);
    button.addEventListener("pointercancel", end);
  });
}

function restorePaneWidths() { try { const value = JSON.parse(localStorage.getItem("latex-workbench-pane-widths") || "{}"); for (const side of ["file", "info"]) if (Number.isFinite(value[side])) state.paneWidths[side] = value[side]; } catch {} for (const side of ["file", "info"]) document.documentElement.style.setProperty(`--${side}-pane-width`, `${state.paneWidths[side]}px`); }

function resetPreview() {
  previewRequestId += 1;
  elements.previewEmpty.hidden = false; elements.textPreview.hidden = true; elements.mediaPreview.hidden = true; elements.imagePreview.hidden = true; elements.pdfPreview.hidden = true;
  elements.previewEmpty.querySelector("strong").textContent = "选择文件开始预览"; elements.previewEmpty.querySelector("span").textContent = "支持文本、PDF、PNG、JPG、JPEG、GIF、WEBP、BMP 与 SVG 文本。";
  elements.imagePreview.removeAttribute("src"); elements.pdfPreview.removeAttribute("src");
  elements.currentPath.textContent = "—"; elements.previewKind.textContent = "只读预览"; renderPreviewTabs();
  for (const id of ["infoPath", "infoType", "infoSize", "infoDigest", "infoEncoding"]) elements[id].textContent = "—";
}
function escapeHtml(value) { return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"); }
function highlightLine(line) {
  const token = /(%.*$|\\[A-Za-z@]+|\\.|\$[^$]*\$|[{}\[\]])/g; let cursor = 0; let html = "";
  for (const match of line.matchAll(token)) { html += escapeHtml(line.slice(cursor, match.index)); const value = match[0]; const kind = value.startsWith("%") ? "comment" : value.startsWith("\\") ? "command" : value.startsWith("$") ? "math" : "brace"; html += `<span class="tok-${kind}">${escapeHtml(value)}</span>`; cursor = match.index + value.length; if (kind === "comment") break; }
  return html + escapeHtml(line.slice(cursor));
}
function renderText(content) { previewText = String(content || ""); elements.textPreview.innerHTML = previewText.split(/\r?\n/).map((line, index) => `<span class="code-line"><span class="line-no">${index + 1}</span><span class="line-code">${highlightLine(line) || " "}</span></span>`).join(""); }
function selectPreviewText(event) {
  if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "a" || elements.textPreview.hidden || document.querySelector("dialog[open]")) return;
  if (event.target instanceof Element && (event.target.closest("input, textarea, select") || event.target.isContentEditable)) return;
  const selection = window.getSelection();
  if (!selection) return;
  event.preventDefault();
  elements.textPreview.focus({ preventScroll: true });
  const range = document.createRange();
  range.selectNodeContents(elements.textPreview);
  selection.removeAllRanges();
  selection.addRange(range);
}
function copyEntirePreview(event) {
  if (elements.textPreview.hidden || !event.clipboardData) return;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  if (range.startContainer !== elements.textPreview || range.endContainer !== elements.textPreview || range.startOffset !== 0 || range.endOffset !== elements.textPreview.childNodes.length) return;
  event.preventDefault();
  event.clipboardData.setData("text/plain", previewText);
}
function showPreviewMessage(title, message) { elements.textPreview.hidden = true; elements.mediaPreview.hidden = true; elements.imagePreview.hidden = true; elements.pdfPreview.hidden = true; elements.previewEmpty.querySelector("strong").textContent = title; elements.previewEmpty.querySelector("span").textContent = message; elements.previewEmpty.hidden = false; }

function showManualBuildPreview() {
  const revision = state.selected?.revisions?.generated;
  if (!state.selectedId || !revision?.pdfPath || !revision?.revisionId) { showToast("当前没有可预览的手动编译结果。", true); return; }
  state.selectedPath = null; savePreferences(); renderFileTree();
  elements.previewEmpty.hidden = true; elements.textPreview.hidden = true; elements.imagePreview.hidden = true;
  elements.mediaPreview.hidden = false; elements.pdfPreview.hidden = false;
  elements.pdfPreview.src = `/api/projects/${encodeURIComponent(state.selectedId)}/pdf/authoring?revision=${encodeURIComponent(revision.revisionId)}&_manual=${Date.now()}`;
  elements.previewKind.textContent = "手动编译 PDF";
  elements.currentPath.textContent = `生成修订 · ${revision.revisionId}`;
  elements.infoPath.textContent = "/生成产物/手动编译结果.pdf"; elements.infoType.textContent = "PDF"; elements.infoSize.textContent = "—"; elements.infoDigest.textContent = shortDigest(revision.digest); elements.infoEncoding.textContent = "二进制";
}

async function openFile(file, { rerender = true, addTab = true } = {}) {
  const requestId = ++previewRequestId;
  const projectId = state.selectedId;
  const layer = state.activeLayer;
  const current = () => requestId === previewRequestId && projectId === state.selectedId && layer === state.activeLayer;
  const filePath = file.path || file.filePath; state.selectedPath = filePath; state.activeTabPath = filePath; if (addTab && !state.openTabs.some((tab) => tab.path === filePath)) state.openTabs.push({ path: filePath }); savePreferences(); renderPreviewTabs(); if (rerender) renderFileTree();
  elements.currentPath.textContent = filePath;
  elements.infoPath.textContent = `/${filePath}`; elements.infoType.textContent = extension(filePath).slice(1).toUpperCase() || "文本"; elements.infoSize.textContent = formatBytes(file.size ?? file.bytes); elements.infoDigest.textContent = shortDigest(file.digest); elements.infoEncoding.textContent = file.encoding || "—";
  elements.previewEmpty.hidden = true; elements.textPreview.hidden = true; elements.mediaPreview.hidden = true; elements.imagePreview.hidden = true; elements.pdfPreview.hidden = true;
  const ext = extension(filePath); const params = new URLSearchParams({ layer: layerConfig[state.activeLayer].api, path: filePath });
  const declaredPreview = file.previewKind || null;
  const mediaKind = new Set(["image", "pdf"]).has(declaredPreview) ? declaredPreview : declaredPreview ? null : ext === ".pdf" ? "pdf" : IMAGE_EXTENSIONS.has(ext) ? "image" : null;
  if (mediaKind) {
    elements.mediaPreview.hidden = false; const url = `/api/projects/${encodeURIComponent(state.selectedId)}/source/preview?${params}`;
    if (mediaKind === "pdf") { elements.pdfPreview.src = url; elements.pdfPreview.hidden = false; elements.previewKind.textContent = "PDF 预览"; }
    else { elements.imagePreview.onerror = () => { if (current()) showPreviewMessage("图片预览失败", "媒体流读取失败；请刷新文件树后重试。"); }; elements.imagePreview.src = url; elements.imagePreview.hidden = false; elements.previewKind.textContent = "图片预览"; }
    return;
  }
  if (!TEXT_EXTENSIONS.has(ext)) { elements.previewEmpty.hidden = false; elements.previewEmpty.querySelector("strong").textContent = "此文件不支持直接预览"; elements.previewEmpty.querySelector("span").textContent = "文件仍会参与完整项目同步与冲突检测。"; return; }
  let source;
  try { source = await api(`/projects/${encodeURIComponent(projectId)}/source?${params}`); }
  catch (error) { if (current()) showPreviewMessage("文件预览失败", error.message); return; }
  if (!current()) return;
  elements.infoSize.textContent = formatBytes(source.size ?? source.bytes ?? file.size); elements.infoDigest.textContent = shortDigest(source.digest || file.digest); elements.infoEncoding.textContent = source.encoding || "UTF-8";
  elements.previewKind.textContent = state.activeLayer === "lyx" && ext === ".lyx" ? "LyX 格式" : "只读文本"; renderText(source.content || ""); elements.textPreview.hidden = false;
}

async function openProjectFolder() {
  if (!state.selectedId) return;
  await runAction(elements.openProjectFolder, "正在打开项目文件夹…", () => api(`/projects/${encodeURIComponent(state.selectedId)}/folder/open`, { method: "POST", body: JSON.stringify({ layer: layerConfig[state.activeLayer].api }) }));
  showToast("已发送打开文件夹请求；若未出现窗口，可点击上方项目路径复制目录。");
}

function lyxProjectFolder(project = state.selected) {
  return String(project?.canonicalLyxPath || "").replace(/[\\/][^\\/]+$/, "").replace(/^([A-Za-z]):$/, "$1:\\");
}

async function copyLyxProjectFolder() {
  const folderPath = lyxProjectFolder();
  if (!folderPath) return;
  try {
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
    await navigator.clipboard.writeText(folderPath);
    showToast("已复制 LyX 项目文件夹路径。");
  } catch {
    elements.localPath.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(elements.localPath);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    showToast("自动复制不可用，已选中目录；按 Ctrl+C 复制。");
  }
}

async function selectLayer(layer) {
  if (!layerConfig[layer] || state.busy) return; state.activeLayer = layer; state.selectedPath = null; state.activeTabPath = null; state.openTabs = []; renderPreviewTabs();
  elements.lyxEndpoint.classList.toggle("active", layer === "lyx"); elements.overleafEndpoint.classList.toggle("active", layer === "remote");
  elements.lyxEndpoint.setAttribute("aria-pressed", String(layer === "lyx")); elements.overleafEndpoint.setAttribute("aria-pressed", String(layer === "remote")); savePreferences(); renderProjectSummary(); await loadTree({ reopen: false });
}
function showAttention({ title, message, details = "", handoff = {} }) {
  state.attention = handoff;
  elements.openConflictReview.hidden = !(handoff.recovery || handoff.writeback || handoff.conflictId || (handoff.review === "tex-to-lyx" && handoff.candidateId));
  elements.openConflictReview.textContent = handoff.recovery === "login" ? "登录 Overleaf" : handoff.recovery === "finish-login" ? "完成登录检查" : handoff.writeback ? "刷新核对远端" : handoff.recovery === "restart-publish" ? "重新准备发布" : handoff.recovery === "restart-update" ? "重新准备更新" : handoff.recovery === "refresh-state" ? "刷新项目状态" : "打开冲突工作室";
  elements.attentionTitle.textContent = title;
  elements.attentionMessage.textContent = message;
  elements.attentionDetails.textContent = details;
  elements.attentionDialog.showModal();
}
function handleOperationError(error) {
  if (error.details?.writeback) { const outcome = error.details.writeback; showAttention({ title: "写回验证未完成", message: error.message, details: `事务：${outcome.transactionId || "未知"}\n状态：${outcome.state}\n旧确认已失效。请先点击“刷新远端”核对内容，再重新准备发布。`, handoff: { writeback: outcome } }); return; }
  if (["OVERLEAF_LOGIN_REQUIRED", "OVERLEAF_LOGIN_IN_PROGRESS"].includes(error.code)) {
    showAttention({ title: "需要登录 Overleaf", message: error.message || "工作台专用浏览器尚未登录 Overleaf。", details: "登录后重新刷新并准备发布；不会自动执行旧写回计划。", handoff: { recovery: error.code === "OVERLEAF_LOGIN_IN_PROGRESS" ? "finish-login" : "login" } });
    return;
  }
  if (error.code === "OVERLEAF_BROWSER_BUSY") {
    showAttention({ title: "Overleaf 操作尚未结束", message: error.message, handoff: { recovery: "refresh-state" } });
    return;
  }
  if (["OVERLEAF_NETWORK_NAVIGATION_FAILED", "OVERLEAF_NETWORK_REQUEST_FAILED"].includes(error.code)) {
    state.transaction = null;
    showAttention({ title: "连接 Overleaf 失败", message: error.message, details: "已完成的冲突决定仍保留。连接恢复后请重新准备同步；不会自动执行旧写回计划。", handoff: { recovery: state.syncIntent === "lyx-to-overleaf-prepare" ? "restart-publish" : state.syncIntent === "overleaf-to-lyx" ? "restart-update" : "refresh-state" } });
    return;
  }
  const recovery = conflictErrorRecovery(error);
  if (recovery) {
    state.transaction = null;
    showAttention({ title: recovery === "refresh-state" ? "冲突状态已更新" : "需要重新准备同步", message: error.message, details: "已完成的决定仍保留。旧冲突不会重新打开；写回仍需新的计划和明确确认。", handoff: { recovery } });
    return;
  }
  const conflictId = error.conflictId || error.details?.conflictId || null; const authority = String(error.code || "").startsWith("OVERLEAF_") || error.details?.conflictKind === "authority";
  if (conflictId) { const resume = state.syncIntent || (error.code === "OVERLEAF_PREPARE_CONFLICT" ? "lyx-to-overleaf-prepare" : error.code === "OVERLEAF_PULL_CONFLICT" ? "overleaf-to-lyx" : null); const taskLabel = authority && resume === "overleaf-to-lyx" ? "第一轮：TeX / 项目文件三方合并" : authority ? "Overleaf 三方同步" : "LyX 本地合并"; const decisionCarryover = authority ? state.pendingAuthorityDecisionCarryover : null; const continuationConflictId = resume === "lyx-to-overleaf-prepare" ? state.pendingPublishResumeConflictId : null; elements.attentionDialog.close(); void conflictStudio.open({ kind: authority ? "authority" : "local", conflictId, taskLabel, projectId: state.selectedId, resume, continuationConflictId, decisionCarryover }).catch((studioError) => conflictErrorRecovery(studioError) ? handleOperationError(studioError) : showAttention({ title: "无法打开冲突工作室", message: studioError.message, details: `冲突编号：${conflictId}`, handoff: { conflictKind: authority ? "authority" : "local", conflictId, resume, continuationConflictId } })); return; }
  if (error.code === "LEASE_BUSY") { showAttention({ title: "项目仍被占用", message: "工作台检测到尚未结束的编辑占用。", details: "如果原 LyX 已经闪退或关闭，请在右侧“操作”中点击“解除失联占用”，然后重新打开。该操作不会修改任何项目文件。", handoff: {} }); return; }
  const issues = (error.details?.issues || []).map((issue) => `${issue.label || issue.id}${issue.reason ? `：${issue.reason}` : ""}`);
  showAttention({ title: "操作没有完成", message: error.message, details: [`错误代码：${error.code || "未知"}`, ...issues].join("\n"), handoff: {} });
}

async function recoverSyncWorkflow(recovery) {
  elements.attentionDialog.close();
  if (recovery === "login" || recovery === "finish-login") {
    return runAction(elements.openConflictReview, "正在恢复 Overleaf 登录", async () => {
      const finish = recovery === "finish-login";
      await api(`/projects/${encodeURIComponent(state.selectedId)}/sync/login/${finish ? "finish" : "open"}`, { method: "POST", body: "{}" });
      state.transaction = null;
      if (!finish) showAttention({ title: "请在专用窗口登录", message: "已打开工作台使用的 Overleaf 登录窗口。", handoff: { recovery: "finish-login" } });
      else {
        await checkWritebackCompatibility({ announceFailure: true });
        showToast("登录与项目访问已验证，请重新刷新线上版本。");
      }
    });
  }
  if (recovery === "restart-publish") return preparePublish();
  if (recovery === "restart-update") return updateFromOverleaf();
  await loadProjects();
  await loadTree({ reopen: false });
  showToast("项目状态已刷新。已完成的冲突无需重复提交。");
}
async function runAction(button, message, action) {
  setBusy(true, message); button.setAttribute("aria-busy", "true");
  try { return await action(); } catch (error) { handleOperationError(error); throw error; }
  finally { button.removeAttribute("aria-busy"); setBusy(false); await loadProjects().catch(() => {}); renderProjectSummary(); }
}
async function runSyncAction(button, message, operation, action) {
  if (state.busy) return;
  state.syncIntent = operation === "overleaf-to-lyx" ? operation : operation.startsWith("lyx-to-overleaf") ? "lyx-to-overleaf-prepare" : null;
  try {
    return await runAction(button, message, async () => {
      const stop = await pollSyncProgress(operation);
      try { return await action(); } finally { await stop(); }
    });
  } finally { state.syncIntent = null; }
}

async function updateFromOverleaf({ resumeConflictId = null, decisionCarryover = null } = {}) {
  if (state.busy) return;
  state.pendingAuthorityDecisionCarryover = decisionCarryover;
  let result;
  try {
    result = await runSyncAction(elements.updateFromOverleaf, "正在获取 Overleaf 最新完整状态并更新 LyX…", "overleaf-to-lyx", () => api(`/projects/${encodeURIComponent(state.selectedId)}/sync/overleaf-to-lyx`, { method: "POST", body: JSON.stringify({ resumeConflictId, confirmed: true }) }));
  } catch (error) {
    // A refreshed authority conflict is the expected handoff: handleOperationError
    // already opened it with the safely matched decisions.
    if (decisionCarryover && error.code === "OVERLEAF_PULL_CONFLICT") return;
    throw error;
  } finally {
    state.pendingAuthorityDecisionCarryover = null;
  }
  if (result.status === "latest") showToast("Overleaf 没有新的修改；已保留当前 LyX 本地编辑。");
  else if (result.status === "updated") showToast("Overleaf 的变化已安全更新到 LyX；未自动编译 PDF。");
  else if (result.status === "review-required") { const candidate = result.candidateResult?.candidate; await conflictStudio.open({ kind: "tex", candidateId: candidate?.candidateId, taskLabel: result.reason === "initial-review" ? "首次导入：TeX→LyX 往返复核" : "更新前复核：内容与转换差异", projectId: state.selectedId }); }
  await loadTree({ reopen: false });
}
async function refreshOverleafSnapshot() {
  if (state.busy) return;
  const result = await runSyncAction(elements.refreshRemote, "正在获取 Overleaf 最新线上版本…", "overleaf-refresh", () => api(`/projects/${encodeURIComponent(state.selectedId)}/sync/refresh`, { method: "POST", body: JSON.stringify({ leaseSessionId: ownsNativeLyxLease() ? state.sessionId : null }) }));
  if (state.activeLayer === "remote") await loadTree({ reopen: false });
  showToast(result.changed ? "已获取 Overleaf 最新线上版本并刷新本地副本；未修改 LyX。" : "Overleaf 线上版本没有变化；未修改 LyX。");
}
async function preparePublish({ resumeConflictId = null, decisionCarryover = null } = {}) {
  if (state.busy) return;
  state.pendingAuthorityDecisionCarryover = decisionCarryover;
  state.pendingPublishResumeConflictId = resumeConflictId;
  try {
    let result;
    try {
      result = await runSyncAction(elements.publishToOverleaf, "正在比对最新版、发布 LyX 内容并校验写回…", "lyx-to-overleaf-prepare", () => api(`/projects/${encodeURIComponent(state.selectedId)}/sync/lyx-to-overleaf`, { method: "POST", body: JSON.stringify({ resumeConflictId, confirmed: true }) }));
    } catch (error) {
      // A refreshed authority conflict is the expected handoff: handleOperationError
      // already opened it with the safely matched decisions.
      if (decisionCarryover && error.code === "OVERLEAF_PREPARE_CONFLICT") return;
      throw error;
    }
    if (result.status === "blocked") { showAttention({ title: "发布准备被阻止", message: "LyX 项目没有生成可发布的冻结树。", details: result.reason || "请检查当前项目的导出状态和错误提示。", handoff: {} }); return; }
    if (result.status === "latest") { showToast("Overleaf 已与本次核验的 LyX 发布内容一致；本次没有写入任何文件。"); return; }
    if (result.executed === true) {
      showToast("Overleaf 写回已完成并通过重新抓取验证。");
      await selectLayer("remote");
    }
  } finally {
    state.pendingAuthorityDecisionCarryover = null;
    state.pendingPublishResumeConflictId = null;
  }
}
async function manualCompile() {
  const result = await runAction(elements.manualCompile, "正在编译 LyX…", () => api(`/projects/${encodeURIComponent(state.selectedId)}/build/authoring`, { method: "POST", body: "{}" }));
  if (result.status !== "ready") {
    const message = result.message || (result.reason === "lease"
      ? "项目正在另一个会话中编辑，请在当前 LyX 窗口内编译。"
      : "本次编译没有生成 PDF，请查看项目状态。");
    showToast(message, true);
    return;
  }
  showManualBuildPreview();
}
async function toggleLyxEditor() {
  const finishing = ownsNativeLyxLease();
  const action = finishing ? "finish" : "open";
  const result = await runAction(elements.openLyxEditor, finishing ? "正在结束 LyX 编辑会话…" : "正在取得编辑权限并打开 LyX…", () => api(`/projects/${encodeURIComponent(state.selectedId)}/authoring/${action}`, { method: "POST", body: JSON.stringify(finishing ? { launchId: state.nativeLaunchId, rebuild: false } : {}) }));
  if (finishing) { state.nativeLaunchId = null; showToast(result.changed ? "LyX 编辑会话已结束；检测到文档变化，未自动编译。" : "LyX 编辑会话已结束；文档没有变化。"); }
  else { state.nativeLaunchId = result.nativeLaunch?.launchId || null; showToast("已在项目固定的 LyX 中打开 canonical 文档。"); }
}

async function forceReleaseLostLease() {
  const leaseId = state.selected?.lease?.leaseId;
  if (!state.selectedId || !leaseId) { await loadProjects(); return; }
  if (!window.confirm("仅解除当前页面所见的失联占用记录，不修改 LyX、TeX、PDF 或 Overleaf。确认原编辑进程已经退出后再继续。")) return;
  const result = await runAction(elements.forceReleaseLease, "正在核对并解除失联占用…", () => api(`/projects/${encodeURIComponent(state.selectedId)}/lease/force-release`, { method: "POST", body: JSON.stringify({ confirmed: true, expectedLeaseId: leaseId }) }));
  state.nativeLaunchId = null;
  showToast(result.released ? "失联占用已解除；项目文件未被修改。" : "占用已经结束；项目文件未被修改。");
}

function updateUnusedDeleteButton() {
  const selected = elements.unusedFilesList.querySelectorAll('input[type="checkbox"]:checked').length;
  elements.deleteUnusedFiles.disabled = state.busy || selected === 0;
  elements.deleteUnusedFiles.textContent = selected ? `移到回收站 · ${selected} 个文件` : "移到 Windows 回收站";
}

function renderUnusedFiles(result) {
  state.unusedFiles = Array.isArray(result.files) ? result.files : [];
  elements.unusedFilesList.replaceChildren();
  elements.unusedFilesSummary.textContent = state.unusedFiles.length
    ? `检测到 ${state.unusedFiles.length} 个未使用文件，请手动选择。`
    : "没有检测到可安全列出的未使用文件。";
  if (result.warnings?.length) elements.unusedFilesSummary.textContent += ` ${result.warnings.join(" ")}`;
  if (!state.unusedFiles.length) {
    const empty = document.createElement("div"); empty.className = "unused-files-empty"; empty.textContent = "主文档、canonical LyX、动态引用相关文件和工作台内部文件不会列入删除候选。"; elements.unusedFilesList.append(empty);
  }
  for (const file of state.unusedFiles) {
    const row = document.createElement("label"); row.className = "unused-file-row";
    const checkbox = document.createElement("input"); checkbox.type = "checkbox"; checkbox.dataset.path = file.path; checkbox.addEventListener("change", updateUnusedDeleteButton);
    const copy = document.createElement("span"); copy.className = "unused-file-copy";
    const name = document.createElement("code"); name.textContent = file.path;
    const meta = document.createElement("small"); meta.textContent = `${formatBytes(file.bytes)} · ${file.copies.map((item) => item.label).join("、")} · ${shortDigest(file.digest)}`;
    const reason = document.createElement("small"); reason.className = "unused-file-reason"; reason.textContent = file.reason;
    copy.append(name, meta, reason); row.append(checkbox, copy); elements.unusedFilesList.append(row);
  }
  updateUnusedDeleteButton();
}

async function openUnusedFiles() {
  if (!state.selectedId) return;
  setBusy(true, "正在分析主文档引用…");
  try {
    const result = await api(`/projects/${encodeURIComponent(state.selectedId)}/unused-files`);
    renderUnusedFiles(result);
    elements.unusedFilesDialog.showModal();
  } catch (error) {
    showToast(error.message, true);
  } finally {
    setBusy(false);
    updateUnusedDeleteButton();
  }
}

async function deleteSelectedUnusedFiles() {
  const selectedPaths = new Set([...elements.unusedFilesList.querySelectorAll('input[type="checkbox"]:checked')].map((input) => input.dataset.path));
  const selected = (state.unusedFiles || []).filter((file) => selectedPaths.has(file.path));
  if (!selected.length) return;
  setBusy(true, "正在将所选本地副本移入 Windows 回收站…");
  try {
    const result = await api(`/projects/${encodeURIComponent(state.selectedId)}/unused-files/delete`, { method: "POST", body: JSON.stringify({ confirmed: true, files: selected.map(({ path: filePath, digest }) => ({ path: filePath, digest })) }) });
    const fresh = await api(`/projects/${encodeURIComponent(state.selectedId)}/unused-files`);
    const remainingPaths = new Set((fresh.files || []).map((file) => file.path));
    const notRemoved = selected.filter((file) => remainingPaths.has(file.path));
    if (notRemoved.length) throw new Error(`删除后核验失败：${notRemoved.map((file) => file.path).join("、")}`);
    elements.unusedFilesDialog.close();
    await loadTree({ reopen: false });
    await loadProjects();
    showToast(`已将 ${result.deleted.length} 个文件的 ${result.recycledCopies} 个本地副本移入 Windows 回收站；下一次发布会生成远端删除计划。`);
  } catch (error) {
    showToast(error.message, true);
  } finally {
    setBusy(false);
    updateUnusedDeleteButton();
  }
}

function pendingTexCandidate(project = state.selected) {
  const candidate = project?.reconciliationCandidate;
  return candidate?.candidateId && !["adopted", "rejected", "superseded", "stale"].includes(candidate.state) ? candidate : null;
}

async function openPendingReview() {
  if (state.busy || !state.selectedId) return;
  const projectId = state.selectedId;
  if (!state.selected?.conflicts && (state.selected?.initialLyxReviewRequired || pendingTexCandidate())) {
    let candidate = pendingTexCandidate();
    if (!candidate) {
      const result = await runAction(elements.openConflictStudio, "正在生成初始 LyX 候选…", () => api(`/projects/${encodeURIComponent(projectId)}/transfer/local-to-lyx/candidate`, { method: "POST", body: JSON.stringify({ compilePdf: false }) }));
      candidate = result?.candidate;
      if (!candidate?.candidateId) throw new Error("尚未生成可审阅的 LyX 候选，请检查导入结果后重试。");
    }
    await conflictStudio.open({ kind: "tex", candidateId: candidate.candidateId, projectId, taskLabel: "继续审阅 LyX 候选" });
    return;
  }
  const operation = state.selected?.syncOperation?.operation;
  const resume = operation === "prepare-both" ? "lyx-to-overleaf-prepare" : (["pull", "overleaf-to-lyx"].includes(operation) ? "overleaf-to-lyx" : null);
  await conflictStudio.open({ kind: "discover", taskLabel: "项目待处理冲突", projectId, resume });
}

function openProjectDialog() {
  if (state.busy) return;
  elements.projectImportError.hidden = true;
  elements.projectDialog.showModal();
}

function setImportLoginHint(message = "") {
  importLoginHint.textContent = message;
  importLoginHint.hidden = !message;
  openImportLoginButton.hidden = !message;
  if (message) importLoginHint.scrollIntoView({ block: "nearest" });
}

async function importProject({ openLogin = false } = {}) {
  if (state.busy || !elements.projectForm.reportValidity()) return;
  const data = Object.fromEntries([...new FormData(elements.projectForm)].map(([key, value]) => [key, String(value).trim()]).filter(([, value]) => value));
  const login = (action) => api(`/overleaf/import-login/${action}`, { method: "POST", body: JSON.stringify({ overleafUrl: data.overleafUrl }) });
  const openLoginWindow = async () => {
    importLoginPending = true;
    setImportLoginHint("请在工作台专用窗口登录 Overleaf，再回来继续导入。");
    await login("open");
  };
  elements.projectImportError.hidden = true;
  elements.importProject.disabled = true;
  openImportLoginButton.disabled = true;
  importUrlField.readOnly = true;
  elements.importProject.textContent = openLogin ? "正在打开登录窗口…" : importLoginPending ? "正在检查登录…" : "正在导入…";
  setBusy(true, "正在读取 Overleaf 完整副本并创建本地 LyX 项目…");
  try {
    if (openLogin) return await openLoginWindow();
    if (importLoginPending) {
      await login("finish").catch((error) => {
        if (error.code !== "OVERLEAF_LOGIN_REQUIRED" || !error.details?.loginWindowClosed) throw error;
      });
      importLoginPending = false;
      setImportLoginHint();
      elements.importProject.textContent = "正在导入…";
    }
    const project = await api("/projects", { method: "POST", body: JSON.stringify(data) }).catch(async (error) => {
      if (error.code === "OVERLEAF_LOGIN_REQUIRED") {
        await openLoginWindow();
        return null;
      }
      if (error.code === "OVERLEAF_LOGIN_IN_PROGRESS") {
        importLoginPending = true;
        setImportLoginHint("请完成工作台专用窗口里的 Overleaf 登录，再回来继续导入。");
        return null;
      }
      throw error;
    });
    if (!project) return;
    state.selectedId = project.projectId;
    state.activeLayer = "lyx";
    state.selectedPath = null;
    state.compatibility = null;
    state.compatibilityProjectId = null;
    state.compatibilityRequestId += 1;
    state.nativeLaunchId = null;
    elements.projectDialog.close();
    elements.projectForm.reset();
    savePreferences();
    await loadProjects();
    setBusy(false);
    await selectLayer("lyx");
    if (project.initialCandidate) {
      showToast("项目已导入，请审阅初始 LyX 候选。");
      await conflictStudio.open({ kind: "tex", candidateId: project.initialCandidate.candidateId, projectId: project.projectId, taskLabel: "初始 LyX 候选" });
    } else if (project.initialCandidateError) {
      showToast(`项目已导入，初始 LyX 候选生成失败：${project.initialCandidateError.message}`, true);
    } else {
      showToast("项目已导入。");
    }
  } catch (error) {
    if (elements.projectDialog.open) {
      elements.projectImportError.textContent = error.message;
      elements.projectImportError.hidden = false;
      showToast(error.message, true);
    } else {
      handleOperationError(error);
    }
  } finally {
    elements.importProject.disabled = false;
    openImportLoginButton.disabled = false;
    importUrlField.readOnly = false;
    elements.importProject.textContent = importLoginPending ? "登录后继续导入" : "导入项目";
    setBusy(false);
  }
}

function bindEvents() {
  elements.localPath.addEventListener("click", () => void copyLyxProjectFolder());
  document.addEventListener("keydown", selectPreviewText);
  elements.textPreview.addEventListener("copy", copyEntirePreview);
  elements.themeLight.addEventListener("click", () => applyTheme("light"));
  elements.themeDark.addEventListener("click", () => applyTheme("dark"));
  elements.projectSelect.addEventListener("change", async () => { state.compatibilityController?.abort(); state.compatibilityPromise = null; state.selectedId = elements.projectSelect.value || null; state.selected = state.projects.find((project) => project.projectId === state.selectedId) || null; state.selectedPath = null; state.activeTabPath = null; state.openTabs = []; resetPreview(); state.compatibility = null; state.compatibilityProjectId = null; state.compatibilityRequestId += 1; savePreferences(); renderProjectSummary(); await loadTree({ reopen: false }); await checkWritebackCompatibility(); });
  elements.addProject.addEventListener("click", openProjectDialog);
  elements.projectForm.addEventListener("submit", (event) => { event.preventDefault(); void importProject(); });
  openImportLoginButton.addEventListener("click", () => void importProject({ openLogin: true }));
  importUrlField.addEventListener("input", () => {
    importLoginPending = false;
    setImportLoginHint();
    elements.projectImportError.hidden = true;
    elements.importProject.textContent = "导入项目";
  });
  for (const button of [elements.closeProjectDialog, elements.cancelProjectDialog]) button.addEventListener("click", () => { if (!elements.importProject.disabled) elements.projectDialog.close(); });
  elements.projectDialog.addEventListener("cancel", (event) => { if (elements.importProject.disabled) event.preventDefault(); });
  elements.lyxEndpoint.addEventListener("click", () => void selectLayer("lyx")); elements.overleafEndpoint.addEventListener("click", () => void selectLayer("remote")); elements.openProjectFolder.addEventListener("click", () => void openProjectFolder().catch(() => {})); elements.unusedFilesButton.addEventListener("click", () => void openUnusedFiles()); elements.deleteUnusedFiles.addEventListener("click", () => void deleteSelectedUnusedFiles()); elements.refreshTree.addEventListener("click", () => void loadTree());
  elements.refreshRemote.addEventListener("click", () => void refreshOverleafSnapshot().catch(() => {}));
  bindPaneSplitter(elements.filePreviewSplitter, "file"); bindPaneSplitter(elements.previewInfoSplitter, "info");
  elements.updateFromOverleaf.addEventListener("click", () => void updateFromOverleaf().catch(() => {})); elements.publishToOverleaf.addEventListener("click", () => void preparePublish().catch(() => {})); elements.openLyxEditor.addEventListener("click", () => void toggleLyxEditor().catch(() => {})); elements.forceReleaseLease.addEventListener("click", () => void forceReleaseLostLease().catch(() => {})); elements.manualCompile.addEventListener("click", () => void manualCompile().catch(() => {})); elements.previewManualBuild.addEventListener("click", showManualBuildPreview);
  elements.openConflictStudio.addEventListener("click", () => void openPendingReview().catch(handleOperationError)); elements.openConflictReview.addEventListener("click", () => { const handoff = state.attention || {}; if (handoff.recovery) { void recoverSyncWorkflow(handoff.recovery).catch((error) => showToast(error.message, true)); return; } if (handoff.writeback) { elements.attentionDialog.close(); void refreshOverleafSnapshot().catch(() => {}); return; } const texReview = handoff.review === "tex-to-lyx"; elements.attentionDialog.close(); void conflictStudio.open({ kind: texReview ? "tex" : handoff.conflictKind || "discover", conflictId: texReview ? null : handoff.conflictId, candidateId: texReview ? handoff.candidateId || handoff.conflictId : null, taskLabel: "项目待处理冲突", projectId: state.selectedId, resume: handoff.resume || null, continuationConflictId: handoff.continuationConflictId || null }).catch((error) => showToast(error.message, true)); });
}

async function initialize() {
  restorePaneWidths();
  localStorage.removeItem("latex-workbench-mode");
  const entryUrl = new URL(window.location.href); entryUrl.searchParams.delete("mode");
  const addProjectRequested = entryUrl.searchParams.get("action") === "add-project";
  if (addProjectRequested) entryUrl.searchParams.delete("action");
  window.history.replaceState(null, "", `${entryUrl.pathname}${entryUrl.search}${entryUrl.hash}`);
  const saved = preferences(); state.activeLayer = layerConfig[saved.activeLayer] ? saved.activeLayer : "lyx"; state.selectedPath = saved.selectedPath || null; applyTheme(saved.theme, { persist: false });
  bindEvents(); state.sessionId = (await api("/session")).sessionId; await loadProjects({ preserve: false }); await selectLayer(state.activeLayer); await checkWritebackCompatibility();
  const requested = new URL(window.location.href); const conflictKind = requested.searchParams.get("conflictKind"); const conflictId = requested.searchParams.get("conflictId"); const requestedCandidateId = requested.searchParams.get("candidateId"); const review = requested.searchParams.get("review"); if (conflictKind || review) { const texReview = review === "tex-to-lyx"; requested.searchParams.delete("conflictKind"); requested.searchParams.delete("conflictId"); requested.searchParams.delete("candidateId"); requested.searchParams.delete("review"); window.history.replaceState(null, "", `${requested.pathname}${requested.search}${requested.hash}`); await conflictStudio.open({ kind: texReview ? "tex" : conflictKind, conflictId: texReview ? null : conflictId, candidateId: texReview ? requestedCandidateId || conflictId : null, taskLabel: "项目待处理冲突", projectId: state.selectedId }).catch(handleOperationError); }
  if (addProjectRequested) openProjectDialog();
  let polling = false;
  state.pollTimer = setInterval(async () => {
    if (polling || state.busy || document.hidden) return;
    polling = true;
    try { await loadProjects(); } catch {} finally { polling = false; }
  }, 3000);
}
initialize().catch((error) => { setBusy(false); elements.footerState.textContent = "本地服务不可用"; showToast(error.message, true); });
