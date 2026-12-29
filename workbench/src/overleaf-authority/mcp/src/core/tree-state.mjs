import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const IGNORED_NAMES = new Set([
  ".git",
  ".overleaf-preview",
  ".overleaf-sync",
  "node_modules"
]);

function normalizeRelativePath(value) {
  return value.split(path.sep).join("/");
}

async function hashFile(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function walk(root, current, output) {
  const entries = await readdir(current, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));

  for (const entry of entries) {
    if (IGNORED_NAMES.has(entry.name)) {
      continue;
    }

    const fullPath = path.join(current, entry.name);
    if (entry.isDirectory()) {
      await walk(root, fullPath, output);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }

    const relativePath = normalizeRelativePath(path.relative(root, fullPath));
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of createReadStream(fullPath)) {
      bytes += chunk.length;
      hash.update(chunk);
    }
    output[relativePath] = {
      bytes,
      sha256: hash.digest("hex")
    };
  }
}

export async function buildManifest(rootPath) {
  const root = path.resolve(rootPath);
  const manifest = {};
  await walk(root, root, manifest);
  return manifest;
}

function sameEntry(left, right) {
  if (left == null || right == null) {
    return left == null && right == null;
  }
  return left.bytes === right.bytes && left.sha256 === right.sha256;
}

export function manifestDigest(manifest) {
  const canonical = Object.keys(manifest || {})
    .sort()
    .map((filePath) => [filePath, manifest[filePath]]);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function diffManifests(before = {}, after = {}) {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changes = [];

  for (const filePath of [...paths].sort()) {
    const oldEntry = before[filePath] || null;
    const newEntry = after[filePath] || null;
    if (sameEntry(oldEntry, newEntry)) {
      continue;
    }

    let type = "modified";
    if (oldEntry == null) {
      type = "added";
    } else if (newEntry == null) {
      type = "deleted";
    }
    changes.push({ path: filePath, type, before: oldEntry, after: newEntry });
  }
  return changes;
}

export function planThreeWayMerge(baseline = {}, local = {}, remote = {}) {
  const localChanges = diffManifests(baseline, local);
  const remoteChanges = diffManifests(baseline, remote);
  const localByPath = new Map(localChanges.map((change) => [change.path, change]));
  const remoteByPath = new Map(remoteChanges.map((change) => [change.path, change]));
  const conflicts = [];
  const converged = [];
  const operations = [];

  for (const localChange of localChanges) {
    const remoteChange = remoteByPath.get(localChange.path);
    if (!remoteChange) {
      operations.push({
        path: localChange.path,
        type: localChange.after == null ? "delete" : "write",
        before: remote[localChange.path] || null,
        after: localChange.after
      });
      continue;
    }

    if (sameEntry(localChange.after, remoteChange.after)) {
      converged.push(localChange.path);
    } else {
      conflicts.push({
        path: localChange.path,
        baseline: baseline[localChange.path] || null,
        local: localChange.after,
        remote: remoteChange.after
      });
    }
  }

  const desired = structuredClone(remote);
  if (conflicts.length === 0) {
    for (const operation of operations) {
      if (operation.after == null) {
        delete desired[operation.path];
      } else {
        desired[operation.path] = operation.after;
      }
    }
  }

  return {
    canApply: conflicts.length === 0,
    conflicts,
    converged,
    localChanges,
    operations,
    remoteChanges,
    desiredManifest: conflicts.length === 0 ? desired : null,
    changedOnBothSides: [...localByPath.keys()].filter((filePath) => remoteByPath.has(filePath)).sort()
  };
}

export function statePaths(mirrorPath) {
  const root = path.resolve(mirrorPath);
  const stateDirectory = path.join(root, ".overleaf-sync");
  return {
    root,
    stateDirectory,
    stateFile: path.join(stateDirectory, "state.json"),
    ledgerFile: path.join(stateDirectory, "ledger.jsonl"),
    snapshotsDirectory: path.join(stateDirectory, "snapshots")
  };
}

export async function readState(mirrorPath) {
  const paths = statePaths(mirrorPath);
  return JSON.parse(await readFile(paths.stateFile, "utf8"));
}

export async function writeState(mirrorPath, state) {
  const paths = statePaths(mirrorPath);
  await mkdir(paths.stateDirectory, { recursive: true });
  await mkdir(paths.snapshotsDirectory, { recursive: true });
  const temporary = paths.stateFile + "." + randomUUID() + ".tmp";
  await writeFile(temporary, JSON.stringify(state, null, 2) + "\n", "utf8");
  await rename(temporary, paths.stateFile);
  return paths.stateFile;
}
