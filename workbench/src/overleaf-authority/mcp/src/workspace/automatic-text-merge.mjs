import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { extractZipSafely } from "../bridge/safe-extract.mjs";
import { mergeLatexThreeWay } from "../../../../core/latex-semantic-diff.mjs";

const TEXT_EXTENSIONS = new Set([
  ".bib", ".cfg", ".cls", ".csv", ".json", ".ltx", ".md", ".sty", ".tex", ".txt", ".yaml", ".yml"
]);
const LATEX_EXTENSIONS = new Set([".ltx", ".tex"]);
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_EVIDENCE_BYTES = MAX_TEXT_BYTES;

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function projectFile(root, filePath) {
  const base = path.resolve(root);
  const candidate = path.resolve(base, ...String(filePath).split("/"));
  if (!candidate.startsWith(`${base}${path.sep}`)) throw new Error("Automatic merge path escaped its project root.");
  return candidate;
}

async function isMergeableText(file) {
  const bytes = await readFile(file);
  return bytes.length <= MAX_TEXT_BYTES && !bytes.includes(0);
}

async function textEvidence(file) {
  try {
    const bytes = await readFile(file);
    if (bytes.length > MAX_EVIDENCE_BYTES || bytes.includes(0)) return null;
    return bytes.toString("utf8").replace(/\r\n?/g, "\n");
  } catch {
    return null;
  }
}

async function mergeableText(file) {
  try {
    const bytes = await readFile(file);
    if (bytes.length > MAX_TEXT_BYTES || bytes.includes(0)) return null;
    return bytes.toString("utf8").replace(/\r\n?/g, "\n");
  } catch {
    return null;
  }
}

async function conflictsWithEvidence(plan, baselineRoot, localRoot, remoteRoot) {
  return Promise.all((plan.conflicts || []).map(async (conflict) => ({
    ...conflict,
    text: {
      baseline: await textEvidence(projectFile(baselineRoot, conflict.path)),
      local: await textEvidence(projectFile(localRoot, conflict.path)),
      remote: await textEvidence(projectFile(remoteRoot, conflict.path))
    }
  })));
}

function gitMergeFile(localFile, baselineFile, remoteFile) {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["merge-file", "-p", "--diff3", localFile, baselineFile, remoteFile],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) resolve({ clean: true, text: stdout });
        else if (error.code === 1) resolve({ clean: false, text: stdout });
        else reject(new Error(`Git three-way text merge failed: ${String(stderr || error.message).trim()}`));
      }
    );
  });
}

export function shouldApplyAutomaticTextMerge(analysis, { reviewConcurrentChanges = false } = {}) {
  // Review actual overlaps. A clean three-way result must not be replaced
  // by a two-way choice that can discard independent edits from either side.
  return analysis?.clean === true;
}

export async function automaticallyMergeTextConflicts({
  mirrorPath,
  baselineZipPath,
  baselineRoot: suppliedBaselineRoot = null,
  localRoot,
  remoteRoot,
  remoteManifest,
  plan,
  reviewConcurrentChanges = false
}) {
  if (!plan.conflicts?.length || (!baselineZipPath && !suppliedBaselineRoot)) return { plan, stagingRoot: null };
  const stagingRoot = path.join(
    path.resolve(mirrorPath),
    ".overleaf-sync",
    "staging",
    `automatic-text-merge-${randomUUID()}`
  );
  const baselineRoot = suppliedBaselineRoot ? path.resolve(suppliedBaselineRoot) : path.join(stagingRoot, "baseline");
  const mergedRoot = path.join(stagingRoot, "merged");
  await mkdir(mergedRoot, { recursive: true });
  if (!suppliedBaselineRoot) await extractZipSafely(path.resolve(baselineZipPath), baselineRoot);

  const mergedOperations = [];
  const analyses = new Map();
  try {
    for (const conflict of plan.conflicts) {
      if (!conflict.baseline || !conflict.local || !conflict.remote) {
        analyses.set(conflict.path, { clean: false, strategy: "delete-modify" });
        continue;
      }
      if (!TEXT_EXTENSIONS.has(path.extname(conflict.path).toLowerCase())) {
        analyses.set(conflict.path, { clean: false, strategy: "binary-or-unsupported" });
        continue;
      }
      const baselineFile = projectFile(baselineRoot, conflict.path);
      const localFile = projectFile(localRoot, conflict.path);
      const remoteFile = projectFile(remoteRoot, conflict.path);
      const [baselineText, localText, remoteText] = await Promise.all([
        mergeableText(baselineFile),
        mergeableText(localFile),
        mergeableText(remoteFile)
      ]);
      if (baselineText === null || localText === null || remoteText === null) {
        analyses.set(conflict.path, { clean: false, strategy: "non-mergeable-text" });
        continue;
      }
      const extension = path.extname(conflict.path).toLowerCase();
      const merged = LATEX_EXTENSIONS.has(extension)
        ? mergeLatexThreeWay({ filePath: conflict.path, baseline: baselineText, local: localText, remote: remoteText })
        : await gitMergeFile(localFile, baselineFile, remoteFile);
      analyses.set(conflict.path, merged);
      if (!shouldApplyAutomaticTextMerge(merged, { reviewConcurrentChanges })) {
        continue;
      }
      const canonical = Buffer.from(merged.text.replace(/\r\n?/g, "\n"), "utf8");
      const mergedFile = projectFile(mergedRoot, conflict.path);
      await mkdir(path.dirname(mergedFile), { recursive: true });
      await writeFile(mergedFile, canonical);
      mergedOperations.push({
        path: conflict.path,
        type: "write",
        before: conflict.remote,
        after: { bytes: canonical.length, sha256: sha256(canonical) },
        automaticText: canonical.toString("utf8"),
        reason: LATEX_EXTENSIONS.has(extension) ? "automatic-latex-semantic-merge" : "automatic-nonoverlapping-text-merge",
        semanticStrategy: merged.strategy || null
      });
    }

    if (mergedOperations.length !== plan.conflicts.length) {
      const evidence = await conflictsWithEvidence(plan, baselineRoot, localRoot, remoteRoot);
      return {
        stagingRoot,
        plan: {
          ...plan,
          operations: [...(plan.operations || []), ...mergedOperations],
          conflicts: evidence.filter((conflict) => !mergedOperations.some((operation) => operation.path === conflict.path)).map((conflict) => {
            const analysis = analyses.get(conflict.path) || null;
            return {
              ...conflict,
              reviewItems: analysis?.reviewItems || [],
              mergeDraftText: analysis?.draftText,
              semanticAnalysis: analysis ? {
                strategy: analysis.strategy || null,
                validations: analysis.validations || [],
                safelyAutoMergeable: analysis.clean === true,
                reviewRequired: reviewConcurrentChanges && analysis.clean === true
              } : null
            };
          })
        }
      };
    }

    const operations = [...(plan.operations || []), ...mergedOperations];
    const desiredManifest = structuredClone(remoteManifest);
    for (const operation of operations) {
      if (operation.after == null) delete desiredManifest[operation.path];
      else desiredManifest[operation.path] = operation.after;
    }
    return {
      stagingRoot,
      plan: {
        ...plan,
        canApply: true,
        conflicts: [],
        operations,
        desiredManifest,
        autoMergedPaths: mergedOperations.map((item) => item.path),
        semanticAutoMergedPaths: mergedOperations.filter((item) => item.reason === "automatic-latex-semantic-merge").map((item) => item.path)
      }
    };
  } catch (error) {
    await rm(stagingRoot, { recursive: true, force: true });
    throw error;
  }
}
