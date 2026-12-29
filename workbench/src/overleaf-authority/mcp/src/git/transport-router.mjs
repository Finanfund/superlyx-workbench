export class TransportRouter {
  constructor({ browser, git, settings, gitOnly = false }) {
    this.browser = gitOnly ? null : browser;
    this.git = git;
    this.settings = settings;
    this.gitOnly = gitOnly;
    this.selections = new Map();
  }
  #requireGit(transport) {
    if (transport !== "git") {
      throw Object.assign(new Error("这次操作需要新的 Overleaf Git 快照。请通过 Git 重新开始同步。"), {
        code: "SUPERLYX_GIT_REQUIRED", statusCode: 409, remoteMutationAttempted: false
      });
    }
  }
  async captureProject(input) {
    if (this.gitOnly) {
      if (input.transport != null) this.#requireGit(input.transport);
      return this.git.captureProject(input);
    }
    const config = await this.settings.public(input.projectId);
    if (input.transport === "git") return this.git.captureProject(input);
    if (input.transport === "browser" || config.mode === "browser") return this.browser.captureProject(input);
    if (config.tokenConfigured || config.mode === "git") {
      try {
        const snapshot = await this.git.captureProject(input);
        this.selections.set(input.projectId, { transport: "git" });
        return snapshot;
      } catch (error) {
        if (config.mode !== "auto" || error.code !== "OVERLEAF_GIT_UNAVAILABLE") throw error;
        this.selections.set(input.projectId, { transport: "browser", fallbackReason: "Git 权限或认证不可用，已使用非 Git 通道。" });
      }
    } else this.selections.set(input.projectId, { transport: "browser", fallbackReason: "Git 令牌尚未配置，已使用非 Git 通道。" });
    input.onProgress?.({ phase: "transport", message: this.selections.get(input.projectId)?.fallbackReason || "正在使用非 Git 通道" });
    const snapshot = await this.browser.captureProject(input);
    return { ...snapshot, transport: "browser", fallbackReason: this.selections.get(input.projectId)?.fallbackReason || null };
  }
  async assertRemoteCurrent(input) {
    const transport = input.proof?.transport;
    if (this.gitOnly) this.#requireGit(transport);
    return transport === "git" ? this.git.assertRemoteCurrent(input) : this.browser.assertRemoteCurrent(input);
  }
  async executeTransaction(input) {
    const transport = input.transaction.remoteProof?.transport;
    if (this.gitOnly) this.#requireGit(transport);
    return transport === "git" ? this.git.executeTransaction(input) : this.browser.executeTransaction(input);
  }
  async checkWritebackCompatibility(input) {
    if (this.gitOnly) {
      const test = await this.testConnection(input.projectId);
      return {
        compatible: test.connected, transport: "git", code: test.code, checkedAt: new Date().toISOString(),
        checks: [{ id: "git", label: "Git 连接", ok: test.connected }],
        issues: test.connected ? [] : [{ id: test.code, label: test.message }]
      };
    }
    if (!this.selections.has(input.projectId)) {
      const config = await this.settings.public(input.projectId);
      if (config.mode !== "browser" && (config.tokenConfigured || config.mode === "git")) {
        const test = await this.testConnection(input.projectId);
        if (test.connected) this.selections.set(input.projectId, { transport: "git" });
        else if (config.mode === "git") return { compatible: false, transport: "git", code: test.code, checkedAt: new Date().toISOString(), checks: [], issues: [{ id: test.code, label: test.message }] };
      }
    }
    if (this.selections.get(input.projectId)?.transport === "git") return { compatible: true, transport: "git", checkedAt: new Date().toISOString(), checks: [{ id: "git", label: "Git 连接", ok: true }], issues: [] };
    return this.browser.checkWritebackCompatibility(input);
  }
  async testConnection(projectId, { headOnly = false } = {}) {
    try {
      const repo = headOnly ? await this.git.probeHead(projectId) : await this.git.serial(projectId, () => this.git.repository(projectId));
      return { connected: true, transport: "git", commit: repo.commit, branch: repo.branch, message: "Git 读取连接成功，未修改远端。" };
    } catch (error) {
      return { connected: false, transport: "git", code: error.code || "OVERLEAF_GIT_FAILED", fallbackAvailable: !this.gitOnly, message: error.message };
    }
  }
  async openLogin(input) {
    if (this.gitOnly) this.#requireGit("browser");
    return this.browser.openLogin(input);
  }
  async finishLogin(input) {
    if (this.gitOnly) this.#requireGit("browser");
    return this.browser.finishLogin(input);
  }
  async releaseTransactionPage() { return this.browser?.releaseTransactionPage(); }
  async close() { return this.browser?.close(); }
}
