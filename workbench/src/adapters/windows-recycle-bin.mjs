import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";

const execFileAsync = promisify(execFile);

const RECYCLE_SCRIPT = String.raw`param(
  [Parameter(Mandatory = $true)]
  [string]$ManifestPath
)

$ErrorActionPreference = "Stop"
$payload = Get-Content -LiteralPath $ManifestPath -Raw | ConvertFrom-Json
$paths = @($payload.paths)
if ($paths.Count -eq 0) { throw "Recycle manifest is empty." }
Add-Type -AssemblyName Microsoft.VisualBasic
foreach ($item in $paths) {
  $filePath = [string]$item
  if (-not [System.IO.File]::Exists($filePath)) { throw "Recycle source is missing: $filePath" }
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(
    $filePath,
    [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,
    [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin,
    [Microsoft.VisualBasic.FileIO.UICancelOption]::ThrowException
  )
  if ([System.IO.File]::Exists($filePath)) { throw "Windows recycle postcondition failed for $filePath." }
}
`;

export async function moveFilesToWindowsRecycleBin(filePaths, { runtimeRoot }) {
  if (process.platform !== "win32") {
    throw Object.assign(new Error("Windows 回收站仅可在 Windows 上使用。"), { code: "WINDOWS_RECYCLE_BIN_UNAVAILABLE" });
  }
  const uniquePaths = [...new Set((filePaths || []).map((value) => path.resolve(String(value))))];
  if (!uniquePaths.length) {
    throw Object.assign(new Error("没有可移入 Windows 回收站的文件。"), { code: "WINDOWS_RECYCLE_BIN_EMPTY" });
  }
  const operationRoot = path.join(path.resolve(runtimeRoot), "recycle-staging", randomUUID());
  const manifestPath = path.join(operationRoot, "files.json");
  const scriptPath = path.join(operationRoot, "move-to-recycle-bin.ps1");
  await mkdir(operationRoot, { recursive: true });
  try {
    await Promise.all([
      writeFile(manifestPath, `${JSON.stringify({ paths: uniquePaths })}\n`, "utf8"),
      writeFile(scriptPath, RECYCLE_SCRIPT, "utf8")
    ]);
    await execFileAsync("powershell.exe", [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", scriptPath, "-ManifestPath", manifestPath
    ], { windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024 });
    return { recycled: uniquePaths };
  } catch (error) {
    throw Object.assign(new Error("无法将所选文件移入 Windows 回收站。原位置仍存在的文件未被删除。"), {
      code: "WINDOWS_RECYCLE_BIN_FAILED",
      cause: error
    });
  } finally {
    await rm(operationRoot, { recursive: true, force: true }).catch(() => {});
  }
}
