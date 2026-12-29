import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const RESERVED = new Set([".git", ".overleaf-sync", ".overleaf-preview"]);
const TEXT_LIMIT = 4 * 1024 * 1024;

function normalizeRelative(value) {
  const normalized = String(value).replaceAll("\\", "/").replace(/^\/+/, "");
  if (!normalized || normalized.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`Unsafe project path: ${value}`);
  }
  if (RESERVED.has(normalized.split("/")[0])) throw new Error(`Reserved project path: ${value}`);
  return normalized;
}

function inside(root, relative) {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, ...normalizeRelative(relative).split("/"));
  if (!resolved.startsWith(`${resolvedRoot}${path.sep}`)) throw new Error(`Path escapes project root: ${relative}`);
  return resolved;
}

async function hashFile(file) {
  const content = await fs.readFile(file);
  return {
    digest: crypto.createHash("sha256").update(content).digest("hex"),
    size: content.length,
  };
}

export async function scanProjectTree(root) {
  const files = new Map();
  async function walk(directory, prefix = "") {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!prefix && RESERVED.has(entry.name)) continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(absolute, relative);
      else if (entry.isFile()) files.set(relative, await hashFile(absolute));
    }
  }
  await walk(path.resolve(root));
  return files;
}

function same(left, right) {
  return left?.digest === right?.digest && left?.size === right?.size;
}

async function textValue(root, relative, entry) {
  if (!entry || entry.size > TEXT_LIMIT) return null;
  const buffer = await fs.readFile(inside(root, relative));
  if (buffer.includes(0)) return null;
  return buffer.toString("utf8");
}

export async function planThreeWayMerge({ baselineRoot, localRoot, remoteRoot }) {
  const [baseline, local, remote] = await Promise.all([
    scanProjectTree(baselineRoot),
    scanProjectTree(localRoot),
    scanProjectTree(remoteRoot),
  ]);
  const paths = [...new Set([...baseline.keys(), ...local.keys(), ...remote.keys()])].sort();
  const actions = [];
  const conflicts = [];
  for (const relative of paths) {
    const base = baseline.get(relative);
    const ours = local.get(relative);
    const theirs = remote.get(relative);
    if (same(ours, theirs)) {
      actions.push({ path: relative, source: ours ? "local" : "delete", reason: "already-equal" });
    } else if (same(ours, base)) {
      actions.push({ path: relative, source: theirs ? "remote" : "delete", reason: "remote-only" });
    } else if (same(theirs, base)) {
      actions.push({ path: relative, source: ours ? "local" : "delete", reason: "local-only" });
    } else {
      conflicts.push({
        path: relative,
        kind: !ours || !theirs ? "delete-modify" : "content",
        baseline: base ?? null,
        local: ours ?? null,
        remote: theirs ?? null,
        text: {
          baseline: await textValue(baselineRoot, relative, base),
          local: await textValue(localRoot, relative, ours),
          remote: await textValue(remoteRoot, relative, theirs),
        },
      });
    }
  }
  return { actions, conflicts };
}

async function removeEmptyParents(file, stopRoot) {
  let current = path.dirname(file);
  const root = path.resolve(stopRoot);
  while (current.startsWith(`${root}${path.sep}`)) {
    try {
      await fs.rmdir(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
}

export async function applyMergePlan({ plan, localRoot, remoteRoot, resolutions = new Map() }) {
  if (plan.conflicts.length && plan.conflicts.some((item) => !resolutions.has(item.path))) {
    throw new Error("Every conflict requires an explicit resolution");
  }
  const operations = [...plan.actions];
  for (const conflict of plan.conflicts) {
    const resolution = resolutions.get(conflict.path);
    if (!resolution || !["local", "remote", "delete", "manual"].includes(resolution.choice)) {
      throw new Error(`Invalid conflict resolution for ${conflict.path}`);
    }
    operations.push({ path: conflict.path, source: resolution.choice, content: resolution.content });
  }
  for (const operation of operations) {
    const target = inside(localRoot, operation.path);
    if (operation.source === "delete") {
      await fs.rm(target, { force: true });
      await removeEmptyParents(target, localRoot);
      continue;
    }
    if (operation.source === "local") continue;
    await fs.mkdir(path.dirname(target), { recursive: true });
    if (operation.source === "remote") {
      await fs.copyFile(inside(remoteRoot, operation.path), target);
    } else if (operation.source === "manual") {
      if (typeof operation.content !== "string") throw new Error(`Manual resolution missing text for ${operation.path}`);
      await fs.writeFile(target, operation.content, "utf8");
    }
  }
  return { applied: operations.length };
}
