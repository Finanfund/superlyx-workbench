import { runProcess } from "./process-runner.mjs";

const NATIVE_FOCUS_TYPE = String.raw`
using System;
using System.Runtime.InteropServices;

public static class WorkbenchForegroundWindow {
  [DllImport("kernel32.dll")]
  public static extern uint GetCurrentThreadId();

  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr processId);

  [DllImport("user32.dll")]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);

  [DllImport("user32.dll")]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll")]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool ShowWindowAsync(IntPtr hWnd, int command);

  [DllImport("user32.dll")]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool BringWindowToTop(IntPtr hWnd);

  [DllImport("user32.dll")]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern IntPtr SetFocus(IntPtr hWnd);

}
`;

function focusScript(processId, timeoutMs) {
  return String.raw`
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @'
${NATIVE_FOCUS_TYPE}
'@

$deadline = [DateTime]::UtcNow.AddMilliseconds(${timeoutMs})
$handle = [IntPtr]::Zero
while ([DateTime]::UtcNow -lt $deadline) {
  try {
    $target = Get-Process -Id ${processId} -ErrorAction Stop
    $target.Refresh()
    $handle = $target.MainWindowHandle
  } catch {
    $handle = [IntPtr]::Zero
  }
  if ($handle -ne [IntPtr]::Zero) { break }
  Start-Sleep -Milliseconds 100
}

if ($handle -eq [IntPtr]::Zero) {
  @{ activated = $false; reason = "window-not-found" } | ConvertTo-Json -Compress
  exit 2
}

$foregroundHandle = [WorkbenchForegroundWindow]::GetForegroundWindow()
$currentThread = [WorkbenchForegroundWindow]::GetCurrentThreadId()
$foregroundThread = [WorkbenchForegroundWindow]::GetWindowThreadProcessId($foregroundHandle, [IntPtr]::Zero)
$targetThread = [WorkbenchForegroundWindow]::GetWindowThreadProcessId($handle, [IntPtr]::Zero)
$attachedForeground = $false
$attachedTarget = $false

try {
  if ($foregroundThread -ne 0 -and $foregroundThread -ne $currentThread) {
    $attachedForeground = [WorkbenchForegroundWindow]::AttachThreadInput($currentThread, $foregroundThread, $true)
  }
  if ($targetThread -ne 0 -and $targetThread -ne $currentThread) {
    $attachedTarget = [WorkbenchForegroundWindow]::AttachThreadInput($currentThread, $targetThread, $true)
  }

  # SW_RESTORE also unmaximizes a visible window. Restore only when minimized.
  if ([WorkbenchForegroundWindow]::IsIconic($handle)) {
    [void][WorkbenchForegroundWindow]::ShowWindowAsync($handle, 9)
  }
  [void][WorkbenchForegroundWindow]::BringWindowToTop($handle)
  [void][WorkbenchForegroundWindow]::SetForegroundWindow($handle)
  [void][WorkbenchForegroundWindow]::SetFocus($handle)
  Start-Sleep -Milliseconds 120

  $activeHandle = [WorkbenchForegroundWindow]::GetForegroundWindow()
  $activeThread = [WorkbenchForegroundWindow]::GetWindowThreadProcessId($activeHandle, [IntPtr]::Zero)
  $activated = $activeHandle -eq $handle -or ($targetThread -ne 0 -and $activeThread -eq $targetThread)
  @{ activated = $activated; reason = $(if ($activated) { "activated" } else { "foreground-denied" }) } | ConvertTo-Json -Compress
  if (-not $activated) { exit 3 }
} finally {
  if ($attachedTarget) {
    [void][WorkbenchForegroundWindow]::AttachThreadInput($currentThread, $targetThread, $false)
  }
  if ($attachedForeground) {
    [void][WorkbenchForegroundWindow]::AttachThreadInput($currentThread, $foregroundThread, $false)
  }
}
`;
}

function parseResult(stdout, fallbackReason) {
  const line = String(stdout || "").trim().split(/\r?\n/).filter(Boolean).at(-1);
  if (!line) return { activated: false, reason: fallbackReason };
  try {
    const result = JSON.parse(line);
    return { activated: result.activated === true, reason: String(result.reason || fallbackReason) };
  } catch {
    return { activated: false, reason: fallbackReason };
  }
}

export async function activateProcessWindow(processId, { runner = runProcess, timeoutMs = 8000 } = {}) {
  if (process.platform !== "win32") return { activated: false, reason: "unsupported-platform" };
  const targetProcessId = Number(processId);
  if (!Number.isSafeInteger(targetProcessId) || targetProcessId <= 0) return { activated: false, reason: "invalid-process-id" };
  const boundedTimeoutMs = Math.max(500, Math.min(Number(timeoutMs) || 8000, 15000));
  const encodedCommand = Buffer.from(focusScript(targetProcessId, boundedTimeoutMs), "utf16le").toString("base64");
  try {
    const result = await runner("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encodedCommand], {
      timeoutMs: boundedTimeoutMs + 3000
    });
    return parseResult(result.stdout, result.exitCode === 0 ? "activation-result-missing" : "foreground-activation-failed");
  } catch {
    return { activated: false, reason: "foreground-activation-failed" };
  }
}
