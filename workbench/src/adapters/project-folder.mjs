import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";

export async function openFolderInExplorer(directory, { platform = process.platform, spawnProcess = spawn } = {}) {
  if (platform !== "win32") throw Object.assign(new Error("当前服务环境不支持 Windows 文件资源管理器。"), { code: "EXPLORER_UNAVAILABLE", statusCode: 501 });
  const folderPath = path.resolve(directory);
  const info = await stat(folderPath).catch((error) => {
    if (error.code === "ENOENT") throw Object.assign(new Error("项目文件夹不存在，请检查项目路径。"), { code: "PROJECT_FOLDER_MISSING", statusCode: 404 });
    throw error;
  });
  if (!info.isDirectory()) throw Object.assign(new Error("项目路径不是文件夹。"), { code: "PROJECT_FOLDER_INVALID", statusCode: 400 });
  const executable = path.join(process.env.WINDIR || "C:\\Windows", "explorer.exe");
  await new Promise((resolve, reject) => {
    const child = spawnProcess(executable, [folderPath], { shell: false, detached: true, windowsHide: false, stdio: "ignore" });
    child.once("error", (cause) => reject(Object.assign(new Error("无法启动文件资源管理器，请稍后重试。", { cause }), { code: "EXPLORER_OPEN_FAILED", statusCode: 500 })));
    child.once("spawn", () => { child.unref(); resolve(); });
  });
  return { opened: true, folderPath };
}
