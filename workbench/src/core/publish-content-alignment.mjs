import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { treeManifest } from "./digest.mjs";
import { latexSemanticallyEquivalent } from "./latex-semantic-diff.mjs";
import { stripLyxExportMetadata } from "./lyx-export-normalizer.mjs";
import { isSynchronizedProjectPath } from "../overleaf-authority/mcp/src/core/sync-path-policy.mjs";

// Formatting/export metadata may differ; synchronized resources must match bytes.
export async function synchronizedTreeDifferences(leftRoot, rightRoot) {
  const manifests = await Promise.all([leftRoot, rightRoot].map(async (root) => new Map(
    (await treeManifest(root, { ignore: [".git/", ".overleaf-sync/", ".overleaf-preview/"] }))
      .filter((entry) => isSynchronizedProjectPath(entry.path)).map((entry) => [entry.path, entry])
  )));
  const differences = [];
  for (const filePath of [...new Set([...manifests[0].keys(), ...manifests[1].keys()])].sort()) {
    const [left, right] = manifests.map((manifest) => manifest.get(filePath));
    if (left && right && left.sha256 === right.sha256) continue;
    if (left && right && /\.tex$/i.test(filePath)) {
      const [a, b] = await Promise.all([leftRoot, rightRoot].map((root) => readFile(path.join(root, filePath), "utf8")));
      if (latexSemanticallyEquivalent(stripLyxExportMetadata(a), stripLyxExportMetadata(b))) continue;
    }
    differences.push(filePath);
  }
  return differences;
}

export async function freezePublishContentProof(root) {
  const proof = {};
  const manifest = await treeManifest(root, { ignore: [".git/", ".overleaf-sync/", ".overleaf-preview/"] });
  for (const entry of manifest.filter((item) => isSynchronizedProjectPath(item.path))) {
    const hashes = [entry.sha256];
    if (/\.(bbl|bib|bst|cfg|clo|cls|def|ltx|md|sty|tex|txt)$/i.test(entry.path)) {
      const bytes = await readFile(path.join(root, entry.path));
      if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) throw new Error("Publish content changed during proof capture.");
      hashes.push(createHash("sha256").update(bytes.toString("utf8").replace(/\r\n?/g, "\n")).digest("hex"));
    }
    proof[entry.path] = hashes;
  }
  return proof;
}

export function preparedContentDifferences(proof, desiredManifest, { recoveredMisplacedUploads = [], operations = [] } = {}) {
  const verifiedCleanup = new Set(recoveredMisplacedUploads.filter((recovery) => {
    const { rootPath, intendedPath, entry } = recovery;
    if (!rootPath || !intendedPath?.includes("/") || rootPath !== path.posix.basename(intendedPath)) return false;
    if (desiredManifest?.[rootPath] || !proof[rootPath]?.includes(entry?.sha256)) return false;
    const destination = desiredManifest?.[intendedPath];
    if (destination?.sha256 !== entry.sha256 || destination?.bytes !== entry.bytes) return false;
    return operations.some((operation) => operation.action === "delete" && operation.path === rootPath
      && operation.before?.sha256 === entry.sha256 && operation.before?.bytes === entry.bytes && operation.after == null);
  }).map((recovery) => recovery.rootPath));
  return [...new Set([...Object.keys(proof), ...Object.keys(desiredManifest || {})])]
    .filter((filePath) => !verifiedCleanup.has(filePath) && !proof[filePath]?.includes(desiredManifest?.[filePath]?.sha256)).sort();
}
