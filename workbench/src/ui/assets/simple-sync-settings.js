export function setupSyncSettings({ api, getProject, isBusy, changed }) {
  const ids = ["syncSettings", "syncSettingsDialog", "syncSettingsForm", "closeSyncSettings", "syncTransportMode", "syncGitRemote", "syncGitToken", "toggleSyncGitToken", "syncTokenStatus", "syncConnectionResult", "clearSyncGitToken", "testSyncGit"];
  const el = Object.fromEntries(ids.map((id) => [id, document.getElementById(id)]));
  let projectId = null;
  let busy = false;
  const setTokenVisible = (visible) => {
    el.syncGitToken.type = visible ? "text" : "password";
    el.toggleSyncGitToken.textContent = visible ? "隐藏令牌" : "显示令牌";
  };
  const show = (settings) => {
    el.syncTransportMode.value = settings.mode;
    el.syncGitRemote.value = settings.gitRemote;
    el.syncGitToken.placeholder = settings.tokenConfigured ? "留空保留已保存的令牌" : "粘贴 Git 令牌";
    el.syncTokenStatus.textContent = settings.tokenConfigured ? "已保存令牌" : "尚未配置令牌";
  };
  const run = async (operation) => {
    if (busy) return;
    busy = true;
    for (const element of el.syncSettingsForm.querySelectorAll("button, input, select")) element.disabled = true;
    try { await operation(); }
    catch (error) { el.syncConnectionResult.textContent = error.message; }
    finally { busy = false; for (const element of el.syncSettingsForm.querySelectorAll("button, input, select")) element.disabled = false; }
  };
  const save = async (clearToken = false) => {
    const token = el.syncGitToken.value.trim();
    const result = await api(`/projects/${encodeURIComponent(projectId)}/sync/transport`, { method: "PUT", body: JSON.stringify({ mode: el.syncTransportMode.value, token, clearToken }) });
    show(result);
    changed?.();
  };
  el.syncSettings.addEventListener("click", () => {
    const project = getProject();
    if (!project || isBusy()) return;
    projectId = project.projectId;
    el.syncConnectionResult.textContent = "正在读取设置…";
    el.syncSettingsDialog.showModal();
    void run(async () => { show(await api(`/projects/${encodeURIComponent(projectId)}/sync/transport`)); el.syncConnectionResult.textContent = ""; });
  });
  el.closeSyncSettings.addEventListener("click", () => { if (!busy) el.syncSettingsDialog.close(); });
  el.toggleSyncGitToken.addEventListener("click", () => setTokenVisible(el.syncGitToken.type === "password"));
  el.syncSettingsDialog.addEventListener("close", () => { el.syncGitToken.value = ""; setTokenVisible(false); });
  el.syncSettingsDialog.addEventListener("cancel", (event) => { if (busy) event.preventDefault(); });
  el.syncSettingsForm.addEventListener("submit", (event) => { event.preventDefault(); void run(async () => { await save(); el.syncConnectionResult.textContent = "设置已保存。"; }); });
  el.clearSyncGitToken.addEventListener("click", () => void run(async () => { el.syncGitToken.value = ""; setTokenVisible(false); await save(true); el.syncConnectionResult.textContent = "本机令牌已清除。"; }));
  el.testSyncGit.addEventListener("click", () => void run(async () => {
    await save();
    el.syncConnectionResult.textContent = "正在测试只读 Git 连接…";
    const result = await api(`/projects/${encodeURIComponent(projectId)}/sync/transport/test`, { method: "POST", body: "{}" });
    el.syncConnectionResult.textContent = result.message + (!result.connected && el.syncTransportMode.value === "auto" ? " 自动模式会使用非 Git 通道。" : "");
  }));
}
