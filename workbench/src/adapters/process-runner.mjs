import { spawn } from "node:child_process";

export function runProcess(command, args, { cwd = undefined, env = process.env, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const limit = 2 * 1024 * 1024;
    const append = (chunks, chunk, currentBytes) => {
      if (currentBytes >= limit) return currentBytes;
      const remaining = limit - currentBytes;
      chunks.push(chunk.subarray(0, remaining));
      return currentBytes + Math.min(chunk.length, remaining);
    };
    child.stdout.on("data", (chunk) => { stdoutBytes = append(stdout, chunk, stdoutBytes); });
    child.stderr.on("data", (chunk) => { stderrBytes = append(stderr, chunk, stderrBytes); });
  const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? setTimeout(() => child.kill(), timeoutMs)
    : null;
    child.once("error", (error) => {
    if (timer) clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (exitCode, signal) => {
      clearTimeout(timer);
      resolve({
        exitCode: Number.isInteger(exitCode) ? exitCode : 1,
        signal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8")
      });
    });
  });
}
