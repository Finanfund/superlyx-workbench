import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { readJson, mutateJson } from "./atomic-json.mjs";

function checkTokenInput(token) {
  if (/^(?:https?:\/\/|git\s+clone\b)/i.test(token.trim())) {
    throw Object.assign(new Error("令牌框里填的是 Git 地址或克隆命令。请粘贴从 Overleaf 帐号设置生成的 Git 令牌。"), {
      code: "OVERLEAF_GIT_TOKEN_IS_ADDRESS", statusCode: 400
    });
  }
}

function protect(value, decrypt = false) {
  if (process.platform !== "win32") return Promise.resolve({ format: "private-file", data: value });
  const method = decrypt ? "Unprotect" : "Protect";
  const input = decrypt ? "[Convert]::FromBase64String($v)" : "[Text.Encoding]::UTF8.GetBytes($v)";
  const output = decrypt ? "[Text.Encoding]::UTF8.GetString($r)" : "[Convert]::ToBase64String($r)";
  const script = `Add-Type -AssemblyName System.Security; $v=[Console]::In.ReadToEnd(); $r=[Security.Cryptography.ProtectedData]::${method}(${input},$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Write(${output})`;
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let result = "";
    child.stdout.on("data", (chunk) => { result += chunk; });
    child.stderr.resume();
    child.once("error", () => reject(new Error("无法访问本机凭据保护。")));
    child.once("close", (code) => code === 0 ? resolve({ format: "dpapi", data: result }) : reject(new Error("无法访问本机凭据保护。")));
    child.stdin.on("error", () => {});
    child.stdin.end(value);
  });
}

export class SyncTransportSettings {
  constructor(runtimeRoot, { gitOnly = false } = {}) {
    this.root = path.join(path.resolve(runtimeRoot), "sync-transport");
    this.file = path.join(this.root, "settings.json");
    this.gitOnly = gitOnly;
  }
  identity(projectId) {
    if (!/^[a-f0-9]{24}$/i.test(projectId)) throw new Error("Invalid sync project identity.");
    return String(projectId).toLowerCase();
  }
  async public(projectId) {
    const id = this.identity(projectId);
    const config = (await readJson(this.file, () => ({ projects: {} }))).projects?.[id] || {};
    const mode = this.gitOnly ? "git" : config.mode || "auto";
    return { projectId: id, mode, gitRemote: `https://git@git.overleaf.com/${id}`, tokenConfigured: Boolean(config.credential), credentialProtection: process.platform === "win32" ? "dpapi-current-user" : "private-file", fallback: mode === "auto" };
  }
  async connection(projectId) {
    const id = this.identity(projectId);
    const config = (await readJson(this.file, () => ({ projects: {} }))).projects?.[id] || {};
    const mode = this.gitOnly ? "git" : config.mode || "auto";
    let token = null;
    if (config.credential) {
      const saved = JSON.parse(await readFile(path.join(this.root, `${id}.credential`), "utf8"));
      token = saved.format === "dpapi" ? (await protect(saved.data, true)).data : saved.data;
      if (mode === "git") checkTokenInput(token);
    }
    return { mode, remote: `https://git@git.overleaf.com/${id}`, token };
  }
  async save(projectId, { mode = this.gitOnly ? "git" : "auto", token = "", clearToken = false } = {}) {
    const id = this.identity(projectId);
    if (!["auto", "git", "browser"].includes(mode)) throw new Error("Invalid synchronization transport mode.");
    if (this.gitOnly && mode !== "git") {
      throw Object.assign(new Error("SuperLyX 通过 Git 连接 Overleaf。"), { code: "SUPERLYX_GIT_REQUIRED", statusCode: 400 });
    }
    if (typeof token !== "string" || token.length > 4096 || /[\r\n\0]/.test(token)) throw new Error("Invalid Git token.");
    checkTokenInput(token);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const secret = path.join(this.root, `${id}.credential`);
    if (token) {
      const temporary = `${secret}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(await protect(token)), { flag: "wx", mode: 0o600 });
        await rename(temporary, secret);
        await chmod(secret, 0o600);
      } finally { await rm(temporary, { force: true }); }
    }
    await mutateJson(this.file, () => ({ projects: {} }), (settings) => {
      settings.projects ||= {};
      const previous = settings.projects[id] || {};
      settings.projects[id] = { mode, credential: token ? true : clearToken ? false : Boolean(previous.credential) };
      return settings;
    });
    if (clearToken && !token) await rm(secret, { force: true });
    return this.public(id);
  }
}
