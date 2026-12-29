import { spawn } from "node:child_process";

export function gitCommand(args, { cwd, env = {}, input = null, maxBytes = 512 * 1024 * 1024, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", ...env }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], signal });
    const chunks = []; let length = 0; let stderr = "";
    child.stdout.on("data", (chunk) => {
      length += chunk.length;
      if (length > maxBytes) child.kill();
      else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => { if (stderr.length < 16_384) stderr += chunk.toString("utf8"); });
    child.once("error", (error) => {
      if (error.name === "AbortError") {
        child.stdout.destroy();
        child.stderr.destroy();
        reject(Object.assign(new Error("Overleaf Git 版本查询超时。"), { code: "OVERLEAF_GIT_PROBE_TIMEOUT" }));
        return;
      }
      reject(Object.assign(new Error("本机 Git 未安装或无法启动。"), { code: "OVERLEAF_GIT_UNAVAILABLE" }));
    });
    child.once("close", (code) => {
      if (code === 0 && length <= maxBytes) return resolve(Buffer.concat(chunks));
      // Raw Git stderr can contain credential-bearing URLs and is deliberately
      // never exposed by the local API or operation logs.
      const unavailable = /Authentication failed|could not read (?:Username|Password)|repository .*not found|Repository not found|403|401|premium|not authorized|access denied/i.test(stderr);
      const stale = /stale info|fetch first|non-fast-forward|rejected/i.test(stderr);
      reject(Object.assign(new Error(unavailable ? "Overleaf Git 权限或身份验证不可用。" : stale ? "远端 Git 已变化，需要重新比较并确认。" : "Git 操作未完成。请检查连接及本机 Git。"), {
        code: unavailable ? "OVERLEAF_GIT_UNAVAILABLE" : stale ? "REMOTE_CHANGED_AFTER_APPROVAL" : "OVERLEAF_GIT_FAILED"
      }));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
