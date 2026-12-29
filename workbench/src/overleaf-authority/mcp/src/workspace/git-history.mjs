import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const MAX_OUTPUT = 4 * 1024 * 1024;
const EXCLUDES = ["/.overleaf-sync/", "/.overleaf-preview/"];

function runGit(mirrorPath, args, { acceptedCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd: path.resolve(mirrorPath),
      shell: false,
      windowsHide: true,
      env: {
        ...process.env,
        SystemRoot: process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows",
        WINDIR: process.env.WINDIR ?? process.env.SystemRoot ?? "C:\\Windows",
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C"
      }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-MAX_OUTPUT); });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-MAX_OUTPUT); });
    child.once("error", (error) => {
      error.code = error.code === "ENOENT" ? "GIT_NOT_FOUND" : error.code;
      reject(error);
    });
    child.once("close", (code) => {
      if (!acceptedCodes.includes(code)) {
        const error = new Error((stderr || stdout || `git exited with ${code}`).trim());
        error.code = "GIT_COMMAND_FAILED";
        error.exitCode = code;
        error.arguments = args;
        reject(error);
        return;
      }
      resolve({ code, stdout, stderr });
    });
  });
}

async function assertNoRemote(mirrorPath) {
  const remotes = (await runGit(mirrorPath, ["remote"])).stdout.trim();
  if (remotes) {
    const error = new Error("The plugin-managed mirror must not have a Git remote.");
    error.code = "GIT_REMOTE_FORBIDDEN";
    error.remotes = remotes.split(/\r?\n/).filter(Boolean);
    throw error;
  }
}

async function configureExclude(mirrorPath) {
  const excludePath = path.join(mirrorPath, ".git", "info", "exclude");
  await mkdir(path.dirname(excludePath), { recursive: true });
  let current = "";
  try { current = await readFile(excludePath, "utf8"); } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const missing = EXCLUDES.filter((entry) => !current.split(/\r?\n/).includes(entry));
  if (missing.length) {
    const prefix = current && !current.endsWith("\n") ? "\n" : "";
    await writeFile(excludePath, `${current}${prefix}# Overleaf Codex Sync local state\n${missing.join("\n")}\n`, "utf8");
  }
}

export class GitHistory {
  async ensureRepository(mirrorPath, { initialMessage = "Initialize Overleaf mirror" } = {}) {
    const mirror = path.resolve(mirrorPath);
    const probe = await runGit(mirror, ["rev-parse", "--is-inside-work-tree"], { acceptedCodes: [0, 128] });
    if (probe.code !== 0 || probe.stdout.trim() !== "true") {
      await runGit(mirror, ["init", "--initial-branch=main"]);
    }
    await runGit(mirror, ["config", "--local", "user.name", "Overleaf Codex Sync"]);
    await runGit(mirror, ["config", "--local", "user.email", "overleaf-codex-sync@localhost"]);
    await configureExclude(mirror);
    await assertNoRemote(mirror);
    const head = await runGit(mirror, ["rev-parse", "--verify", "HEAD"], { acceptedCodes: [0, 128] });
    if (head.code !== 0) {
      await runGit(mirror, ["add", "--all", "--", "."]);
      await runGit(mirror, ["commit", "-m", initialMessage, "-m", "Overleaf-Codex-Source: initialize"]);
    }
    return this.status(mirror);
  }

  async status(mirrorPath) {
    await assertNoRemote(mirrorPath);
    const [head, porcelain] = await Promise.all([
      runGit(mirrorPath, ["rev-parse", "HEAD"]),
      runGit(mirrorPath, ["status", "--porcelain=v1", "--untracked-files=all"])
    ]);
    return {
      repository: path.join(path.resolve(mirrorPath), ".git"),
      head: head.stdout.trim(),
      clean: !porcelain.stdout.trim(),
      changes: porcelain.stdout.split(/\r?\n/).filter(Boolean)
    };
  }

  async checkpoint(mirrorPath, { message, source = "manual" }) {
    await assertNoRemote(mirrorPath);
    await runGit(mirrorPath, ["add", "--all", "--", "."]);
    const staged = await runGit(mirrorPath, ["diff", "--cached", "--quiet"], { acceptedCodes: [0, 1] });
    if (staged.code === 0) {
      const status = await this.status(mirrorPath);
      return { created: false, commit: status.head, clean: status.clean };
    }
    await runGit(mirrorPath, [
      "commit", "-m", String(message || "Save Overleaf workspace"),
      "-m", `Overleaf-Codex-Source: ${source}`
    ]);
    const status = await this.status(mirrorPath);
    return { created: true, commit: status.head, clean: status.clean };
  }

  async list(mirrorPath, limit = 100) {
    await assertNoRemote(mirrorPath);
    const count = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const format = "%H%x1f%h%x1f%aI%x1f%an%x1f%s%x1e";
    const output = (await runGit(mirrorPath, ["log", `--max-count=${count}`, `--pretty=format:${format}`])).stdout;
    return output.split("\x1e").map((record) => record.trim()).filter(Boolean).map((record) => {
      const [commit, shortCommit, createdAt, author, subject] = record.split("\x1f");
      return { commit, shortCommit, createdAt, author, subject };
    });
  }

  async show(mirrorPath, commit) {
    const output = await runGit(mirrorPath, [
      "show", "--no-ext-diff", "--no-color", "--format=fuller", "--stat", "--name-status", String(commit)
    ]);
    return { commit: String(commit), text: output.stdout.slice(-MAX_OUTPUT) };
  }

  async diff(mirrorPath, fromCommit, toCommit = "HEAD") {
    const output = await runGit(mirrorPath, [
      "diff", "--no-ext-diff", "--no-color", "--unified=3", String(fromCommit), String(toCommit), "--", "."
    ]);
    return { fromCommit, toCommit, text: output.stdout.slice(-MAX_OUTPUT), truncated: output.stdout.length >= MAX_OUTPUT };
  }

  async restoreTree(mirrorPath, { commit, message = null }) {
    const before = await this.status(mirrorPath);
    if (!before.clean) {
      const error = new Error("The working tree must be checkpointed before restore.");
      error.code = "GIT_WORKTREE_DIRTY";
      error.changes = before.changes;
      throw error;
    }
    await runGit(mirrorPath, ["cat-file", "-e", `${commit}^{commit}`]);
    await runGit(mirrorPath, ["restore", `--source=${commit}`, "--staged", "--worktree", "--", "."]);
    return this.checkpoint(mirrorPath, {
      message: message || `Restore workspace tree to ${String(commit).slice(0, 12)}`,
      source: "restore-local"
    });
  }
}
