import { spawn } from "node:child_process";

const base64 = /^[a-z0-9+/]+={0,2}$/i;

function applyCurrentUserProtection(input, method) {
  if (process.platform !== "win32") {
    throw new Error("Windows CurrentUser credential protection is unavailable.");
  }
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())",
    `$outputBytes = [Security.Cryptography.ProtectedData]::${method}($inputBytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    "[Console]::Write([Convert]::ToBase64String($outputBytes))"
  ].join("\r\n");
  return new Promise((resolve, reject) => {
    const args = ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")];
    const child = spawn("powershell.exe", args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const failed = () => reject(new Error("Windows CurrentUser credential protection failed."));
    let output = "";
    child.stdout.setEncoding("ascii");
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.resume();
    child.once("error", failed);
    child.once("close", (code) => {
      if (code !== 0 || !base64.test(output)) failed();
      else resolve(output);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

export async function protectCurrentUser(cleartext) {
  const data = await applyCurrentUserProtection(Buffer.from(cleartext).toString("base64"), "Protect");
  return { format: "dpapi", data };
}

export async function unprotectCurrentUser(envelope) {
  let parsed;
  try {
    parsed = JSON.parse(Buffer.isBuffer(envelope) ? envelope.toString("utf8") : envelope);
  } catch {
    throw new Error("Invalid Windows credential envelope.");
  }
  if (parsed?.format !== "dpapi" || typeof parsed.data !== "string" || !base64.test(parsed.data)) {
    throw new Error("Invalid Windows credential envelope.");
  }
  const decoded = await applyCurrentUserProtection(parsed.data, "Unprotect");
  return Buffer.from(decoded, "base64").toString("utf8");
}
