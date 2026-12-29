import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";

export async function sha256File(filePath) {
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const input = createReadStream(filePath);
    input.on("data", (chunk) => hash.update(chunk));
    input.once("error", reject);
    input.once("end", resolve);
  });
  return hash.digest("hex");
}

export function digestObject(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function treeManifest(rootPath, { ignore = [] } = {}) {
  const root = path.resolve(rootPath);
  const ignored = new Set(ignore);
  const files = [];

  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      const relativePath = path.relative(root, fullPath).split(path.sep).join("/");
      if (ignored.has(relativePath) || [...ignored].some((item) => item.endsWith("/") && relativePath.startsWith(item))) continue;
      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) throw new Error(`Symbolic links are not supported in revision trees: ${relativePath}`);
      if (info.isDirectory()) await visit(fullPath);
      else if (info.isFile()) files.push({ path: relativePath, size: info.size, sha256: await sha256File(fullPath) });
    }
  }

  await visit(root);
  return files;
}

export async function digestTree(rootPath, options = {}) {
  const manifest = await treeManifest(rootPath, options);
  return { digest: digestObject(manifest), manifest };
}

export async function digestTextFile(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

