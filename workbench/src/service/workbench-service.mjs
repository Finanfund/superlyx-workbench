import { createHash, randomUUID } from "node:crypto";
import { access, copyFile, cp, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";
import { diffLines } from "diff";
import { ConflictStore } from "../core/conflict-store.mjs";
import { readJson, writeJsonAtomic } from "../core/atomic-json.mjs";
import { digestObject, digestTextFile, digestTree, sha256File, treeManifest } from "../core/digest.mjs";
import { installFileWithDigestCas, removeCreatedFileIfOwned, removeFileWithDigestCas, restoreFileIfOwned } from "../core/file-cas.mjs";
import { LeaseManager, processIsAlive, publicLease } from "../core/lease-manager.mjs";
import { ADAPTIVE_PREVIEW_ENGINE, PREVIEW_ENGINES, ProjectRegistry } from "../core/project-registry.mjs";
import { inspectPreviewSource, withPreviewCjk } from "../core/preview-language.mjs";
import { NativeLaunchStore } from "../core/native-launch-store.mjs";
import { ModelAssistStore } from "../core/model-assist-store.mjs";
import { ReconciliationCandidateStore } from "../core/reconciliation-candidate-store.mjs";
import { RevisionStore } from "../core/revision-store.mjs";
import { TaskStore } from "../core/task-store.mjs";
import { readSyncWorkflow, updateSyncWorkflow, sameFrozenSource } from "../core/sync-workflow-state.mjs";
import { workbenchRuntimeRoot } from "../core/runtime-paths.mjs";
import { sourceUpdatePreview } from "../core/source-diff-preview.mjs";
import { composeCanonicalText } from "../core/sync-canonical-branch.mjs";
import { unverifiedWritebackOutcome } from "../core/writeback-outcome.mjs";
import { synchronizedTreeDifferences, freezePublishContentProof, preparedContentDifferences } from "../core/publish-content-alignment.mjs";
import { withDirectorySnapshot } from "../core/tree-snapshot.mjs";
import { readContentArchive } from "../overleaf-authority/mcp/src/workspace/content-store.mjs";
import { manifestDigest, readState as readManagedSyncState } from "../overleaf-authority/mcp/src/core/tree-state.mjs";
import { filterSynchronizedManifest, isSynchronizedProjectPath } from "../overleaf-authority/mcp/src/core/sync-path-policy.mjs";
import { assessTexRoundTrip, backfillPlainTextReviewItemLocations, documentBody, texSemanticReviewItems } from "../core/tex-roundtrip.mjs";
import { normalizeRelativeProjectPath, normalizeRelativeTexPath } from "../core/identifiers.mjs";
import { inspectLyxExportMetadataTree, stripLyxExportMetadataTree } from "../core/lyx-export-normalizer.mjs";
import { executableTexMask } from "../core/tex-source-preservation.mjs";
import { localTransferReviewItems as structuredLocalTransferReviewItems, resolveLocalTransferReviewItems, mergeLatexThreeWay, resolveLatexThreeWayReview } from "../core/latex-semantic-diff.mjs";
import { parseOverleafProjectUrl } from "../core/overleaf-project-url.mjs";
import { performanceSpan, performanceTrace } from "../core/performance-trace.mjs";
import { texConversionDiagnosticItems, texConversionReviewPolicy } from "../core/tex-conversion-review.mjs";
import { texConversionReviewItems } from "../core/tex-roundtrip.mjs";
import { scanUnusedProjectFiles } from "../core/unused-project-files.mjs";
import {
  auditLatexFixedPointStability,
  auditLatexRoundtripSafety,
  auditLyxRoundtripSafety,
  auditProjectLatexRoundtripSafety,
  isLatexRoundtripSourcePath
} from "../core/latex-roundtrip-safety.mjs";
import { LyxCliAdapter } from "../adapters/lyx-cli.mjs";
import { ModelAssistProviderAdapter } from "../adapters/model-assist-provider.mjs";
import { OverleafLocalStateAdapter } from "../adapters/overleaf-local-state.mjs";
import { OverleafAuthorityAdapter } from "../adapters/overleaf-authority.mjs";
import { SourceBrowserAdapter } from "../adapters/source-browser.mjs";
import { openFolderInExplorer } from "../adapters/project-folder.mjs";
import { TexLiveAdapter } from "../adapters/texlive.mjs";
import { activateProcessWindow } from "../adapters/windows-foreground-window.mjs";
import { moveFilesToWindowsRecycleBin } from "../adapters/windows-recycle-bin.mjs";
import { LatestBuildQueue } from "./latest-build-queue.mjs";

const BUILD_BLOCKING_LEASE_OWNERS = new Set(["human", "codex", "sync", "conflict"]);
const EXTERNAL_CHANGE_LEASE_OWNERS = new Set(["codex", "sync", "conflict"]);
const PUBLISH_TREE_IGNORE = [".git/", ".overleaf-sync/", ".overleaf-preview/"];
const PUBLISH_FORBIDDEN_LYX_SUFFIXES = [".lyx", ".lyx.emergency", ".lyx~", ".lyx.bak"];
const TERMINAL_TASK_STATUSES = new Set(["complete", "ready", "error", "blocked", "interrupted", "cancelled"]);
const MANUAL_MERGE_TEXT_EXTENSIONS = new Set([".tex", ".bib", ".sty", ".cls", ".bst", ".ltx", ".cfg", ".def", ".clo"]);

export function canBorrowNativeLyxLease(lease, sessionId) {
  return Boolean(sessionId
    && lease?.owner === "human"
    && lease.sessionId === sessionId
    && lease.purpose === "native-lyx-edit");
}
const CONFLICT_REVIEW_TEXT_EXTENSIONS = new Set([...MANUAL_MERGE_TEXT_EXTENSIONS, ".csv", ".json", ".md", ".txt", ".yaml", ".yml"]);
const NATIVE_SOURCE_SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;
const MODEL_ASSIST_MAX_BODY_CHARS = 12 * 1024 * 1024;
// Older candidates could have consumed implicit formatting choices. Rebuild
// from the frozen merge rather than replaying them as explicit author intent.
const TEX_TO_LYX_VALIDATION_VERSION = 16;
const CONVERSION_EXECUTION_FAILURES = new Set([
  "GRAPHICS_POLICY_VIOLATION", "LATEX_ROUNDTRIP_ESCAPE_CORRUPTION", "LYX_NATIVE_PARSE_FAILED",
  "TEX_SOURCE_PROVENANCE_SEAL_FAILED", "TEX_TO_LYX_OUTPUT_MISSING"
]);
const SYNC_MERGE_PROOF = Symbol("verified synchronized tree");
const SYNC_DISPLACED_BASELINE = Symbol("previously used adopted merge baseline");
const NATIVE_SYNC_LEASE = Symbol("authorized native synchronization lease");
const EXPECTED_BIDIRECTIONAL_REMOTE = Symbol("fresh bidirectional remote digest");
const GUARD_REMOTE_ENTRY_PDF = Symbol("preserve independently changed remote entry PDF");

function nativePreviewCompiler(project, launch, generation = null) {
  const selection = project.previewEngine === undefined ? launch.previewEngine : project.previewEngine;
  const previewEngine = PREVIEW_ENGINES.includes(selection) ? selection : null;
  const adaptive = previewEngine === ADAPTIVE_PREVIEW_ENGINE;
  const generatedEngine = generation?.metadata?.previewEngine === ADAPTIVE_PREVIEW_ENGINE ? generation.metadata.engine : null;
  return {
    defaultEngine: project.engine,
    previewEngine,
    effectiveEngine: adaptive ? generatedEngine : previewEngine || project.engine,
    availableEngines: [...PREVIEW_ENGINES]
  };
}

function assertSyncConflictSession(conflict, sessionId) {
  const expected = conflict?.workflowContext?.sessionBindingHash;
  if (expected && (!sessionId || createHash("sha256").update(sessionId).digest("hex") !== expected)) {
    throw Object.assign(new Error("这份冲突属于另一个同步会话，不能代替它提交决定。"), { code: "SYNC_CONFLICT_SESSION_MISMATCH", statusCode: 409 });
  }
}

function syncConflictMatchesExport(pending, workflow) {
  return pending?.stage === "exported" && pending.workflow === workflow.workflow
    && pending.sessionBindingHash === workflow.sessionBindingHash
    && pending.frozenCanonicalDigest === workflow.frozenCanonicalDigest
    && pending.frozenSourceTreeDigest === workflow.frozenSourceTreeDigest
    && (pending.generatedRevisionId || null) === (workflow.generatedRevisionId || null)
    && (pending.exportId || null) === (workflow.exportId || null);
}

function authorityConflictStatus(conflict, pending) {
  const status = String(conflict.status || "").toLowerCase();
  return (status === "open" || status === "resolved") && conflict.workflowContext
    && !syncConflictMatchesExport(pending, conflict.workflowContext) ? "stale" : status;
}

function assertCurrentSyncConflict(conflict, pending) {
  if (authorityConflictStatus(conflict, pending) === "stale") {
    throw Object.assign(new Error("这份冲突已不属于当前同步任务。请重新开始同步以比较当前版本。"), { code: "CONFLICT_NOT_ACTIONABLE", statusCode: 409 });
  }
}

function assertProvenLegacySyncAncestor(baseline) {
  if (baseline?.requiresRemoteAncestor) throw Object.assign(
    new Error("上次同步的远端共同基线无法验证，已停止同步。"), { code: "SYNC_BASELINE_UNAVAILABLE", statusCode: 409 });
}

function unappliedSyncPull(result, conflictCode = "OVERLEAF_PULL_CONFLICT", { phase = null } = {}) {
  const conflict = result?.status === "conflict" ? result.conflict : null;
  const conflictId = conflict?.id || conflict?.conflictId || null;
  return Object.assign(new Error(conflictId
    ? "本地 LyX 与 Overleaf 的内容冲突需要处理。"
    : "Overleaf 与本地文件的比较未能应用，未生成可处理的冲突。"), {
    code: conflictId ? conflictCode : "OVERLEAF_PULL_NOT_APPLIED",
    statusCode: 409,
    details: {
      status: result?.status || "blocked",
      ...(result?.reason ? { reason: result.reason } : {}),
      ...(conflictId ? { conflictId, conflictKind: "authority", conflict } : {}),
      ...(phase ? { phase } : {}),
      remoteDigest: result?.remoteDigest || null,
      remoteRevision: result?.remoteRevision || null
    }
  });
}

function syncMergeProofEvidence(value) {
  if (!value || !["overleaf-to-lyx", "bidirectional"].includes(value.workflow) || value.stage !== "merged"
    || ![value.frozenCanonicalDigest, value.frozenSourceTreeDigest, value.mergedTreeDigest, value.sessionBindingHash].every((digest) => /^[a-f0-9]{64}$/i.test(String(digest || "")))
    || !/^[a-f0-9-]{36}$/i.test(String(value.generatedRevisionId || ""))) {
    throw Object.assign(new Error("同步合并证据不完整，不能跳过内容审阅。"), { code: "SYNC_MERGE_PROOF_INVALID", statusCode: 409 });
  }
  return {
    schemaVersion: 1, workflow: value.workflow, stage: value.stage,
    frozenCanonicalDigest: value.frozenCanonicalDigest,
    frozenSourceTreeDigest: value.frozenSourceTreeDigest,
    mergedTreeDigest: value.mergedTreeDigest,
    generatedRevisionId: value.generatedRevisionId,
    sessionBindingHash: value.sessionBindingHash,
    ...(value.exportId ? { exportId: value.exportId } : {}),
    ...(value.remoteBaseline ? { remoteBaseline: value.remoteBaseline } : {}),
    conflictId: value.conflictId || null
  };
}

function normalizedReviewDocument(value) {
  return String(value || "").replace(/\r\n?/g, "\n");
}

function reviewTextDigest(value) {
  return digestObject(normalizedReviewDocument(value));
}

function reviewEvidenceDescriptor(item) {
  const side = (value = {}) => ({
    startOffset: Number.isInteger(Number(value.startOffset)) ? Number(value.startOffset) : null,
    endOffset: Number.isInteger(Number(value.endOffset)) ? Number(value.endOffset) : null,
    startLine: Number.isInteger(Number(value.startLine)) ? Number(value.startLine) : null,
    textDigest: reviewTextDigest(value.text)
  });
  return {
    reviewId: String(item?.reviewId || ""),
    kind: String(item?.kind || ""),
    scope: String(item?.scope || "first-pass"),
    original: side(item?.original),
    roundTrip: side(item?.roundTrip)
  };
}

function reviewDecisionProof(decisions) {
  return decisions.map((item) => ({
    reviewId: item.reviewId,
    choice: item.choice,
    resolvedTextDigest: reviewTextDigest(item.resolvedText)
  })).sort((left, right) => left.reviewId.localeCompare(right.reviewId));
}

function buildReviewConsumption({ candidate, candidateTreeDigest, reviewItems, decisions, reviewedTex, uniformChoice }) {
  const evidence = reviewItems.map(reviewEvidenceDescriptor)
    .sort((left, right) => left.reviewId.localeCompare(right.reviewId));
  const reviewedSourceDigest = reviewTextDigest(reviewedTex);
  const fingerprintInput = {
    parentCandidateId: candidate.candidateId,
    parentCandidateDigest: candidate.candidateDigest,
    parentCandidateTreeDigest: candidateTreeDigest,
    sourcePublishDigest: candidate.sourcePublishDigest,
    baselineCanonicalDigest: candidate.baselineCanonicalDigest,
    reviewedSourceDigest,
    reviewEvidenceDigest: digestObject(evidence),
    decisions: reviewDecisionProof(decisions),
    uniformChoice
  };
  return {
    schemaVersion: 1,
    status: "consumed",
    ...fingerprintInput,
    decisionFingerprint: digestObject(fingerprintInput),
    consumptionNumber: 1
  };
}

function assertLatexRoundtripSafety(audit, message = "检测到 LyX 往返反斜杠转义污染，已停止操作。") {
  if (audit?.compliant) return audit;
  throw Object.assign(new Error(message), {
    code: "LATEX_ROUNDTRIP_ESCAPE_CORRUPTION",
    statusCode: 409,
    details: audit
  });
}

function validatedModelAssistMessages(input) {
  if (!Array.isArray(input) || !input.length || input.length > 64) {
    throw Object.assign(new Error("Model Assist messages must contain between 1 and 64 entries."), { code: "MODEL_ASSIST_MESSAGES_INVALID", statusCode: 400 });
  }
  let total = 0;
  const messages = input.map((message) => {
    const role = String(message?.role || "");
    const content = String(message?.content || "");
    if (!new Set(["system", "user", "assistant"]).has(role) || !content) {
      throw Object.assign(new Error("Model Assist message role or content is invalid."), { code: "MODEL_ASSIST_MESSAGES_INVALID", statusCode: 400 });
    }
    total += content.length;
    return { role, content };
  });
  if (total > MODEL_ASSIST_MAX_BODY_CHARS) {
    throw Object.assign(new Error("Model Assist prompt is too large for the local bridge."), { code: "MODEL_ASSIST_PROMPT_TOO_LARGE", statusCode: 413 });
  }
  return messages;
}

function decodeNativeSourceSnapshot(value) {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value) || value.encoding !== "base64"
    || typeof value.contentBase64 !== "string" || !value.contentBase64.length
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.contentBase64)) {
    throw Object.assign(new Error("Native LyX source snapshot is invalid."), { code: "NATIVE_SOURCE_SNAPSHOT_INVALID", statusCode: 400 });
  }
  const content = Buffer.from(value.contentBase64, "base64");
  if (!content.length || content.length > NATIVE_SOURCE_SNAPSHOT_MAX_BYTES) {
    throw Object.assign(new Error("Native LyX source snapshot is outside the allowed size."), { code: "NATIVE_SOURCE_SNAPSHOT_INVALID", statusCode: 413 });
  }
  return content;
}

function projectTreeCopyFilter(rootPath, ignoredDirectories = PUBLISH_TREE_IGNORE) {
  const root = path.resolve(rootPath);
  return (source) => {
    const relative = path.relative(root, source).split(path.sep).join("/");
    if (!relative) return true;
    return !ignoredDirectories.some((directory) => relative === directory.slice(0, -1) || relative.startsWith(directory));
  };
}

async function copyCompleteProjectTree(sourceRoot, destinationRoot) {
  const source = path.resolve(sourceRoot);
  await mkdir(destinationRoot, { recursive: true });
  await cp(source, destinationRoot, {
    recursive: true,
    force: false,
    errorOnExist: false,
    filter: projectTreeCopyFilter(source)
  });
}

function isPublishLyxArtifact(relativePath) {
  const publishPath = String(relativePath || "").split("\\").join("/");
  if (publishPath === ".overleaf-sync" || publishPath.startsWith(".overleaf-sync/"))
    return false;
  const normalized = publishPath.toLowerCase();
  return PUBLISH_FORBIDDEN_LYX_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function sameManifestFile(left, right) {
  if (left == null || right == null) return left == null && right == null;
  if (left.normalizedTextSha256 && right.normalizedTextSha256) {
    return left.normalizedTextSha256 === right.normalizedTextSha256;
  }
  return left.sha256 === right.sha256 && Number(left.bytes ?? left.size) === Number(right.bytes ?? right.size);
}

async function withNormalizedTextDigests(rootPath, manifest = {}) {
  if (!rootPath) return manifest;
  const entries = await Promise.all(Object.entries(manifest).map(async ([filePath, entry]) => {
    if (!CONFLICT_REVIEW_TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return [filePath, entry];
    const absolutePath = path.resolve(rootPath, ...filePath.split("/"));
    let decoded;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(absolutePath));
    } catch (error) {
      if (error instanceof TypeError) return [filePath, entry];
      throw error;
    }
    const normalized = decoded.replace(/\r\n?/g, "\n");
    return [filePath, { ...entry, normalizedTextSha256: digestObject(normalized) }];
  }));
  return Object.fromEntries(entries);
}

function resourceManifest(manifest, project, { candidateLyxName = null, excludedPaths = [] } = {}) {
  const excluded = new Set([
    normalizeRelativeProjectPath(project.rootTexFile),
    // The root PDF is a local build artifact, not a synchronized resource.
    // Its absence from Overleaf must not delete the last successful local PDF.
    compiledPdfRelativePath(project),
    normalizeRelativeProjectPath(candidateLyxName || path.basename(project.canonicalLyxPath)),
    "report.json",
    ...excludedPaths.map((filePath) => normalizeRelativeProjectPath(filePath))
  ]);
  const entries = {};
  for (const item of manifest || []) {
    const filePath = normalizeRelativeProjectPath(item.path);
    if (excluded.has(filePath)
      || PUBLISH_TREE_IGNORE.some((directory) => filePath === directory.slice(0, -1) || filePath.startsWith(directory))
      || filePath.startsWith("validation/")
      || isPublishLyxArtifact(filePath)
      || isEpsProjectPath(filePath)) continue;
    entries[filePath] = { bytes: Number(item.bytes ?? item.size), sha256: item.sha256 };
  }
  return entries;
}

function planResourceMerge(baseline = {}, current = {}, candidate = {}) {
  const paths = [...new Set([...Object.keys(baseline), ...Object.keys(current), ...Object.keys(candidate)])].sort((left, right) => left.localeCompare(right, "en"));
  return paths.map((filePath) => {
    const baselineEntry = baseline[filePath] || null;
    const currentEntry = current[filePath] || null;
    const candidateEntry = candidate[filePath] || null;
    const currentChanged = !sameManifestFile(baselineEntry, currentEntry);
    const candidateChanged = !sameManifestFile(baselineEntry, candidateEntry);
    let status = "unchanged";
    if (currentChanged && candidateChanged) status = sameManifestFile(currentEntry, candidateEntry) ? "converged" : "conflict";
    else if (currentChanged) status = "current-only";
    else if (candidateChanged) status = "candidate-only";
    return { path: filePath, status, baseline: baselineEntry, current: currentEntry, candidate: candidateEntry };
  });
}

function evidenceMatchesManifestEntry(evidence, expected) {
  if (!expected) return evidence?.exists === false;
  return evidence?.exists === true
    && evidence.digest === expected.sha256
    && Number(evidence.size) === Number(expected.bytes);
}

async function listIgnoredPublishLyxArtifacts(project) {
  const root = path.resolve(project.publishRoot);
  return (await treeManifest(root, { ignore: PUBLISH_TREE_IGNORE }))
    .filter((item) => isPublishLyxArtifact(item.path))
    .map((item) => item.path);
}

function managedProjectFolderName(name, projectId) {
  const slug = String(name || "")
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "project";
  return `${slug}-${projectId}`;
}

async function existingFile(candidates) {
  for (const candidate of candidates.filter(Boolean)) {
    const resolved = path.resolve(String(candidate));
    try {
      await access(resolved);
      return resolved;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return null;
}

function changedLineCount(change) {
  if (Number.isInteger(change.count)) return change.count;
  const normalized = String(change.value || "").replace(/\r\n?/g, "\n");
  if (!normalized) return 0;
  return normalized.endsWith("\n") ? normalized.split("\n").length - 1 : normalized.split("\n").length;
}

function localTransferReviewItems(filePath, currentText, candidateText) {
  if (new Set([".tex", ".ltx"]).has(path.extname(filePath).toLowerCase())) {
    return structuredLocalTransferReviewItems(filePath, currentText, candidateText);
  }
  const current = String(currentText || "").replace(/\r\n?/g, "\n");
  const candidate = String(candidateText || "").replace(/\r\n?/g, "\n");
  const changes = diffLines(current, candidate);
  const items = [];
  let currentLine = 1;
  let candidateLine = 1;
  let currentOffset = 0;
  let candidateOffset = 0;
  let pending = null;

  const begin = () => {
    pending ||= {
      reviewId: `${filePath}:${items.length + 1}`,
      label: `${filePath} 的内容冲突`,
      reason: "左右版本在此处存在内容差异，需要人工审阅。",
      current: {
        text: "",
        startLine: currentLine,
        endLine: currentLine,
        startOffset: currentOffset,
        endOffset: currentOffset
      },
      candidate: {
        text: "",
        startLine: candidateLine,
        endLine: candidateLine,
        startOffset: candidateOffset,
        endOffset: candidateOffset
      }
    };
    return pending;
  };
  const flush = () => {
    if (!pending) return;
    pending.current.endLine = Math.max(pending.current.startLine, currentLine - 1);
    pending.current.endOffset = currentOffset;
    pending.candidate.endLine = Math.max(pending.candidate.startLine, candidateLine - 1);
    pending.candidate.endOffset = candidateOffset;
    items.push(pending);
    pending = null;
  };

  for (const change of changes) {
    const value = String(change.value || "").replace(/\r\n?/g, "\n");
    const lines = changedLineCount({ ...change, value });
    if (!change.added && !change.removed) {
      flush();
      currentLine += lines;
      candidateLine += lines;
      currentOffset += value.length;
      candidateOffset += value.length;
      continue;
    }
    const item = begin();
    if (change.removed) {
      item.current.text += value;
      currentLine += lines;
      currentOffset += value.length;
    } else {
      item.candidate.text += value;
      candidateLine += lines;
      candidateOffset += value.length;
    }
  }
  flush();
  return items;
}

function normalizedConflictSource(source) {
  return source?.exists && typeof source.content === "string"
    ? { ...source, content: source.content.replace(/\r\n?/g, "\n") }
    : source;
}

function taskTypeFor(source) {
  if (source === "authoring") return "authoring-build";
  if (source === "publish") return "publish-build";
  if (String(source).startsWith("sync:")) return String(source).replace("sync:", "overleaf-");
  if (source === "tex-to-lyx") return "tex-to-lyx-candidate";
  if (source === "tex-to-lyx-adopt") return "tex-to-lyx-adopt";
  return "workbench-operation";
}

function defaultRuntimeRoot() {
  return workbenchRuntimeRoot();
}

function revisionSlug(digest) {
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${digest.slice(0, 12)}-${randomUUID().slice(0, 8)}`;
}

async function removeStaging(directory) {
  try {
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
    return null;
  } catch (error) {
    return error;
  }
}

function compiledPdfRelativePath(project) {
  const texPath = normalizeRelativeProjectPath(project.rootTexFile);
  return `${texPath.slice(0, -path.posix.extname(texPath).length)}.pdf`;
}

function authoringSourceFilter(project, { includeCanonical }) {
  const authoringRoot = path.dirname(project.canonicalLyxPath);
  const canonicalRelative = path.relative(authoringRoot, project.canonicalLyxPath).split(path.sep).join("/");
  const excludedDirectories = [".git/", ".overleaf-sync/", ".overleaf-preview/"];
  return (source) => {
    const relative = path.relative(authoringRoot, source).split(path.sep).join("/");
    if (!relative) return true;
    if ((!includeCanonical && relative === canonicalRelative) || relative === project.rootTexFile || relative === compiledPdfRelativePath(project)) return false;
    if (excludedDirectories.some((directory) => relative === directory.slice(0, -1) || relative.startsWith(directory))) return false;
    if (/\.lyx~$/i.test(relative) || /(^|\/)#.*#$/i.test(relative)) return false;
    return true;
  };
}

async function copyAuthoringSource(project, destinationRoot, { includeCanonical = false } = {}) {
  const authoringRoot = path.dirname(project.canonicalLyxPath);
  await cp(authoringRoot, destinationRoot, {
    recursive: true,
    force: true,
    errorOnExist: false,
    filter: authoringSourceFilter(project, { includeCanonical })
  });
}

async function authoringSourceState(project) {
  const authoringRoot = path.dirname(project.canonicalLyxPath);
  const include = authoringSourceFilter(project, { includeCanonical: true });
  const manifest = (await treeManifest(authoringRoot, { ignore: PUBLISH_TREE_IGNORE }))
    .filter((file) => include(path.join(authoringRoot, ...file.path.split("/"))));
  return { digest: digestObject(manifest), manifest };
}

function revisionView(revision) {
  if (!revision) return null;
  return {
    revisionId: revision.revisionId,
    layer: revision.layer,
    digest: revision.digest,
    parentRevisionId: revision.parentRevisionId || null,
    createdAt: revision.createdAt,
    restorable: revision.layer === "authoring" && revision.metadata?.immutableSnapshot === true,
      pdfPath: revision.pdfPath,
      synctexPath: revision.synctexPath || null,
    metadata: {
      source: revision.metadata?.source || null,
      capturedAt: revision.metadata?.capturedAt || null,
      status: revision.metadata?.status || null,
      engine: revision.metadata?.engine || null,
      expectedTexLiveVersion: revision.metadata?.expectedTexLiveVersion || null,
      texLiveMatchesExpected: revision.metadata?.texLiveMatchesExpected ?? null,
      sourceDigest: revision.metadata?.sourceDigest || null,
      generatedDigest: revision.metadata?.generatedDigest || null,
      generationId: revision.metadata?.generationId || null,
      trigger: revision.metadata?.trigger || null,
      pdfDigest: revision.metadata?.pdfDigest || null,
      synctexDigest: revision.metadata?.synctexDigest || null,
      pdfPath: revision.metadata?.pdfPath || revision.pdfPath || null,
      synctexPath: revision.metadata?.synctexPath || revision.synctexPath || null,
      toolchain: revision.metadata?.toolchain || null,
      expectedTexLiveVersion: revision.metadata?.expectedTexLiveVersion || null,
      toolchain: revision.metadata?.toolchain || null,
      immutableSnapshot: revision.metadata?.immutableSnapshot === true,
      canonicalRelativePath: revision.metadata?.canonicalRelativePath || null,
      archivedLocally: revision.metadata?.archivedLocally === true,
      remotePdfCaptured: revision.metadata?.remotePdfCaptured === true,
      remotePdfStatus: revision.metadata?.remotePdfStatus || null,
      remotePdfProvenance: revision.metadata?.remotePdfProvenance || null,
      remoteTreeExtracted: revision.metadata?.remoteTreeExtracted === true,
      compileSettings: revision.metadata?.compileSettings
        ? {
            available: revision.metadata.compileSettings.available === true,
            source: revision.metadata.compileSettings.source || null,
            capturedAt: revision.metadata.compileSettings.capturedAt || null,
            compiler: revision.metadata.compileSettings.compiler || null,
            rootDocPath: revision.metadata.compileSettings.rootDocPath || null,
            imageName: revision.metadata.compileSettings.imageName || null,
            texLiveVersion: revision.metadata.compileSettings.texLiveVersion || null,
            missing: Array.isArray(revision.metadata.compileSettings.missing)
              ? revision.metadata.compileSettings.missing.map(String).slice(0, 20)
              : []
          }
        : null
    }
  };
}

function candidateView(candidate) {
  if (!candidate) return null;
  return {
    candidateId: candidate.candidateId,
    state: candidate.state,
    sourcePublishDigest: candidate.sourcePublishDigest,
    baselineCanonicalDigest: candidate.baselineCanonicalDigest,
    candidateDigest: candidate.candidateDigest,
    report: candidate.report,
    metadata: candidate.metadata,
    createdAt: candidate.createdAt,
    updatedAt: candidate.updatedAt,
    adoptedAt: candidate.adoptedAt || null
  };
}

async function confinedExistingPath(rootPath, candidatePath, label) {
  const [root, candidate] = await Promise.all([realpath(rootPath), realpath(candidatePath)]);
  const relative = path.relative(root, candidate);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`${label} escaped guarded OW state.`);
  }
  return candidate;
}

function pathEscapesRoot(rootPath, candidatePath) {
  const relative = path.relative(rootPath, candidatePath);
  return relative.startsWith("..") || path.isAbsolute(relative);
}

async function confinedWritePath(rootPath, relativePath, label) {
  const root = await realpath(rootPath);
  const normalized = String(relativePath || "").split(/[\\/]+/).join(path.sep);
  const candidate = path.resolve(root, normalized);
  if (!normalized || candidate === root || pathEscapesRoot(root, candidate)) {
    throw Object.assign(new Error(`${label} escaped the authoring directory.`), { code: "TEX_TO_LYX_PATH_UNSAFE", statusCode: 409 });
  }
  const segments = path.relative(root, candidate).split(path.sep);
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code === "ENOENT") break;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw Object.assign(new Error(`${label} traverses a symbolic link.`), { code: "TEX_TO_LYX_PATH_UNSAFE", statusCode: 409 });
    }
    if (index < segments.length - 1 && !info.isDirectory()) {
      throw Object.assign(new Error(`${label} traverses a non-directory path.`), { code: "TEX_TO_LYX_PATH_UNSAFE", statusCode: 409 });
    }
    const resolved = await realpath(current);
    if (pathEscapesRoot(root, resolved)) {
      throw Object.assign(new Error(`${label} escaped the authoring directory.`), { code: "TEX_TO_LYX_PATH_UNSAFE", statusCode: 409 });
    }
  }
  return candidate;
}

function synctexResultError(message) {
  return Object.assign(new Error(message), { code: "SYNCTEX_RESULT_INVALID", statusCode: 502 });
}

function finiteNumber(record, names, minimum = null) {
  for (const name of names) {
    if (!Object.prototype.hasOwnProperty.call(record || {}, name)) continue;
    const value = Number(record[name]);
    if (Number.isFinite(value) && (minimum === null || value >= minimum)) return value;
  }
  return null;
}

function integerNumber(record, names, minimum) {
  const value = finiteNumber(record, names, minimum);
  return value !== null && Number.isSafeInteger(value) ? value : null;
}

function synctexRecords(parsed) {
  const records = Array.isArray(parsed?.records)
    ? parsed.records.filter((record) => record && typeof record === "object" && !Array.isArray(record))
    : [];
  if (!records.length) throw synctexResultError("SyncTeX returned no usable record.");
  return records;
}

function synctexFile(record) {
  const value = record.input ?? record.file ?? record.generatedFile;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isTrustedSynctexFile(rootPath, filePath) {
  const relative = path.relative(path.resolve(rootPath), path.resolve(rootPath, String(filePath || "")));
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function normalizeSynctexViewResult(revisionId, canonicalDigest, parsed, generatedRoot) {
  for (const record of synctexRecords(parsed)) {
    const page = integerNumber(record, ["page", "Page"], 1);
    const x = finiteNumber(record, ["x", "X"], 0);
    const y = finiteNumber(record, ["y", "Y"], 0);
    const width = finiteNumber(record, ["width", "w", "W"], 0);
    const height = finiteNumber(record, ["height", "h", "H"], 0);
    if (page === null || x === null || y === null || width === null || height === null) continue;
    const generatedFile = synctexFile(record);
    if (!generatedFile || !isTrustedSynctexFile(generatedRoot, generatedFile)) continue;
    // SyncTeX's x/y is a point near the source token. Its h/v is the
    // horizontal origin and bottom of the containing box in PDF points.
    const boxX = finiteNumber(record, ["boxX"]);
    const boxBottom = finiteNumber(record, ["boxBottom"]);
    const box = boxX !== null && boxBottom !== null ? { boxX, boxY: boxBottom - height } : {};
    return { revisionId, canonicalDigest, page, x, y, width, height, generatedFile, ...box };
  }
  throw synctexResultError("SyncTeX view record is incomplete or invalid.");
}

function synctexViewCandidateLines(requestedLine, radius = 12) {
  const lines = [requestedLine];
  for (let distance = 1; distance <= radius; distance += 1) {
    lines.push(requestedLine + distance);
    if (requestedLine - distance >= 1) lines.push(requestedLine - distance);
  }
  return lines;
}

async function synctexDocumentStartLine(generatedRoot, generatedFile) {
  const source = (await readFile(path.resolve(generatedRoot, generatedFile), "utf8")).replace(/\r\n?/g, "\n");
  const start = executableTexMask(source).search(/\\begin[^\S\n]*\{document\}/);
  return start < 0 ? null : source.slice(0, start).split("\n").length;
}

function normalizeSynctexEditResult(revisionId, canonicalDigest, parsed) {
  for (const record of synctexRecords(parsed)) {
    const generatedFile = synctexFile(record);
    const line = integerNumber(record, ["line", "Line"], 1);
    const rawColumn = integerNumber(record, ["column", "Column"], -1);
    const column = rawColumn === null ? null : Math.max(0, rawColumn);
    if (!generatedFile || line === null || column === null) continue;
    return { revisionId, canonicalDigest, generatedFile, line, column };
  }
  throw synctexResultError("SyncTeX edit record is incomplete or invalid.");
}

async function bibliographyAnchorLine(generatedRoot, rootTexFile) {
  const rootPath = path.resolve(generatedRoot, rootTexFile);
  const relative = path.relative(generatedRoot, rootPath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  const lines = (await readFile(rootPath, "utf8")).split(/\r?\n/);
  const index = lines.findIndex((line) => /^\s*\\(?:bibliography|printbibliography)\b/.test(line));
  return index >= 0 ? index + 1 : null;
}

const NATIVE_SAVE_AUTHORIZATION = Symbol("native-save-authorization");
const LIVE_SYNC_SOURCE = Symbol("live-sync-source");
const LIVE_SYNC_REQUEST_LIMIT = 2048;

function syncProgressIdentity(progressId) {
  return typeof progressId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(progressId)
    ? { progressId }
    : {};
}

function syncGitHead(proof) {
  if (proof?.transport !== "git" || !["main", "master"].includes(proof.branch)
    || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(proof.commit || "")) return null;
  return `${proof.branch}:${proof.commit}`;
}

function syncNeedsManualReview(pending) {
  return Boolean(pending?.conflictId || pending?.candidateId || pending?.workflow === "lyx-to-overleaf-prepare");
}

function liveSyncError(error, writeback) {
  // Detailed workflow errors can contain local paths and Git diagnostics.
  const code = /^[A-Z0-9_]{1,80}$/.test(error?.code || "") ? error.code : "LIVE_SYNC_FAILED";
  let message = "Overleaf Git 同步未完成。请在 SuperLyX 查看此项目的同步详情。";
  if (code === "SYNC_NATIVE_SOURCE_CHANGED") message = "已保存的 LyX 文档或编辑会话发生变化，请重新检查后再同步。";
  else if (code === "LIVE_SYNC_DISCONNECTED") message = "SuperLyX 连接已断开，已停止后续同步操作。";
  else if (code === "SYNC_WORKFLOW_BUSY") message = "该项目的同步仍在进行，请等待当前操作完成。";
  else if (code.includes("CONFLICT") || code === "REVIEW_DECISION_REQUIRED") message = "同步需要在 SuperLyX 审阅并处理差异。";
  if (!writeback) return { code, message };
  return {
    code,
    message: "Overleaf Git 写回尚未确认。请先核对远端状态。",
    writeback: {
      state: writeback.state,
      remoteMutationAttempted: writeback.remoteMutationAttempted,
      retryAllowed: false
    }
  };
}

function assertOverleafLoginIdle(syncOperationStatus) {
  if ([...syncOperationStatus.values()].some((operation) => operation.status === "running")) {
    throw Object.assign(new Error("同步仍在运行，请完成后再恢复 Overleaf 登录。"), { code: "OVERLEAF_BROWSER_BUSY", statusCode: 409 });
  }
}

export class WorkbenchService {
  #nativeLiveSyncRequests = new Map();
  #nativeSyncAdoptions = new Map();

  constructor({
    runtimeRoot = defaultRuntimeRoot(),
    registry = null,
    revisions = null,
    leases = null,
    conflicts = null,
    buildQueue = null,
    lyxFactory = null,
    texFactory = null,
    overleafState = null,
    overleafAuthority = null,
    sourceBrowser = null,
    folderOpener = openFolderInExplorer,
    tasks = null,
    candidates = null,
    nativeLaunches = null,
    modelAssist = null,
    modelAssistStore = null,
    managedProjectsRoot = path.join(runtimeRoot, "managed-projects"),
    managedMirrorRoot = path.join(managedProjectsRoot, "overleaf-projects"),
    defaultLyxExecutable = null,
    lyxUserDirectory = null,
    superLyxMode = false,
    nativeBaseUrl = null,
    nativeProcessIsAlive = processIsAlive,
    nativeForegroundActivator = activateProcessWindow
  } = {}) {
    this.runtimeRoot = path.resolve(runtimeRoot);
    this.superLyxMode = superLyxMode;
    this.defaultLyxExecutable = defaultLyxExecutable ? path.resolve(defaultLyxExecutable) : null;
    this.folderOpener = folderOpener;
    this.registry = registry || new ProjectRegistry({ runtimeRoot: this.runtimeRoot });
    this.revisions = revisions || new RevisionStore({ runtimeRoot: this.runtimeRoot });
    this.leases = leases || new LeaseManager({ runtimeRoot: this.runtimeRoot });
    this.conflicts = conflicts || new ConflictStore({ runtimeRoot: this.runtimeRoot });
    this.buildQueue = buildQueue || new LatestBuildQueue();
    this.lyxFactory = lyxFactory || ((project) => new LyxCliAdapter({
      executablePath: this.superLyxMode ? this.defaultLyxExecutable : project.lyxExecutable,
      userDirectory: lyxUserDirectory
    }));
    this.texFactory = texFactory || ((project) => {
      const version = project.expectedTexLiveVersion;
      const binDirectory = version ? path.join("C:\\texlive", version, "bin", "windows") : null;
      return new TexLiveAdapter({ latexmkPath: binDirectory ? path.join(binDirectory, "latexmk.exe") : "latexmk", texBinDirectory: binDirectory });
    });
    this.overleafState = overleafState || new OverleafLocalStateAdapter();
    this.overleafAuthority = overleafAuthority || new OverleafAuthorityAdapter({ runtimeRoot: this.runtimeRoot, gitOnly: superLyxMode });
    this.sourceBrowser = sourceBrowser || new SourceBrowserAdapter();
    this.tasks = tasks || new TaskStore({ runtimeRoot: this.runtimeRoot });
    this.candidates = candidates || new ReconciliationCandidateStore({ runtimeRoot: this.runtimeRoot });
    this.nativeLaunches = nativeLaunches || new NativeLaunchStore({ runtimeRoot: this.runtimeRoot });
    this.modelAssist = modelAssist || new ModelAssistProviderAdapter({
      authorizationPath: path.join(this.runtimeRoot, superLyxMode ? "authorization.dpapi.json" : "authorization.json"),
      protectedAuthorization: superLyxMode
    });
    this.modelAssistStore = modelAssistStore || new ModelAssistStore({ runtimeRoot: this.runtimeRoot });
    this.managedProjectsRoot = path.resolve(managedProjectsRoot);
    this.managedMirrorRoot = path.resolve(managedMirrorRoot);
    this.nativeBaseUrl = nativeBaseUrl ? String(nativeBaseUrl) : null;
    this.nativeProcessIsAlive = typeof nativeProcessIsAlive === "function" ? nativeProcessIsAlive : processIsAlive;
    this.nativeForegroundActivator = nativeForegroundActivator;
    this.nativeOpens = new Map();
    this.buildStatus = new Map();
    this.nativePreviewGenerations = new Map();
    this.reconciliationStatus = new Map();
    this.remoteMetadataStatus = new Map();
    this.syncOperationStatus = new Map();
    this.handledOverleafGitHeads = new Map();
    this.simpleWriteConfirmations = new Map();
    this.activeTaskIds = new Map();
    this.startedAt = null;
    this.heartbeatTimer = null;
    this.nativeCleanupTimer = null;
  }

  setNativeBaseUrl(baseUrl) {
    this.nativeBaseUrl = baseUrl ? String(baseUrl) : null;
  }

  #projectWithDefaultLyx(project) {
    const executable = this.superLyxMode ? this.defaultLyxExecutable : process.env.WORKBENCH_LYX_EXE || this.defaultLyxExecutable || project.lyxExecutable;
    return executable && executable !== project.lyxExecutable
      ? { ...project, lyxExecutable: path.resolve(executable) }
      : project;
  }

  async #previewCompiler(project, engine, builtVersion = null) {
    const configuration = /^\d{4}$/.test(builtVersion || "")
      ? { ...project, expectedTexLiveVersion: builtVersion }
      : project;
    const compiler = this.texFactory(configuration);
    return typeof compiler.forPreview === "function" ? compiler.forPreview(engine) : compiler;
  }

  async start() {
    if (this.startedAt) return this.status();
    await this.nativeLaunches.cleanup();
    this.startedAt = new Date().toISOString();
    const { projects } = await this.registry.list();
    // Carry over a choice from the old launch-scoped storage before reaping launches.
    const legacyCompilerLaunches = (await this.nativeLaunches.list())
      .filter((launch) => PREVIEW_ENGINES.includes(launch.previewEngine))
      .sort((left, right) => Date.parse(right.issuedAt) - Date.parse(left.issuedAt));
    for (const project of projects) {
      const normalizedMode = new Set(["manual", "save"]).has(project.syncMode) ? project.syncMode : "manual";
      const patch = {};
      if (project.syncMode !== normalizedMode || project.authoringModeVersion !== 2) {
        Object.assign(patch, { syncMode: normalizedMode, authoringModeVersion: 2 });
      }
      if (project.previewEngine === undefined) {
        for (const launch of legacyCompilerLaunches) {
          if (launch.projectId !== project.projectId) continue;
          const current = await this.#assertNativeLaunchLease(launch).catch((error) => {
            if (error.code !== "NATIVE_LEASE_MISMATCH") throw error;
            return null;
          });
          if (!current) continue;
          patch.previewEngine = current.previewEngine;
          break;
        }
      }
      const effectiveProject = Object.keys(patch).length ? await this.registry.update(project.projectId, patch) : project;
      await this.#recoverProject(effectiveProject);
    }
    await this.#reapExitedNativeLaunches();
    this.heartbeatTimer = setInterval(() => void this.#heartbeatLeases(), 30000);
    this.heartbeatTimer.unref?.();
    this.nativeCleanupTimer = setInterval(() => void this.#monitorNativeLaunches(), 5000);
    this.nativeCleanupTimer.unref?.();
    return this.status();
  }

  async close() {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    clearInterval(this.nativeCleanupTimer);
    this.nativeCleanupTimer = null;
    // Keep capability-protected native launches across a short service restart.
    // Explicit editor/session close and lease release still revoke them.
    await this.nativeLaunches.cleanup().catch(() => {});
    await this.overleafAuthority.close?.().catch(() => {});
    this.startedAt = null;
    return { stopped: true };
  }

  status() {
    return {
      running: Boolean(this.startedAt),
      startedAt: this.startedAt,
      runtimeRoot: this.runtimeRoot,
      watchedProjects: []
    };
  }

  async registerProject(input) {
    if (input?.overleafUrl) return this.#registerOverleafProject(input);
    const syncMode = input?.syncMode === "manual" ? "manual" : "save";
    const project = await this.registry.register({
      ...input, syncMode, authoringModeVersion: 2,
      ...(this.superLyxMode ? { lyxExecutable: this.defaultLyxExecutable } : {})
    });
    await this.refreshRemoteMetadata(project.projectId).catch((error) => {
      this.remoteMetadataStatus.set(project.projectId, { status: "unavailable", message: error.message, checkedAt: new Date().toISOString() });
    });
    return project;
  }

  async #registerOverleafProject(input) {
    const overleaf = parseOverleafProjectUrl(input.overleafUrl);
    const registered = await this.registry.list();
    const existing = registered.projects.find((project) => project.overleafProjectId === overleaf.projectId);
    if (existing) {
      await copyCompleteProjectTree(existing.publishRoot, path.dirname(existing.canonicalLyxPath));
      await this.registry.select(existing.projectId);
      const reviewProject = existing.initialLyxReviewRequired === undefined
        ? await this.registry.update(existing.projectId, { initialLyxReviewRequired: true })
        : existing;
      let initialCandidate = reviewProject.initialLyxReviewRequired
        ? candidateView(await this.candidates.latest(existing.projectId))
        : null;
      let initialCandidateError = null;
      if (reviewProject.initialLyxReviewRequired && !initialCandidate) {
        try {
          initialCandidate = (await this.createTexToLyxCandidate(existing.projectId)).candidate;
        } catch (error) {
          initialCandidateError = { code: error.code || "INITIAL_CANDIDATE_FAILED", message: error.message };
        }
      }
      return { ...reviewProject, importFilesEnsured: true, initialCandidate, initialCandidateError };
    }

    const mirrorPath = path.resolve(input.publishRoot || path.join(this.managedMirrorRoot, overleaf.projectId));
    const authority = await this.overleafAuthority.initializeProject({
      projectId: overleaf.projectId,
      origin: overleaf.origin,
      mirrorPath,
      ...(this.superLyxMode ? { gitToken: input.gitToken } : {})
    });
    const authorityProject = authority.registeredProject;
    const compileSettings = authority.snapshot?.compileSettings || {};
    const name = String(input.name || authority.snapshot?.projectName || authorityProject.name || overleaf.projectId).trim();
    const rootTexFile = normalizeRelativeTexPath(input.rootTexFile || authorityProject.rootFile || compileSettings.rootDocPath || "main.tex");
    const sourceTexPath = path.join(authorityProject.mirrorPath, ...rootTexFile.split("/"));
    await access(sourceTexPath).catch((error) => {
      if (error.code === "ENOENT") {
        throw Object.assign(new Error(`远端副本中不存在主 TeX 文件：${rootTexFile}`), { code: "OVERLEAF_ROOT_TEX_MISSING" });
      }
      throw error;
    });

    const lyxExecutable = await existingFile(this.superLyxMode ? [this.defaultLyxExecutable] : [
      input.lyxExecutable,
      this.defaultLyxExecutable,
      process.env.WORKBENCH_LYX_EXE,
      ...registered.projects.map((project) => project.lyxExecutable),
      path.resolve(process.cwd(), "..", "LyX", "install", "LyX-2.5-custom", "bin", "LyX.exe")
    ]);
    if (!lyxExecutable) {
      throw Object.assign(new Error("未找到可用的自定义 LyX 2.5；请在高级设置中指定 LyX.exe。"), { code: "LYX_EXECUTABLE_MISSING" });
    }

    const projectRoot = path.resolve(input.projectRoot || path.join(this.managedProjectsRoot, managedProjectFolderName(name, overleaf.projectId)));
    const canonicalLyxPath = path.resolve(input.canonicalLyxPath || path.join(projectRoot, "authoring", `${path.basename(rootTexFile, ".tex")}.lyx`));
    let createdProjectRoot = false;
    try {
      try {
        await access(canonicalLyxPath);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        try {
          await access(projectRoot);
          throw Object.assign(new Error(`受管项目目录已存在但缺少权威 LyX 文件：${projectRoot}`), { code: "MANAGED_PROJECT_INCOMPLETE" });
        } catch (rootError) {
          if (rootError.code !== "ENOENT") throw rootError;
        }
        createdProjectRoot = true;
        await copyCompleteProjectTree(authorityProject.mirrorPath, path.dirname(canonicalLyxPath));
        const lyx = this.lyxFactory({ lyxExecutable });
        await lyx.importRoundTrip({ sourceTexPath, destinationLyxPath: canonicalLyxPath });
      }

      const engineCandidate = String(input.engine || authorityProject.engine || compileSettings.compiler || "pdflatex").toLowerCase();
      const engine = new Set(["pdflatex", "xelatex", "lualatex"]).has(engineCandidate) ? engineCandidate : "pdflatex";
      const project = await this.registry.register({
        projectId: input.projectId || overleaf.projectId,
        name,
        canonicalLyxPath,
        publishRoot: authorityProject.mirrorPath,
        lyxExecutable,
        rootTexFile,
        engine,
        expectedTexLiveVersion: input.expectedTexLiveVersion || authorityProject.texLiveVersion || compileSettings.texLiveVersion || null,
        syncMode: "save",
        authoringModeVersion: 2,
        overleafProjectId: overleaf.projectId,
        initialLyxReviewRequired: true
      });
      await this.refreshRemoteMetadata(project.projectId).catch((error) => {
        this.remoteMetadataStatus.set(project.projectId, { status: "unavailable", message: error.message, checkedAt: new Date().toISOString() });
      });
      try {
        project.initialCandidate = (await this.createTexToLyxCandidate(project.projectId)).candidate;
        project.initialBuild = { status: "pending-review", message: "初始 LyX 必须完成 TeX 往返冲突审阅后才能构建。" };
      } catch (error) {
        project.initialCandidateError = { code: error.code || "INITIAL_CANDIDATE_FAILED", message: error.message };
        project.initialBuild = { status: "pending-review", message: "初始 LyX 候选生成失败；项目保持锁定，未采纳为权威 LyX。" };
      }
      return project;
    } catch (error) {
      if (createdProjectRoot) await rm(projectRoot, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async updateProject(projectId, patch) {
    const normalizedPatch = patch && Object.prototype.hasOwnProperty.call(patch, "syncMode")
      ? { ...patch, authoringModeVersion: 2 }
      : patch;
    return this.registry.update(projectId, normalizedPatch);
  }

  async authoringMode(projectId) {
    const project = await this.registry.get(projectId);
    return { projectId, mode: project.syncMode };
  }

  async updateAuthoringMode(projectId, patch) {
    const requestedMode = patch?.mode;
    if (!new Set(["manual", "save"]).has(requestedMode)) {
      throw Object.assign(new Error("Authoring mode must be manual or save."), {
        code: "AUTHORING_MODE_INVALID",
        statusCode: 400
      });
    }
    const project = await this.updateProject(projectId, {
      syncMode: requestedMode,
      authoringModeVersion: 2
    });
    return { projectId, mode: project.syncMode };
  }

  async closeProject(projectId) {
    const project = await this.registry.get(projectId);
    const lease = await this.leases.read(projectId);
    const debugLeases = await this.leases.readDebug(projectId);
    const authoringQueue = this.buildQueue.status(`authoring:${projectId}`);
    const publishQueue = this.buildQueue.status(`publish:${projectId}`);
    const activeTask = [...this.activeTaskIds.keys()].some((key) => key.startsWith(`${projectId}:`));
    const syncRunning = this.syncOperationStatus.get(projectId)?.status === "running";
    if (lease.state !== "idle" || debugLeases.length || activeTask || syncRunning || authoringQueue.running || authoringQueue.pending || publishQueue.running || publishQueue.pending) {
      const error = new Error("项目仍有编辑、调试、构建或同步任务，完成后才能关闭项目。");
      error.code = "PROJECT_BUSY";
      error.statusCode = 409;
      error.details = { lease: publicLease(lease), debugLeases: debugLeases.length, activeTask, syncRunning, authoringQueue, publishQueue };
      throw error;
    }
    const closed = await this.registry.close(projectId);
    this.buildStatus.delete(projectId);
    this.nativePreviewGenerations.delete(projectId);
    this.reconciliationStatus.delete(projectId);
    this.remoteMetadataStatus.delete(projectId);
    this.syncOperationStatus.delete(projectId);
    this.handledOverleafGitHeads.delete(projectId);
    return { closed: true, projectId: closed.projectId, name: closed.name, preserved: true };
  }

  async listProjects() {
    const registry = await this.registry.list();
    const projects = [];
    for (const project of registry.projects) projects.push(await this.projectStatus(project.projectId));
    return { activeProjectId: registry.activeProjectId, projects };
  }

  async projectStatus(projectId) {
    const project = await this.registry.get(projectId);
    const [lease, debugLeases, conflicts, revisions, syncAuthority, authorityConflicts, canonicalDigest, canonicalModifiedAt, tasks, reconciliationCandidate, workflow] = await Promise.all([
      this.leases.read(projectId),
      this.leases.readDebug(projectId),
      this.#activeLocalConflicts(project),
      this.revisionSummary(projectId),
      this.overleafAuthority.binding(project),
      typeof this.overleafAuthority.listConflicts === "function" ? this.overleafAuthority.listConflicts(project).catch(() => []) : Promise.resolve([]),
      digestTextFile(project.canonicalLyxPath),
      stat(project.canonicalLyxPath).then((info) => info.mtime.toISOString(), () => null),
      this.tasks.list(projectId, { limit: 20 }),
      this.latestTexToLyxCandidate(projectId),
      readSyncWorkflow(project)
    ]);
    const remoteMetadata = this.remoteMetadataStatus.get(projectId) || { status: revisions.remote ? "ready" : "unknown" };
    const remoteEditedAt = revisions.remote?.metadata?.remoteEditedAt || remoteMetadata.remoteEditedAt || null;
    const blockedSyncConversionId = await this.#blockedSyncConversionId(project, canonicalDigest, workflow.pending);
    const activeAuthorityConflictCount = authorityConflicts.filter((item) =>
      ["open", "resolved"].includes(authorityConflictStatus(item, workflow.pending))).length;
    return {
      ...project,
      lease: publicLease(lease),
      debugLeases,
      conflicts: conflicts.length + activeAuthorityConflictCount,
      authorityConflicts: activeAuthorityConflictCount,
      build: this.buildStatus.get(projectId) || { status: "idle" },
      reconciliation: this.reconciliationStatus.get(projectId) || { status: "idle" },
      queue: {
        authoring: this.buildQueue.status(`authoring:${projectId}`),
        publish: this.buildQueue.status(`publish:${projectId}`)
      },
      remoteMetadata: { ...remoteMetadata, remoteEditedAt },
      syncAuthority,
      syncOperation: this.syncOperationStatus.get(projectId) || null,
      canonicalDigest,
      versionTimestamps: { lyxModifiedAt: canonicalModifiedAt, overleafEditedAt: remoteEditedAt },
      tasks,
      reconciliationCandidate,
      blockedSyncConversionId,
      ...(blockedSyncConversionId ? { blockedSyncWorkflow: workflow.pending?.workflow || null } : {}),
      revisions
    };
  }

  async #blockedSyncConversionId(project, canonicalDigest, pending) {
    if (pending?.stage !== "merged" || !["overleaf-to-lyx", "bidirectional"].includes(pending.workflow) || !pending.candidateId
      || pending.frozenCanonicalDigest !== canonicalDigest) return null;
    const candidate = await this.candidates.get(project.projectId, pending.candidateId).catch((error) => {
      if (error.code === "CANDIDATE_NOT_FOUND") return null;
      throw error;
    });
    if (candidate?.state !== "blocked" || candidate.baselineCanonicalDigest !== canonicalDigest
      || candidate.sourcePublishDigest !== pending.mergedTreeDigest) return null;
    return candidate.candidateId;
  }

  async revisionSummary(projectId) {
    return this.revisions.summary(projectId);
  }

  async beginLease(projectId, { owner, sessionId = undefined, purpose = null }) {
    const project = await this.registry.get(projectId);
    if (project.initialLyxReviewRequired) {
      throw Object.assign(new Error("初始 LyX 尚未完成冲突审阅，禁止编辑权威 LyX。"), { code: "INITIAL_LYX_REVIEW_REQUIRED", statusCode: 409 });
    }
    const baselineDigest = await digestTextFile(project.canonicalLyxPath);
    await this.#ensureAuthoringRevision(project, baselineDigest, { status: "lease-baseline" });
    return this.leases.acquire(projectId, { owner, sessionId, purpose, baselineDigest });
  }

  async leaseStatus(projectId) {
    await this.registry.get(projectId);
    return publicLease(await this.leases.read(projectId));
  }

  async heartbeatLease(projectId, { owner, sessionId }) {
    await this.leases.assert(projectId, { owner, sessionId });
    const result = await this.leases.heartbeat(projectId, { sessionId });
    if (!result.updated) throw Object.assign(new Error("Lease heartbeat was rejected."), { code: "LEASE_MISMATCH" });
    return result.lease;
  }

  async updateLease(projectId, { owner, sessionId, dirty, baselineDigest = undefined }) {
    const project = await this.registry.get(projectId);
    if (baselineDigest !== undefined) {
      if (!/^[a-f0-9]{64}$/i.test(String(baselineDigest))) throw new Error("baselineDigest must be a SHA-256 digest.");
      const currentDigest = await digestTextFile(project.canonicalLyxPath);
      if (currentDigest !== String(baselineDigest).toLowerCase()) {
        throw Object.assign(new Error("Canonical LyX does not match the proposed saved digest."), { code: "SOURCE_DIGEST_MISMATCH", statusCode: 409 });
      }
      baselineDigest = String(baselineDigest).toLowerCase();
    }
    return this.leases.update(projectId, { owner, sessionId, dirty, baselineDigest });
  }

  async beginDebugLease(projectId, { sessionId, purpose = "conflict-inspection" }) {
    await this.registry.get(projectId);
    return this.leases.acquireDebug(projectId, { sessionId, purpose });
  }

  async debugLeaseStatus(projectId) {
    await this.registry.get(projectId);
    return { leases: await this.leases.readDebug(projectId) };
  }

  async heartbeatDebugLease(projectId, { sessionId }) {
    await this.registry.get(projectId);
    return this.leases.heartbeatDebug(projectId, { sessionId });
  }

  async finishDebugLease(projectId, { sessionId }) {
    await this.registry.get(projectId);
    return this.leases.releaseDebug(projectId, { sessionId });
  }

  async endClientSession(sessionId) {
    const { projects } = await this.registry.list();
    const released = [];
    const retainedDirty = [];
    for (const project of projects) {
      const lease = await this.leases.read(project.projectId);
      if (lease.sessionId === sessionId) {
        if (lease.dirty) retainedDirty.push(project.projectId);
        else released.push(await this.leases.release(project.projectId, { owner: lease.owner, sessionId }));
      }
      await this.leases.releaseDebug(project.projectId, { sessionId }).catch(() => {});
    }
    await this.nativeLaunches.revokeForSession(sessionId);
    return { released, retainedDirty };
  }

  async finishLease(projectId, { owner, sessionId, discardDirty = false }) {
    const project = await this.registry.get(projectId);
    const lease = await this.leases.assert(projectId, { owner, sessionId });
    const currentDigest = await digestTextFile(project.canonicalLyxPath);
    let conflict = null;
    if (EXTERNAL_CHANGE_LEASE_OWNERS.has(owner) && lease.baselineDigest && currentDigest !== lease.baselineDigest) {
      conflict = await this.#recordExternalConflict(projectId, lease, currentDigest);
    }
    await this.leases.release(projectId, { owner, sessionId, discardDirty: discardDirty || Boolean(conflict) });
    await this.nativeLaunches.revokeForLease(projectId, lease.leaseId);
    return { released: true, conflict };
  }

  async forceReleaseLease(projectId, { confirmed = false, expectedLeaseId = null } = {}) {
    if (confirmed !== true) throw Object.assign(new Error("强制解除占用需要当前页面的二次确认。"), { code: "CONFIRMATION_REQUIRED", statusCode: 409 });
    const project = await this.registry.get(projectId);
    const beforeLease = await this.leases.read(projectId);
    const beforeDebugLeases = await this.leases.readDebug(projectId);
    const releasable = new Set(["human", "codex"]);
    if (beforeLease.owner && !releasable.has(beforeLease.owner)) {
      return {
        released: false,
        projectId,
        reason: "service-task",
        lease: publicLease(beforeLease),
        debugLeases: beforeDebugLeases
      };
    }
    if (!beforeLease.owner && beforeDebugLeases.length === 0) {
      return { released: false, projectId, reason: "already-idle", lease: publicLease(beforeLease), debugLeases: beforeDebugLeases };
    }
    const expected = expectedLeaseId || beforeLease.leaseId || beforeDebugLeases[0]?.leaseId || null;
    if (!expected) throw Object.assign(new Error("当前占用没有可验证的租约 ID，请重新读取项目状态。"), { code: "LEASE_CHANGED", statusCode: 409 });
    const activeWork = {
      activeTask: [...this.activeTaskIds.keys()].some((key) => key.startsWith(`${projectId}:`)),
      syncRunning: this.syncOperationStatus.get(projectId)?.status === "running",
      authoringQueue: this.buildQueue.status(`authoring:${projectId}`),
      publishQueue: this.buildQueue.status(`publish:${projectId}`)
    };
    const released = await this.leases.forceRelease(projectId, { expectedLeaseId: expected });
    if (released.lease?.leaseId) await this.nativeLaunches.revokeForLease(projectId, released.lease.leaseId);
    return {
      released: released.released,
      projectId,
      previousLease: released.lease,
      previousDebugLeases: released.debugLeases,
      expectedLeaseId: expected,
      lease: await this.leaseStatus(projectId),
      debugLeases: await this.leases.readDebug(projectId),
      activeWork,
      preserved: true
    };
  }

  async requestAuthoringBuild(projectId, { maxRestarts = 3, sessionId = null, expectedDigest = null, trigger = "manual", launchId = null, sourceSnapshot = null, engine = null, compilePdf = true, ephemeral = false, [NATIVE_SAVE_AUTHORIZATION]: nativeSaveAuthorized = false } = {}) {
    const project = await this.registry.get(projectId);
    if (trigger === "timed") {
      return { status: "ignored", reason: "automatic-preview-disabled", trigger };
    }
    if (trigger === "save" && !nativeSaveAuthorized) {
      return { status: "ignored", reason: "native-save-required", trigger };
    }
    if (trigger === "save" && project.syncMode !== "save") {
      return { status: "ignored", reason: "manual-mode", trigger };
    }
    if (trigger === "transfer") compilePdf = false;
    performanceTrace("authoring.request.received", {
      projectId,
      trigger,
      launchId,
      expectedDigest,
      sourceSnapshot: Boolean(sourceSnapshot),
      compilePdf
    });
    let requestedEngine = engine ? String(engine).toLowerCase() : null;
    let expectedLeaseId = null;
    if (launchId) {
      const launch = await this.nativeLaunches.get(launchId);
      if (!launch || launch.projectId !== projectId || launch.sessionId !== sessionId) {
        throw Object.assign(new Error("Native launch does not belong to the current project session."), { code: "NATIVE_LAUNCH_MISMATCH", statusCode: 409 });
      }
      await this.#assertNativeLaunchLease(launch);
      expectedLeaseId = launch.leaseId;
      if (!requestedEngine) requestedEngine = nativePreviewCompiler(project, launch).previewEngine;
    } else if (sessionId) {
      const lease = await this.leases.read(projectId);
      if (lease.sessionId === sessionId && new Set(["human", "codex"]).has(lease.owner)) expectedLeaseId = lease.leaseId;
    }
    requestedEngine = String(requestedEngine || project.engine).toLowerCase();
    if (!PREVIEW_ENGINES.includes(requestedEngine)) {
      throw Object.assign(new Error("Unsupported preview compiler."), { code: "PREVIEW_ENGINE_UNSUPPORTED", statusCode: 400 });
    }
    if (!compilePdf && requestedEngine === ADAPTIVE_PREVIEW_ENGINE) requestedEngine = project.engine;
    if (project.initialLyxReviewRequired) {
      throw Object.assign(new Error("初始 LyX 尚未完成冲突审阅，禁止构建或使用该 LyX。"), { code: "INITIAL_LYX_REVIEW_REQUIRED", statusCode: 409 });
    }
    if (!this.#projectWithDefaultLyx(project).lyxExecutable) throw new Error("Project has no pinned LyX executable.");
    if (sourceSnapshot && (!launchId || !Buffer.isBuffer(sourceSnapshot))) {
      throw Object.assign(new Error("In-memory LyX snapshots require an authorized native launch."), { code: "NATIVE_SOURCE_SNAPSHOT_INVALID", statusCode: 400 });
    }
    const buildLeaseSessionId = expectedLeaseId ? sessionId : null;
    for (let attempt = 0; attempt < maxRestarts; attempt += 1) {
      const [digest, sourceTree] = await performanceSpan(
        "authoring.request.snapshot",
        { projectId, trigger, attempt: attempt + 1, engine: requestedEngine },
        () => Promise.all([
          digestTextFile(project.canonicalLyxPath),
          authoringSourceState(project)
        ])
      );
      if (expectedDigest && digest !== String(expectedDigest).toLowerCase()) {
        throw Object.assign(new Error("Canonical LyX digest is stale."), { code: "SOURCE_DIGEST_MISMATCH", statusCode: 409, expectedDigest, currentDigest: digest });
      }
      const blocked = await this.#blockedByLease(project, digest, sessionId, launchId, expectedLeaseId, {
        ephemeral,
        refreshLocalTransferConflict: trigger === "transfer"
      });
      if (blocked) {
        if (!ephemeral) await this.#finishAuthoringBuild(project, {
          status: "blocked",
          digest,
          trigger,
          launchId,
          reason: blocked.reason,
          message: blocked.message || null
        });
        return blocked;
      }
      if (!ephemeral) await this.#setOperation(project, { status: "queued", source: "authoring", digest, sourceTreeDigest: sourceTree.digest, requestedAt: new Date().toISOString() });
      performanceTrace("authoring.queue.requested", {
        projectId,
        trigger,
        attempt: attempt + 1,
        engine: requestedEngine,
        digest,
        sourceTreeDigest: sourceTree.digest
      });
      const snapshotDigest = sourceSnapshot ? digestObject(sourceSnapshot.toString("base64")) : "disk";
      const result = await this.buildQueue.request(`${ephemeral ? `figure-preview:${launchId}` : "authoring"}:${projectId}`, {
        digest: `${sourceTree.digest}:${snapshotDigest}:${requestedEngine}:${compilePdf ? "preview" : "export"}`,
        run: () => {
          performanceTrace("authoring.queue.started", {
            projectId,
            trigger,
            engine: requestedEngine,
            digest,
            sourceTreeDigest: sourceTree.digest
          });
          return this.#buildAuthoring(project, digest, sourceTree.digest, buildLeaseSessionId, trigger, launchId, expectedLeaseId, sourceSnapshot, requestedEngine, compilePdf, ephemeral);
        }
      });
      performanceTrace("authoring.request.completed", {
        projectId,
        trigger,
        engine: requestedEngine,
        digest,
        status: result.status,
        cacheHit: Boolean(result.cacheHit),
        generationId: result.generatedRevision?.metadata?.generationId || null
      });
      if (result.status !== "source-changed") return result;
    }
    const error = Object.assign(new Error("Canonical LyX kept changing during export; build stopped after bounded retries."), { code: "SOURCE_CHANGED_TOO_OFTEN", statusCode: 409 });
    if (!ephemeral) await this.#finishAuthoringBuild(project, { status: "error", digest: expectedDigest, trigger, launchId, error });
    throw error;
  }

  async #unusedProjectFileScan(project) {
    const authoringRoot = path.dirname(project.canonicalLyxPath);
    const canonicalRelativePath = path.relative(authoringRoot, project.canonicalLyxPath).split(path.sep).join("/");
    const roots = [
      { scope: "lyx", rootPath: authoringRoot, label: "LyX 本地项目" },
      { scope: "remote", rootPath: project.publishRoot, label: "Overleaf 本地副本" }
    ];
    const scans = await Promise.all(roots.map(async (root) => ({
      ...root,
      scan: await scanUnusedProjectFiles({ rootPath: root.rootPath, rootTexFile: project.rootTexFile, canonicalRelativePath })
    })));
    const paths = new Map();
    for (const root of scans) {
      for (const file of root.scan.files) {
        const entry = paths.get(file.path) || { path: file.path, copies: [] };
        entry.copies.push({ scope: root.scope, label: root.label, bytes: file.bytes, digest: file.digest, unused: !file.used, reason: file.reason });
        paths.set(file.path, entry);
      }
    }
    const files = [...paths.values()]
      .filter((entry) => entry.copies.every((copy) => copy.unused))
      .map((entry) => {
        const copies = entry.copies.map(({ scope, label, bytes, digest }) => ({ scope, label, bytes, digest }));
        return {
          path: entry.path,
          bytes: Math.max(...copies.map((copy) => copy.bytes)),
          digest: digestObject(copies.map(({ scope, bytes, digest }) => ({ scope, bytes, digest }))),
          reason: "在所有现存本地副本中均未发现主文档引用",
          copies
        };
      })
      .sort((left, right) => left.path.localeCompare(right.path, "en"));
    return {
      analyzedAt: new Date().toISOString(),
      files,
      warnings: [...new Set(scans.flatMap((root) => root.scan.warnings))],
      roots
    };
  }

  async unusedProjectFiles(projectId) {
    const project = await this.registry.get(projectId);
    const result = await this.#unusedProjectFileScan(project);
    return {
      projectId,
      analyzedAt: result.analyzedAt,
      files: result.files,
      warnings: result.warnings,
      note: "结果基于 LyX 本地项目与最新 Overleaf 本地副本；动态引用会被保守排除。"
    };
  }

  async deleteUnusedProjectFiles(projectId, { files = [], confirmed = false } = {}) {
    if (!confirmed || !Array.isArray(files) || !files.length || files.length > 200) {
      throw Object.assign(new Error("请选择 1 到 200 个未使用文件并明确确认删除。"), { code: "UNUSED_FILE_DELETE_CONFIRMATION_REQUIRED", statusCode: 400 });
    }
    const project = await this.registry.get(projectId);
    const [lease, openConflicts, fresh] = await Promise.all([
      this.leases.read(projectId),
      this.conflicts.list(projectId, { status: "open" }),
      this.#unusedProjectFileScan(project)
    ]);
    if (lease?.owner && lease.owner !== "idle") {
      throw Object.assign(new Error("项目正在被编辑或同步，暂不能删除文件。"), { code: "LEASE_BUSY", statusCode: 409 });
    }
    if (openConflicts.length) {
      throw Object.assign(new Error("请先处理当前冲突，再删除未使用文件。"), { code: "CONFLICT_PENDING", statusCode: 409 });
    }
    const available = new Map(fresh.files.map((file) => [file.path, file]));
    const requested = [];
    const seen = new Set();
    for (const input of files) {
      const filePath = normalizeRelativeProjectPath(input?.path);
      if (seen.has(filePath)) throw Object.assign(new Error(`重复的删除路径：${filePath}`), { code: "UNUSED_FILE_DELETE_INVALID", statusCode: 400 });
      seen.add(filePath);
      const candidate = available.get(filePath);
      if (!candidate || candidate.digest !== input?.digest) {
        throw Object.assign(new Error(`文件 ${filePath} 已变化、正在使用或不再存在，请重新检查。`), { code: "UNUSED_FILE_DELETE_STALE", statusCode: 409 });
      }
      requested.push(candidate);
    }

    const rootByScope = new Map([
      ["lyx", path.dirname(project.canonicalLyxPath)],
      ["remote", project.publishRoot]
    ]);
    const prepared = [];
    for (const candidate of requested) {
      for (const copy of candidate.copies) {
        const rootPath = path.resolve(rootByScope.get(copy.scope));
        const sourcePath = path.resolve(rootPath, ...candidate.path.split("/"));
        if (sourcePath !== rootPath && !sourcePath.startsWith(`${rootPath}${path.sep}`)) {
          throw Object.assign(new Error(`删除路径越出项目根目录：${candidate.path}`), { code: "UNUSED_FILE_DELETE_INVALID", statusCode: 400 });
        }
        if (await sha256File(sourcePath) !== copy.digest) {
          throw Object.assign(new Error(`文件 ${candidate.path} 在移入回收站前发生变化，请重新检查。`), { code: "UNUSED_FILE_DELETE_STALE", statusCode: 409 });
        }
        prepared.push({ sourcePath, path: candidate.path, scope: copy.scope });
      }
    }
    await moveFilesToWindowsRecycleBin(prepared.map((item) => item.sourcePath), { runtimeRoot: this.runtimeRoot });
    const remaining = [];
    for (const item of prepared) {
      try {
        await access(item.sourcePath);
        remaining.push({ path: item.path, scope: item.scope });
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    if (remaining.length) {
      throw Object.assign(new Error("Windows 回收站操作未移走全部文件，已停止后续同步。"), {
        code: "WINDOWS_RECYCLE_BIN_POSTCONDITION_FAILED",
        statusCode: 500,
        details: { remaining }
      });
    }
    this.simpleWriteConfirmations.delete(projectId);
    return {
      projectId,
      deleted: requested.map((candidate) => ({ path: candidate.path, copies: candidate.copies.map((copy) => copy.scope) })),
      recycledCopies: prepared.length,
      deletedAt: new Date().toISOString(),
      remoteChanged: false,
      note: "所选本地副本已移入 Windows 回收站；下一次发布会重新抓取远端并生成删除计划。"
    };
  }

  async openAuthoring(projectId, { sessionId }) {
    if (!this.superLyxMode) return this.#openAuthoring(projectId, sessionId);
    if (!sessionId) throw Object.assign(new Error("打开 LyX 必须绑定当前 Dashboard 会话。"), { code: "SESSION_REQUIRED", statusCode: 401 });
    const pending = this.nativeOpens.get(projectId);
    if (pending) return pending;
    if (this.simpleSyncTasks?.has(projectId)) throw Object.assign(new Error("该项目的同步仍在进行，请等待当前操作完成。"), { code: "SYNC_WORKFLOW_BUSY", statusCode: 409 });
    const operation = this.#openAuthoring(projectId, sessionId);
    this.nativeOpens.set(projectId, operation);
    try { return await operation; } finally { this.nativeOpens.delete(projectId); }
  }

  async #openAuthoring(projectId, sessionId) {
    const project = await this.registry.get(projectId);
    if (project.initialLyxReviewRequired) {
      throw Object.assign(new Error("初始 LyX 尚未完成冲突审阅，禁止在 LyX 中打开。"), { code: "INITIAL_LYX_REVIEW_REQUIRED", statusCode: 409 });
    }
    if (!this.#projectWithDefaultLyx(project).lyxExecutable) throw new Error("Project has no pinned LyX executable.");
    if (!sessionId) throw Object.assign(new Error("打开 LyX 必须绑定当前 Dashboard 会话。"), { code: "SESSION_REQUIRED", statusCode: 401 });
    if (this.superLyxMode) await this.#reapExitedNativeLaunches({ projectId });
    const currentLease = await this.leases.read(projectId);
    if (this.superLyxMode && currentLease.owner === "human" && currentLease.purpose === "native-lyx-edit") {
      const active = (await this.nativeLaunches.list()).find((launch) => launch.projectId === projectId
        && launch.leaseId === currentLease.leaseId && launch.sessionId === currentLease.sessionId);
      if (active) {
        const foreground = active.processId
          ? await this.nativeForegroundActivator(active.processId, { timeoutMs: 3000 }).catch(() => ({ activated: false, reason: "foreground-activation-failed" }))
          : { activated: false, reason: "native-process-id-unavailable" };
        return { opened: true, alreadyOpen: true, sourceLyxPath: project.canonicalLyxPath, foreground,
          nativeLaunch: { ...this.nativeLaunches.public(active), previewEngine: nativePreviewCompiler(project, active).previewEngine }, lease: publicLease(currentLease) };
      }
    }
    const alreadyOwned = currentLease.owner === "human" && currentLease.sessionId === sessionId;
    if (!alreadyOwned) {
      try {
        await this.beginLease(projectId, { owner: "human", sessionId, purpose: "native-lyx-edit" });
      } catch (error) {
        if (error.code !== "LEASE_BUSY") throw error;
        const recovered = await this.#reapExitedNativeLaunches({ projectId });
        if (!recovered.releasedProjectIds.includes(projectId)) throw error;
        await this.beginLease(projectId, { owner: "human", sessionId, purpose: "native-lyx-edit" });
      }
    }
    const lyx = this.lyxFactory(this.#projectWithDefaultLyx(project));
    let launch = null;
    try {
      if (typeof lyx.openDocument !== "function") throw new Error("Pinned LyX adapter cannot open the native editor.");
      const lease = await this.leases.read(projectId);
      launch = await this.nativeLaunches.create({
        projectId,
        sessionId,
        leaseId: lease.leaseId,
        baselineDigest: lease.baselineDigest,
        mode: project.syncMode,
        baseUrl: this.nativeBaseUrl,
        canonicalLyxPath: project.canonicalLyxPath,
        rootTexFile: project.rootTexFile,
        engine: project.engine,
        expectedTexLiveVersion: project.expectedTexLiveVersion
      });
      const opened = await lyx.openDocument({ sourceLyxPath: project.canonicalLyxPath, contextFilePath: launch.internal.contextFilePath, capability: launch.capability });
      if (Number.isInteger(opened.processId) && opened.processId > 0) {
        const updated = await this.nativeLaunches.setProcessId(launch.internal.launchId, opened.processId).catch(() => launch.internal);
        launch = { ...launch, internal: updated, public: this.nativeLaunches.public(updated) };
      }
      const { processId: _processId, ...publicOpened } = opened;
      return {
        ...publicOpened,
        nativeLaunch: { ...launch.public, previewEngine: nativePreviewCompiler(project, launch.internal).previewEngine },
        lease: publicLease(await this.leases.read(projectId))
      };
    } catch (error) {
      if (launch?.internal?.launchId) await this.nativeLaunches.revoke(launch.internal.launchId).catch(() => {});
      if (!alreadyOwned) await this.finishLease(projectId, { owner: "human", sessionId, discardDirty: true }).catch(() => {});
      throw error;
    }
  }

  async finishAuthoring(projectId, { sessionId, launchId = null, rebuild = false }) {
    const project = await this.registry.get(projectId);
    const lease = await this.leases.assert(projectId, { owner: "human", sessionId });
    if (launchId) await this.nativeLaunches.assertSession(launchId, { projectId, sessionId, leaseId: lease.leaseId });
    const [currentDigest, sourceTree, latestGeneration] = await Promise.all([
      digestTextFile(project.canonicalLyxPath),
      authoringSourceState(project),
      this.#lastSuccessfulAuthoringGeneration(projectId)
    ]);
    const changed = currentDigest !== lease.baselineDigest
      || latestGeneration?.metadata?.sourceTreeDigest !== sourceTree.digest;
    await this.finishLease(projectId, { owner: "human", sessionId });
    if (launchId) await this.nativeLaunches.revoke(launchId);
    const build = changed && rebuild ? await this.requestAuthoringBuild(projectId, { trigger: "manual" }) : null;
    return { released: true, changed, digest: currentDigest, sourceTreeDigest: sourceTree.digest, build };
  }

  async #assertNativeLaunchLease(launch) {
    const lease = await this.leases.read(launch.projectId);
    if (!lease || lease.state !== "human-active" || lease.owner !== "human" || lease.purpose !== "native-lyx-edit"
      || lease.leaseId !== launch.leaseId || lease.sessionId !== launch.sessionId) {
      throw Object.assign(new Error("Native launch lease is no longer current."), {
        code: "NATIVE_LEASE_MISMATCH",
        statusCode: 409
      });
    }
    return launch;
  }

  async #authorizeNativeLaunch(launchId, capability, { heartbeatWhenDue = false } = {}) {
    const launch = await this.#assertNativeLaunchLease(await this.nativeLaunches.authorize(launchId, capability));
    if (Number.isInteger(launch.processId) && launch.processId > 0) {
      let alive = true;
      try { alive = (await this.nativeProcessIsAlive(launch.processId)) !== false; } catch {}
      if (!alive) {
        await this.nativeLaunches.revoke(launch.launchId).catch(() => {});
        await this.leases.releaseIfMatches(launch.projectId, { owner: "human", sessionId: launch.sessionId, leaseId: launch.leaseId }).catch(() => {});
        throw Object.assign(new Error("Native LyX process has exited."), { code: "NATIVE_LAUNCH_STALE", statusCode: 409 });
      }
    }
    const heartbeat = await this.leases.heartbeat(launch.projectId, {
      owner: "human",
      sessionId: launch.sessionId,
      leaseId: launch.leaseId,
      whenDue: heartbeatWhenDue
    });
    if (!heartbeat.lease) {
      throw Object.assign(new Error("Native launch lease is no longer current."), {
        code: "NATIVE_LEASE_MISMATCH",
        statusCode: 409
      });
    }
    return launch;
  }

  async nativeLaunchStatus(launchId, capability) {
    const launch = await this.#authorizeNativeLaunch(launchId, capability, { heartbeatWhenDue: true });
    const project = await this.registry.get(launch.projectId);
    const binding = this.superLyxMode && project.overleafProjectId ? await this.overleafAuthority.binding(project) : null;
    const canonicalDigest = await digestTextFile(project.canonicalLyxPath);
    let build = this.buildStatus.get(project.projectId) || { status: "idle" };
    const generation = await this.#nativePreviewGeneration(project.projectId, canonicalDigest);
    if (build.status === "idle" && generation?.metadata?.sourceDigest === canonicalDigest) {
      build = {
        status: "ready",
        digest: canonicalDigest,
        sourceTreeDigest: generation.metadata?.sourceTreeDigest || null,
        trigger: "recovered",
        completedAt: generation.createdAt || null
      };
    }
    const nativeBuild = {
      status: build.status === "error" ? "failed" : build.status,
      digest: build.digest || null,
      sourceTreeDigest: build.sourceTreeDigest || null,
      message: build.message || null,
      trigger: build.trigger || null,
      completedAt: build.completedAt || null
    };
    return {
      launchId: launch.launchId,
      projectId: project.projectId,
      canonicalDigest,
      mode: project.syncMode,
      ...(this.superLyxMode ? { overleafSyncAvailable: Boolean(binding?.available && binding?.bound) } : {}),
      ...nativePreviewCompiler(project, launch, generation),
      build: nativeBuild,
      lastSuccessfulGeneration: generation ? {
        revisionId: generation.revisionId,
        sourceDigest: generation.metadata?.sourceDigest || null,
        generatedRoot: generation.rootPath,
        rootTexFile: project.rootTexFile,
        pdfPath: generation.pdfPath,
        synctexPath: generation.synctexPath || null,
        engine: generation.metadata?.engine || project.engine,
        expectedTexLiveVersion: generation.metadata?.expectedTexLiveVersion || project.expectedTexLiveVersion,
        texLiveMatchesExpected: generation.metadata?.texLiveMatchesExpected ?? null,
        sourceSnapshot: generation.metadata?.sourceSnapshot === true,
        sourceSnapshotDigest: generation.metadata?.sourceSnapshotDigest || null
      } : null
    };
  }

  async authorizeNativeSync(projectId, launchId, capability) {
    const launch = await this.#authorizeNativeLaunch(launchId, capability, { heartbeatWhenDue: true });
    if (!this.superLyxMode || launch.projectId !== projectId) {
      throw Object.assign(new Error("Native sync capability does not cover this project."), { code: "NATIVE_SYNC_SCOPE", statusCode: 403 });
    }
    return { sessionId: launch.sessionId, leaseId: launch.leaseId };
  }

  async nativeLiveSync(launchId, capability, input, { signal } = {}) {
    const launch = await this.#authorizeNativeLaunch(launchId, capability, { heartbeatWhenDue: true });
    const { userAuthorized, direction, requestId, expectedDiskSha256 } = input || {};
    if (userAuthorized !== true || !["bidirectional", "pull", "push"].includes(direction)
      || !syncProgressIdentity(requestId).progressId || typeof expectedDiskSha256 !== "string"
      || !/^[0-9a-f]{64}$/.test(expectedDiskSha256)
      || Object.keys(input).some((key) => !["userAuthorized", "direction", "requestId", "expectedDiskSha256"].includes(key))) {
      throw Object.assign(new Error("同步需要用户明确授权、同步方向、请求编号和已保存文档的摘要。"), { code: "LIVE_SYNC_INPUT_INVALID", statusCode: 400 });
    }
    if (!this.superLyxMode || this.overleafAuthority.gitOnly !== true) {
      throw Object.assign(new Error("当前工作台未提供受保护的 Overleaf Git 同步。"), { code: "LIVE_SYNC_GIT_REQUIRED", statusCode: 409 });
    }
    const key = `${launchId}:${requestId.toLowerCase()}`;
    const requests = this.#nativeLiveSyncRequests;
    if (!requests.has(key) && requests.size >= LIVE_SYNC_REQUEST_LIMIT) {
      const observed = [...requests];
      const activeLaunches = new Set((await this.nativeLaunches.list()).map((item) => item.launchId));
      for (const [savedKey, saved] of observed) {
        if (!activeLaunches.has(saved.launchId) && requests.get(savedKey) === saved) requests.delete(savedKey);
      }
    }
    const existing = requests.get(key);
    if (existing) {
      if (existing.direction !== direction || existing.expectedDiskSha256 !== expectedDiskSha256) {
        throw Object.assign(new Error("该同步请求编号已用于其他参数。"), { code: "LIVE_SYNC_REQUEST_MISMATCH", statusCode: 409 });
      }
      return existing.result;
    }
    // Never discard a request that could still be replayed by its live launch.
    if (requests.size >= LIVE_SYNC_REQUEST_LIMIT) {
      throw Object.assign(new Error("已达到当前工作台的同步请求记录上限，请关闭并重新打开项目。"), { code: "LIVE_SYNC_REQUEST_LIMIT", statusCode: 409 });
    }
    const result = this.#runNativeLiveSync(launch, { direction, requestId, expectedDiskSha256, signal });
    requests.set(key, { launchId, direction, expectedDiskSha256, result });
    return result;
  }

  async #runNativeLiveSync(launch, { direction, requestId, expectedDiskSha256, signal }) {
    const assertConnected = () => {
      if (signal?.aborted) {
        throw Object.assign(new Error("SuperLyX 连接已断开，已停止后续同步操作。"), { code: "LIVE_SYNC_DISCONNECTED", statusCode: 409 });
      }
    };
    assertConnected();
    const project = await this.registry.get(launch.projectId);
    const launchContext = await readJson(launch.contextFilePath).catch(() => null);
    if (launchContext?.launchId !== launch.launchId || launchContext.projectId !== project.projectId
      || launchContext.canonicalLyxPath !== project.canonicalLyxPath) {
      throw Object.assign(new Error("当前编辑器与已注册的 LyX 主文档不匹配。"), { code: "LIVE_SYNC_DOCUMENT_MISMATCH", statusCode: 409 });
    }
    if (!project.overleafProjectId) {
      throw Object.assign(new Error("当前项目尚未配置 Overleaf Git 同步。"), { code: "LIVE_SYNC_PROJECT_UNBOUND", statusCode: 409 });
    }
    const assertSource = async (verifyDisk = true) => {
      assertConnected();
      const [lease, registered, diskDigest] = await Promise.all([
        this.leases.read(project.projectId), this.registry.get(project.projectId),
        verifyDisk ? sha256File(project.canonicalLyxPath).catch(() => null) : expectedDiskSha256
      ]);
      assertConnected();
      if (!canBorrowNativeLyxLease(lease, launch.sessionId) || lease.state !== "human-active" || lease.leaseId !== launch.leaseId || lease.dirty
        || registered.canonicalLyxPath !== project.canonicalLyxPath || registered.publishRoot !== project.publishRoot
        || registered.overleafProjectId !== project.overleafProjectId || diskDigest !== expectedDiskSha256) {
        throw Object.assign(new Error("已保存的 LyX 文档或编辑会话发生变化，请重新检查后再同步。"), { code: "SYNC_NATIVE_SOURCE_CHANGED", statusCode: 409 });
      }
    };
    const context = {
      sessionId: launch.sessionId, nativeSyncAuthorized: true, nativeLeaseId: launch.leaseId,
      confirmed: true, progressId: requestId, [LIVE_SYNC_SOURCE]: assertSource
    };
    const response = { ok: true, requestId, direction, localUpdated: false };
    let result;
    try {
      if (direction === "pull") result = await this.updateLyxFromOverleaf(project.projectId, context);
      else if (direction === "push") result = await this.publishLyxToOverleaf(project.projectId, context);
      else result = await this.syncBidirectional(project.projectId, context);
    } catch (error) {
      const { conflictId, conflictKind, writeback } = error.details || {};
      if (typeof conflictId === "string" && /^[a-z0-9-]{1,64}$/i.test(conflictId)) {
        Object.assign(response, { conflictId, conflictKind: conflictKind === "local" ? "local" : "authority" });
      }
      return { ...response, status: response.conflictId ? "review-required" : "blocked", error: liveSyncError(error, writeback) };
    }
    const proof = result?.postSnapshot?.remoteProof;
    const verifiedGit = proof?.transport === "git" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(proof.commit || "");
    const status = result?.executed === true && verifiedGit
      ? "published" : result?.executed === true ? "blocked" : result?.status;
    if (result?.direction) response.appliedDirection = result.direction;
    if (result?.localUpdated === true || status === "updated") {
      response.localUpdated = true;
      if (result.candidate?.candidateDigest) response.canonicalDigest = result.candidate.candidateDigest;
      if (result.adoptedCanonicalDigest) {
        response.adoptedCanonicalDigest = result.adoptedCanonicalDigest;
        response.progressId = result.progressId;
      }
    }
    const candidateId = result?.candidateResult?.candidate?.candidateId;
    if (status === "review-required" && candidateId) response.candidateId = candidateId;
    if (status === "published") response.remoteCommit = proof.commit;
    if (result?.error) response.error = liveSyncError(result.error, result.error.details?.writeback);
    if (result?.executed === true && status !== "published") {
      response.error = liveSyncError({ code: "REMOTE_WRITEBACK_NOT_VERIFIED" }, { state: "unknown", remoteMutationAttempted: null });
      return { ...response, status: response.localUpdated ? "partial-success" : "blocked" };
    }
    if (typeof result?.reason === "string" && /^[a-z0-9-]{1,64}$/.test(result.reason)) response.reason = result.reason;
    return { ...response, status: status || "blocked" };
  }

  async assertSyncClient(projectId, nativeSyncAuthorized) {
    if (!this.superLyxMode || nativeSyncAuthorized) return;
    const lease = await this.leases.read(projectId);
    if (lease.owner === "human" && lease.purpose === "native-lyx-edit") {
      throw Object.assign(new Error("项目正在 SuperLyX 中编辑，请在该编辑器的 PDF 预览工具栏发起同步。"), {
        code: "NATIVE_EDITOR_SYNC_REQUIRED", statusCode: 409
      });
    }
  }

  async nativeModelAssistModels(launchId, capability, { signal } = {}) {
    await this.#authorizeNativeLaunch(launchId, capability);
    return this.modelAssist.listProviders({ signal });
  }

  async nativeModelAssistComplete(launchId, capability, input = {}, { signal } = {}) {
    const launch = await this.#authorizeNativeLaunch(launchId, capability);
    const providerId = String(input.providerId || "").trim();
    if (providerId && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(providerId)) {
      throw Object.assign(new Error("A valid Model Assist provider id is required."), { code: "MODEL_ASSIST_PROVIDER_INVALID", statusCode: 400 });
    }
    const model = String(input.model || "").trim();
    if (!model || model.length > 128) {
      throw Object.assign(new Error("A valid Model Assist model id is required."), { code: "MODEL_ASSIST_MODEL_INVALID", statusCode: 400 });
    }
    const messages = validatedModelAssistMessages(input.messages);
    const conversationId = String(input.conversationId || randomUUID()).trim();
    const requestId = randomUUID();
    const startedAt = new Date().toISOString();
    const started = Date.now();
    const metadata = input.metadata && typeof input.metadata === "object" && !Array.isArray(input.metadata) ? {
      selectionDigest: String(input.metadata.selectionDigest || "").slice(0, 128) || null,
      mode: String(input.metadata.mode || "").slice(0, 32) || null,
      attempt: Number(input.metadata.attempt) || 1,
      validationError: String(input.metadata.validationError || "").slice(0, 4000) || null
    } : {};
    const promptHash = createHash("sha256").update(messages.map((message) => `${message.role}\0${message.content}`).join("\0")).digest("hex");
    performanceTrace("model_assist.request.started", { projectId: launch.projectId, launchId, conversationId, requestId, providerId: providerId || null, model, promptHash, attempt: metadata.attempt });
    try {
      const completion = await this.modelAssist.complete({
        providerId, model, messages, signal, reasoningEffort: input.reasoningEffort,
        needsReasoning: metadata.mode === "refinement" || metadata.attempt > 1 || Boolean(metadata.validationError)
      });
      const completedAt = new Date().toISOString();
      const durationMs = Date.now() - started;
      const stored = await this.modelAssistStore.appendAttempt(conversationId, {
        requestId, projectId: launch.projectId, launchId, providerId: completion.providerId, providerName: completion.providerName, protocol: completion.protocol, model, promptHash, metadata,
        startedAt, completedAt, durationMs, status: "complete", messages,
        response: completion
      });
      performanceTrace("model_assist.request.completed", {
        projectId: launch.projectId, launchId, conversationId, requestId, providerId: completion.providerId,
        model: completion.model, durationMs, finishReason: completion.finishReason, reasoningEffort: completion.reasoningEffort,
        totalTokens: completion.usage?.total_tokens ?? null,
        cacheHitTokens: completion.cacheUsage?.hitTokens ?? null,
        cacheMissTokens: completion.cacheUsage?.missTokens ?? null,
        cacheCreationTokens: completion.cacheUsage?.creationTokens ?? null,
        cacheHitRatio: completion.cacheUsage?.hitRatio ?? null
      });
      return { conversationId, requestId, durationMs, historyPath: stored.filePath, ...completion };
    } catch (error) {
      const completedAt = new Date().toISOString();
      const durationMs = Date.now() - started;
      const status = error.code === "MODEL_ASSIST_CANCELLED" || signal?.aborted ? "cancelled" : "error";
      await this.modelAssistStore.appendAttempt(conversationId, {
        requestId, projectId: launch.projectId, launchId, providerId: providerId || null, model, promptHash, metadata,
        startedAt, completedAt, durationMs, status, messages,
        error: { code: error.code || "MODEL_ASSIST_ERROR", message: error.message, upstreamStatus: error.upstreamStatus || null }
      }).catch(() => {});
      performanceTrace("model_assist.request.failed", { projectId: launch.projectId, launchId, conversationId, requestId, providerId: providerId || null, model, durationMs, status, code: error.code || "MODEL_ASSIST_ERROR" });
      throw error;
    }
  }

  async nativeLaunchBuild(launchId, capability, input = {}) {
    const launch = await this.#authorizeNativeLaunch(launchId, capability);
    const sourceSnapshot = decodeNativeSourceSnapshot(input.sourceSnapshot);
    const trigger = input.trigger || "manual";
    let expectedDigest = input.expectedDigest || null;
    if (trigger === "save") {
      const project = await this.registry.get(launch.projectId);
      if (project.syncMode !== "save") {
        performanceTrace("authoring.native_save_ignored", {
          projectId: project.projectId,
          launchId,
          mode: project.syncMode
        });
        return { status: "ignored", reason: "manual-mode" };
      }
      if (!sourceSnapshot) {
        const [digest, sourceTree] = await Promise.all([
          digestTextFile(project.canonicalLyxPath),
          authoringSourceState(project)
        ]);
        expectedDigest = digest;
        performanceTrace("authoring.native_save_notified", {
          projectId: project.projectId,
          launchId,
          digest,
          sourceTreeDigest: sourceTree.digest
        });
      }
    }
    const result = await this.requestAuthoringBuild(launch.projectId, {
      sessionId: launch.sessionId,
      expectedDigest,
      trigger,
      launchId,
      sourceSnapshot,
      engine: input.engine || null,
      [NATIVE_SAVE_AUTHORIZATION]: trigger === "save"
    });
    if (result.status === "blocked" && result.reason === "native-lease") {
      throw Object.assign(new Error("Native launch lease is no longer current."), { code: "NATIVE_LEASE_MISMATCH", statusCode: 409 });
    }
    return result;
  }

  async nativeLaunchFigurePreview(launchId, capability, input = {}) {
    const launch = await this.#authorizeNativeLaunch(launchId, capability);
    const sourceSnapshot = decodeNativeSourceSnapshot(input.sourceSnapshot);
    if (!sourceSnapshot) {
      throw Object.assign(new Error("Figure preview requires a complete in-memory TeX snapshot."), { code: "FIGURE_PREVIEW_SOURCE_REQUIRED", statusCode: 400 });
    }
    const result = await this.requestAuthoringBuild(launch.projectId, {
      sessionId: launch.sessionId,
      trigger: "figure-preview",
      launchId,
      sourceSnapshot,
      engine: input.engine || null,
      ephemeral: true
    });
    if (result.status === "blocked" && result.reason === "native-lease") {
      throw Object.assign(new Error("Native launch lease is no longer current."), { code: "NATIVE_LEASE_MISMATCH", statusCode: 409 });
    }
    return result;
  }

  async nativeLaunchClose(launchId, capability) {
    const launch = await this.#authorizeNativeLaunch(launchId, capability);
    return this.finishAuthoring(launch.projectId, {
      sessionId: launch.sessionId,
      launchId: launch.launchId,
      rebuild: false
    });
  }

  async nativeLaunchMode(launchId, capability, patch = null) {
    const launch = await this.#authorizeNativeLaunch(launchId, capability);
    if (!patch) return this.authoringMode(launch.projectId);
    return this.updateAuthoringMode(launch.projectId, patch);
  }

  async nativeLaunchCompiler(launchId, capability, patch = null) {
    const launch = await this.#authorizeNativeLaunch(launchId, capability);
    let project;
    if (patch) {
      const previewEngine = String(patch.engine || "").trim().toLowerCase() || null;
      if (previewEngine && !PREVIEW_ENGINES.includes(previewEngine)) {
        throw Object.assign(new Error("Unsupported preview compiler."), { code: "PREVIEW_ENGINE_UNSUPPORTED", statusCode: 400 });
      }
      project = await this.registry.update(launch.projectId, { previewEngine });
    } else {
      project = await this.registry.get(launch.projectId);
    }
    const generation = nativePreviewCompiler(project, launch).previewEngine === ADAPTIVE_PREVIEW_ENGINE
      ? await this.#nativePreviewGeneration(project.projectId, await digestTextFile(project.canonicalLyxPath))
      : null;
    return nativePreviewCompiler(project, launch, generation);
  }

  async nativeSynctexView(launchId, capability, input) {
    const launch = await this.#authorizeNativeLaunch(launchId, capability);
    return this.synctexView(launch.projectId, input);
  }

  async nativeSynctexEdit(launchId, capability, input) {
    const launch = await this.#authorizeNativeLaunch(launchId, capability);
    return this.synctexEdit(launch.projectId, input);
  }

  async synctexView(projectId, { revisionId, generatedFile, line, column, sourceBodyLine = null, expectedDigest = null }) {
    const { project, revision, currentDigest } = await this.#resolveSynctexGeneration(projectId, revisionId, expectedDigest);
    const generatedRoot = path.resolve(revision.rootPath);
    const candidate = path.resolve(generatedRoot, String(generatedFile || ""));
    const relative = path.relative(generatedRoot, candidate);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw Object.assign(new Error("SyncTeX input file escapes the immutable generation."), { code: "SYNCTEX_PATH_INVALID", statusCode: 400 });
    if (!Number.isSafeInteger(Number(line)) || Number(line) < 1 || !Number.isSafeInteger(Number(column)) || Number(column) < 0) throw Object.assign(new Error("SyncTeX line and column are invalid."), { code: "SYNCTEX_LOCATION_INVALID", statusCode: 400 });
    const compiler = await this.#previewCompiler(project, revision.metadata?.engine || project.engine, revision.metadata?.toolchain?.texLive?.texLiveVersion);
    if (typeof compiler.synctexView !== "function") throw Object.assign(new Error("Selected TeX toolchain has no SyncTeX adapter."), { code: "SYNCTEX_UNAVAILABLE", statusCode: 501 });
    const normalizedFile = relative.split(path.sep).join("/");
    let requestedLine = Number(line);
    if (sourceBodyLine !== null) {
      const sourceStart = Number(sourceBodyLine);
      if (!Number.isSafeInteger(sourceStart) || sourceStart < 1 || requestedLine < sourceStart) {
        throw Object.assign(new Error("SyncTeX source line is outside the LyX document body."), { code: "SYNCTEX_LOCATION_INVALID", statusCode: 400 });
      }
      const generatedStart = await synctexDocumentStartLine(generatedRoot, normalizedFile);
      if (generatedStart === null) throw synctexResultError("SyncTeX source file has no document body anchor.");
      requestedLine += generatedStart - sourceStart;
    }
    const inputFile = typeof compiler.synctexInput === "function"
      ? await compiler.synctexInput({ synctexPath: revision.synctexPath, generatedRoot, generatedFile: normalizedFile })
      : normalizedFile;
    let lastInvalidResult = null;
    for (const candidateLine of synctexViewCandidateLines(requestedLine)) {
      const parsed = await compiler.synctexView({ pdfPath: revision.pdfPath, synctexPath: revision.synctexPath, generatedFile: normalizedFile, inputFile, line: candidateLine, column: Number(column) });
      try {
        const result = normalizeSynctexViewResult(revision.revisionId, currentDigest, parsed, generatedRoot);
        const resolved = candidateLine === requestedLine ? {} : { requestedLine, resolvedLine: candidateLine };
        const translated = sourceBodyLine === null ? {} : { generatedLine: candidateLine };
        return { ...result, ...resolved, ...translated };
      } catch (error) {
        if (error?.code !== "SYNCTEX_RESULT_INVALID") throw error;
        lastInvalidResult = error;
      }
    }
    throw lastInvalidResult || synctexResultError("SyncTeX returned no usable record near the requested line.");
  }

  async synctexEdit(projectId, { revisionId, page, x, y, expectedDigest = null }) {
    const { project, revision, currentDigest } = await this.#resolveSynctexGeneration(projectId, revisionId, expectedDigest);
    for (const [name, value, minimum] of [["page", page, 1], ["x", x, 0], ["y", y, 0]]) {
      if (!Number.isFinite(Number(value)) || Number(value) < minimum) throw Object.assign(new Error(`SyncTeX ${name} is invalid.`), { code: "SYNCTEX_LOCATION_INVALID", statusCode: 400 });
    }
    const compiler = await this.#previewCompiler(project, revision.metadata?.engine || project.engine, revision.metadata?.toolchain?.texLive?.texLiveVersion);
    if (typeof compiler.synctexEdit !== "function") throw Object.assign(new Error("Selected TeX toolchain has no SyncTeX adapter."), { code: "SYNCTEX_UNAVAILABLE", statusCode: 501 });
    const requestedPage = Number(page);
    const requestedX = Number(x);
    const requestedY = Number(y);
    const offsets = [[0, 0]];
    for (const radius of [4, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192]) {
      offsets.push(
        [0, -radius], [0, radius], [-radius, 0], [radius, 0]
      );
      if ([16, 32, 64, 128].includes(radius)) offsets.push(
        [-radius, -radius], [radius, -radius], [-radius, radius], [radius, radius]
      );
    }
    const visited = new Set();
    let lastInvalidResult = null;
    for (const [dx, dy] of offsets) {
      const candidateX = Math.max(0, requestedX + dx);
      const candidateY = Math.max(0, requestedY + dy);
      const key = `${candidateX}:${candidateY}`;
      if (visited.has(key)) continue;
      visited.add(key);
      try {
        const parsed = await compiler.synctexEdit({
          pdfPath: revision.pdfPath,
          synctexPath: revision.synctexPath,
          page: requestedPage,
          x: candidateX,
          y: candidateY
        });
        const result = normalizeSynctexEditResult(revision.revisionId, currentDigest, parsed);
        const generatedRoot = path.resolve(revision.rootPath);
        const expectedBbl = `${path.basename(project.rootTexFile, path.extname(project.rootTexFile))}.bbl`.toLocaleLowerCase();
        let normalizedResult;
        if (path.basename(result.generatedFile).toLocaleLowerCase() === expectedBbl) {
          const anchorLine = await bibliographyAnchorLine(generatedRoot, project.rootTexFile);
          if (!anchorLine) throw synctexResultError("SyncTeX bibliography result has no root TeX anchor.");
          normalizedResult = { ...result, generatedFile: project.rootTexFile, line: anchorLine, column: 0 };
        } else {
          let relativeGeneratedFile = path.relative(generatedRoot, path.resolve(generatedRoot, result.generatedFile));
          if (!isTrustedSynctexFile(generatedRoot, result.generatedFile) && path.isAbsolute(result.generatedFile)) {
            const [realRoot, realInput] = await Promise.all([realpath(generatedRoot), realpath(result.generatedFile).catch(() => null)]);
            if (realInput) relativeGeneratedFile = path.relative(realRoot, realInput);
          }
          if (!relativeGeneratedFile || relativeGeneratedFile.startsWith("..") || path.isAbsolute(relativeGeneratedFile)) {
            throw Object.assign(new Error("SyncTeX edit input escapes the immutable generation."), { code: "SYNCTEX_PATH_INVALID", statusCode: 400 });
          }
          normalizedResult = { ...result, generatedFile: relativeGeneratedFile.split(path.sep).join("/") };
        }
        if (normalizedResult.generatedFile === project.rootTexFile) {
          const generatedBodyLine = await synctexDocumentStartLine(generatedRoot, normalizedResult.generatedFile);
          if (generatedBodyLine !== null) normalizedResult.generatedBodyLine = generatedBodyLine;
        }
        return candidateX === requestedX && candidateY === requestedY
          ? normalizedResult
          : { ...normalizedResult, requestedX, requestedY, resolvedX: candidateX, resolvedY: candidateY };
      } catch (error) {
        if (!new Set(["SYNCTEX_RESULT_INVALID", "SYNCTEX_FAILED", "SYNCTEX_PATH_INVALID"]).has(error?.code)) throw error;
        lastInvalidResult = error;
      }
    }
    throw synctexResultError(lastInvalidResult?.message || "SyncTeX returned no usable record near the requested PDF location.");
  }

  async openLocalTex(projectId, { sessionId }) {
    const project = await this.registry.get(projectId);
    if (!sessionId) throw Object.assign(new Error("编辑本地 TeX 必须绑定当前 Dashboard 会话。"), { code: "SESSION_REQUIRED", statusCode: 401 });
    const currentLease = await this.leases.read(projectId);
    if (currentLease.owner === "human" && currentLease.sessionId === sessionId && currentLease.purpose === "manual-tex-edit") {
      return { opened: true, layer: "working", digest: currentLease.baselineDigest, lease: publicLease(currentLease) };
    }
    const { digest } = await digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE });
    const lease = await this.leases.acquire(projectId, { owner: "human", sessionId, purpose: "manual-tex-edit", baselineDigest: digest });
    return { opened: true, layer: "working", digest, lease };
  }

  async finishLocalTex(projectId, { sessionId, rebuild = false }) {
    const project = await this.registry.get(projectId);
    const lease = await this.leases.assert(projectId, { owner: "human", sessionId });
    if (lease.purpose !== "manual-tex-edit") {
      throw Object.assign(new Error("当前占用不是本地 TeX 编辑权限。"), { code: "LEASE_MISMATCH", statusCode: 409 });
    }
    const { digest: currentDigest } = await digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE });
    const changed = currentDigest !== lease.baselineDigest;
    if (changed && rebuild) {
      const build = await this.buildPublish(projectId, { sessionId });
      if (build.status !== "ready") {
        await this.leases.update(projectId, { owner: "human", sessionId, dirty: true });
        return { released: false, changed, digest: currentDigest, build, lease: publicLease(await this.leases.read(projectId)) };
      }
      await this.leases.update(projectId, { owner: "human", sessionId, dirty: false, baselineDigest: currentDigest });
      await this.leases.release(projectId, { owner: "human", sessionId });
      return { released: true, changed, digest: currentDigest, build };
    }
    await this.leases.update(projectId, { owner: "human", sessionId, dirty: false, baselineDigest: currentDigest });
    await this.leases.release(projectId, { owner: "human", sessionId });
    return { released: true, changed, digest: currentDigest, build: null };
  }

  async buildPublish(projectId, { maxRestarts = 3, sessionId = null, sourceGeneratedRevisionId = undefined } = {}) {
    const project = await this.registry.get(projectId);
    const lease = await this.leases.read(projectId);
    const openConflicts = await this.#activeLocalConflicts(project);
    const allowedPublishLease = lease.sessionId === sessionId && (
      lease.owner === "codex" || (lease.owner === "human" && lease.purpose === "manual-tex-edit")
    );
    const protectedSessionId = allowedPublishLease ? sessionId : null;
    const expectedLeaseId = allowedPublishLease ? lease.leaseId : null;
    if ((lease.owner && !allowedPublishLease) || openConflicts.length) return { status: "blocked", reason: lease.owner ? "lease" : "conflict", lease: publicLease(lease), conflicts: openConflicts };
    const latestPublish = sourceGeneratedRevisionId === undefined ? await this.revisions.latest(projectId, "publish") : null;
    const resolvedSourceGeneratedRevisionId = sourceGeneratedRevisionId === undefined
      ? latestPublish?.metadata?.sourceGeneratedRevisionId || null
      : sourceGeneratedRevisionId;
    if (resolvedSourceGeneratedRevisionId) {
      const sourceGenerated = await this.revisions.get(projectId, resolvedSourceGeneratedRevisionId);
      if (sourceGenerated.layer !== "generated") throw new Error("Publish baseline must reference a generated LyX revision.");
    }
    for (let attempt = 0; attempt < maxRestarts; attempt += 1) {
      const { digest } = await digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE });
      await this.#setOperation(project, { status: "queued", source: "publish", digest, requestedAt: new Date().toISOString() });
      const result = await this.buildQueue.request(`publish:${projectId}`, {
        digest,
        run: ({ digest: requestedDigest }) => this.#buildPublish(project, requestedDigest, protectedSessionId, resolvedSourceGeneratedRevisionId, expectedLeaseId)
      });
      if (result.status !== "source-changed") return result;
    }
    throw new Error("Publish mirror kept changing while freezing the candidate; build stopped after bounded retries.");
  }

  async #resolveGeneratedRevisionReference(projectId, revisionId, generatedById) {
    let currentRevisionId = revisionId;
    const visited = new Set();
    while (currentRevisionId && !visited.has(currentRevisionId)) {
      visited.add(currentRevisionId);
      const replacementRevisionId = await this.revisions.replacementFor(projectId, currentRevisionId).catch(() => null);
      if (replacementRevisionId) {
        currentRevisionId = replacementRevisionId;
        continue;
      }
      const revision = generatedById.get(currentRevisionId)
        || await this.revisions.get(projectId, currentRevisionId).catch(() => null);
      return revision?.layer === "generated" ? revision : null;
    }
    return null;
  }

  async #latestAdoptedResourceBaseline(project) {
    const candidates = await this.candidates.listAll(project.projectId);
    for (const candidate of candidates) {
      if (candidate.state !== "adopted") continue;
      const authoringRevisionId = candidate.metadata?.adoptedAuthoringRevisionId;
      if (authoringRevisionId) {
        const revision = await this.revisions.get(project.projectId, authoringRevisionId).catch(() => null);
        if (revision?.layer === "authoring" && revision.metadata?.immutableSnapshot === true && revision.rootPath) {
          const rootPath = await confinedExistingPath(project.dataRoot, revision.rootPath, "Adopted authoring resource baseline");
          const manifest = await treeManifest(rootPath);
          if (!Array.isArray(revision.metadata.manifest)
            || digestObject(manifest) !== digestObject(revision.metadata.manifest)
            || revision.digest !== (candidate.adoptedDigest || candidate.candidateDigest)) {
            throw Object.assign(new Error("上次采纳的资源基线证据无法核验。"), { code: "TEX_TO_LYX_RESOURCE_BASELINE_UNAVAILABLE", statusCode: 409 });
          }
          return { rootPath, candidateId: candidate.candidateId, authoringRevisionId: revision.revisionId };
        }
      }
      // A candidate tree is not necessarily the adopted resource tree: the
      // user may have retained local resources during adoption. Without an
      // immutable authoring snapshot there is no proven common ancestor.
      throw Object.assign(new Error("上次采纳缺少可核验的资源快照，无法确定共同基线。"), { code: "TEX_TO_LYX_RESOURCE_BASELINE_UNAVAILABLE", statusCode: 409 });
    }
    return null;
  }

  async #verifiedPublishRevision(project, revision, expectedDigest) {
    if (revision?.layer !== "publish" || revision.digest !== expectedDigest || !revision.rootPath) return null;
    const rootPath = await confinedExistingPath(project.dataRoot, revision.rootPath, "Adopted publish baseline revision").catch(() => null);
    if (!rootPath) return null;
    const tree = await digestTree(rootPath).catch(() => null);
    return tree?.digest === expectedDigest ? { ...revision, rootPath } : null;
  }

  async #resolveAdoptedPublishRevision(project, adopted) {
    const expectedDigest = adopted.sourcePublishDigest;
    let revisionId = adopted.metadata?.sourcePublishRevisionId || null;
    const visited = new Set();
    while (revisionId && !visited.has(revisionId)) {
      visited.add(revisionId);
      const revision = await this.revisions.get(project.projectId, revisionId).catch(() => null);
      const verified = await this.#verifiedPublishRevision(project, revision, expectedDigest);
      if (verified) return verified;
      revisionId = await this.revisions.replacementFor(project.projectId, revisionId).catch(() => null);
    }
    const publishRevisions = await this.revisions.listAll(project.projectId, { layer: "publish" });
    for (const revision of publishRevisions) {
      const verified = await this.#verifiedPublishRevision(project, revision, expectedDigest);
      if (verified) return verified;
    }
    return null;
  }

  async ensureAdoptedPublishBaseline(project) {
    const candidates = await this.candidates.listAll(project.projectId);
    const adopted = candidates.find((candidate) => candidate.state === "adopted") || null;
    if (!adopted) return null;
    const existing = await this.#resolveAdoptedPublishRevision(project, adopted);
    if (existing) return existing;

    const candidateRoot = await confinedExistingPath(project.dataRoot, adopted.rootPath, "Adopted TeX-to-LyX candidate");
    const candidateTree = await digestTree(candidateRoot).catch(() => null);
    if (adopted.metadata?.candidateTreeDigest && candidateTree?.digest !== adopted.metadata.candidateTreeDigest) {
      throw Object.assign(new Error("上次成功采纳候选的不可变证据摘要校验失败，无法重建 Overleaf 共同基线。"), {
        code: "OVERLEAF_UPDATE_BASELINE_UNAVAILABLE",
        statusCode: 409,
        details: {
          candidateId: adopted.candidateId,
          expectedCandidateTreeDigest: adopted.metadata.candidateTreeDigest,
          actualCandidateTreeDigest: candidateTree?.digest || null
        }
      });
    }
    const originalTexPath = adopted.originalTexPath
      ? await confinedExistingPath(candidateRoot, adopted.originalTexPath, "Adopted candidate original TeX").catch(() => null)
      : null;
    if (!originalTexPath) {
      throw Object.assign(new Error("上次成功采纳记录缺少原始 TeX，无法重建可靠的 Overleaf 共同基线。"), {
        code: "OVERLEAF_UPDATE_BASELINE_UNAVAILABLE",
        statusCode: 409,
        details: {
          candidateId: adopted.candidateId,
          sourcePublishRevisionId: adopted.metadata?.sourcePublishRevisionId || null,
          expectedDigest: adopted.sourcePublishDigest,
          reason: "original-tex-unavailable"
        }
      });
    }
    const stage = path.join(project.stagingRoot, `adopted-publish-baseline-${randomUUID()}`);
    let immutablePath = null;
    try {
      const attempts = [];
      let selected = null;
      const recordedManifest = Array.isArray(adopted.metadata?.sourcePublishManifest)
        ? adopted.metadata.sourcePublishManifest
        : null;
      if (recordedManifest && digestObject(recordedManifest) === adopted.sourcePublishDigest) {
        const snapshotRoot = path.join(stage, "recorded-manifest");
        try {
          await mkdir(snapshotRoot, { recursive: true });
          for (const entry of recordedManifest) {
            const relative = normalizeRelativeProjectPath(entry?.path);
            const source = relative === normalizeRelativeProjectPath(project.rootTexFile)
              ? originalTexPath
              : await confinedExistingPath(candidateRoot, path.join(candidateRoot, ...relative.split("/")), `Recorded baseline file ${relative}`);
            const sourceInfo = await stat(source);
            if (!sourceInfo.isFile() || sourceInfo.size !== entry.size || await sha256File(source) !== entry.sha256) {
              throw new Error(`Recorded baseline file does not match candidate evidence: ${relative}`);
            }
            const destination = await confinedWritePath(snapshotRoot, relative, `Reconstructed baseline file ${relative}`);
            await mkdir(path.dirname(destination), { recursive: true });
            await copyFile(source, destination);
          }
          const tree = await digestTree(snapshotRoot);
          attempts.push({ policy: "recorded-manifest", digest: tree.digest });
          if (tree.digest === adopted.sourcePublishDigest) selected = { snapshotRoot, tree, policy: "recorded-manifest" };
        } catch (error) {
          attempts.push({ policy: "recorded-manifest", error: error.code || error.message });
          await rm(snapshotRoot, { recursive: true, force: true });
        }
      }

      const candidateLyxName = normalizeRelativeProjectPath(adopted.metadata?.candidateLyxName || path.basename(project.canonicalLyxPath));
      const compatibilityPolicies = [
        { id: "legacy-preserve-auxiliary-lyx", excludeEps: true, excludeLyxArtifacts: false },
        { id: "current-publish-artifacts", excludeEps: true, excludeLyxArtifacts: true },
        { id: "legacy-preserve-eps-and-auxiliary-lyx", excludeEps: false, excludeLyxArtifacts: false },
        { id: "legacy-preserve-eps", excludeEps: false, excludeLyxArtifacts: true }
      ];
      for (const policy of compatibilityPolicies) {
        if (selected) break;
        const snapshotRoot = path.join(stage, policy.id);
        await cp(candidateRoot, snapshotRoot, {
          recursive: true,
          errorOnExist: true,
          filter: (source) => {
            const relative = path.relative(candidateRoot, source).split(path.sep).join("/");
            if (!relative) return true;
            if (relative === "report.json" || relative === "validation" || relative.startsWith("validation/")) return false;
            if (relative === candidateLyxName) return false;
            if (policy.excludeEps && isEpsProjectPath(relative)) return false;
            return !policy.excludeLyxArtifacts || !isPublishLyxArtifact(relative);
          }
        });
        const rootTexPath = await confinedWritePath(snapshotRoot, project.rootTexFile, "Reconstructed publish baseline root TeX");
        await mkdir(path.dirname(rootTexPath), { recursive: true });
        await copyFile(originalTexPath, rootTexPath);
        const tree = await digestTree(snapshotRoot);
        attempts.push({ policy: policy.id, digest: tree.digest });
        if (tree.digest === adopted.sourcePublishDigest) selected = { snapshotRoot, tree, policy: policy.id };
        else await rm(snapshotRoot, { recursive: true, force: true });
      }
      if (!selected) {
        throw Object.assign(new Error("上次采纳候选无法重建出摘要一致的 Overleaf 共同基线。"), {
          code: "OVERLEAF_UPDATE_BASELINE_UNAVAILABLE",
          statusCode: 409,
          details: {
            candidateId: adopted.candidateId,
            sourcePublishRevisionId: adopted.metadata?.sourcePublishRevisionId || null,
            expectedDigest: adopted.sourcePublishDigest,
            attempts
          }
        });
      }
      immutablePath = path.join(project.revisionsRoot, "publish-trees", revisionSlug(selected.tree.digest));
      await mkdir(path.dirname(immutablePath), { recursive: true });
      await rename(selected.snapshotRoot, immutablePath);
      const parent = await this.revisions.latest(project.projectId, "publish");
      const revision = await this.revisions.record({
        projectId: project.projectId,
        layer: "publish",
        digest: selected.tree.digest,
        parentRevisionId: parent?.revisionId || null,
        rootPath: immutablePath,
        metadata: {
          manifest: selected.tree.manifest,
          status: "reconstructed-adoption-baseline",
          immutableSnapshot: true,
          sourceCandidateId: adopted.candidateId,
          reconstructionPolicy: selected.policy,
          reconstructionAttempts: attempts
        }
      });
      await this.candidates.update(project.projectId, adopted.candidateId, {
        metadata: { ...(adopted.metadata || {}), sourcePublishRevisionId: revision.revisionId }
      });
      immutablePath = null;
      return revision;
    } finally {
      if (immutablePath) await rm(immutablePath, { recursive: true, force: true }).catch(() => {});
      await rm(stage, { recursive: true, force: true });
    }
  }

  async #resourceMergePlan(project, { currentRoot, candidateRoot, syncMergeProof = null }) {
    const baseline = syncMergeProof ? null : await this.#latestAdoptedResourceBaseline(project);
    const [baselineTree, currentTree, candidateTree] = await Promise.all([
      baseline ? treeManifest(baseline.rootPath) : [],
      treeManifest(currentRoot),
      treeManifest(candidateRoot)
    ]);
    const currentManifest = resourceManifest(currentTree, project);
    const candidateManifest = resourceManifest(candidateTree, project);
    const baselineManifest = syncMergeProof ? currentManifest : resourceManifest(baselineTree, project);
    if (syncMergeProof) return {
      schemaVersion: 1, syncMerged: true, syncMergeProofDigest: digestObject(syncMergeProof),
      frozenCurrentManifest: currentManifest,
      baselineDigest: digestObject(currentManifest), currentDigest: digestObject(currentManifest),
      candidateDigest: digestObject(candidateManifest),
      paths: planResourceMerge(currentManifest, currentManifest, candidateManifest)
    };
    const [baselineComparable, currentComparable, candidateComparable] = await Promise.all([
      withNormalizedTextDigests(baseline?.rootPath || null, baselineManifest),
      withNormalizedTextDigests(currentRoot, currentManifest),
      withNormalizedTextDigests(candidateRoot, candidateManifest)
    ]);
    return {
      schemaVersion: 1,
      baselineCandidateId: baseline?.candidateId || null,
      baselineAuthoringRevisionId: baseline?.authoringRevisionId || null,
      baselineDigest: digestObject(baselineManifest),
      currentDigest: digestObject(currentManifest),
      candidateDigest: digestObject(candidateManifest),
      paths: planResourceMerge(baselineComparable, currentComparable, candidateComparable)
    };
  }

  async #candidateResourceMergePlan(project, candidate, { currentExcludedPaths = [] } = {}) {
    const stored = candidate.metadata?.resourceMerge?.schemaVersion === 1
      ? candidate.metadata.resourceMerge
      : null;
    if (!stored) return null;
    let baselineRoot = null;
    if (stored.baselineAuthoringRevisionId) {
      const revision = await this.revisions.get(project.projectId, stored.baselineAuthoringRevisionId);
      if (revision.layer !== "authoring" || revision.metadata?.immutableSnapshot !== true || !revision.rootPath) {
        throw Object.assign(new Error("候选资源共同基线不可用。"), { code: "TEX_TO_LYX_RESOURCE_BASELINE_UNAVAILABLE", statusCode: 409 });
      }
      baselineRoot = await confinedExistingPath(project.dataRoot, revision.rootPath, "Candidate resource baseline");
      const baselineCandidate = stored.baselineCandidateId
        ? await this.candidates.get(project.projectId, stored.baselineCandidateId).catch(() => null) : null;
      if (baselineCandidate?.state !== "adopted"
        || baselineCandidate.metadata?.adoptedAuthoringRevisionId !== revision.revisionId
        || revision.digest !== (baselineCandidate.adoptedDigest || baselineCandidate.candidateDigest)
        || !Array.isArray(revision.metadata.manifest)
        || digestObject(await treeManifest(baselineRoot)) !== digestObject(revision.metadata.manifest)) {
        throw Object.assign(new Error("候选资源共同基线证据无法核验。"), { code: "TEX_TO_LYX_RESOURCE_BASELINE_UNAVAILABLE", statusCode: 409 });
      }
    } else if (stored.baselineCandidateId) {
      throw Object.assign(new Error("候选资源共同基线缺少已采纳的作者快照。"), { code: "TEX_TO_LYX_RESOURCE_BASELINE_UNAVAILABLE", statusCode: 409 });
    }
    const authoringRoot = path.dirname(project.canonicalLyxPath);
    const [baselineTree, currentTree, candidateTree] = await Promise.all([
      baselineRoot ? treeManifest(baselineRoot) : [],
      treeManifest(authoringRoot),
      treeManifest(candidate.rootPath)
    ]);
    const baselineManifest = resourceManifest(baselineTree, project);
    const currentManifest = resourceManifest(currentTree, project, { excludedPaths: currentExcludedPaths });
    const candidateManifest = resourceManifest(candidateTree, project, {
      candidateLyxName: candidate.metadata?.candidateLyxName || null,
      excludedPaths: candidate.metadata?.roundTripRootFile ? [candidate.metadata.roundTripRootFile] : []
    });
    if (stored.syncMerged) {
      const proof = await this.#assertSyncedCandidateProof(project, candidate, { currentExcludedPaths });
      if (stored.syncMergeProofDigest !== digestObject(proof)
        || digestObject(stored.frozenCurrentManifest) !== stored.baselineDigest
        || digestObject(currentManifest) !== stored.currentDigest
        || digestObject(candidateManifest) !== stored.candidateDigest) {
        throw Object.assign(new Error("已合并的同步资源在转换后发生变化，采纳已停止。"), { code: "TEX_TO_LYX_RESOURCE_STATE_CHANGED", statusCode: 409 });
      }
      return { ...stored, paths: planResourceMerge(stored.frozenCurrentManifest, currentManifest, candidateManifest), baselineRoot: authoringRoot };
    }
    const baselineDigest = digestObject(baselineManifest);
    const candidateDigest = digestObject(candidateManifest);
    if (baselineDigest !== stored.baselineDigest) {
      throw Object.assign(new Error("候选资源共同基线摘要校验失败。"), { code: "TEX_TO_LYX_RESOURCE_BASELINE_UNAVAILABLE", statusCode: 409 });
    }
    if (candidateDigest !== stored.candidateDigest) {
      throw Object.assign(new Error("不可变候选资源摘要校验失败。"), { code: "CANDIDATE_DIGEST_MISMATCH", statusCode: 409 });
    }
    const [baselineComparable, currentComparable, candidateComparable] = await Promise.all([
      withNormalizedTextDigests(baselineRoot, baselineManifest),
      withNormalizedTextDigests(authoringRoot, currentManifest),
      withNormalizedTextDigests(candidate.rootPath, candidateManifest)
    ]);
    return {
      ...stored,
      baselineDigest,
      currentDigest: digestObject(currentManifest),
      candidateDigest,
      paths: planResourceMerge(baselineComparable, currentComparable, candidateComparable),
      baselineRoot
    };
  }

  async #resolveLocalTransferBaseline(projectId, localDigest) {
    const [generatedRevisions, publishRevisions, authoringRevisions, texToLyxCandidates] = await Promise.all([
      this.revisions.listAll(projectId, { layer: "generated" }),
      this.revisions.listAll(projectId, { layer: "publish" }),
      this.revisions.listAll(projectId, { layer: "authoring" }),
      this.candidates.listAll(projectId)
    ]);
    const generatedById = new Map(generatedRevisions.map((revision) => [revision.revisionId, revision]));
    const generatedByDigest = new Map();
    for (const revision of generatedRevisions) {
      if (!generatedByDigest.has(revision.digest)) generatedByDigest.set(revision.digest, revision);
    }
    const publishById = new Map(publishRevisions.map((revision) => [revision.revisionId, revision]));
    const publishByDigest = new Map();
    for (const revision of publishRevisions) {
      if (!publishByDigest.has(revision.digest)) publishByDigest.set(revision.digest, revision);
    }
    const candidateById = new Map(texToLyxCandidates.map((candidate) => [candidate.candidateId, candidate]));
    const authoringById = new Map(authoringRevisions.map((revision) => [revision.revisionId, revision]));
    const authoringAncestry = [];
    const seenAuthoring = new Set();
    let authoringRevision = authoringRevisions[0] || null;
    while (authoringRevision && !seenAuthoring.has(authoringRevision.revisionId)) {
      authoringAncestry.push(authoringRevision);
      seenAuthoring.add(authoringRevision.revisionId);
      authoringRevision = authoringRevision.parentRevisionId
        ? authoringById.get(authoringRevision.parentRevisionId) || null
        : null;
    }
    const authoringAncestryDigests = new Set(authoringAncestry.map((revision) => revision.digest));
    const candidateEvents = [];
    const addCandidateEvent = (revision, proof, eventAt, priority = 0) => {
      if (!revision?.revisionId || !revision.rootPath) return;
      candidateEvents.push({ revision, proof, eventAt: eventAt || revision.createdAt || "", priority });
    };
    addCandidateEvent(
      generatedByDigest.get(localDigest),
      "current-publish-matches-generated",
      "9999-12-31T23:59:59.999Z",
      3
    );

    const resolvedGeneratedReferences = new Map();
    for (const publishRevision of publishRevisions) {
      const sourceGeneratedRevisionId = publishRevision.metadata?.sourceGeneratedRevisionId;
      if (!sourceGeneratedRevisionId) continue;
      if (!resolvedGeneratedReferences.has(sourceGeneratedRevisionId)) {
        resolvedGeneratedReferences.set(
          sourceGeneratedRevisionId,
          await this.#resolveGeneratedRevisionReference(projectId, sourceGeneratedRevisionId, generatedById)
        );
      }
      addCandidateEvent(
        resolvedGeneratedReferences.get(sourceGeneratedRevisionId),
        publishRevision === publishRevisions[0] ? "latest-publish-lineage" : "historical-publish-lineage",
        publishRevision.createdAt,
        2
      );
    }

    for (const ancestor of authoringAncestry) {
      const provenance = ancestor.metadata?.texToLyxAdoption;
      if (!provenance) continue;
      const sourcePublishRevision = publishById.get(provenance.sourcePublishRevisionId)
        || publishByDigest.get(provenance.sourcePublishDigest);
      if (!sourcePublishRevision || sourcePublishRevision.digest !== provenance.sourcePublishDigest) continue;
      const candidate = candidateById.get(provenance.candidateId);
      addCandidateEvent(
        sourcePublishRevision,
        "tex-to-lyx-adoption-lineage",
        candidate?.adoptedAt || ancestor.createdAt,
        2
      );
    }

    for (const candidate of texToLyxCandidates) {
      const adoptedDigest = candidate.adoptedDigest || candidate.candidateDigest;
      if (candidate.state !== "adopted" || !authoringAncestryDigests.has(adoptedDigest)) continue;
      const sourcePublishRevision = publishById.get(candidate.metadata?.sourcePublishRevisionId)
        || publishByDigest.get(candidate.sourcePublishDigest);
      if (!sourcePublishRevision || sourcePublishRevision.digest !== candidate.sourcePublishDigest) continue;
      addCandidateEvent(
        sourcePublishRevision,
        "legacy-tex-to-lyx-adoption-lineage",
        candidate.adoptedAt,
        2
      );
    }

    for (const publishRevision of publishRevisions) {
      addCandidateEvent(
        generatedByDigest.get(publishRevision.digest),
        "historical-publish-generated-match",
        publishRevision.createdAt,
        1
      );
    }

    candidateEvents.sort((left, right) => (
      right.priority - left.priority
      || String(right.eventAt).localeCompare(String(left.eventAt))
    ));
    const selected = new Set();
    for (const candidateEvent of candidateEvents) {
      if (selected.has(candidateEvent.revision.revisionId)) continue;
      selected.add(candidateEvent.revision.revisionId);
      const verifiedTree = await digestTree(candidateEvent.revision.rootPath).catch(() => null);
      if (verifiedTree?.digest === candidateEvent.revision.digest) return candidateEvent;
    }
    return null;
  }

  async #activeLocalConflicts(project) {
    const conflicts = await this.conflicts.list(project.projectId, { status: "open" });
    const hasPotentiallyStaleTransfer = conflicts.some((conflict) => (
      conflict.kind === "lyx-to-local-transfer"
      && [
        "latest-publish-lineage",
        "historical-publish-lineage",
        "historical-publish-generated-match"
      ].includes(conflict.details?.baselineProof)
    ));
    if (!hasPotentiallyStaleTransfer) return conflicts;
    const localTree = await digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE });
    const baseline = await this.#resolveLocalTransferBaseline(project.projectId, localTree.digest);
    if (!baseline?.revision?.rootPath) return conflicts;
    const retired = new Set(await this.#retireSupersededLocalTransferConflicts(project.projectId, {
      baseline,
      currentDigest: localTree.digest,
      conflicts
    }));
    return conflicts.filter((conflict) => !retired.has(conflict.conflictId));
  }

  async #retireSupersededLocalTransferConflicts(projectId, { baseline, currentDigest, conflicts = null }) {
    if (!baseline.proof?.includes("tex-to-lyx-adoption-lineage")) return [];
    const retired = [];
    const openConflicts = conflicts || await this.conflicts.list(projectId, { status: "open" });
    for (const conflict of openConflicts) {
      const previousProof = conflict.details?.baselineProof;
      if (
        conflict.kind !== "lyx-to-local-transfer"
        || conflict.currentDigest !== currentDigest
        || conflict.baselineDigest === baseline.revision.digest
        || ![
          "latest-publish-lineage",
          "historical-publish-lineage",
          "historical-publish-generated-match"
        ].includes(previousProof)
      ) continue;
      await this.conflicts.resolve(projectId, conflict.conflictId, {
        mode: "superseded-baseline",
        previousBaselineDigest: conflict.baselineDigest,
        baselineDigest: baseline.revision.digest,
        baselineProof: baseline.proof
      });
      retired.push(conflict.conflictId);
    }
    return retired;
  }

  async #supersedeCanonicalLeaseConflicts(projectId, currentCanonicalDigest) {
    const superseded = [];
    const openConflicts = await this.conflicts.list(projectId, { status: "open" });
    for (const conflict of openConflicts) {
      if (conflict.kind !== "canonical-changed-during-lease") continue;
      await this.conflicts.resolve(projectId, conflict.conflictId, {
        mode: "superseded-by-fresh-lyx-transfer",
        currentCanonicalDigest
      });
      superseded.push(conflict.conflictId);
    }
    return superseded;
  }

  async #supersedeLocalTransferConflicts(projectId, {
    keepConflictId = null,
    mode,
    baselineDigest = null,
    currentDigest = null,
    candidateDigest = null
  } = {}) {
    const superseded = [];
    const openConflicts = await this.conflicts.list(projectId, { status: "open" });
    for (const conflict of openConflicts) {
      if (conflict.kind !== "lyx-to-local-transfer" || conflict.conflictId === keepConflictId) continue;
      const current = await this.conflicts.get(projectId, conflict.conflictId);
      if (current.status !== "open") continue;
      await this.conflicts.resolve(projectId, conflict.conflictId, {
        mode,
        supersededByConflictId: keepConflictId,
        previousBaselineDigest: current.baselineDigest,
        previousCurrentDigest: current.currentDigest,
        previousCandidateDigest: current.candidateDigest,
        baselineDigest,
        currentDigest,
        candidateDigest
      });
      superseded.push(conflict.conflictId);
    }
    return superseded;
  }

  async transferAuthoringToLocal(projectId, { sessionId = null, reviewIncomingDifferences = false } = {}) {
    const project = await this.registry.get(projectId);
    if (project.initialLyxReviewRequired) {
      throw Object.assign(new Error("初始 LyX 尚未完成冲突审阅，禁止传输到本地 TeX。"), { code: "INITIAL_LYX_REVIEW_REQUIRED", statusCode: 409 });
    }
    // LyX sources may coexist with the TeX mirror, but are never synchronized
    // to Overleaf or moved out of the local publish tree.
    const ignoredLyxArtifacts = await listIgnoredPublishLyxArtifacts(project);
    const localTree = await digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE });
    const baseline = await this.#resolveLocalTransferBaseline(projectId, localTree.digest);
    if (!baseline?.revision?.rootPath) {
      const error = new Error("没有可证明安全的共同版本，已停止 LyX 文档到本地 TeX 的传输。");
      error.code = "LOCAL_TRANSFER_BASELINE_MISSING";
      error.statusCode = 409;
      throw error;
    }
    await this.#retireSupersededLocalTransferConflicts(projectId, {
      baseline,
      currentDigest: localTree.digest
    });

    const built = await this.requestAuthoringBuild(projectId, { sessionId, trigger: "transfer", compilePdf: false });
    if (built.status !== "ready" || !built.generatedRevision?.rootPath) return built;
    const pdfGraphics = await auditProjectGraphics(built.generatedRevision.rootPath, { includeLyx: false });
    if (!pdfGraphics.compliant) {
      throw Object.assign(new Error(`发布已停止：${pdfGraphics.issues.join(" ")}`), {
        code: "GRAPHICS_POLICY_VIOLATION",
        statusCode: 409,
        details: pdfGraphics
      });
    }
    assertLatexRoundtripSafety(
      await auditProjectLatexRoundtripSafety(built.generatedRevision.rootPath),
      "LyX 导出项目树包含重复 textbackslash 转义，已停止传输。"
    );
    const supersededCanonicalConflicts = await this.#supersedeCanonicalLeaseConflicts(
      projectId,
      built.generatedRevision.metadata?.sourceDigest || await digestTextFile(project.canonicalLyxPath)
    );

    const transferSessionId = `local-transfer-${randomUUID()}`;
    const currentLease = await this.leases.read(projectId);
    const borrowedNativeLease = Boolean(sessionId
      && currentLease.owner === "human"
      && currentLease.sessionId === sessionId
      && currentLease.purpose === "native-lyx-edit");
    if (!borrowedNativeLease) {
      await this.leases.acquire(projectId, { owner: "sync", sessionId: transferSessionId, baselineProvider: () => digestTextFile(project.canonicalLyxPath) });
    }
    let reconciled;
    try {
      const frozenLocalTree = await digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE });
      reconciled = await this.overleafAuthority.reconcileLocalTree(project, {
        baselineRoot: baseline.revision.rootPath,
        incomingRoot: built.generatedRevision.rootPath,
        message: "LyX 文档传输到本地 TeX",
        reviewIncomingDifferences,
        // The generated tree exists only after the TeX export and all safety
        // audits above have passed. main.lyx is the frozen canonical source,
        // not an independently mergeable binary resource.
        decisions: {
          [normalizeRelativeProjectPath(path.basename(project.canonicalLyxPath))]: "keep-remote"
        }
      });
      if (reconciled.status === "conflict") {
        const currentPublishRevision = (await this.revisions.listAll(projectId, { layer: "publish" }))
          .find((revision) => revision.digest === frozenLocalTree.digest) || null;
        const conflict = await this.conflicts.createOrGetOpen({
          projectId,
          kind: "lyx-to-local-transfer",
          baselineDigest: baseline.revision.digest,
          currentDigest: frozenLocalTree.digest,
          candidateDigest: built.generatedRevision.digest,
          baselineRevisionId: baseline.revision.revisionId,
          currentRevisionId: currentPublishRevision?.revisionId || null,
          candidateRevisionId: built.generatedRevision.revisionId,
          paths: reconciled.conflicts.map((item) => item.path),
          details: {
            baselineProof: baseline.proof,
            incomingReviewPaths: reconciled.incomingReviewPaths || [],
            authorityManifestDigests: {
              baseline: reconciled.baselineDigest,
              current: reconciled.localDigest,
              candidate: reconciled.incomingDigest
            },
            conflicts: reconciled.conflicts.map((item) => ({
              path: item.path,
              baseline: item.baseline || null,
              current: item.local || null,
              candidate: item.remote || null
            }))
          }
        });
        await this.#supersedeLocalTransferConflicts(projectId, {
          keepConflictId: conflict.conflictId,
          mode: "superseded-by-fresh-lyx-conflict",
          baselineDigest: baseline.revision.digest,
          currentDigest: frozenLocalTree.digest,
          candidateDigest: built.generatedRevision.digest
        });
        const error = new Error(`LyX 文档与本地 TeX 在 ${reconciled.conflicts.length} 个文件上都有不同修改，已停止传输。`);
        error.code = "LOCAL_TRANSFER_CONFLICT";
        error.statusCode = 409;
        error.details = { conflictId: conflict.conflictId, paths: conflict.paths };
        throw error;
      }
      reconciled = { ...reconciled, ignoredLyxArtifacts: await listIgnoredPublishLyxArtifacts(project) };
      await this.#assertPublishTreeSafeForWriteback(project);
      await this.#supersedeLocalTransferConflicts(projectId, {
        mode: "superseded-by-clean-lyx-merge",
        baselineDigest: baseline.revision.digest,
        currentDigest: frozenLocalTree.digest,
        candidateDigest: built.generatedRevision.digest
      });
    } finally {
      if (!borrowedNativeLease) {
        await this.finishLease(projectId, { owner: "sync", sessionId: transferSessionId, discardDirty: true }).catch(() => {});
      }
    }
    return {
      status: "ready",
      direction: "lyx-to-local",
      frozenCanonicalDigest: built.generatedRevision.metadata?.sourceDigest || null,
      frozenSourceTreeDigest: built.generatedRevision.metadata?.sourceTreeDigest || null,
      borrowedNativeLease,
      baseline: {
        revisionId: baseline.revision.revisionId,
        layer: baseline.revision.layer,
        digest: baseline.revision.digest,
        proof: baseline.proof
      },
      generated: built,
      reconciled,
      ignoredLyxArtifacts,
      supersededCanonicalConflicts,
      compiled: null
    };
  }

  async #verifiedRemoteSyncBaseline(project, proof) {
    const revision = await this.revisions.get(project.projectId, proof.revisionId).catch(() => null);
    const rootPath = revision?.rootPath && await confinedExistingPath(project.dataRoot, revision.rootPath, "Adopted remote synchronization baseline").catch(() => null);
    if (rootPath && revision.layer === "remote" && revision.digest === proof.digest
      && revision.metadata?.capturedAt === proof.capturedAt && revision.metadata?.projectId === project.overleafProjectId) {
      const files = await treeManifest(rootPath).catch(() => null);
      const manifest = files && Object.fromEntries(files.map(({ path: filePath, size, sha256 }) => [filePath, { bytes: size, sha256 }]));
      if (manifest && manifestDigest(manifest) === proof.digest) {
        return { ...revision, rootPath, remoteSyncDigest: manifestDigest(filterSynchronizedManifest(manifest)) };
      }
    }
    throw Object.assign(new Error("上次采纳对应的 Overleaf 快照无法校验，已停止同步。"), { code: "SYNC_BASELINE_CHANGED", statusCode: 409 });
  }

  async #recoverAdoptedRemoteSyncBaseline(project, adopted, displaced) {
    const proof = adopted?.metadata?.syncMergeProof;
    if (!proof || proof.conflictId || displaced.metadata?.status !== "frozen-sync-merge"
      || displaced.revisionId !== adopted.metadata.sourcePublishRevisionId || displaced.digest !== proof.mergedTreeDigest) return null;
    const generated = await this.revisions.get(project.projectId, proof.generatedRevisionId).catch(() => null);
    if (generated?.layer !== "generated" || generated.metadata?.sourceDigest !== proof.frozenCanonicalDigest) return null;
    const managed = await readManagedSyncState(project.publishRoot).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const startedAt = Date.parse(generated.createdAt);
    const lastPullAt = Date.parse(managed?.lastManagedSync);
    const mergedAt = Date.parse(displaced.createdAt);
    const adoptedAt = Date.parse(adopted.adoptedAt);
    // Older adoption records lack the remote reference. A managed pull can
    // be paired only with its frozen export and its recorded local merge.
    if (managed?.projectId !== project.overleafProjectId || !managed.baseline?.zipPath
      || !(startedAt <= lastPullAt && lastPullAt <= mergedAt && mergedAt <= adoptedAt)) return null;

    const authorityRoot = path.join(project.publishRoot, ".overleaf-sync", "remote-snapshots");
    const archivePath = await confinedExistingPath(authorityRoot, managed.baseline.zipPath, "Managed pull archive").catch(() => null);
    if (!archivePath) return null;
    const recordPath = await confinedExistingPath(authorityRoot, path.join(path.dirname(archivePath), "snapshot.json"), "Managed pull snapshot record").catch(() => null);
    if (!recordPath) return null;
    const snapshot = JSON.parse(await readFile(recordPath, "utf8"));
    const capturedAt = Date.parse(snapshot.capturedAt);
    if (snapshot.projectId !== project.overleafProjectId || snapshot.purpose !== "pull"
      || !(startedAt <= capturedAt && capturedAt <= lastPullAt) || !managed.baseline.manifest || !snapshot.manifest
      || snapshot.digest !== managed.baseline.digest || manifestDigest(snapshot.manifest) !== snapshot.digest
      || manifestDigest(managed.baseline.manifest) !== snapshot.digest) return null;

    const revision = await this.recordRemoteSnapshot(project.projectId, {
      digest: snapshot.digest,
      archivePath,
      metadata: { source: "recovered-adopted-managed-pull", capturedAt: snapshot.capturedAt, projectId: project.overleafProjectId }
    });
    const remoteProof = { revisionId: revision.revisionId, digest: revision.digest, capturedAt: snapshot.capturedAt };
    const verified = await this.#verifiedRemoteSyncBaseline(project, remoteProof);
    await this.candidates.update(project.projectId, adopted.candidateId, { metadata: { ...adopted.metadata, adoptedRemoteBaseline: remoteProof } });
    return verified;
  }

  async simpleSyncBaseline(project) {
    const state = await readSyncWorkflow(project);
    if (state.publishedBaseline?.generatedRevisionId) {
      const revision = await this.revisions.get(project.projectId, state.publishedBaseline.generatedRevisionId);
      if (revision.layer !== "generated" || !revision.rootPath) throw new Error("Published source baseline is unavailable.");
      await confinedExistingPath(project.dataRoot, revision.rootPath, "Published LyX export baseline");
      if ((await digestTree(revision.rootPath)).digest !== revision.digest) {
        throw Object.assign(new Error("上次同步使用的本地导出备份已发生变化，已停止同步，避免使用错误的比较基准。"), {
          code: "SYNC_BASELINE_CHANGED", statusCode: 409
        });
      }
      const published = state.publishedBaseline;
      if (!published.mergedTreeDigest) return {
        ...revision, sharedAncestorVerified: false,
        requiresRemoteAncestor: Boolean(published.mergedRevisionId || published.completedAt)
      };
      let shared = published.mergedRevisionId ? await this.revisions.get(project.projectId, published.mergedRevisionId) : null;
      // Older versions recorded only the digest. Recover exclusively from
      // immutable historical snapshots whose complete bytes match that proof.
      if (!shared) {
        for (const candidate of await this.revisions.listAll(project.projectId)) {
          if (!["remote", "publish"].includes(candidate.layer) || !candidate.rootPath
            || Date.parse(candidate.createdAt) > Date.parse(published.completedAt)) continue;
          const root = await confinedExistingPath(project.dataRoot, candidate.rootPath, "Historical shared synchronization tree").catch(() => null);
          if (root && (await digestTree(root, { ignore: PUBLISH_TREE_IGNORE })).digest === published.mergedTreeDigest) { shared = candidate; break; }
        }
      }
      if (!shared && this.overleafAuthority.recoverSharedSyncBaseline) {
        const recovered = await this.overleafAuthority.recoverSharedSyncBaseline(project, { digest: published.mergedTreeDigest, completedAt: published.completedAt });
        if (recovered) shared = await this.revisions.record({ projectId: project.projectId, layer: "publish", ...recovered, metadata: { status: "recovered-shared-sync-baseline", immutableSnapshot: true, sourceSnapshotId: recovered.sourceSnapshotId } });
      }
      if (!shared?.rootPath) throw Object.assign(new Error("上次同步的实际合并稿证据不可用，已停止同步，避免误用旧 LyX 导出稿作为共同版本。"), { code: "SYNC_BASELINE_UNAVAILABLE", statusCode: 409 });
      await confinedExistingPath(project.dataRoot, shared.rootPath, "Shared synchronization baseline");
      if ((await digestTree(shared.rootPath, { ignore: PUBLISH_TREE_IGNORE })).digest !== published.mergedTreeDigest) throw Object.assign(new Error("上次确认的合并稿备份已变化，已停止同步。"), { code: "SYNC_BASELINE_CHANGED", statusCode: 409 });
      if (!published.mergedRevisionId) await updateSyncWorkflow(project, { publishedBaseline: { ...published, mergedRevisionId: shared.revisionId } });
      return { ...shared, canonicalBaseline: revision };
    }
    const adopted = (await this.candidates.listAll(project.projectId)).find((candidate) => candidate.state === "adopted");
    if (!adopted) return null;
    const remoteProof = adopted.metadata?.syncMergeProof?.remoteBaseline || adopted.metadata?.adoptedRemoteBaseline;
    if (remoteProof) {
      const [remote, displaced] = await Promise.all([
        this.#verifiedRemoteSyncBaseline(project, remoteProof), this.#resolveAdoptedPublishRevision(project, adopted)
      ]);
      return { ...remote, displacedBaselineRoot: displaced?.rootPath || null };
    }
    const displaced = await this.ensureAdoptedPublishBaseline(project);
    if (!displaced) return null;
    const adoptedMergeProof = adopted.metadata?.syncMergeProof;
    const remote = adoptedMergeProof
      ? await this.#recoverAdoptedRemoteSyncBaseline(project, adopted, displaced) : null;
    return remote ? { ...remote, displacedBaselineRoot: displaced.rootPath }
      : { ...displaced, sharedAncestorVerified: false, requiresRemoteAncestor: Boolean(adoptedMergeProof && adopted.metadata?.sourcePublishRevisionId) };
  }

  async rememberSimpleSyncExport(project, stage, workflow, sessionId) {
    const pending = {
      workflow,
      sessionBindingHash: createHash("sha256").update(sessionId).digest("hex"),
      frozenCanonicalDigest: stage.frozenCanonicalDigest,
      frozenSourceTreeDigest: stage.frozenSourceTreeDigest,
      generatedRevisionId: stage.generatedRevisionId || stage.generated?.generatedRevision?.revisionId || null,
      exportId: randomUUID(),
      stage: "exported",
      createdAt: new Date().toISOString()
    };
    await updateSyncWorkflow(project, { pending });
    return pending;
  }

  async rememberSimpleSyncMerge(project, { conflictId = null, expectedManifest = null, exactManifest = false, pullResult = null } = {}) {
    const { pending } = await readSyncWorkflow(project);
    if (!pending) throw new Error("Frozen synchronization source is missing.");
    const [canonicalDigest, sourceTree, publishTree] = await Promise.all([
      digestTextFile(project.canonicalLyxPath), authoringSourceState(project),
      digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE })
    ]);
    if (!sameFrozenSource(pending, canonicalDigest, sourceTree.digest)) {
      throw Object.assign(new Error("合并期间 LyX 正文或项目资源已被修改，请保存后重新开始同步。"), {
        code: "SYNC_FROZEN_SOURCE_CHANGED", statusCode: 409
      });
    }
    const currentManifest = exactManifest ? Object.fromEntries(publishTree.manifest
      .filter((entry) => isSynchronizedProjectPath(entry.path))
      .map(({ path: filePath, size, sha256 }) => [filePath, { bytes: size, sha256 }])) : null;
    const manifestChanged = expectedManifest && (exactManifest
      ? manifestDigest(currentManifest) !== manifestDigest(expectedManifest)
      : preparedContentDifferences(await freezePublishContentProof(project.publishRoot), expectedManifest).length > 0);
    if (manifestChanged) {
      throw Object.assign(new Error("合并完成后本地 TeX 又发生了变化，已停止续接，避免误用未确认的内容。"), { code: "SYNC_MERGED_TREE_CHANGED", statusCode: 409 });
    }
    const remoteRevision = pullResult?.snapshot ? pullResult.remoteRevision : null;
    const remoteBaseline = remoteRevision?.digest === pullResult?.remoteDigest && remoteRevision?.metadata?.capturedAt
      ? { revisionId: remoteRevision.revisionId, digest: remoteRevision.digest, capturedAt: remoteRevision.metadata.capturedAt } : null;
    if (remoteBaseline) await this.#verifiedRemoteSyncBaseline(project, remoteBaseline);
    const snapshotRoot = path.join(project.dataRoot, "sync-baselines", randomUUID());
    await cp(project.publishRoot, snapshotRoot, { recursive: true, errorOnExist: true, filter: (source) => {
      const relative = path.relative(project.publishRoot, source).split(path.sep).join("/");
      return !PUBLISH_TREE_IGNORE.some((prefix) => relative === prefix.slice(0, -1) || relative.startsWith(prefix));
    } });
    const snapshotTree = await digestTree(snapshotRoot);
    if (snapshotTree.digest !== publishTree.digest) throw Object.assign(new Error("保存同步合并稿时本地文件发生变化，已停止同步。"), { code: "SYNC_MERGED_TREE_CHANGED", statusCode: 409 });
    const snapshot = await this.revisions.record({ projectId: project.projectId, layer: "publish", rootPath: snapshotRoot, digest: snapshotTree.digest, metadata: { status: "frozen-sync-merge" } });
    const merged = {
      ...pending, stage: "merged", conflictId, mergedTreeDigest: publishTree.digest, mergedRevisionId: snapshot.revisionId, mergedAt: new Date().toISOString(),
      ...(remoteBaseline ? { remoteBaseline } : {}),
      ...(pullResult?.remoteSyncDigest ? { remoteSyncDigest: pullResult.remoteSyncDigest } : {}),
      ...(pullResult?.localSyncDigest ? { localSyncDigest: pullResult.localSyncDigest } : {}),
      ...(pullResult?.appliedDigest ? { appliedSyncDigest: pullResult.appliedDigest } : {})
    };
    await updateSyncWorkflow(project, { pending: merged });
    return merged;
  }

  async #rememberAppliedSyncConflict(project, conflict) {
    const snapshot = conflict.appliedRemoteSnapshot;
    const remoteRevision = snapshot
      ? await this.#archiveAuthoritySnapshot(project, { snapshot, remoteDigest: snapshot.digest }, "overleaf-codex-sync-authority-conflict") : null;
    return this.rememberSimpleSyncMerge(project, {
      conflictId: conflict.id || conflict.conflictId,
      expectedManifest: conflict.appliedManifest,
      exactManifest: Boolean(conflict.appliedDigest),
      pullResult: {
        snapshot, remoteRevision, remoteDigest: snapshot?.digest, remoteSyncDigest: conflict.remoteDigest,
        localSyncDigest: conflict.localSyncDigest, appliedDigest: conflict.appliedDigest
      }
    });
  }

  async pendingSimpleSyncMerge(project, { workflow, sessionId, conflictId = null, appliedConflict = null, allowRestart = false } = {}) {
    const { pending } = await readSyncWorkflow(project);
    if (pending?.stage !== "merged" && appliedConflict && syncConflictMatchesExport(pending, appliedConflict.workflowContext)
      && appliedConflict.appliedManifest && manifestDigest(appliedConflict.appliedManifest) === appliedConflict.appliedDigest) {
      // The authority persisted the completed local promotion before the
      // service could record the frozen merge. Resume only on exact bytes.
      return this.#rememberAppliedSyncConflict(project, appliedConflict);
    }
    if (!pending || !(pending.stage === "merged" || (allowRestart && pending.stage === "restart-required")) || pending.workflow !== workflow
      || pending.sessionBindingHash !== createHash("sha256").update(sessionId).digest("hex")
      || (conflictId && pending.conflictId !== conflictId)) return null;
    const [canonicalDigest, sourceTree, publishTree] = await Promise.all([
      digestTextFile(project.canonicalLyxPath), authoringSourceState(project),
      digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE })
    ]);
    const containsCompiledPdf = workflow === "lyx-to-overleaf-prepare"
      && publishTree.manifest.some((entry) => entry.path === compiledPdfRelativePath(project));
    if (containsCompiledPdf || !sameFrozenSource(pending, canonicalDigest, sourceTree.digest)
      || pending.mergedTreeDigest !== publishTree.digest) {
      if (conflictId) throw Object.assign(new Error("确认冲突后，本地文件又发生了变化。这一轮已停止，请重新开始同步。"), {
        code: "SYNC_FROZEN_SOURCE_CHANGED", statusCode: 409
      });
      return null;
    }
    return pending;
  }

  async stageCanonicalForOverleafMerge(project, { sessionId = null, baseline = null } = {}) {
    // The complete current LyX export is the local branch. An old TeX mirror
    // must not create a separate content review before the remote comparison.
    // The caller supplies the actual common ancestor to that single merge.
    const ignoredLyxArtifacts = await listIgnoredPublishLyxArtifacts(project);
    const built = await this.requestAuthoringBuild(project.projectId, {
      sessionId,
      trigger: "overleaf-to-lyx-merge",
      compilePdf: false
    });
    if (built.status !== "ready" || !built.generatedRevision?.rootPath) return built;

    // Check the actual local branch before replacing the mirror or contacting
    // Overleaf. This includes saved, non-editor and automatic sync requests.
    await this.#assertSyncLanguage(built.generatedRevision.rootPath, project.rootTexFile);
    const pdfGraphics = await auditProjectGraphics(built.generatedRevision.rootPath, { includeLyx: false });
    if (!pdfGraphics.compliant) {
      throw Object.assign(new Error(`从 Overleaf 更新已停止：${pdfGraphics.issues.join(" ")}`), {
        code: "GRAPHICS_POLICY_VIOLATION",
        statusCode: 409,
        details: pdfGraphics
      });
    }
    assertLatexRoundtripSafety(
      await auditProjectLatexRoundtripSafety(built.generatedRevision.rootPath),
      "LyX 导出项目树包含重复 textbackslash 转义，已停止 Overleaf 三方合并。"
    );

    const frozenCanonicalDigest = built.generatedRevision.metadata?.sourceDigest
      || await digestTextFile(project.canonicalLyxPath);
    const currentCanonicalDigest = await digestTextFile(project.canonicalLyxPath);
    if (currentCanonicalDigest !== frozenCanonicalDigest) {
      throw Object.assign(new Error("LyX 文档在隔离导出后发生变化，请重新点击同步以冻结最新版。"), {
        code: "CANONICAL_CHANGED_DURING_OVERLEAF_UPDATE",
        statusCode: 409,
        details: { frozenCanonicalDigest, currentCanonicalDigest }
      });
    }

    const branchStage = baseline?.canonicalBaseline ? path.join(project.stagingRoot, `sync-local-branch-${randomUUID()}`) : null;
    let incomingRoot = built.generatedRevision.rootPath;
    let promoted;
    try {
    if (baseline?.canonicalBaseline) {
      await cp(baseline.rootPath, branchStage, { recursive: true, errorOnExist: true });
      const [previousFiles, currentFiles, sharedFiles] = await Promise.all([
        treeManifest(baseline.canonicalBaseline.rootPath), treeManifest(incomingRoot), treeManifest(baseline.rootPath)
      ]);
      const previous = new Map(previousFiles.map((item) => [item.path, item]));
      const current = new Map(currentFiles.map((item) => [item.path, item]));
      const shared = new Map(sharedFiles.map((item) => [item.path, item]));
      for (const filePath of new Set([...previous.keys(), ...current.keys()])) {
        const before = previous.get(filePath); const after = current.get(filePath); const common = shared.get(filePath);
        if (before?.sha256 === after?.sha256) continue;
        const destination = await confinedWritePath(branchStage, filePath, "Canonical synchronization branch");
        if (!after) { await rm(destination, { force: true }); continue; }
        await mkdir(path.dirname(destination), { recursive: true });
        if (before && common && before.sha256 !== common.sha256 && /\.(tex|ltx|bib|sty|cls)$/i.test(filePath)) {
          const [oldText, sharedText, newText] = await Promise.all([
            readFile(path.join(baseline.canonicalBaseline.rootPath, filePath), "utf8"),
            readFile(path.join(baseline.rootPath, filePath), "utf8"), readFile(path.join(incomingRoot, filePath), "utf8")
          ]);
          await writeFile(destination, composeCanonicalText({ filePath, baseline: oldText, shared: sharedText, current: newText }), "utf8");
        } else await copyFile(path.join(incomingRoot, filePath), destination);
      }
      incomingRoot = branchStage;
    }
    promoted = await withDirectorySnapshot(project.publishRoot, async (baselineRoot) => {
      const [baselineTree, currentTree] = await Promise.all([
        digestTree(baselineRoot, { ignore: PUBLISH_TREE_IGNORE }),
        digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE })
      ]);
      if (baselineTree.digest !== currentTree.digest) {
        throw Object.assign(new Error("本地项目树在冻结期间发生变化，请重新同步。"), {
          code: "LOCAL_TREE_CHANGED_DURING_OVERLEAF_UPDATE",
          statusCode: 409,
          details: { baselineDigest: baselineTree.digest, currentDigest: currentTree.digest }
        });
      }

      // baselineRoot is an immutable snapshot of the current mirror. Making
      // the isolated canonical export the complete local branch here avoids a
      // separate local-mirror conflict pass. User-visible decisions are made
      // only by the subsequent authority merge against the shared baseline
      // and fresh Overleaf tree.
      const reconciled = await this.overleafAuthority.reconcileLocalTree(project, {
        baselineRoot,
        incomingRoot,
        message: "冻结 canonical LyX 导出，准备 Overleaf 三方合并"
      });
      if (reconciled.status === "conflict") {
        throw Object.assign(new Error("本地项目树在冻结期间发生并行修改，未生成过期冲突报告。"), {
          code: "LOCAL_TREE_CHANGED_DURING_OVERLEAF_UPDATE",
          statusCode: 409,
          details: { paths: reconciled.conflicts.map((item) => item.path) }
        });
      }
      return {
        previousWorkingDigest: currentTree.digest,
        workingDigest: (await digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE })).digest,
        reconciled,
        ignoredLyxArtifacts: await listIgnoredPublishLyxArtifacts(project)
      };
    }); } finally { if (branchStage) await rm(branchStage, { recursive: true, force: true }); }

    const afterCanonicalDigest = await digestTextFile(project.canonicalLyxPath);
    if (afterCanonicalDigest !== frozenCanonicalDigest) {
      throw Object.assign(new Error("冻结本地 TeX 分支时 canonical LyX 摘要发生变化，已停止后续远端操作。"), {
        code: "CANONICAL_CHANGED_DURING_OVERLEAF_UPDATE",
        statusCode: 409,
        details: { frozenCanonicalDigest, currentCanonicalDigest: afterCanonicalDigest }
      });
    }
    await this.#assertPublishTreeSafeForWriteback(project);
    await this.#supersedeLocalTransferConflicts(project.projectId, {
      mode: "superseded-by-overleaf-to-lyx-freeze",
      currentDigest: promoted.previousWorkingDigest,
      candidateDigest: promoted.workingDigest
    });
    return {
      status: "ready",
      frozenCanonicalDigest,
      frozenSourceTreeDigest: built.generatedRevision.metadata?.sourceTreeDigest || null,
      generatedRevisionId: built.generatedRevision.revisionId,
      generated: built,
      ignoredLyxArtifacts,
      ...promoted
    };
  }

  async transferOverleafToLocal(projectId, { leaseSessionId = null, reviewConcurrentChanges = false, conflictContext = null, baselineRoot = null, displacedBaselineRoot = null, progressId = null } = {}) {
    const transferred = await this.runSyncOperation(projectId, "pull", {
      leaseSessionId, reviewConcurrentChanges, conflictContext, baselineRoot, ...syncProgressIdentity(progressId),
      ...(displacedBaselineRoot ? { [SYNC_DISPLACED_BASELINE]: displacedBaselineRoot } : {})
    });
    const remote = transferred?.remoteRevision || await this.revisions.latest(projectId, "remote");
    if (transferred?.status !== "applied") {
      return { status: transferred?.status || "blocked", direction: "overleaf-to-local", transferred, remote };
    }
    return {
      status: "ready",
      direction: "overleaf-to-local",
      workingDigest: transferred.workingDigest || null,
      transferred,
      remote,
      compiled: null
    };
  }

  async runSimpleSyncTask(projectId, task) {
    this.simpleSyncTasks ||= new Set();
    if (this.simpleSyncTasks.has(projectId) || (this.superLyxMode && this.nativeOpens.has(projectId))) throw Object.assign(new Error("该项目的编辑器正在打开或同步仍在进行，请等待当前操作完成。"), { code: "SYNC_WORKFLOW_BUSY", statusCode: 409 });
    this.simpleSyncTasks.add(projectId);
    try { return await task(); } finally { this.simpleSyncTasks.delete(projectId); }
  }

  async checkAutomaticOverleafSync(projectId, { nativeSyncAuthorized } = {}) {
    if (!nativeSyncAuthorized) throw Object.assign(new Error("定时同步检查只能由已连接的 LyX 编辑器发起。"), {
      code: "NATIVE_EDITOR_SYNC_REQUIRED", statusCode: 403
    });
    if (this.simpleSyncTasks?.has(projectId)) return { status: "deferred" };
    const project = await this.registry.get(projectId);
    const { pending } = await readSyncWorkflow(project);
    if (syncNeedsManualReview(pending)) return { status: "manual-required" };
    const checked = await this.overleafAuthority.testGitConnection(project, { headOnly: true });
    const head = syncGitHead(checked);
    if (!checked?.connected || !head) throw Object.assign(new Error("无法检查 Overleaf Git 的最新版本。"), {
      code: "OVERLEAF_GIT_UNAVAILABLE", statusCode: 409
    });
    return { status: this.handledOverleafGitHeads.get(projectId) === head ? "unchanged" : "changed" };
  }

  async syncBidirectional(projectId, { sessionId, confirmed, resumeConflictId = null, candidateId = null,
    reviewedTex, expectedCandidateDigest, reviewDecisions, nativeSyncAuthorized = false, nativeLeaseId = null, progressId = null,
    automatic = false, expectedDiskSha256 = null,
    [LIVE_SYNC_SOURCE]: assertLiveSyncSource = null } = {}) {
    if (confirmed !== true || !sessionId || typeof sessionId !== "string") throw Object.assign(
      new Error("请在当前会话明确确认双向同步。"), { code: "BIDIRECTIONAL_CONFIRMATION_REQUIRED", statusCode: 409 });
    if (automatic && (!nativeSyncAuthorized || !nativeLeaseId || candidateId || resumeConflictId
      || !/^[a-f0-9]{64}$/.test(expectedDiskSha256 || ""))) {
      throw Object.assign(new Error("定时同步需要已保存的 LyX 文档和当前编辑会话。"), {
        code: "AUTOMATIC_SYNC_INVALID", statusCode: 409
      });
    }
    if ((resumeConflictId && !/^[a-f0-9]{24}$/i.test(String(resumeConflictId)))
      || (candidateId && !/^[a-f0-9-]{36}$/i.test(String(candidateId))) || (resumeConflictId && candidateId)) {
      throw Object.assign(new Error("同步续接标识无效。"), { code: "BIDIRECTIONAL_CONTINUATION_INVALID", statusCode: 409 });
    }
    return this.runSimpleSyncTask(projectId, async () => {
      await this.assertSyncClient(projectId, nativeSyncAuthorized);
      const project = await this.registry.get(projectId);
      if (automatic && syncNeedsManualReview((await readSyncWorkflow(project)).pending)) {
        return { status: "review-required", direction: "none" };
      }
      let localUpdated = false;
      let adopted = null;
      const assertNativeSourceClean = async () => {
        if (assertLiveSyncSource) await assertLiveSyncSource(!localUpdated);
        if (!nativeSyncAuthorized) return;
        const requiredDigest = localUpdated ? adopted?.candidate?.candidateDigest : expectedDiskSha256;
        const lease = await this.leases.read(projectId);
        if (!nativeLeaseId || lease.leaseId !== nativeLeaseId || lease.sessionId !== sessionId
          || lease.owner !== "human" || lease.purpose !== "native-lyx-edit" || lease.dirty
          || ((localUpdated || expectedDiskSha256 !== null) && await digestTextFile(project.canonicalLyxPath) !== requiredDigest)) {
          throw Object.assign(new Error("当前 LyX 编辑会话已变化或有未保存修改，请保存后重新同步。"), { code: "SYNC_NATIVE_SOURCE_CHANGED", statusCode: 409 });
        }
      };
      await assertNativeSourceClean();
      const workflow = "bidirectional";
      const progress = syncProgressIdentity(progressId);
      const context = { sessionId, nativeSyncAuthorized, nativeLeaseId, ...progress,
        [LIVE_SYNC_SOURCE]: nativeSyncAuthorized ? assertNativeSourceClean : null };
      const progressAt = (phase, message, status = "running") => this.syncOperationStatus.set(projectId, {
        ...(this.syncOperationStatus.get(projectId) || {}), operation: workflow, phase, message, status, ...progress
      });
      let direction = workflow;
      let adoptionReceipt = {};
      let automaticCandidateId = null;
      try {
        let merged;
        let head = null;
        let lineEndingsOnly = null;
        const rememberGitHead = (proof) => {
          const verified = syncGitHead(proof) || head;
          if (verified) this.handledOverleafGitHeads.set(projectId, verified);
        };
        if (candidateId || resumeConflictId) {
          let appliedConflict = null;
          if (resumeConflictId) {
            appliedConflict = await this.overleafAuthority.getConflict(project, resumeConflictId);
            assertSyncConflictSession(appliedConflict, sessionId);
            if (appliedConflict?.status !== "applied" || appliedConflict.workflowContext?.workflow !== workflow) {
              throw Object.assign(new Error("冲突尚未应用或不属于本次双向同步。"), { code: "BIDIRECTIONAL_CONTINUATION_INVALID", statusCode: 409 });
            }
          }
          merged = await this.pendingSimpleSyncMerge(project, { workflow, sessionId, conflictId: resumeConflictId, appliedConflict });
          if (!merged || (candidateId && candidateId !== merged.candidateId)) throw Object.assign(
            new Error("已冻结的同步工作已过期，请重新同步。"), { code: "BIDIRECTIONAL_CONTINUATION_INVALID", statusCode: 409 });
        } else {
          const baseline = await this.simpleSyncBaseline(project);
          if (!baseline?.rootPath || baseline.sharedAncestorVerified === false) throw Object.assign(
            new Error("没有已验证的共同基线，双向同步已停止。"), { code: "SYNC_BASELINE_UNAVAILABLE", statusCode: 409 });
          progressAt("canonical-export", "正在冻结本地 LyX 及其资源");
          const staged = await this.stageCanonicalForOverleafMerge(project, { sessionId, baseline });
          if (staged?.status !== "ready") throw Object.assign(new Error("本地 LyX 尚未成功导出。"), { code: "CANONICAL_EXPORT_NOT_READY", statusCode: 409 });
          await assertNativeSourceClean();
          const frozen = await this.rememberSimpleSyncExport(project, staged, workflow, sessionId);
          const pulled = await this.runSyncOperation(projectId, "pull", {
            leaseSessionId: sessionId, ...progress, baselineRoot: baseline.rootPath, excludeCompiledPdf: true,
            [SYNC_DISPLACED_BASELINE]: baseline.displacedBaselineRoot || null,
            [GUARD_REMOTE_ENTRY_PDF]: true,
            conflictContext: { schemaVersion: 1, ...frozen, expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() }
          });
          if (pulled?.status !== "applied") throw unappliedSyncPull(pulled);
          head = syncGitHead(pulled.snapshot?.remoteProof);
          merged = await this.rememberSimpleSyncMerge(project, { expectedManifest: pulled.appliedManifest, exactManifest: true, pullResult: pulled });
          // Only trust the comparison from this fresh, manifest-verified pull.
          // A resumed review still follows the full adoption checks.
          lineEndingsOnly = pulled.lineEndingsOnly;
        }
        const { localSyncDigest, remoteSyncDigest, appliedSyncDigest } = merged;
        if (![localSyncDigest, remoteSyncDigest, appliedSyncDigest].every((digest) => /^[a-f0-9]{64}$/i.test(String(digest || "")))) {
          throw Object.assign(new Error("同步快照证据不完整，双向同步已停止。"), { code: "SYNC_MERGE_PROOF_INVALID", statusCode: 409 });
        }
        const needsLocal = localSyncDigest !== appliedSyncDigest && lineEndingsOnly?.local !== true;
        const needsRemote = remoteSyncDigest !== appliedSyncDigest && lineEndingsOnly?.remote !== true;
        direction = needsLocal ? (needsRemote ? workflow : "overleaf-to-lyx") : (needsRemote ? "lyx-to-overleaf" : "none");
        if (automatic && needsRemote) {
          progressAt("manual-required", "存在待发布的本地修改，请手动同步", "blocked");
          return { status: "manual-required", direction };
        }
        if (direction === "none") {
          await updateSyncWorkflow(project, { pending: null });
          progressAt("complete", "LyX 与 Overleaf 已同步", "complete");
          rememberGitHead();
          return { status: "latest", direction };
        }
        let publishedMerge = merged;
        if (needsLocal) {
          progressAt("candidate-create", "正在验证合并稿到 LyX 的转换");
          let candidate;
          if (candidateId) {
            candidate = candidateView(await this.candidates.get(projectId, candidateId));
          } else {
            const created = await this.createTexToLyxCandidate(projectId, { compilePdf: false, sessionId, [SYNC_MERGE_PROOF]: merged });
            candidate = created?.candidate;
            if (!candidate) throw Object.assign(new Error("合并稿没有生成可用的 LyX 候选。"), { code: "TEX_TO_LYX_CANDIDATE_UNAVAILABLE", statusCode: 409 });
            await updateSyncWorkflow(project, { pending: { ...merged, candidateId: candidate.candidateId } });
            if (automatic) automaticCandidateId = candidate.candidateId;
          }
          const review = (candidate) => {
            progressAt("review-required", "合并稿的 LyX 转换需要审阅", "blocked");
            return { status: "review-required", direction, candidateResult: { candidate } };
          };
          const policy = texConversionReviewPolicy(candidate.report);
          if (!candidateId && (!["ready", "ready-with-notes"].includes(candidate.state) || !policy.canChooseVersions || policy.requiresExplicitChoices)) return review(candidate);
          await assertNativeSourceClean();
          const currentRemote = await this.runSyncOperation(projectId, "refresh", { leaseSessionId: sessionId, ...progress });
          if (currentRemote?.remoteSyncDigest !== remoteSyncDigest) throw Object.assign(
            new Error("验证转换期间 Overleaf 版本发生变化，请重新同步。"), { code: "BIDIRECTIONAL_REMOTE_CHANGED", statusCode: 409 });
          adopted = await this.#completeSyncedCandidateFrozen(projectId, {
            ...context, candidateId: candidate.candidateId, confirmed: true,
            ...(candidateId ? { reviewedTex, expectedCandidateDigest, reviewDecisions } : {})
          });
          if (adopted.status !== "adopted") return review(adopted.candidate);
          localUpdated = true;
          if (nativeSyncAuthorized && progress.progressId) {
            adoptionReceipt = { ...progress, adoptedCanonicalDigest: adopted.candidate.candidateDigest };
            this.#nativeSyncAdoptions.set(projectId, { sessionId, nativeLeaseId, receipt: adoptionReceipt });
          }
          if (!needsRemote) {
            rememberGitHead(currentRemote.snapshot?.remoteProof);
            return { ...adopted, status: "updated", direction, localUpdated, ...adoptionReceipt };
          }
          progressAt("candidate-adopted", "本地 LyX 已更新，正在验证合并稿");
          const canonicalDigest = await digestTextFile(project.canonicalLyxPath);
          if (canonicalDigest !== adopted.candidate?.candidateDigest) throw Object.assign(
            new Error("采纳后 LyX 文档发生变化，请重新同步。"), { code: "WRITEBACK_SOURCE_CHANGED", statusCode: 409 });
          // Rebind to the adopted canonical bytes while publishing the exact
          // previously reviewed and frozen merge.
          const exported = await this.requestAuthoringBuild(projectId, { sessionId, expectedDigest: canonicalDigest, trigger: "bidirectional-sync-verification", compilePdf: false });
          const generated = exported?.generatedRevision;
          const authoring = await authoringSourceState(project);
          if (exported?.status !== "ready" || !generated?.rootPath || generated.metadata?.sourceDigest !== canonicalDigest
            || generated.metadata?.sourceTreeDigest !== authoring.digest
            || (await digestTextFile(project.canonicalLyxPath)) !== canonicalDigest
            || (await digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE })).digest !== merged.mergedTreeDigest
            || (await synchronizedTreeDifferences(generated.rootPath, project.publishRoot)).length) {
            throw Object.assign(new Error("已更新本地 LyX。转换后的导出与冻结合并稿存在差异，请重新同步后发布。"), { code: "BIDIRECTIONAL_EXPORT_DIVERGED", statusCode: 409 });
          }
          publishedMerge = { ...merged, frozenCanonicalDigest: canonicalDigest, frozenSourceTreeDigest: authoring.digest,
            generatedRevisionId: generated.revisionId, candidateId: null };
        }
        await assertNativeSourceClean();
        await updateSyncWorkflow(project, { pending: { ...publishedMerge, workflow: "lyx-to-overleaf-prepare" } });
        const prepared = await this.prepareLyxToOverleafFrozen(projectId, { ...context,
          [EXPECTED_BIDIRECTIONAL_REMOTE]: { remoteSyncDigest, mergedRevisionId: publishedMerge.mergedRevisionId } });
        if (prepared.status !== "confirmation-required") throw Object.assign(
          new Error("未找到与冻结双向合并稿相符的发布计划。"), { code: "BIDIRECTIONAL_PLAN_CHANGED", statusCode: 409 });
        await assertNativeSourceClean();
        const result = await this.executeLyxToOverleafFrozen(projectId, {
          ...context, confirmed: true, confirmationId: prepared.confirmationId,
          transactionId: prepared.transactionId, intentDigest: prepared.intentDigest
        });
        if (result?.executed !== true) throw Object.assign(
          new Error("未能验证 Overleaf 写入结果，请重新核对。"), { code: "REMOTE_WRITEBACK_NOT_VERIFIED", statusCode: 409 });
        if (syncGitHead(result.postSnapshot?.remoteProof)) rememberGitHead(result.postSnapshot.remoteProof);
        return { ...result, status: "published", direction, localUpdated, ...adoptionReceipt, ...(adopted?.candidate ? { candidate: adopted.candidate } : {}) };
      } catch (error) {
        if (localUpdated) {
          progressAt("error", error.message, "error");
          return { status: "partial-success", direction, localUpdated, ...adoptionReceipt,
            ...(assertLiveSyncSource && adopted?.candidate ? { candidate: adopted.candidate } : {}),
            error: { code: error.code || "BIDIRECTIONAL_PUBLISH_INCOMPLETE", message: error.message, ...(error.details ? { details: error.details } : {}) } };
        }
        const review = Boolean(error.details?.conflictId);
        if (automaticCandidateId && !review) {
          await updateSyncWorkflow(project, ({ pending }) => pending?.candidateId === automaticCandidateId
            ? { pending: { ...pending, candidateId: null } } : {});
        }
        progressAt(review ? "review-required" : "error", error.message, review ? "blocked" : "error");
        if (review) error.details = { ...error.details, direction };
        throw error;
      } finally {
        this.#nativeSyncAdoptions.delete(projectId);
      }
    });
  }

  async updateLyxFromOverleaf(projectId, input = {}) {
    return this.runSimpleSyncTask(projectId, () => this.updateLyxFromOverleafFrozen(projectId, input));
  }

  async updateLyxFromOverleafFrozen(projectId, { sessionId = null, resumeConflictId = null, confirmed = false, nativeSyncAuthorized = false, nativeLeaseId = null, progressId = null,
    [LIVE_SYNC_SOURCE]: assertLiveSyncSource = null } = {}) {
    if (!sessionId || typeof sessionId !== "string") throw Object.assign(new Error("从 Overleaf 更新必须绑定当前会话。"), { code: "SESSION_REQUIRED", statusCode: 401 });
    await this.assertSyncClient(projectId, nativeSyncAuthorized);
    await assertLiveSyncSource?.();
    const project = await this.registry.get(projectId);
    const workflow = "overleaf-to-lyx";
    const sessionBindingHash = createHash("sha256").update(sessionId).digest("hex");
    const startedAt = new Date().toISOString();
    const taskId = `simple-overleaf-to-lyx-${randomUUID()}`;
    const progressIdentity = syncProgressIdentity(progressId);
    const setProgress = (phase, message, status = "running") => this.syncOperationStatus.set(projectId, {
      operation: workflow, phase, message, status, startedAt, taskId, ...progressIdentity,
      elapsedMs: Date.now() - Date.parse(startedAt), ...(status !== "running" ? { completedAt: new Date().toISOString() } : {})
    });
    let canonicalStage = null;
    let transferred = null;
    try {
      let appliedConflict = null;
      if (resumeConflictId) {
        const conflict = /^[a-f0-9]{24}$/i.test(String(resumeConflictId))
          ? await this.overleafAuthority.getConflict(project, resumeConflictId).catch((error) => { if (error.code !== "ENOENT") throw error; return null; }) : null;
        if (conflict?.status !== "applied" || conflict.workflowContext?.workflow !== workflow || conflict.workflowContext?.sessionBindingHash !== sessionBindingHash) {
          throw Object.assign(new Error("第一轮冲突尚未应用或不属于本次更新，请重新开始同步。"), { code: "OVERLEAF_UPDATE_CONTINUATION_INVALID", statusCode: 409 });
        }
        appliedConflict = conflict;
      }
      let merged = await this.pendingSimpleSyncMerge(project, { workflow, sessionId, conflictId: resumeConflictId, appliedConflict });
      if (resumeConflictId && !merged) throw Object.assign(new Error("已确认合并稿的冻结记录不可用，请重新开始更新。"), { code: "OVERLEAF_UPDATE_CONTINUATION_INVALID", statusCode: 409 });
      if (!merged) {
        const baseline = await this.simpleSyncBaseline(project);
        const adoptedCandidates = await this.candidates.listAll(projectId);
        const adopted = adoptedCandidates.find((candidate) => candidate?.state === "adopted");
        const adoptedRemoteSyncDigest = baseline?.remoteSyncDigest;
        const adoptedPublishTreeDigest = baseline?.layer === "publish" && baseline.digest === adopted?.sourcePublishDigest
          ? baseline.digest : null;
        if (adopted && (adoptedRemoteSyncDigest || adoptedPublishTreeDigest)) {
          setProgress("remote-refresh", "正在检查 Overleaf 是否有新修改");
          const refreshed = await this.runSyncOperation(projectId, "refresh", { leaseSessionId: sessionId, ...progressIdentity });
          if (adoptedRemoteSyncDigest ? refreshed?.remoteSyncDigest === adoptedRemoteSyncDigest : refreshed?.remoteTreeDigest === adoptedPublishTreeDigest) {
            setProgress("complete", "Overleaf 没有新的修改；保留当前 LyX 本地编辑。", "complete");
            return { status: "latest", reason: "remote-unchanged-since-adoption", refreshed, canonicalStage: null };
          }
        }
        assertProvenLegacySyncAncestor(baseline);
        setProgress("canonical-export", "正在导出本地 LyX，用于一次内容比较，不编译 PDF");
        canonicalStage = await this.stageCanonicalForOverleafMerge(project, { sessionId, baseline });
        if (canonicalStage?.status !== "ready") throw Object.assign(new Error("本地 LyX 尚未成功导出，已停止更新。"), { code: "CANONICAL_EXPORT_NOT_READY", statusCode: 409 });
        await assertLiveSyncSource?.();
        const frozen = await this.rememberSimpleSyncExport(project, canonicalStage, workflow, sessionId);
        setProgress("remote-refresh", "正在比较最新 Overleaf 与本地 LyX 导出稿");
        transferred = await this.transferOverleafToLocal(projectId, {
          leaseSessionId: sessionId, reviewConcurrentChanges: false, ...progressIdentity,
          baselineRoot: baseline?.rootPath || null,
          ...(baseline?.displacedBaselineRoot ? { displacedBaselineRoot: baseline.displacedBaselineRoot } : {}),
          conflictContext: { schemaVersion: 1, ...frozen, expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() }
        });
        if (transferred?.status !== "ready") {
          throw unappliedSyncPull({ ...transferred?.transferred, status: transferred?.status }, undefined, { phase: "tex-tree-merge" });
        }
        merged = await this.rememberSimpleSyncMerge(project, { expectedManifest: transferred.transferred?.appliedManifest, pullResult: transferred.transferred });
      } else {
        // This immutable merge has already been chosen. A second remote pull
        // here would change the question after the user answered it.
        transferred = { status: "ready", resumed: true, workingDigest: merged.mergedTreeDigest };
      }
      let candidateResult;
      if (merged.candidateId) {
        const candidate = await this.candidates.get(projectId, merged.candidateId);
        if (candidate.metadata?.validationPolicyVersion === TEX_TO_LYX_VALIDATION_VERSION
          && !candidate.report?.fixedPoint?.executionError
          && !["adopted", "rejected", "superseded", "stale"].includes(candidate.state)) {
          try {
            await this.#assertCandidateLyxToolchain(project, candidate);
            candidateResult = { candidate: candidateView(candidate), status: candidate.state };
          } catch (error) {
            if (error.code !== "TEX_TO_LYX_TOOLCHAIN_CHANGED") throw error;
            // Rebuild from the same frozen merge; an upgraded converter must
            // not reuse a review/ready candidate produced by the old program.
          }
        }
      }
      if (!candidateResult) {
        setProgress("candidate-create", "内容比较已完成，正在检查 TeX 与 LyX 转换后的格式");
        candidateResult = await this.createTexToLyxCandidate(projectId, { compilePdf: false, sessionId, [SYNC_MERGE_PROOF]: merged });
        if (candidateResult?.candidate) await updateSyncWorkflow(project, { pending: { ...merged, candidateId: candidateResult.candidate.candidateId } });
      }
      const candidate = candidateResult?.candidate;
      if (!candidate) throw Object.assign(new Error("转换未生成可用候选，已停止；不会重新提出第一轮冲突。"), { code: "TEX_TO_LYX_CANDIDATE_UNAVAILABLE", statusCode: 409 });
      const policy = texConversionReviewPolicy(candidate.report);
      if (confirmed === true && ["ready", "ready-with-notes"].includes(candidate.state)
        && policy.canChooseVersions && !policy.requiresExplicitChoices) {
        if (assertLiveSyncSource) {
          const currentRemote = await this.runSyncOperation(projectId, "refresh", { leaseSessionId: sessionId, ...progressIdentity });
          if (!merged.remoteSyncDigest || currentRemote?.remoteSyncDigest !== merged.remoteSyncDigest) {
            throw Object.assign(new Error("验证转换期间 Overleaf 版本发生变化，请重新同步。"), { code: "OVERLEAF_PULL_REMOTE_CHANGED", statusCode: 409 });
          }
          await assertLiveSyncSource();
        }
        setProgress("candidate-adopt", "转换检查通过，正在更新 LyX 本地项目");
        const completed = await this.#completeSyncedCandidateFrozen(projectId, { candidateId: candidate.candidateId, sessionId,
          confirmed: true, nativeSyncAuthorized, nativeLeaseId, [LIVE_SYNC_SOURCE]: assertLiveSyncSource });
        if (completed.status === "adopted") return { ...completed, status: "updated" };
        candidateResult = { candidate: completed.candidate, status: completed.candidate.state };
      }
      const blocked = candidateResult.candidate.state === "blocked";
      setProgress(blocked ? "blocked" : "review-required", blocked
        ? candidateResult.candidate.report?.summary || "转换检查未通过；请查看具体差异和阻断原因。"
        : "有差异需要审阅。处理后点击应用即可继续。", blocked ? "blocked" : "complete");
      return { status: "review-required", reason: blocked ? "conversion-blocked" : "update-preview", transferred, canonicalStage, candidateResult, workingDigest: merged.mergedTreeDigest };
    } catch (error) {
      const hasConflict = error.code === "OVERLEAF_PULL_CONFLICT" && error.details?.conflictId;
      setProgress(hasConflict ? "review-required" : "error", error.message, hasConflict ? "blocked" : "error");
      throw error;
    }
  }

  async prepareLyxToOverleaf(projectId, input = {}) {
    return this.runSimpleSyncTask(projectId, () => this.prepareLyxToOverleafFrozen(projectId, input));
  }

  async publishLyxToOverleaf(projectId, { sessionId, resumeConflictId, confirmed = false, nativeSyncAuthorized = false, progressId = null,
    [LIVE_SYNC_SOURCE]: assertLiveSyncSource = null } = {}) {
    if (confirmed !== true) throw Object.assign(new Error("请从工作台发起发布。"), { code: "WRITEBACK_CONFIRMATION_REQUIRED", statusCode: 409 });
    const progressIdentity = syncProgressIdentity(progressId);
    return this.runSimpleSyncTask(projectId, async () => {
      const prepared = await this.prepareLyxToOverleafFrozen(projectId, {
        sessionId, resumeConflictId, nativeSyncAuthorized, ...progressIdentity, [LIVE_SYNC_SOURCE]: assertLiveSyncSource
      });
      if (prepared.status !== "confirmation-required") return prepared;
      await assertLiveSyncSource?.();
      return this.executeLyxToOverleafFrozen(projectId, {
        sessionId, confirmed, confirmationId: prepared.confirmationId, nativeSyncAuthorized, ...progressIdentity,
        transactionId: prepared.transactionId, intentDigest: prepared.intentDigest, [LIVE_SYNC_SOURCE]: assertLiveSyncSource
      });
    });
  }

  async prepareLyxToOverleafFrozen(projectId, { sessionId = null, resumeConflictId = null, nativeSyncAuthorized = false, progressId = null,
    [LIVE_SYNC_SOURCE]: assertLiveSyncSource = null,
    [EXPECTED_BIDIRECTIONAL_REMOTE]: expectedBidirectionalRemote = null } = {}) {
    if (!sessionId || typeof sessionId !== "string") throw Object.assign(new Error("发布准备必须绑定当前会话。"), { code: "SESSION_REQUIRED", statusCode: 401 });
    await this.assertSyncClient(projectId, nativeSyncAuthorized);
    await assertLiveSyncSource?.();
    const project = await this.registry.get(projectId);
    const startedAt = new Date().toISOString();
    const taskId = `simple-lyx-to-overleaf-${randomUUID()}`;
    const workflow = "lyx-to-overleaf-prepare";
    const sessionBindingHash = createHash("sha256").update(sessionId).digest("hex");
    const progressIdentity = syncProgressIdentity(progressId);
    this.syncOperationStatus.set(projectId, { operation: workflow, status: "running", phase: "continuation-check", message: "正在核验已确认的合并稿", startedAt, taskId, elapsedMs: 0, ...progressIdentity });
    let transfer;
    let prepared;
    let merged;
    try {
      let appliedConflict = null;
      if (resumeConflictId) {
        if (!/^[a-f0-9]{24}$/i.test(String(resumeConflictId))) throw Object.assign(new Error("发布冲突编号无效，请重新开始发布。"), { code: "OVERLEAF_PUBLISH_CONTINUATION_INVALID", statusCode: 409 });
        const conflict = await this.overleafAuthority.getConflict(project, resumeConflictId).catch((error) => { if (error.code !== "ENOENT") throw error; return null; });
        if (conflict?.status !== "applied" || conflict.workflowContext?.workflow !== workflow || conflict.workflowContext?.sessionBindingHash !== sessionBindingHash) {
          throw Object.assign(new Error("这份冲突尚未应用或不属于当前发布任务，请重新准备发布。"), { code: "OVERLEAF_PUBLISH_CONTINUATION_INVALID", statusCode: 409, details: { recoveryAction: "restart-publish" } });
        }
        appliedConflict = conflict;
      }
      merged = await this.pendingSimpleSyncMerge(project, { workflow, sessionId, conflictId: resumeConflictId, appliedConflict, allowRestart: !expectedBidirectionalRemote });
      if (expectedBidirectionalRemote && (!merged || merged.mergedRevisionId !== expectedBidirectionalRemote.mergedRevisionId)) {
        throw Object.assign(new Error("本地冻结合并稿已变化，请重新同步。"), { code: "WRITEBACK_SOURCE_CHANGED", statusCode: 409 });
      }
      if (resumeConflictId && !merged) throw Object.assign(new Error("已确认合并稿的冻结记录不可用，请重新开始发布；不会重新打开旧冲突。"), { code: "OVERLEAF_PUBLISH_CONTINUATION_INVALID", statusCode: 409, details: { recoveryAction: "restart-publish" } });
      if (merged?.stage === "restart-required") {
        // A deliberate new attempt compares the already-chosen local tree
        // against the new remote, keeping all earlier choices intact.
        const frozen = await this.rememberSimpleSyncExport(project, merged, workflow, sessionId);
        const conflictContext = { schemaVersion: 1, ...frozen, expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() };
        const pulled = await this.runSyncOperation(projectId, "pull", { leaseSessionId: sessionId, reviewConcurrentChanges: false, conflictContext, excludeCompiledPdf: true, ...progressIdentity });
        if (pulled?.status !== "applied") throw unappliedSyncPull(pulled, "OVERLEAF_PREPARE_CONFLICT", { phase: "tex-tree-merge" });
        merged = await this.rememberSimpleSyncMerge(project, { expectedManifest: pulled.appliedManifest, pullResult: pulled });
      }
      if (!merged) {
        const baseline = await this.simpleSyncBaseline(project);
        assertProvenLegacySyncAncestor(baseline);
        this.syncOperationStatus.set(projectId, { operation: workflow, status: "running", phase: "lyx-export", message: "正在导出 LyX 的 TeX 与项目文件，不编译 PDF", startedAt, taskId, ...progressIdentity });
        transfer = await this.stageCanonicalForOverleafMerge(project, { sessionId, baseline });
        if (transfer?.status !== "ready") return { status: "blocked", reason: transfer?.reason || "lyx-export-not-ready", transfer };
        await assertLiveSyncSource?.();
        const frozen = await this.rememberSimpleSyncExport(project, transfer, workflow, sessionId);
        const conflictContext = { schemaVersion: 1, ...frozen, expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() };
        const pulled = await this.runSyncOperation(projectId, "pull", {
          leaseSessionId: sessionId, reviewConcurrentChanges: false, conflictContext, baselineRoot: baseline?.rootPath || null,
          [SYNC_DISPLACED_BASELINE]: baseline?.displacedBaselineRoot || null, excludeCompiledPdf: true, ...progressIdentity
        });
        if (pulled?.status !== "applied") throw unappliedSyncPull(pulled, "OVERLEAF_PREPARE_CONFLICT", { phase: "tex-tree-merge" });
        merged = await this.rememberSimpleSyncMerge(project, { expectedManifest: pulled.appliedManifest, pullResult: pulled });
        transfer = { ...transfer, pulled };
      } else {
        // Publish exactly the reviewed tree; do not re-export the old LyX or
        // round-trip it back into LyX and start a second content review.
        transfer = { status: "ready", ...merged, pulled: { status: "skipped", reason: "reviewed-merge" } };
      }
      const conflictContext = { schemaVersion: 1, ...merged, resumeConflictId: merged.conflictId, expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() };
      const contentProof = await freezePublishContentProof(project.publishRoot);
      try {
        prepared = await this.runSyncOperation(projectId, "prepare-commit", { purpose: "正常模式：发布已确认的合并稿", leaseSessionId: sessionId, conflictContext, ...progressIdentity });
      } catch (error) {
        if (!["OVERLEAF_PREPARE_CONFLICT", "OVERLEAF_PULL_CONFLICT", "SYNC_CONFLICT"].includes(error.code)) throw error;
        throw Object.assign(new Error("处理冲突之后 Overleaf 又有新修改，本轮已停止。请重新开始发布以比较新版本。"), { code: "WRITEBACK_REMOTE_CHANGED_DURING_PREPARE", statusCode: 409 });
      }
      if ((expectedBidirectionalRemote && prepared?.remoteDigest !== expectedBidirectionalRemote.remoteSyncDigest)
        || prepared?.status === "conflict" || prepared?.remoteOnlyChanges?.length || prepared?.autoMergedPaths?.length) throw Object.assign(new Error("处理冲突之后 Overleaf 又有新修改，本轮已停止。请重新开始发布以比较新版本。"), { code: "WRITEBACK_REMOTE_CHANGED_DURING_PREPARE", statusCode: 409 });
      const differences = preparedContentDifferences(contentProof, prepared?.desiredManifest, prepared);
      if (differences.length) throw Object.assign(new Error("写回计划与已确认的合并稿不一致，本轮已停止，远端尚未写入。"), { code: "WRITEBACK_CONTENT_MISMATCH", statusCode: 409, details: { paths: differences } });
      if (!await this.pendingSimpleSyncMerge(project, { workflow, sessionId, conflictId: merged.conflictId })) throw Object.assign(new Error("生成写回计划期间本地文件发生变化，请重新准备发布。"), { code: "WRITEBACK_SOURCE_CHANGED", statusCode: 409 });
      this.syncOperationStatus.set(projectId, {
        ...(this.syncOperationStatus.get(projectId) || {}),
        operation: "lyx-to-overleaf-prepare",
        status: "running",
        phase: "compatibility-check",
        message: this.superLyxMode ? "正在核验 Overleaf Git 连接" : "正在核验本次冻结写回计划所需的 Overleaf 页面能力",
        elapsedMs: Date.now() - Date.parse(startedAt)
      });
      const compatibilityAttempts = [await this.checkOverleafWritebackCompatibility(projectId, { operations: prepared.operations || prepared.changes || [] })];
      if (!compatibilityAttempts[0].compatible) {
        await new Promise((resolve) => setTimeout(resolve, 750));
        compatibilityAttempts.push(await this.checkOverleafWritebackCompatibility(projectId, { operations: prepared.operations || prepared.changes || [] }));
      }
      const compatibility = compatibilityAttempts.at(-1);
      if (!compatibility.compatible) {
        const message = this.superLyxMode ? compatibility.issues?.[0]?.label || "Overleaf Git 连接不可用。" : "当前 Overleaf 页面缺少本次冻结写回计划所需的界面能力。远端没有发生修改。";
        throw Object.assign(new Error(message), {
          code: this.superLyxMode ? compatibility.code || "OVERLEAF_GIT_UNAVAILABLE" : "OVERLEAF_UI_INCOMPATIBLE",
          statusCode: 409,
          details: {
            checkedAt: compatibility.checkedAt,
            issues: compatibility.issues || [],
            checks: compatibility.checks || [],
            attempts: compatibilityAttempts.map((attempt) => ({
              checkedAt: attempt.checkedAt,
              compatible: attempt.compatible,
              issues: attempt.issues || []
            }))
          }
        });
      }
    } catch (error) {
      if (error.code === "WRITEBACK_REMOTE_CHANGED_DURING_PREPARE" && merged) {
        await updateSyncWorkflow(project, { pending: { ...merged, stage: "restart-required" } });
      }
      const completedAt = new Date().toISOString();
      const current = this.syncOperationStatus.get(projectId) || {};
      this.syncOperationStatus.set(projectId, {
        ...current,
        status: "error",
        phase: new Set(["LOCAL_TRANSFER_CONFLICT", "OVERLEAF_PULL_CONFLICT", "OVERLEAF_PREPARE_CONFLICT"]).has(error.code) ? "review-required" : "error",
        message: error.message,
        completedAt,
        code: error.code || null
      });
      throw error;
    }
    if (prepared?.status === "conflict" && prepared?.conflict) {
      const error = new Error("LyX 导出与 Overleaf 最新版本存在待审阅冲突。");
      error.code = "OVERLEAF_PREPARE_CONFLICT";
      error.statusCode = 409;
      error.details = { conflictKind: "authority", conflictId: prepared.conflict.id || prepared.conflict.conflictId };
      const current = this.syncOperationStatus.get(projectId) || {};
      this.syncOperationStatus.set(projectId, { ...current, status: "error", phase: "review-required", message: error.message, completedAt: new Date().toISOString(), code: error.code });
      throw error;
    }
    if (!prepared?.transactionId || !prepared?.intentDigest) {
      throw Object.assign(new Error("同步后端没有返回可确认的冻结写回计划。"), { code: "WRITEBACK_PLAN_INCOMPLETE", statusCode: 409 });
    }
    if (Array.isArray(prepared.operations) && prepared.operations.length === 0 && prepared.desiredDigest && prepared.remoteDigest) {
      if (prepared.desiredDigest !== prepared.remoteDigest) {
        throw Object.assign(new Error("零操作计划与远端摘要不一致，禁止确认。"), { code: "WRITEBACK_PLAN_INCOMPLETE", statusCode: 409 });
      }
      await updateSyncWorkflow(project, { pending: null, publishedBaseline: { ...merged, completedAt: new Date().toISOString() } });
      this.syncOperationStatus.set(projectId, { ...(this.syncOperationStatus.get(projectId) || {}), status: "complete", phase: "complete", message: "远端已与本次核验的合并稿一致，本次没有写入", completedAt: new Date().toISOString() });
      return { status: "latest", reason: "remote-already-matches-canonical", remoteMutationAttempted: false, operationCount: 0, transfer };
    }
    const now = Date.now();
    for (const [key, value] of this.simpleWriteConfirmations) {
      if (value.expiresAtMs <= now || value.used) this.simpleWriteConfirmations.delete(key);
    }
    const confirmationId = randomUUID();
    const expiresAtMs = now + 30 * 60 * 1000;
    this.simpleWriteConfirmations.set(confirmationId, {
      projectId,
      sessionId,
      transactionId: prepared.transactionId,
      intentDigest: prepared.intentDigest,
      operation: prepared.operation === "sync" ? "sync" : "commit",
      frozenCanonicalDigest: transfer.frozenCanonicalDigest || null,
      frozenSourceTreeDigest: transfer.frozenSourceTreeDigest || null,
      generatedRevisionId: merged.generatedRevisionId,
      mergedRevisionId: merged.mergedRevisionId,
      mergedTreeDigest: merged.mergedTreeDigest,
      expiresAtMs,
      used: false
    });
    const completedAt = new Date().toISOString();
    const current = this.syncOperationStatus.get(projectId) || {};
    this.syncOperationStatus.set(projectId, { ...current, operation: "lyx-to-overleaf-prepare", status: "complete", phase: "confirmation-required", message: "精确写回计划已生成，等待确认", completedAt, elapsedMs: Date.now() - Date.parse(startedAt) });
    return { ...prepared, status: "confirmation-required", confirmationId, confirmationExpiresAt: new Date(expiresAtMs).toISOString(), transfer };
  }

  async checkOverleafWritebackCompatibility(projectId, { operations = null } = {}) {
    const project = await this.registry.get(projectId);
    const checked = await this.overleafAuthority.checkWritebackCompatibility(project, { operations });
    return {
      schemaVersion: 1,
      mode: "read-only",
      compatible: checked?.compatible === true,
      transport: checked?.transport || "browser",
      checkedAt: checked?.checkedAt || new Date().toISOString(),
      projectId,
      entityCount: Number.isInteger(checked?.entityCount) ? checked.entityCount : null,
      checks: Array.isArray(checked?.checks) ? checked.checks : [],
      issues: Array.isArray(checked?.issues) ? checked.issues : [{ id: "unknown", label: "Overleaf 页面能力" }],
      code: checked?.code || null
    };
  }

  async syncTransportSettings(projectId, input = null) {
    const project = await this.registry.get(projectId);
    if (input && this.syncOperationStatus.get(projectId)?.status === "running") throw Object.assign(new Error("同步运行中，请结束后再修改通道设置。"), { code: "SYNC_BUSY", statusCode: 409 });
    const result = await this.overleafAuthority.syncTransportSettings(project, input);
    if (input) this.handledOverleafGitHeads.delete(projectId);
    if (input) for (const [id, confirmation] of this.simpleWriteConfirmations) {
      if (confirmation.projectId === projectId) this.simpleWriteConfirmations.delete(id);
    }
    return result;
  }

  async testGitConnection(projectId) {
    return this.overleafAuthority.testGitConnection(await this.registry.get(projectId));
  }

  async recoverOverleafImportLogin(overleafUrl, { finish = false } = {}) {
    const overleaf = parseOverleafProjectUrl(overleafUrl);
    assertOverleafLoginIdle(this.syncOperationStatus);
    return this.overleafAuthority.recoverProjectLogin(overleaf, { finish });
  }

  async recoverOverleafLogin(projectId, { finish = false } = {}) {
    const project = await this.registry.get(projectId);
    assertOverleafLoginIdle(this.syncOperationStatus);
    const result = await this.overleafAuthority.recoverLogin(project, { finish });
    for (const [id, confirmation] of this.simpleWriteConfirmations) {
      if (confirmation.projectId === projectId) this.simpleWriteConfirmations.delete(id);
    }
    return result;
  }

  async executeLyxToOverleaf(projectId, input = {}) {
    return this.runSimpleSyncTask(projectId, () => this.executeLyxToOverleafFrozen(projectId, input));
  }

  async executeLyxToOverleafFrozen(projectId, { sessionId = null, confirmationId, transactionId, intentDigest, confirmed = false, nativeSyncAuthorized = false, progressId = null,
    [LIVE_SYNC_SOURCE]: assertLiveSyncSource = null } = {}) {
    await this.assertSyncClient(projectId, nativeSyncAuthorized);
    const confirmation = typeof confirmationId === "string" ? this.simpleWriteConfirmations.get(confirmationId) : null;
    const valid = confirmed === true
      && confirmation
      && !confirmation.used
      && confirmation.expiresAtMs > Date.now()
      && confirmation.projectId === projectId
      && confirmation.sessionId === sessionId
      && confirmation.transactionId === transactionId
      && confirmation.intentDigest === intentDigest;
    if (!valid) {
      throw Object.assign(new Error("写回确认不属于当前准备任务、已过期或已经使用。请重新生成写回计划。"), { code: "WRITEBACK_CONFIRMATION_REQUIRED", statusCode: 409 });
    }
    if (confirmation.frozenCanonicalDigest || confirmation.frozenSourceTreeDigest) {
      const project = await this.registry.get(projectId);
      const [currentCanonicalDigest, currentSourceTree] = await Promise.all([
        digestTextFile(project.canonicalLyxPath),
        authoringSourceState(project)
      ]);
      if ((confirmation.frozenCanonicalDigest && currentCanonicalDigest !== confirmation.frozenCanonicalDigest)
        || (confirmation.frozenSourceTreeDigest && currentSourceTree.digest !== confirmation.frozenSourceTreeDigest)) {
        this.simpleWriteConfirmations.delete(confirmationId);
        throw Object.assign(new Error("确认写回前 LyX 正文或项目资源已经变化。旧计划已作废，远端没有修改；请重新发布。"), {
          code: "WRITEBACK_SOURCE_CHANGED",
          statusCode: 409,
          details: {
            expectedCanonicalDigest: confirmation.frozenCanonicalDigest,
            currentCanonicalDigest,
            expectedSourceTreeDigest: confirmation.frozenSourceTreeDigest,
            currentSourceTreeDigest: currentSourceTree.digest
          }
        });
      }
    }
    if (confirmation.mergedTreeDigest) {
      const project = await this.registry.get(projectId);
      const current = await digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE });
      if (current.digest !== confirmation.mergedTreeDigest) {
        this.simpleWriteConfirmations.delete(confirmationId);
        throw Object.assign(new Error("确认发布前合并稿已变化，旧计划已作废，远端尚未写入。"), { code: "WRITEBACK_SOURCE_CHANGED", statusCode: 409 });
      }
    }
    confirmation.used = true;
    this.simpleWriteConfirmations.delete(confirmationId);
    const result = await this.runSyncOperation(projectId, "execute", {
      transactionId,
      intentDigest,
      operation: confirmation.operation,
      confirmed: true,
      leaseSessionId: sessionId,
      ...syncProgressIdentity(progressId),
      [LIVE_SYNC_SOURCE]: assertLiveSyncSource
    });
    if (result?.executed === true) {
      const project = await this.registry.get(projectId);
      await updateSyncWorkflow(project, {
        pending: null,
        publishedBaseline: {
          generatedRevisionId: confirmation.generatedRevisionId,
          mergedRevisionId: confirmation.mergedRevisionId,
          frozenCanonicalDigest: confirmation.frozenCanonicalDigest,
          frozenSourceTreeDigest: confirmation.frozenSourceTreeDigest,
          mergedTreeDigest: confirmation.mergedTreeDigest,
          completedAt: new Date().toISOString()
        }
      });
    }
    return result;
  }

  async #assertSyncMergeSource(project, proof, { sessionId = null, currentExcludedPaths = [], candidateId = null } = {}) {
    const expected = syncMergeProofEvidence(proof);
    const { pending } = await readSyncWorkflow(project);
    if (pending?.stage !== "merged" || digestObject(syncMergeProofEvidence(pending)) !== digestObject(expected)
      || (sessionId !== null && expected.sessionBindingHash !== createHash("sha256").update(sessionId).digest("hex"))) {
      throw Object.assign(new Error("这份候选不属于当前已确认的同步合并稿。"), { code: "SYNC_MERGE_PROOF_INVALID", statusCode: 409 });
    }
    if (candidateId && pending.candidateId && candidateId !== pending.candidateId) {
      throw Object.assign(new Error("此同步候选已被更新的校验结果替代。请打开当前候选。"), { code: "SYNC_MERGE_PROOF_INVALID", statusCode: 409 });
    }
    const [canonicalDigest, authoring, publish, generated] = await Promise.all([
      digestTextFile(project.canonicalLyxPath), authoringSourceState(project),
      digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE }),
      this.revisions.get(project.projectId, expected.generatedRevisionId)
    ]);
    const excluded = new Set(currentExcludedPaths);
    const sourceDigest = digestObject(authoring.manifest.filter((item) => !excluded.has(item.path)));
    if (canonicalDigest !== expected.frozenCanonicalDigest || sourceDigest !== expected.frozenSourceTreeDigest
      || publish.digest !== expected.mergedTreeDigest) {
      throw Object.assign(new Error("已确认合并后，LyX 正文、项目资源或合并稿又发生变化，本轮已停止。"), { code: "SYNC_FROZEN_SOURCE_CHANGED", statusCode: 409 });
    }
    if (generated.layer !== "generated" || generated.metadata?.sourceDigest !== expected.frozenCanonicalDigest
      || generated.metadata?.sourceTreeDigest !== expected.frozenSourceTreeDigest || !generated.rootPath) {
      throw Object.assign(new Error("合并稿缺少对应的冻结 LyX 导出证据。"), { code: "SYNC_MERGE_PROOF_INVALID", statusCode: 409 });
    }
    await confinedExistingPath(project.dataRoot, generated.rootPath, "Synchronized LyX export");
    if ((await digestTree(generated.rootPath)).digest !== generated.digest) {
      throw Object.assign(new Error("合并前的不可变 LyX 导出已损坏。"), { code: "SYNC_MERGE_PROOF_INVALID", statusCode: 409 });
    }
    return generated;
  }

  async #assertSyncedCandidateProof(project, candidate, { sessionId = null, currentExcludedPaths = [], requireCurrent = true } = {}) {
    await confinedExistingPath(project.dataRoot, candidate.rootPath, "Synchronized LyX candidate");
    const reportPath = await confinedExistingPath(candidate.rootPath, path.join(candidate.rootPath, "report.json"), "Synchronized candidate report");
    if (!candidate.metadata?.reportDigest || await sha256File(reportPath) !== candidate.metadata.reportDigest
      || (await digestTree(candidate.rootPath)).digest !== candidate.metadata?.candidateTreeDigest) {
      throw Object.assign(new Error("同步候选或不可变报告已变化。"), { code: "CANDIDATE_DIGEST_MISMATCH", statusCode: 409 });
    }
    const persistedReport = await readJson(reportPath);
    const proof = syncMergeProofEvidence(persistedReport.syncMergeProof);
    if (digestObject(proof) !== digestObject(candidate.metadata?.syncMergeProof)
      || candidate.sourcePublishDigest !== proof.mergedTreeDigest
      || candidate.baselineCanonicalDigest !== proof.frozenCanonicalDigest) {
      throw Object.assign(new Error("同步候选与第一轮内容合并证据不一致。"), { code: "SYNC_MERGE_PROOF_INVALID", statusCode: 409 });
    }
    if (requireCurrent) await this.#assertSyncMergeSource(project, proof, { sessionId, currentExcludedPaths, candidateId: candidate.candidateId });
    return proof;
  }

  async completeSyncedCandidate(projectId, input = {}) {
    return this.runSimpleSyncTask(projectId, () => this.#completeSyncedCandidateFrozen(projectId, input));
  }

  async reviewTexToLyxCandidate(projectId, input = {}) {
    const candidate = await this.candidates.get(projectId, input.parentCandidateId);
    if (!candidate.metadata?.syncMergeProof) return this.createTexToLyxCandidate(projectId, input);
    if (!input.sessionId || typeof input.sessionId !== "string") {
      throw Object.assign(new Error("转换审阅必须绑定当前会话。"), { code: "SESSION_REQUIRED", statusCode: 401 });
    }
    return this.runSimpleSyncTask(projectId, async () => {
      const project = await this.registry.get(projectId);
      const { pending } = await readSyncWorkflow(project);
      if (pending?.stage === "merged" && pending.candidateId && pending.candidateId !== candidate.candidateId) {
        const child = await this.candidates.get(projectId, pending.candidateId);
        const submission = child.metadata?.reviewSubmission;
        if (submission?.parentCandidateId !== candidate.candidateId
          || input.expectedCandidateDigest !== submission.parentCandidateDigest
          || candidate.candidateDigest !== submission.parentCandidateDigest
          || candidate.metadata?.candidateTreeDigest !== submission.parentCandidateTreeDigest
          || typeof input.reviewedTex !== "string" || reviewTextDigest(input.reviewedTex) !== submission.reviewedSourceDigest
          || !Array.isArray(submission.decisions) || !Array.isArray(input.reviewDecisions)
          || input.reviewDecisions.length !== submission.decisions.length
          || input.reviewDecisions.some((decision) => typeof decision?.reviewId !== "string" || typeof decision.resolvedText !== "string")
          || digestObject(reviewDecisionProof(input.reviewDecisions)) !== digestObject(submission.decisions)) {
          throw Object.assign(new Error("此同步候选已被更新的审阅稿替代。"), { code: "SYNC_MERGE_PROOF_INVALID", statusCode: 409 });
        }
        await Promise.all([
          this.#assertSyncedCandidateProof(project, candidate, { requireCurrent: false }),
          this.#assertSyncedCandidateProof(project, child, { sessionId: input.sessionId }),
          this.#assertCandidateLyxToolchain(project, child)
        ]);
        return { status: child.state, candidate: candidateView(child), idempotent: true };
      }
      const proof = await this.#assertSyncedCandidateProof(project, candidate, { sessionId: input.sessionId });
      const result = await this.createTexToLyxCandidate(projectId, input);
      await this.#advanceReviewedSyncCandidate(project, proof, input.sessionId, candidate.candidateId, result.candidate?.candidateId);
      return result;
    });
  }

  async #advanceReviewedSyncCandidate(project, proof, sessionId, parentId, reviewedId) {
    if (!reviewedId || reviewedId === parentId) return;
    const [parent, child] = await Promise.all([
      this.candidates.get(project.projectId, parentId), this.candidates.get(project.projectId, reviewedId)
    ]);
    const [parentProof, childProof] = await Promise.all([
      this.#assertSyncedCandidateProof(project, parent, { sessionId }),
      this.#assertSyncedCandidateProof(project, child, { requireCurrent: false }),
      this.#assertCandidateLyxToolchain(project, child)
    ]);
    if (digestObject(parentProof) !== digestObject(proof) || digestObject(childProof) !== digestObject(proof)) {
      throw Object.assign(new Error("重新验证的候选不属于当前同步合并稿。"), { code: "SYNC_MERGE_PROOF_INVALID", statusCode: 409 });
    }
    await updateSyncWorkflow(project, ({ pending }) => {
      if (pending?.candidateId !== parentId || digestObject(syncMergeProofEvidence(pending)) !== digestObject(proof)) {
        throw Object.assign(new Error("同步合并稿在重新验证期间已经变化。"), { code: "SYNC_MERGE_PROOF_INVALID", statusCode: 409 });
      }
      return { pending: { ...pending, candidateId: reviewedId } };
    });
  }

  async #completeSyncedCandidateFrozen(projectId, { candidateId, sessionId, confirmed = false, reviewedTex = null, expectedCandidateDigest = null, reviewDecisions = null, nativeSyncAuthorized = false, nativeLeaseId = null,
    [LIVE_SYNC_SOURCE]: assertLiveSyncSource = null } = {}) {
    if (confirmed !== true) throw Object.assign(new Error("请确认采用转换后的规范化版本。"), { code: "CONFIRMATION_REQUIRED", statusCode: 409 });
    if (!sessionId || typeof sessionId !== "string") throw Object.assign(new Error("采纳必须绑定当前会话。"), { code: "SESSION_REQUIRED", statusCode: 401 });
    const project = await this.registry.get(projectId);
    let candidate = await this.candidates.get(projectId, candidateId);
    const proof = await this.#assertSyncedCandidateProof(project, candidate, { sessionId, requireCurrent: candidate.state !== "adopted" });
    if (proof.sessionBindingHash !== createHash("sha256").update(sessionId).digest("hex")) throw Object.assign(new Error("同步候选不属于当前会话。"), { code: "SYNC_MERGE_PROOF_INVALID", statusCode: 409 });
    if (candidate.state === "adopted") {
      if ((await authoringSourceState(project)).digest !== candidate.metadata?.adoptedAuthoringSourceTreeDigest) throw Object.assign(new Error("采纳后本地文件又发生变化，请重新开始同步。"), { code: "SYNC_FROZEN_SOURCE_CHANGED", statusCode: 409 });
      return { status: "adopted", candidate: candidateView(candidate), idempotent: true, build: null };
    }
    const report = candidate.report || {};
    const policy = texConversionReviewPolicy(report);
    if (!new Set(["blocked", "review", "ready", "ready-with-notes"]).has(candidate.state) || !policy.canChooseVersions) {
      throw Object.assign(new Error(policy.blockers.join("；") || report.summary || "转换结果不能可靠写入。"), { code: "TEX_TO_LYX_SYNC_CONVERSION_UNSAFE", statusCode: 409 });
    }
    const workshop = await this.texToLyxCandidateWorkshop(projectId, candidateId);
    if (workshop.reviewItems.length && !candidate.metadata?.reviewConsumption) {
      const explicit = Array.isArray(reviewDecisions) && reviewDecisions.length > 0;
      if (!workshop.reviewPolicy.safeToDefault && !explicit) {
        throw Object.assign(new Error("转换存在内容差异，请逐项明确选择版本后再确认。"), { code: "REVIEW_DECISION_REQUIRED", statusCode: 409 });
      }
      const consumed = await this.createTexToLyxCandidate(projectId, {
        parentCandidateId: candidateId, expectedCandidateDigest: explicit ? expectedCandidateDigest : candidate.candidateDigest,
        reviewedTex: explicit ? reviewedTex : workshop.documents.roundTrip.content,
        reviewDecisions: explicit ? reviewDecisions : workshop.reviewItems.map((item) => ({ reviewId: item.reviewId, choice: "roundtrip", resolvedText: item.roundTrip?.text || "" })),
        compilePdf: false, sessionId
      });
      if (consumed.candidate?.candidateId !== candidateId) {
        await this.#advanceReviewedSyncCandidate(project, proof, sessionId, candidateId, consumed.candidate.candidateId);
        const child = consumed.candidate;
        const childPolicy = texConversionReviewPolicy(child.report);
        if (["ready", "ready-with-notes"].includes(child.state) && childPolicy.canChooseVersions
          && !childPolicy.requiresExplicitChoices && !child.report?.reviewItems?.length) {
          return this.#completeSyncedCandidateFrozen(projectId, { candidateId: child.candidateId, sessionId, confirmed, nativeSyncAuthorized, nativeLeaseId,
            [LIVE_SYNC_SOURCE]: assertLiveSyncSource });
        }
        return { status: "review-required", reason: "reviewed-candidate", candidate: child };
      }
      candidate = await this.candidates.get(projectId, candidateId);
    }
    const adopted = await this.adoptTexToLyxCandidate(projectId, {
      candidateId, expectedCanonicalDigest: proof.frozenCanonicalDigest, confirmed: true, sessionId, rebuild: false,
      [NATIVE_SYNC_LEASE]: nativeSyncAuthorized ? nativeLeaseId : null, [LIVE_SYNC_SOURCE]: assertLiveSyncSource
    });
    this.syncOperationStatus.set(projectId, {
      ...(this.syncOperationStatus.get(projectId) || {}), operation: "overleaf-to-lyx", status: "complete", phase: "complete",
      message: "规范化已确认，LyX 与项目资源已更新。", completedAt: new Date().toISOString()
    });
    return adopted;
  }

  async #assertCandidateLyxToolchain(project, candidate) {
    const expectedDigest = candidate?.metadata?.lyxToolchainDigest
      || candidate?.report?.toolchain?.lyx?.digest
      || null;
    const current = await this.lyxFactory(project).fingerprint();
    if (candidate?.metadata?.validationPolicyVersion !== TEX_TO_LYX_VALIDATION_VERSION
      || !expectedDigest || current?.digest !== expectedDigest) {
      throw Object.assign(new Error("LyX 转换器或检查规则已变化，旧候选不能继续采纳；请重新执行更新，用同一份已确认合并稿生成新候选。"), {
        code: "TEX_TO_LYX_TOOLCHAIN_CHANGED",
        statusCode: 409,
        details: { expectedDigest, currentDigest: current?.digest || null }
      });
    }
    return current;
  }

  async #assertCandidateReviewConsumption(projectId, candidate, { currentExcludedPaths = [] } = {}) {
    const consumption = candidate?.metadata?.reviewConsumption;
    if (!consumption) return;
    if (consumption.schemaVersion !== 1 || consumption.status !== "consumed" || consumption.uniformChoice !== "roundtrip") {
      throw Object.assign(new Error("候选的审阅消费记录无效，禁止采纳。"), { code: "REVIEW_CONSUMPTION_INVALID", statusCode: 409 });
    }
    const workshop = await this.texToLyxCandidateWorkshop(projectId, candidate.candidateId, { currentExcludedPaths });
    const decisionsById = new Map((consumption.decisions || []).map((item) => [item.reviewId, item]));
    if (workshop.reviewItems.length !== decisionsById.size) {
      throw Object.assign(new Error("候选的审阅证据与已消费决定不一致，禁止采纳。"), { code: "REVIEW_CONSUMPTION_INVALID", statusCode: 409 });
    }
    const decisions = workshop.reviewItems.map((item) => {
      const stored = decisionsById.get(item.reviewId);
      if (!stored || stored.choice !== "roundtrip") return null;
      return {
        reviewId: item.reviewId,
        choice: "roundtrip",
        resolvedText: item.roundTrip?.text || ""
      };
    });
    if (decisions.some((item) => !item)) {
      throw Object.assign(new Error("候选的审阅决定无法映射到当前证据，禁止采纳。"), { code: "REVIEW_CONSUMPTION_INVALID", statusCode: 409 });
    }
    const rebuilt = buildReviewConsumption({
      candidate,
      candidateTreeDigest: candidate.metadata?.candidateTreeDigest,
      reviewItems: workshop.reviewItems,
      decisions,
      reviewedTex: workshop.documents.roundTrip.content,
      uniformChoice: "roundtrip"
    });
    if (rebuilt.decisionFingerprint !== consumption.decisionFingerprint
      || rebuilt.reviewEvidenceDigest !== consumption.reviewEvidenceDigest
      || rebuilt.reviewedSourceDigest !== consumption.reviewedSourceDigest) {
      throw Object.assign(new Error("候选的审阅消费摘要校验失败，禁止采纳。"), { code: "REVIEW_CONSUMPTION_INVALID", statusCode: 409 });
    }
  }

  async latestTexToLyxCandidate(projectId) {
    const project = await this.registry.get(projectId);
    const candidate = await this.candidates.latest(projectId);
    if (!candidate || new Set(["adopted", "rejected", "superseded"]).has(candidate.state)) return candidateView(candidate);
    if (candidate.metadata?.validationPolicyVersion !== TEX_TO_LYX_VALIDATION_VERSION) return null;
    const [canonicalDigest, publishTree] = await Promise.all([
      digestTextFile(project.canonicalLyxPath),
      digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE })
    ]);
    if (candidate.baselineCanonicalDigest !== canonicalDigest
      || candidate.sourcePublishDigest !== publishTree.digest) return null;
    try {
      await this.#assertCandidateLyxToolchain(project, candidate);
    } catch (error) {
      if (error.code === "TEX_TO_LYX_TOOLCHAIN_CHANGED") return null;
      throw error;
    }
    return candidateView(candidate);
  }

  async #texToLyxResourceConflicts(project, candidate, resolvedMerge = null) {
    const authoringRoot = path.dirname(project.canonicalLyxPath);
    const storedMerge = candidate.metadata?.resourceMerge?.schemaVersion === 1
      ? candidate.metadata.resourceMerge
      : null;
    if (storedMerge) {
      const activeMerge = resolvedMerge || await this.#candidateResourceMergePlan(project, candidate);
      const baselineRoot = activeMerge.baselineRoot;
      const conflicts = [];
      for (const item of activeMerge.paths.filter((entry) => entry.status === "conflict")) {
        const [baselineEvidence, currentEvidence, candidateEvidence] = await Promise.all([
          this.#readConflictSource(baselineRoot, item.path),
          this.#readConflictSource(authoringRoot, item.path),
          this.#readConflictSource(candidate.rootPath, item.path)
        ]);
        if (!evidenceMatchesManifestEntry(baselineEvidence, item.baseline)
          || !evidenceMatchesManifestEntry(currentEvidence, item.current)
          || !evidenceMatchesManifestEntry(candidateEvidence, item.candidate)) {
          throw Object.assign(new Error(`候选资源证据已经变化：${item.path}`), {
            code: "TEX_TO_LYX_RESOURCE_STATE_CHANGED",
            statusCode: 409,
            details: { path: item.path }
          });
        }
        const baseline = normalizedConflictSource(baselineEvidence);
        const current = normalizedConflictSource(currentEvidence);
        const incoming = normalizedConflictSource(candidateEvidence);
        const reviewable = current.exists && incoming.exists
          && !current.unavailable && !incoming.unavailable
          && typeof current.content === "string" && typeof incoming.content === "string"
          && CONFLICT_REVIEW_TEXT_EXTENSIONS.has(path.extname(item.path).toLowerCase());
        conflicts.push({
          path: item.path,
          baselineDigest: baseline.digest,
          currentDigest: current.digest,
          candidateDigest: incoming.digest,
          baseline,
          current,
          candidate: incoming,
          reviewable,
          reviewItems: reviewable ? localTransferReviewItems(item.path, current.content, incoming.content) : []
        });
      }
      if (conflicts.length > 1000) {
        throw Object.assign(new Error("候选包含超过 1000 个资源冲突，无法安全显示完整审阅清单。"), { code: "TEX_TO_LYX_RESOURCE_CONFLICT_LIMIT", statusCode: 413 });
      }
      return conflicts;
    }
    const canonicalRelative = path.relative(authoringRoot, project.canonicalLyxPath).split(path.sep).join("/");
    const excluded = new Set([canonicalRelative, candidate.metadata?.roundTripRootFile || project.rootTexFile, "report.json"]);
    const supportManifest = (await treeManifest(candidate.rootPath, { ignore: ["validation/"] }))
      .filter((item) => !excluded.has(item.path) && !isEpsProjectPath(item.path));
    const conflicts = (await Promise.all(supportManifest.map(async (item) => {
      const [currentEvidence, candidateEvidence] = await Promise.all([
        this.#readConflictSource(authoringRoot, item.path),
        this.#readConflictSource(candidate.rootPath, item.path)
      ]);
      if (!currentEvidence.exists || currentEvidence.digest === item.sha256) return null;
      const current = normalizedConflictSource(currentEvidence);
      const incoming = normalizedConflictSource(candidateEvidence);
      const reviewable = !current.unavailable && !incoming.unavailable
        && typeof current.content === "string" && typeof incoming.content === "string"
        && CONFLICT_REVIEW_TEXT_EXTENSIONS.has(path.extname(item.path).toLowerCase());
      return {
        path: item.path,
        currentDigest: current.digest,
        candidateDigest: item.sha256,
        current,
        candidate: incoming,
        reviewable,
        reviewItems: reviewable ? localTransferReviewItems(item.path, current.content, incoming.content) : []
      };
    }))).filter(Boolean);
    if (conflicts.length > 1000) {
      throw Object.assign(new Error("候选包含超过 1000 个资源冲突，无法安全显示完整审阅清单。"), { code: "TEX_TO_LYX_RESOURCE_CONFLICT_LIMIT", statusCode: 413 });
    }
    return conflicts;
  }

  async texToLyxCandidateWorkshop(projectId, candidateId, { currentExcludedPaths = [], allowStaleBlockedEvidence = false } = {}) {
    const project = await this.registry.get(projectId);
    const candidate = await this.candidates.get(projectId, candidateId);
    const report = candidate.report || {};
    const staleBlockers = [];
    try {
      await this.#assertCandidateLyxToolchain(project, candidate);
    } catch (error) {
      if (!allowStaleBlockedEvidence || candidate.state !== "blocked" || error.code !== "TEX_TO_LYX_TOOLCHAIN_CHANGED") throw error;
      staleBlockers.push(error.message);
    }
    await confinedExistingPath(project.dataRoot, candidate.rootPath, "TeX-to-LyX candidate");
    const candidateTree = await digestTree(candidate.rootPath);
    if (!candidate.metadata?.candidateTreeDigest || candidateTree.digest !== candidate.metadata.candidateTreeDigest) {
      throw Object.assign(new Error("不可变 LyX 候选目录摘要校验失败。"), { code: "CANDIDATE_DIGEST_MISMATCH", statusCode: 409 });
    }
    let staleSyncEvidence = false;
    if (candidate.metadata?.syncMergeProof) {
      const proof = await this.#assertSyncedCandidateProof(project, candidate, { requireCurrent: false });
      try {
        await this.#assertSyncMergeSource(project, proof, { currentExcludedPaths, candidateId });
      } catch (error) {
        if (!allowStaleBlockedEvidence || candidate.state !== "blocked"
          || !["SYNC_FROZEN_SOURCE_CHANGED", "SYNC_MERGE_PROOF_INVALID"].includes(error.code)) throw error;
        staleSyncEvidence = true;
        staleBlockers.push(error.message);
      }
    }
    const [, roundTripTexPath] = await Promise.all([
      confinedExistingPath(candidate.rootPath, candidate.lyxPath, "LyX candidate"),
      confinedExistingPath(candidate.rootPath, candidate.roundTripTexPath, "Round-trip TeX")
    ]);
    let originalTexPath = candidate.originalTexPath;
    if (originalTexPath) {
      originalTexPath = await confinedExistingPath(candidate.rootPath, originalTexPath, "Original TeX snapshot");
    } else {
      const currentTree = await digestTree(project.publishRoot, { ignore: [".git/", ".overleaf-sync/", ".overleaf-preview/"] });
      if (currentTree.digest !== candidate.sourcePublishDigest) {
        throw Object.assign(new Error("旧候选没有保存原始 TeX，且本地 TeX 已变化，无法可靠打开审阅工作室。请重新生成候选。"), { code: "CANDIDATE_ORIGINAL_UNAVAILABLE", statusCode: 409 });
      }
      originalTexPath = await confinedExistingPath(project.publishRoot, path.join(project.publishRoot, project.rootTexFile), "Current frozen-equivalent TeX");
    }
    const [originalTex, roundTripTex] = await Promise.all([
      readFile(originalTexPath, "utf8"),
      readFile(roundTripTexPath, "utf8")
    ]);
    const fixedPointCheck = (report.checks || []).find((check) => check.name === "fixed-point");
    const fixedPointPath = candidate.fixedPointTexPath || path.join(candidate.rootPath, "validation", "fixed-point", path.basename(roundTripTexPath));
    const fixedPointRelative = path.relative(candidate.rootPath, fixedPointPath).split(path.sep).join("/");
    const fixedPointTex = fixedPointCheck?.status !== "pass"
      && candidateTree.manifest.some((file) => file.path === fixedPointRelative)
      ? await readFile(await confinedExistingPath(candidate.rootPath, fixedPointPath, "Frozen second round-trip TeX"), "utf8")
      : null;
    const recomputedReviewItems = texConversionReviewItems(originalTex, roundTripTex, {
      force: report.checks?.some((check) => check.name === "source-text" && check.status === "fail")
    });
    const persistedExtras = (report.reviewItems || [])
      .filter((item) => item?.kind === "plain-text")
      .map((item) => backfillPlainTextReviewItemLocations(originalTex, roundTripTex, item));
    const reviewIds = new Set(recomputedReviewItems.map((item) => item.reviewId));
    const reviewItems = [
      ...recomputedReviewItems,
      ...persistedExtras.filter((item) => !reviewIds.has(item.reviewId))
    ];
    const reviewReport = { ...report, reviewItems };
    const reviewPolicy = texConversionReviewPolicy(reviewReport);
    reviewPolicy.canRevalidate &&= fixedPointTex !== null && reviewItems.length > 0;
    if (staleBlockers.length) {
      reviewPolicy.canChooseVersions = false;
      reviewPolicy.safeToDefault = false;
      reviewPolicy.canRevalidate = false;
      reviewPolicy.blockers.push(...staleBlockers);
    }
    const resourceConflicts = staleSyncEvidence ? [] : await this.#texToLyxResourceConflicts(project, candidate,
      currentExcludedPaths.length ? await this.#candidateResourceMergePlan(project, candidate, { currentExcludedPaths }) : null);
    const canonicalReview = report.canonicalReview || null;
    const canonicalTex = canonicalReview ? await readFile(await confinedExistingPath(candidate.rootPath, path.join(candidate.rootPath, "validation", "canonical.tex"), "Frozen canonical export"), "utf8") : null;
    return {
      candidate: candidateView(candidate),
      files: {
        candidateLyxPath: candidate.lyxPath,
        originalTexPath,
        roundTripTexPath,
        originalPdfPath: candidate.originalPdfPath,
        roundTripPdfPath: candidate.roundTripPdfPath
      },
      documents: {
        original: { label: "原始本地 TeX", content: originalTex },
        roundTrip: { label: "TeX → LyX → TeX", content: roundTripTex },
        ...(fixedPointTex === null ? {} : { fixedPoint: { label: "第二次 LyX 往返 TeX", content: fixedPointTex } })
      },
      reviewItems,
      diagnosticItems: reviewPolicy.canChooseVersions ? [] : texConversionDiagnosticItems(reviewReport, roundTripTex, fixedPointTex),
      reviewPolicy,
      resourceConflicts,
      canonicalReview: canonicalReview ? { ...canonicalReview, current: { content: canonicalTex }, candidate: { content: roundTripTex } } : null,
      updatePreview: sourceUpdatePreview({ current: canonicalTex ?? originalTex, merged: originalTex, candidate: roundTripTex, path: project.rootTexFile }),
      reviewItemsRecomputed: true
    };
  }

  async texToLyxCandidateResourcePreview(projectId, candidateId, { side, filePath }) {
    if (!new Set(["baseline", "current", "candidate"]).has(side)) throw Object.assign(new Error("候选资源证据侧无效。"), { code: "CONFLICT_EVIDENCE_SIDE_INVALID", statusCode: 400 });
    const project = await this.registry.get(projectId);
    const candidate = await this.candidates.get(projectId, candidateId);
    await confinedExistingPath(project.dataRoot, candidate.rootPath, "TeX-to-LyX candidate");
    const candidateTree = await digestTree(candidate.rootPath);
    if (!candidate.metadata?.candidateTreeDigest || candidateTree.digest !== candidate.metadata.candidateTreeDigest) {
      throw Object.assign(new Error("不可变 LyX 候选目录摘要校验失败。"), { code: "CANDIDATE_DIGEST_MISMATCH", statusCode: 409 });
    }
    const conflict = (await this.#texToLyxResourceConflicts(project, candidate)).find((item) => item.path === filePath);
    if (!conflict) throw Object.assign(new Error("该路径不是当前候选的资源冲突。"), { code: "CONFLICT_PATH_INVALID", statusCode: 404 });
    let rootPath = side === "current" ? path.dirname(project.canonicalLyxPath) : candidate.rootPath;
    if (side === "baseline") {
      const revisionId = candidate.metadata?.resourceMerge?.baselineAuthoringRevisionId;
      const revision = revisionId ? await this.revisions.get(projectId, revisionId) : null;
      if (!revision?.rootPath) throw Object.assign(new Error("该资源没有可预览的共同基线。"), { code: "CONFLICT_EVIDENCE_UNAVAILABLE", statusCode: 404 });
      rootPath = await confinedExistingPath(project.dataRoot, revision.rootPath, "Candidate resource baseline");
    }
    return this.sourceBrowser.preview(rootPath, filePath);
  }

  async createTexToLyxCandidate(projectId, { reviewedTex = null, parentCandidateId = null, expectedCandidateDigest = null, reviewDecisions = [], compilePdf = false, sessionId = null, [SYNC_MERGE_PROOF]: requestedSyncMergeProof = null } = {}) {
    const project = await this.registry.get(projectId);
    if (!project.lyxExecutable) throw new Error("Project has no pinned LyX executable.");
    if (reviewedTex !== null && (typeof reviewedTex !== "string" || Buffer.byteLength(reviewedTex, "utf8") > 512 * 1024)) {
      throw Object.assign(new Error("审阅稿必须是小于 512 KiB 的 TeX 文本。"), { code: "INVALID_REVIEWED_TEX", statusCode: 400 });
    }
    if ((reviewedTex === null) !== (parentCandidateId === null)) {
      throw Object.assign(new Error("审阅稿必须绑定原候选。"), { code: "INVALID_REVIEW_PARENT", statusCode: 400 });
    }
    let parentCandidate = null;
    let parentWorkshop = null;
    let parentCandidateTreeDigest = null;
    let parentReviewGeneration = 0;
    let reviewConsumption = null;
    let uniformReviewChoice = null;
    let parentReviewable = false;
    let revalidateOnly = false;
    let syncMergeProof = requestedSyncMergeProof ? syncMergeProofEvidence(requestedSyncMergeProof) : null;
    let syncedGeneratedRevision = null;
    if (syncMergeProof) {
      syncedGeneratedRevision = await this.#assertSyncMergeSource(project, syncMergeProof, { sessionId });
      compilePdf = false;
    }
    if (parentCandidateId) {
      parentCandidate = await this.candidates.get(projectId, parentCandidateId);
      if (!expectedCandidateDigest || parentCandidate.candidateDigest !== expectedCandidateDigest) {
        throw Object.assign(new Error("原候选已经变化，请重新打开冲突审阅。"), { code: "REVIEW_CANDIDATE_CHANGED", statusCode: 409 });
      }
      await confinedExistingPath(project.dataRoot, parentCandidate.rootPath, "TeX-to-LyX parent candidate");
      const parentTree = await digestTree(parentCandidate.rootPath);
      parentCandidateTreeDigest = parentTree.digest;
      parentReviewGeneration = Number(parentCandidate.metadata?.reviewGeneration || 0);
      if (!parentCandidate.metadata?.candidateTreeDigest || parentTree.digest !== parentCandidate.metadata.candidateTreeDigest || await sha256File(parentCandidate.lyxPath) !== parentCandidate.candidateDigest) {
        throw Object.assign(new Error("不可变 LyX 候选摘要校验失败。"), { code: "CANDIDATE_DIGEST_MISMATCH", statusCode: 409 });
      }
      await this.#assertCandidateLyxToolchain(project, parentCandidate);
      parentWorkshop = await this.texToLyxCandidateWorkshop(projectId, parentCandidateId);
      if (parentCandidate.metadata?.syncMergeProof) {
        syncMergeProof = await this.#assertSyncedCandidateProof(project, parentCandidate, { sessionId });
        syncedGeneratedRevision = await this.revisions.get(projectId, syncMergeProof.generatedRevisionId);
        compilePdf = false;
      }
    }
    const requestedDecisions = Array.isArray(reviewDecisions)
      ? reviewDecisions.slice(0, 500).map((item) => ({
          reviewId: String(item?.reviewId || "").slice(0, 120),
          choice: new Set(["original", "roundtrip", "manual"]).has(item?.choice) ? item.choice : "manual",
          resolvedText: typeof item?.resolvedText === "string" ? item.resolvedText : "",
          startLine: Number.isInteger(Number(item?.startLine)) ? Number(item.startLine) : null
        }))
      : [];
    const requestedPreservations = [];
    const boundedDecisions = requestedDecisions.map(({ reviewId, choice }) => ({ reviewId, choice }));
    if (parentWorkshop) {
      const reviewItems = parentWorkshop.reviewItems || [];
      if (!reviewItems.length) {
        throw Object.assign(new Error("该候选没有可处理的审阅差异，不能提交替代 TeX 文档。"), {
          code: "CANDIDATE_NOT_REVIEWABLE",
          statusCode: 409
        });
      }
      revalidateOnly = parentWorkshop.reviewPolicy.canRevalidate && !parentWorkshop.reviewPolicy.canChooseVersions;
      parentReviewable = parentWorkshop.reviewPolicy.canChooseVersions || revalidateOnly;
      const reviewItemsById = new Map(reviewItems.map((item) => [item.reviewId, item]));
      const decisionsById = new Map();
      for (const decision of requestedDecisions) {
        if (!decision.reviewId || decisionsById.has(decision.reviewId)) {
          throw Object.assign(new Error("TeX 审阅决定包含空编号或重复编号，请重新打开候选。"), { code: "REVIEW_DECISION_INVALID", statusCode: 409 });
        }
        if (!reviewItemsById.has(decision.reviewId)) {
          throw Object.assign(new Error("TeX 审阅证据已经变化，请重新打开候选后再处理。"), {
            code: "REVIEW_EVIDENCE_CHANGED",
            statusCode: 409,
            details: { reviewId: decision.reviewId }
          });
        }
        const item = reviewItemsById.get(decision.reviewId);
        if (decision.choice !== "manual") {
          const side = decision.choice === "roundtrip" ? item.roundTrip : item.original;
          if (normalizedReviewDocument(decision.resolvedText) !== normalizedReviewDocument(side?.text)) {
            throw Object.assign(new Error("TeX 审阅决定与所选证据不一致，请重新打开候选。"), {
              code: "REVIEW_DECISION_CONTENT_MISMATCH",
              statusCode: 409,
              details: { reviewId: decision.reviewId }
            });
          }
        }
        decisionsById.set(decision.reviewId, decision);
      }
      if (reviewItems.some((item) => !decisionsById.has(item.reviewId))) {
        throw Object.assign(new Error("TeX 候选仍有未处理的语义差异。"), { code: "REVIEW_DECISION_REQUIRED", statusCode: 409 });
      }
      const firstPassItems = reviewItems.filter((item) => item.scope !== "fixed-point");
      const firstPassChoices = firstPassItems.map((item) => decisionsById.get(item.reviewId)?.choice);
      const uniformChoice = firstPassChoices.length && firstPassChoices.every((choice) => choice === firstPassChoices[0])
        && new Set(["original", "roundtrip"]).has(firstPassChoices[0])
        ? firstPassChoices[0]
        : null;
      uniformReviewChoice = uniformChoice;
      if (uniformChoice) {
        const selectedDocument = uniformChoice === "roundtrip"
          ? parentWorkshop.documents.roundTrip.content
          : parentWorkshop.documents.original.content;
        if (normalizedReviewDocument(reviewedTex) !== normalizedReviewDocument(selectedDocument)) {
          throw Object.assign(new Error("全部选择同一侧时，审阅稿必须完整保留该侧文档；本次提交已停止以防正文静默丢失。"), {
            code: "REVIEW_DOCUMENT_MISMATCH",
            statusCode: 409
          });
        }
        if (uniformChoice === "original") for (const item of firstPassItems) {
          if (item.original.text) requestedPreservations.push({ reviewId: item.reviewId, text: item.original.text, startOffset: item.original.startOffset });
        }
      } else if (firstPassItems.length) {
        const source = normalizedReviewDocument(parentWorkshop.documents.original.content);
        const replacements = firstPassItems.map((item) => {
          const decision = decisionsById.get(item.reviewId);
          const start = Number(item.original?.startOffset);
          const end = Number(item.original?.endOffset);
          if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > source.length) {
            throw Object.assign(new Error("TeX 审阅项无法精确映射到父候选，已停止以防修改错误正文。"), {
              code: "REVIEW_EVIDENCE_UNMAPPABLE",
              statusCode: 409,
              details: { reviewId: item.reviewId }
            });
          }
          return { start, end, text: decision.resolvedText, reviewId: item.reviewId, choice: decision.choice };
        }).sort((left, right) => left.start - right.start || left.end - right.end);
        let cursor = 0;
        let expected = "";
        for (const replacement of replacements) {
          if (replacement.start < cursor) {
            throw Object.assign(new Error("TeX 审阅范围发生重叠，已停止以防正文损坏。"), { code: "REVIEW_EVIDENCE_OVERLAP", statusCode: 409 });
          }
          expected += source.slice(cursor, replacement.start);
          if (replacement.choice !== "roundtrip" && replacement.text) requestedPreservations.push({ reviewId: replacement.reviewId, text: replacement.text, startOffset: expected.length });
          expected += normalizedReviewDocument(replacement.text);
          cursor = replacement.end;
        }
        expected += source.slice(cursor);
        if (normalizedReviewDocument(reviewedTex) !== expected) {
          throw Object.assign(new Error("审阅稿包含冲突决定范围之外的变化，已停止以防正文静默丢失。"), {
            code: "REVIEW_DOCUMENT_MISMATCH",
            statusCode: 409
          });
        }
      }
      reviewConsumption = buildReviewConsumption({
        candidate: parentCandidate,
        candidateTreeDigest: parentCandidateTreeDigest,
        reviewItems,
        decisions: requestedDecisions,
        reviewedTex,
        uniformChoice
      });
    }
    if (requestedPreservations.reduce((total, item) => total + Buffer.byteLength(item.text, "utf8"), 0) > 256 * 1024) {
      throw Object.assign(new Error("需要原样保留的审阅片段总计不得超过 256 KiB。"), { code: "REVIEW_ERT_TOO_LARGE", statusCode: 400 });
    }
    const openConflicts = await this.#activeLocalConflicts(project);
    if (openConflicts.length) {
      throw Object.assign(new Error("当前项目存在未解决冲突，禁止生成 TeX 到 LyX 候选。"), {
        code: "LOCAL_CONFLICTS_BLOCK_RECONCILIATION",
        statusCode: 409,
        details: { conflictId: openConflicts[0].conflictId }
      });
    }
    const ignore = [".git/", ".overleaf-sync/", ".overleaf-preview/"];
    const [sourceTree, baselineCanonicalDigest, baselineAuthoringSourceTree] = await Promise.all([
      digestTree(project.publishRoot, { ignore }),
      digestTextFile(project.canonicalLyxPath),
      authoringSourceState(project)
    ]);
    if (parentCandidate && (parentCandidate.sourcePublishDigest !== sourceTree.digest || parentCandidate.baselineCanonicalDigest !== baselineCanonicalDigest)) {
      throw Object.assign(new Error("LyX 文档或本地 TeX 在审阅期间已经变化，请重新生成候选。"), { code: "REVIEW_BASELINE_CHANGED", statusCode: 409 });
    }
    if (parentCandidate) {
      const consumed = parentCandidate.metadata?.reviewConsumption;
      if (consumed) {
        if (consumed.decisionFingerprint === reviewConsumption?.decisionFingerprint
          && new Set(["ready", "ready-with-notes"]).has(parentCandidate.state)) {
          return { status: parentCandidate.state, candidate: candidateView(parentCandidate), idempotent: true };
        }
        throw Object.assign(new Error("该候选的审阅决定已经消费；如需改变决定，请从当前 TeX 重新生成候选。"), {
          code: "REVIEW_ALREADY_CONSUMED",
          statusCode: 409
        });
      }
      const existingChild = (await this.candidates.listAll(projectId)).find((item) =>
        item.metadata?.reviewSubmission?.decisionFingerprint === reviewConsumption?.decisionFingerprint);
      if (existingChild) {
        return { status: existingChild.state, candidate: candidateView(existingChild), idempotent: true };
      }
      if (!parentReviewable || !new Set(["review", "blocked"]).has(parentCandidate.state)) {
        throw Object.assign(new Error("该候选包含无法通过人工选择解除的阻断项。"), { code: "CANDIDATE_NOT_REVIEWABLE", statusCode: 409 });
      }
    }
    this.reconciliationStatus.set(projectId, { status: "snapshotting", source: "tex-to-lyx", requestedDigest: sourceTree.digest, startedAt: new Date().toISOString() });
    await this.#setOperation(project, { status: "snapshotting", source: "tex-to-lyx", digest: sourceTree.digest, startedAt: new Date().toISOString() });
    const createCandidate = async () => {
      const conflicts = await this.#activeLocalConflicts(project);
      if (conflicts.length) return { status: "blocked", reason: "conflict", conflicts };
      if (parentCandidate && uniformReviewChoice === "roundtrip" && !revalidateOnly) {
        const fixedPointReady = new Set(["ready", "ready-with-notes"]).has(parentCandidate.report?.fixedPoint?.status)
          && parentCandidate.report?.checks?.find((item) => item.name === "fixed-point")?.status === "pass";
        if (!fixedPointReady) {
          throw Object.assign(new Error("父候选没有通过第二次往返固定点检查，不能消费审阅决定。"), {
            code: "TEX_TO_LYX_FIXED_POINT_UNSAFE",
            statusCode: 409
          });
        }
        const liveParent = await this.candidates.get(projectId, parentCandidate.candidateId);
        const [liveSourceTree, liveCanonicalDigest, liveAuthoringSourceTree, liveParentTree, liveRoundTripTex] = await Promise.all([
          digestTree(project.publishRoot, { ignore }),
          digestTextFile(project.canonicalLyxPath),
          authoringSourceState(project),
          digestTree(liveParent.rootPath),
          readFile(liveParent.roundTripTexPath, "utf8")
        ]);
        if (liveSourceTree.digest !== sourceTree.digest
          || liveCanonicalDigest !== baselineCanonicalDigest
          || liveAuthoringSourceTree.digest !== baselineAuthoringSourceTree.digest
          || liveParentTree.digest !== parentCandidateTreeDigest
          || await sha256File(liveParent.lyxPath) !== liveParent.candidateDigest
          || normalizedReviewDocument(liveRoundTripTex) !== normalizedReviewDocument(reviewedTex)) {
          throw Object.assign(new Error("审阅决定消费前候选、LyX 或本地 TeX 已变化，请重新生成候选。"), {
            code: "REVIEW_BASELINE_CHANGED",
            statusCode: 409
          });
        }
        await this.#assertCandidateLyxToolchain(project, liveParent);
        if (liveParent.metadata?.reviewConsumption) {
          if (liveParent.metadata.reviewConsumption.decisionFingerprint === reviewConsumption.decisionFingerprint
            && new Set(["ready", "ready-with-notes"]).has(liveParent.state)) {
            return { status: liveParent.state, candidate: candidateView(liveParent), idempotent: true };
          }
          throw Object.assign(new Error("该候选的审阅决定已经消费。"), { code: "REVIEW_ALREADY_CONSUMED", statusCode: 409 });
        }
        if (!new Set(["review", "blocked"]).has(liveParent.state)) {
          throw Object.assign(new Error("该候选当前不处于可审阅状态。"), { code: "CANDIDATE_NOT_REVIEWABLE", statusCode: 409 });
        }
        const consumedAt = new Date().toISOString();
        const resolvedReport = {
          ...liveParent.report,
          status: "ready-with-notes",
          level: "caution",
          summary: "人工审阅决定已一次性应用；LyX 候选通过固定点检查，可以进入复核采纳。",
          reviewConsumption: {
            status: "consumed",
            decisionFingerprint: reviewConsumption.decisionFingerprint,
            consumedAt
          }
        };
        const resolved = await this.candidates.update(projectId, liveParent.candidateId, {
          state: "ready-with-notes",
          report: resolvedReport,
          metadata: {
            ...liveParent.metadata,
            reviewGeneration: parentReviewGeneration,
            reviewConsumption: { ...reviewConsumption, consumedAt }
          }
        });
        await this.#setOperation(project, {
          status: "complete",
          source: "tex-to-lyx",
          digest: sourceTree.digest,
          message: resolvedReport.summary,
          completedAt: consumedAt
        });
        this.reconciliationStatus.set(projectId, {
          status: "ready",
          source: "tex-to-lyx",
          candidateState: resolved.state,
          message: resolvedReport.summary,
          completedAt: consumedAt
        });
        return { status: resolved.state, candidate: candidateView(resolved), reviewConsumed: true };
      }
      const stage = path.join(project.stagingRoot, `tex-to-lyx-${randomUUID()}`);
      const sourceStage = path.join(stage, "source");
      const candidateStage = path.join(stage, "candidate");
      const originalBuildStage = path.join(stage, "original-build");
      const roundTripBuildStage = path.join(stage, "roundtrip-build");
      let promoted = false;
      try {
        const shouldCopy = (source) => {
          const relative = path.relative(project.publishRoot, source).split(path.sep).join("/");
          if (!relative) return true;
          return !ignore.some((item) => relative === item.slice(0, -1) || relative.startsWith(item));
        };
        await cp(project.publishRoot, sourceStage, { recursive: true, errorOnExist: true, filter: shouldCopy });
        const frozenTree = await digestTree(sourceStage);
        if (frozenTree.digest !== sourceTree.digest) {
          return { status: "blocked", reason: "source-changed", expectedDigest: sourceTree.digest, actualDigest: frozenTree.digest };
        }
        // The incoming branch is TeX. Archived LyX files in the publish tree
        // are not inputs to this import and may still reference old figures.
        let pdfGraphics = await normalizeProjectGraphics(sourceStage, { includeLyx: false });
        this.reconciliationStatus.set(projectId, { status: "importing", source: "tex-to-lyx", requestedDigest: sourceTree.digest, startedAt: new Date().toISOString() });
        await this.#setOperation(project, { status: "importing", source: "tex-to-lyx", digest: sourceTree.digest });
        const lyx = this.lyxFactory(project);
        const compiler = compilePdf ? this.texFactory(project) : null;
        const sourceTexPath = path.join(sourceStage, project.rootTexFile);
        if (reviewedTex !== null) {
          const currentSourceGraphics = normalizeTexGraphicsToSupportedFormats(await readFile(sourceTexPath, "utf8"));
          const preferredReferences = new Map();
          const ambiguousStems = new Set();
          for (const reference of currentSourceGraphics.references) {
            const normalizedReference = String(reference.normalized || "").split("\\").join("/");
            const extension = path.posix.extname(normalizedReference).toLowerCase();
            if (extension !== ".pdf" && extension !== ".png") continue;
            const stem = normalizedReference.slice(0, -extension.length).toLowerCase();
            if (ambiguousStems.has(stem)) continue;
            const existing = preferredReferences.get(stem);
            if (existing && existing.toLowerCase() !== normalizedReference.toLowerCase()) {
              preferredReferences.delete(stem);
              ambiguousStems.add(stem);
            } else {
              preferredReferences.set(stem, normalizedReference);
            }
          }
          const normalizedReview = normalizeTexGraphicsToSupportedFormats(reviewedTex, { preferredReferences });
          if (normalizedReview.blockedReasons.length) {
            throw Object.assign(new Error(normalizedReview.blockedReasons.join(" ")), {
              code: "GRAPHICS_POLICY_VIOLATION",
              details: normalizedReview.blockedReasons
            });
          }
          await writeFile(sourceTexPath, normalizedReview.tex, "utf8");
          pdfGraphics = await normalizeProjectGraphics(sourceStage, { includeLyx: false });
        }
        const reviewedSourceDigest = await digestTextFile(sourceTexPath);
        const resourceMerge = await this.#resourceMergePlan(project, {
          currentRoot: path.dirname(project.canonicalLyxPath),
          candidateRoot: sourceStage,
          syncMergeProof
        });
        const candidateLyxName = path.basename(project.canonicalLyxPath);
        const candidateLyxPath = path.join(candidateStage, candidateLyxName);
        const imported = await lyx.importRoundTrip({
          sourceTexPath,
          destinationLyxPath: candidateLyxPath,
          preserveFragments: requestedPreservations,
          preserveLocalDisplay: {
            lyxPath: project.canonicalLyxPath,
            rootPath: path.dirname(project.canonicalLyxPath)
          }
        });
        const supportManifest = (await treeManifest(sourceStage)).filter((item) => item.path !== project.rootTexFile && !isEpsProjectPath(item.path));
        await cp(sourceStage, candidateStage, {
          recursive: true,
          force: false,
          errorOnExist: false,
          filter: (source) => {
            const relative = path.relative(sourceStage, source).split(path.sep).join("/");
            return !relative || (relative !== project.rootTexFile && !isEpsProjectPath(relative));
          }
        });
        const roundTripRootFile = path.basename(imported.roundTripTexPath);
        const [originalTex, roundTripTex] = await Promise.all([
          readFile(sourceTexPath, "utf8"),
          readFile(imported.roundTripTexPath, "utf8")
        ]);
        const validationDirectory = path.join(candidateStage, "validation");
        // Compare against a separately frozen canonical export. Round-trip
        // stability alone cannot prove that existing author edits survived.
        let canonicalTex;
        if (syncMergeProof) {
          await this.#assertSyncMergeSource(project, syncMergeProof, { sessionId });
          canonicalTex = await readFile(await confinedExistingPath(syncedGeneratedRevision.rootPath, path.join(syncedGeneratedRevision.rootPath, project.rootTexFile), "Frozen pre-merge LyX export"), "utf8");
        } else {
          const canonicalStage = path.join(stage, "canonical-source");
          await copyAuthoringSource(project, canonicalStage, { includeCanonical: true });
          const frozenCanonicalPath = path.join(canonicalStage, path.basename(project.canonicalLyxPath));
          const frozenCanonicalTree = await digestTree(canonicalStage);
          if (frozenCanonicalTree.digest !== baselineAuthoringSourceTree.digest || await digestTextFile(frozenCanonicalPath) !== baselineCanonicalDigest) throw Object.assign(new Error("冻结 canonical 内容期间源文件变化，请重新生成候选。"), { code: "TEX_TO_LYX_CANONICAL_CHANGED", statusCode: 409 });
          const canonicalExportPath = path.join(canonicalStage, project.rootTexFile);
          await lyx.exportDocument({ sourceLyxPath: frozenCanonicalPath, destinationTexPath: canonicalExportPath });
          if (await digestTextFile(frozenCanonicalPath) !== baselineCanonicalDigest || (await authoringSourceState(project)).digest !== baselineAuthoringSourceTree.digest) throw Object.assign(new Error("canonical 导出期间源文件变化，请重新生成候选。"), { code: "TEX_TO_LYX_CANONICAL_CHANGED", statusCode: 409 });
          canonicalTex = await readFile(canonicalExportPath, "utf8");
        }
        await mkdir(validationDirectory, { recursive: true });
        await writeFile(path.join(validationDirectory, "canonical.tex"), canonicalTex, "utf8");
        const canonicalReviewEvidence = {
          schemaVersion: 1, baselineCanonicalDigest, baselineAuthoringSourceTreeDigest: baselineAuthoringSourceTree.digest,
          canonicalTexDigest: digestObject(canonicalTex), candidateTexDigest: digestObject(roundTripTex),
          ...(syncMergeProof ? { contentAlreadyMerged: true, syncMergeProofDigest: digestObject(syncMergeProof) } : {}),
          reviewItems: syncMergeProof ? [] : localTransferReviewItems(project.rootTexFile, canonicalTex, roundTripTex).filter((item) => item.riskLevel !== "safe").map((item) => ({ ...item, reviewId: `canonical:${item.reviewId}` }))
        };
        const canonicalReview = { ...canonicalReviewEvidence, digest: digestObject(canonicalReviewEvidence) };
        const fixedPointDirectory = path.join(validationDirectory, "fixed-point");
        const fixedPointLyxPath = path.join(fixedPointDirectory, candidateLyxName);
        let fixedPointExecutionError = null;
        const fixedPointImported = await lyx.importRoundTrip({
          sourceTexPath: imported.roundTripTexPath,
          destinationLyxPath: fixedPointLyxPath,
          textClass: imported.textClass,
          preserveFragments: requestedPreservations.map(({ startOffset, ...fragment }) => ({ ...fragment, startLine: originalTex.slice(0, startOffset).split("\n").length }))
        }).catch(async (error) => {
          if (!error.execution && !CONVERSION_EXECUTION_FAILURES.has(error.code)) throw error;
          const cleanupError = await removeStaging(fixedPointDirectory);
          if (cleanupError) throw cleanupError;
          fixedPointExecutionError = {
            code: error.code || "TEX_TO_LYX_FIXED_POINT_EXECUTION_FAILED",
            message: error.message,
            log: String(error.execution?.stderr || error.execution?.stdout || "").slice(-12000)
          };
          return null;
        });
        if (fixedPointImported) await cp(sourceStage, fixedPointDirectory, {
          recursive: true,
          force: false,
          errorOnExist: false,
          filter: (source) => {
            const relative = path.relative(sourceStage, source).split(path.sep).join("/");
            return !relative || (relative !== project.rootTexFile && !isEpsProjectPath(relative));
          }
        });
        const fixedPointTexPath = fixedPointImported?.roundTripTexPath || null;
        const fixedPointTex = fixedPointTexPath ? await readFile(fixedPointTexPath, "utf8") : null;
        this.reconciliationStatus.set(projectId, { status: "validating", source: "tex-to-lyx", requestedDigest: sourceTree.digest, startedAt: new Date().toISOString() });
        await this.#setOperation(project, { status: "validating", source: "tex-to-lyx", digest: sourceTree.digest });
        const [originalText, roundTripText, fixedPointText, lyxToolchain, texToolchain] = await Promise.all([
          compiler?.extractPlainText?.({ sourceRoot: sourceStage, rootTexFile: project.rootTexFile }),
          compiler?.extractPlainText?.({ sourceRoot: candidateStage, rootTexFile: roundTripRootFile }),
          fixedPointTexPath ? compiler?.extractPlainText?.({ sourceRoot: fixedPointDirectory, rootTexFile: path.basename(fixedPointTexPath) }) : null,
          lyx.fingerprint(),
          compiler?.fingerprint(project.engine)
        ]);
        let originalExecution = null;
        let roundTripExecution = null;
        let fixedPointExecution = null;
        let originalPdfPath = null;
        let roundTripPdfPath = null;
        let fixedPointPdfPath = null;
        if (compilePdf) {
          this.reconciliationStatus.set(projectId, { status: "compiling", source: "tex-to-lyx", requestedDigest: sourceTree.digest, startedAt: new Date().toISOString() });
          await this.#setOperation(project, { status: "compiling", source: "tex-to-lyx", digest: sourceTree.digest });
          const fixedPointBuildStage = path.join(stage, "fixed-point-build");
          [originalExecution, roundTripExecution, fixedPointExecution] = await Promise.all([
            compiler.compile({ sourceRoot: sourceStage, rootTexFile: project.rootTexFile, engine: project.engine, outputDirectory: originalBuildStage }),
            compiler.compile({ sourceRoot: candidateStage, rootTexFile: roundTripRootFile, engine: project.engine, outputDirectory: roundTripBuildStage }),
            fixedPointTexPath ? compiler.compile({ sourceRoot: fixedPointDirectory, rootTexFile: path.basename(fixedPointTexPath), engine: project.engine, outputDirectory: fixedPointBuildStage }) : null
          ]);
          [originalPdfPath, roundTripPdfPath, fixedPointPdfPath] = await Promise.all([
            compiler.publishPdf({ sourcePdfPath: originalExecution.pdfPath, destinationDirectory: validationDirectory, name: "original.pdf" }),
            compiler.publishPdf({ sourcePdfPath: roundTripExecution.pdfPath, destinationDirectory: validationDirectory, name: "roundtrip.pdf" }),
            fixedPointExecution ? compiler.publishPdf({ sourcePdfPath: fixedPointExecution.pdfPath, destinationDirectory: validationDirectory, name: "fixed-point.pdf" }) : null
          ]);
        }
        const originalTexPath = path.join(validationDirectory, "original.tex");
        await writeFile(originalTexPath, originalTex, "utf8");
        let report = assessTexRoundTrip({
          originalTex,
          roundTripTex,
          originalPlainText: originalText?.text ?? null,
          roundTripPlainText: roundTripText?.text ?? null,
          toolOutput: `${imported.stdout}\n${imported.stderr}\n${originalText?.stderr || ""}\n${roundTripText?.stderr || ""}`,
          ertCount: imported.ertCount,
          normalizations: [...(pdfGraphics.normalizations || []), ...(imported.normalizations || [])],
          originalCompileLog: originalExecution ? originalExecution.finalLog || originalExecution.log || "" : null,
          roundTripCompileLog: roundTripExecution ? roundTripExecution.finalLog || roundTripExecution.log || "" : null
        });
        report.reviewItems = [...texConversionReviewItems(originalTex, roundTripTex), ...report.reviewItems.filter((item) => item.kind === "plain-text")];
        {
          if (report.checks.some((check) => check.name === "source-text" && check.status === "fail")) {
            report.reviewItems = [...texConversionReviewItems(originalTex, roundTripTex, { force: true }), ...report.reviewItems.filter((item) => item.kind === "plain-text")];
            report.status = "blocked"; report.level = "unsafe";
            report.summary = "转换前后正文、数值或宏存在差异，请明确选择保留原始 TeX、采用 LyX 版本或手工合并。";
          }
        }
        const fixedPointReport = fixedPointImported ? assessTexRoundTrip({
          originalTex: roundTripTex,
          roundTripTex: fixedPointTex,
          originalPlainText: roundTripText?.text ?? null,
          roundTripPlainText: fixedPointText?.text ?? null,
          toolOutput: `${fixedPointImported.stdout}\n${fixedPointImported.stderr}\n${fixedPointText?.stderr || ""}`,
          ertCount: fixedPointImported.ertCount,
          normalizations: fixedPointImported.normalizations,
          originalCompileLog: roundTripExecution ? roundTripExecution.finalLog || roundTripExecution.log || "" : null,
          roundTripCompileLog: fixedPointExecution ? fixedPointExecution.finalLog || fixedPointExecution.log || "" : null
        }) : null;
        const fixedPointStability = fixedPointImported ? auditLatexFixedPointStability(roundTripTex, fixedPointTex) : null;
        const fixedPointCheck = {
          name: "fixed-point",
          label: "第二次 TeX → LyX → TeX 固定点",
          status: new Set(["ready", "ready-with-notes"]).has(fixedPointReport?.status)
            && fixedPointStability?.compliant ? "pass" : "fail",
          required: true,
          original: report.roundTrip.bodyDigest,
          roundTrip: fixedPointReport?.roundTrip.bodyDigest || null
        };
        report.checks.push(fixedPointCheck);
        report.fixedPoint = fixedPointReport ? {
          status: fixedPointReport.status,
          level: fixedPointReport.level,
          summary: fixedPointReport.summary,
          checks: fixedPointReport.checks,
          warnings: fixedPointReport.warnings,
          destructiveWarnings: fixedPointReport.destructiveWarnings,
          reviewItems: fixedPointReport.reviewItems,
          serializationStability: fixedPointStability
        } : { status: "blocked", level: "unsafe", summary: fixedPointExecutionError.message, executionError: fixedPointExecutionError };
        if (fixedPointStability?.compliant === false) {
          report.destructiveWarnings = [
            ...(report.destructiveWarnings || []),
            ...fixedPointStability.issues
          ];
        }
        if (fixedPointCheck.status === "fail") {
          report.status = "blocked";
          report.level = "unsafe";
          report.summary = fixedPointExecutionError
            ? "第二次 TeX → LyX → TeX 执行失败，第一次导出已保留供查看。"
            : "第二次 TeX → LyX → TeX 未达到稳定固定点，禁止采纳；必须修复转换结果后重新生成候选。";
        }
        const [liveSourceTree, liveAuthoringSourceTree] = await Promise.all([
          digestTree(project.publishRoot, { ignore }),
          authoringSourceState(project)
        ]);
        if (liveSourceTree.digest !== sourceTree.digest || liveAuthoringSourceTree.digest !== baselineAuthoringSourceTree.digest) {
          report = {
            ...report,
            status: "blocked",
            level: "unsafe",
            summary: "本地 TeX、LyX 正文或项目资源在转换期间发生变化，候选已保留但禁止采纳。",
            sourceChanged: {
              expected: sourceTree.digest,
              actual: liveSourceTree.digest,
              expectedAuthoringSourceTreeDigest: baselineAuthoringSourceTree.digest,
              actualAuthoringSourceTreeDigest: liveAuthoringSourceTree.digest
            }
          };
        }
        report.reviewPolicy = texConversionReviewPolicy(report);
        if ((report.status === "blocked" || report.reviewPolicy.requiresExplicitChoices)
          && report.reviewPolicy.canChooseVersions && report.reviewItems.length) {
          report.status = "review";
          report.level = "semantic";
          report.summary = "转换前后存在内容差异。请逐项选择原始 TeX、LyX 版本或手工合并，确认后才更新本地文档。";
        }
        report = {
          ...report,
          warnings: [
            ...(report.warnings || []),
            ...(pdfGraphics.excludedEpsFiles.length ? [{
              code: "EPS_FILES_EXCLUDED",
              message: `检测到 ${pdfGraphics.excludedEpsFiles.length} 个 EPS/PostScript 文件；它们未进入 LyX 候选。可在正常模式的文件冲突或未使用文件面板中明确选择删除。`,
              paths: pdfGraphics.excludedEpsFiles
            }] : [])
          ],
          sourcePublishDigest: sourceTree.digest,
          ...(syncMergeProof ? { syncMergeProof } : {}),
          reviewedSourceDigest,
          canonicalReview,
          parentCandidateId: parentCandidate?.candidateId || null,
          reviewDecisions: boundedDecisions,
          reviewPreservations: imported.preservations || [],
          localDisplayPreservation: imported.localDisplayPreservation || [],
          baselineCanonicalDigest,
          baselineAuthoringSourceTreeDigest: baselineAuthoringSourceTree.digest,
          resourceMerge,
          documentClass: imported.documentClass,
          textClass: imported.textClass,
          supportFiles: { preservedFromFrozenSource: supportManifest.length },
          pdfGraphics: {
            policy: "explicit-pdf-or-png",
            normalizedReferences: pdfGraphics.normalizations.length,
            excludedEpsFiles: pdfGraphics.excludedEpsFiles
          },
          compile: compilePdf ? {
            original: { status: "ready", log: originalExecution.log.slice(-50000) },
            roundTrip: { status: "ready", log: roundTripExecution.log.slice(-50000) },
            fixedPoint: fixedPointExecution
              ? { status: "ready", log: fixedPointExecution.log.slice(-50000) }
              : { status: "skipped", reason: "conversion-failed" }
          } : {
            original: { status: "skipped", reason: "manual-only" },
            roundTrip: { status: "skipped", reason: "manual-only" },
            fixedPoint: { status: "skipped", reason: "manual-only" }
          },
          toolchain: { lyx: lyxToolchain, texLive: texToolchain },
          createdAt: new Date().toISOString()
        };
        const reportPath = path.join(candidateStage, "report.json");
        if (syncMergeProof) {
          const mergedResources = resourceManifest(sourceTree.manifest, project);
          const convertedResources = resourceManifest(await treeManifest(candidateStage), project, {
            candidateLyxName, excludedPaths: [roundTripRootFile]
          });
          if (digestObject(mergedResources) !== digestObject(convertedResources)
            || resourceMerge.candidateDigest !== digestObject(mergedResources)) {
            throw Object.assign(new Error("转换改变了第一轮已经确认的资源，本轮已停止，不能再次合并旧资源。"), { code: "SYNC_MERGED_RESOURCES_CHANGED", statusCode: 409 });
          }
        }
        await writeJsonAtomic(reportPath, report);
        const candidateDigest = await sha256File(candidateLyxPath);
        const candidateTree = await digestTree(candidateStage);
        const immutableRoot = path.join(project.dataRoot, "tex-to-lyx", "candidates", revisionSlug(candidateTree.digest));
        await mkdir(path.dirname(immutableRoot), { recursive: true });
        await rename(candidateStage, immutableRoot);
        promoted = true;
        const record = await this.candidates.create(projectId, {
          state: report.status,
          sourcePublishDigest: sourceTree.digest,
          baselineCanonicalDigest,
          candidateDigest,
          rootPath: immutableRoot,
          lyxPath: path.join(immutableRoot, candidateLyxName),
          originalTexPath: path.join(immutableRoot, path.relative(candidateStage, originalTexPath)),
          roundTripTexPath: path.join(immutableRoot, roundTripRootFile),
          fixedPointLyxPath: fixedPointImported ? path.join(immutableRoot, path.relative(candidateStage, fixedPointLyxPath)) : null,
          fixedPointTexPath: fixedPointTexPath ? path.join(immutableRoot, path.relative(candidateStage, fixedPointTexPath)) : null,
          originalPdfPath: originalPdfPath ? path.join(immutableRoot, path.relative(candidateStage, originalPdfPath)) : null,
          roundTripPdfPath: roundTripPdfPath ? path.join(immutableRoot, path.relative(candidateStage, roundTripPdfPath)) : null,
          report,
          metadata: {
            reportDigest: await sha256File(path.join(immutableRoot, "report.json")),
            validationPolicyVersion: TEX_TO_LYX_VALIDATION_VERSION,
            candidateTreeDigest: candidateTree.digest,
            candidateFiles: candidateTree.manifest.length,
            lyxToolchainDigest: lyxToolchain?.digest || null,
            rootTexFile: project.rootTexFile,
            candidateLyxName,
            roundTripRootFile,
            sourcePublishManifest: sourceTree.manifest,
            ...(syncMergeProof ? { syncMergeProof } : {}),
            reviewedSourceDigest,
            baselineAuthoringSourceTreeDigest: baselineAuthoringSourceTree.digest,
            resourceMerge,
            parentCandidateId: parentCandidate?.candidateId || null,
            reviewGeneration: parentCandidate ? parentReviewGeneration + 1 : 0,
            reviewDecisions: boundedDecisions,
            reviewSubmission: reviewConsumption ? { ...reviewConsumption, status: "applied-to-child" } : null,
            reviewPreservations: imported.preservations || [],
            localDisplayPreservation: imported.localDisplayPreservation || [],
            fixedPointPdfPath: fixedPointPdfPath ? path.join(immutableRoot, path.relative(candidateStage, fixedPointPdfPath)) : null
          }
        });
        await this.#setOperation(project, {
          status: "complete",
          source: "tex-to-lyx",
          digest: sourceTree.digest,
          message: report.summary,
          completedAt: new Date().toISOString()
        });
        this.reconciliationStatus.set(projectId, { status: "ready", source: "tex-to-lyx", candidateState: report.status, message: report.summary, completedAt: new Date().toISOString() });
        return { status: report.status, candidate: candidateView(record) };
      } catch (error) {
        this.reconciliationStatus.set(projectId, { status: "error", source: "tex-to-lyx", message: error.message, log: error.log || error.execution?.stderr || "", completedAt: new Date().toISOString() });
        await this.#setOperation(project, { status: "error", source: "tex-to-lyx", digest: sourceTree.digest, message: error.message, completedAt: new Date().toISOString() });
        throw error;
      } finally {
        const cleanupError = await removeStaging(stage);
        if (cleanupError && !promoted) {
          this.reconciliationStatus.set(projectId, {
            ...(this.reconciliationStatus.get(projectId) || {}),
            cleanupWarning: `临时转换目录暂未清理：${cleanupError.message}`
          });
        }
      }
    };
    const activeLease = await this.leases.read(projectId);
    const borrowedNativeLease = canBorrowNativeLyxLease(activeLease, sessionId);
    const guarded = borrowedNativeLease
      ? { executed: true, value: await createCandidate() }
      : await this.leases.runIfIdle(projectId, createCandidate);
    if (!guarded.executed) {
      this.reconciliationStatus.set(projectId, { status: "blocked", source: "tex-to-lyx", reason: "lease", completedAt: new Date().toISOString() });
      await this.#setOperation(project, { status: "blocked", source: "tex-to-lyx", digest: sourceTree.digest, reason: "lease", completedAt: new Date().toISOString() });
      throw Object.assign(new Error("项目正在被其他编辑或传输任务占用，未生成 LyX 候选。"), { code: "LEASE_BUSY", statusCode: 409, lease: guarded.lease });
    }
    if (guarded.value?.status === "blocked" && !guarded.value.candidate) {
      this.reconciliationStatus.set(projectId, { status: "blocked", source: "tex-to-lyx", reason: guarded.value.reason, completedAt: new Date().toISOString() });
      await this.#setOperation(project, { status: "blocked", source: "tex-to-lyx", digest: sourceTree.digest, reason: guarded.value.reason, completedAt: new Date().toISOString() });
    }
    return guarded.value;
  }

  async adoptTexToLyxCandidate(projectId, { candidateId, expectedCanonicalDigest, confirmed, sessionId, rebuild = false, resourceDecisions = {}, resourceManualText = {}, canonicalReviewDigest = null, canonicalReviewDecisions = [], [NATIVE_SYNC_LEASE]: nativeLeaseId = null,
    [LIVE_SYNC_SOURCE]: assertLiveSyncSource = null }) {
    const project = await this.registry.get(projectId);
    if (confirmed !== true) {
      throw Object.assign(new Error("请在工作台应用当前候选。"), { code: "CONFIRMATION_REQUIRED", statusCode: 409 });
    }
    if (!sessionId || typeof sessionId !== "string") {
      throw Object.assign(new Error("采纳操作必须绑定当前 Dashboard 会话。"), { code: "SESSION_REQUIRED", statusCode: 401 });
    }
    const normalizedResourceDecisions = resourceDecisions && typeof resourceDecisions === "object" && !Array.isArray(resourceDecisions)
      ? resourceDecisions
      : {};
    const normalizedResourceManualText = resourceManualText && typeof resourceManualText === "object" && !Array.isArray(resourceManualText)
      ? resourceManualText
      : {};
    if (Object.keys(normalizedResourceDecisions).length > 1000 || Object.values(normalizedResourceDecisions).some((decision) => !new Set(["keep-current", "keep-candidate", "manual"]).has(decision))) {
      throw Object.assign(new Error("候选资源冲突决策无效。"), { code: "CONFLICT_DECISION_INVALID", statusCode: 400 });
    }
    for (const [filePath, decision] of Object.entries(normalizedResourceDecisions)) {
      if (decision !== "manual") continue;
      if (!CONFLICT_REVIEW_TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase()) || typeof normalizedResourceManualText[filePath] !== "string") {
        throw Object.assign(new Error(`候选资源手工审阅稿无效：${filePath}`), { code: "CONFLICT_DECISION_INVALID", statusCode: 400 });
      }
    }
    const manualResourceBytes = Object.values(normalizedResourceManualText).reduce((total, content) => total + Buffer.byteLength(String(content), "utf8"), 0);
    if (manualResourceBytes > 4 * 1024 * 1024) throw Object.assign(new Error("候选资源手工审阅稿总计不得超过 4 MiB。"), { code: "CONFLICT_MANUAL_TEXT_TOO_LARGE", statusCode: 413 });
    let candidate = await this.candidates.get(projectId, candidateId);
    if (candidate.metadata?.syncMergeProof) {
      await this.#assertSyncedCandidateProof(project, candidate, { sessionId });
      if (Object.keys(normalizedResourceDecisions).length || Object.keys(normalizedResourceManualText).length) {
        throw Object.assign(new Error("同步资源已在第一轮确认，不能在规范化采纳时再次修改。"), { code: "SYNC_NORMALIZATION_REVIEW_INVALID", statusCode: 409 });
      }
    }
    await this.#assertCandidateLyxToolchain(project, candidate);
    await this.#assertCandidateReviewConsumption(projectId, candidate);
    assertLatexRoundtripSafety(
      auditLyxRoundtripSafety(await readFile(candidate.lyxPath, "utf8"), { filePath: path.basename(candidate.lyxPath) }),
      "该 LyX 候选包含不可固定点的注释反斜杠转义，禁止采纳。"
    );
    if (!new Set(["ready", "ready-with-notes"]).has(candidate.state)) {
      const report = candidate.report || {};
      throw Object.assign(new Error(report.summary || "该候选未通过正文往返检查或已经被采纳。"), {
        code: "CANDIDATE_NOT_ADOPTABLE",
        statusCode: 409,
        details: {
          candidateId: candidate.candidateId,
          state: candidate.state,
          summary: report.summary || null,
          destructiveWarnings: report.destructiveWarnings || [],
          failedChecks: (report.checks || []).filter((item) => !["pass", "passed", "ready"].includes(item.status))
        }
      });
    }

    const ignore = [".git/", ".overleaf-sync/", ".overleaf-preview/"];
    const authoringRoot = path.dirname(project.canonicalLyxPath);
    const canonicalRelative = path.relative(authoringRoot, project.canonicalLyxPath).split(path.sep).join("/");
    const backupRoot = path.join(project.dataRoot, "tex-to-lyx", "adoption-backups", `${candidateId}-${randomUUID().slice(0, 8)}`);
    const backupCanonicalPath = path.join(backupRoot, canonicalRelative);
    const canonicalRollbackPath = path.join(backupRoot, ".promotion-originals", canonicalRelative);
    const stagedFiles = [];
    const createdFiles = [];
    const replacedFiles = [];
    const deletedFiles = [];
    let canonicalTemporary = null;
    let baselineCanonicalDigest = null;
    let preAdoptionRevision = null;
    let sourcePublishRevision = null;
    let adopted = null;
    let adoptedDigest = null;
    let backupReady = false;
    let canonicalReplaced = false;
    let leaseHeld = false;

    const frozenState = async (currentExcludedPaths = []) => {
      const [latestCandidate, openConflicts, currentCanonicalDigest, currentPublishTree] = await Promise.all([
        this.candidates.get(projectId, candidateId),
        this.#activeLocalConflicts(project),
        digestTextFile(project.canonicalLyxPath),
        digestTree(project.publishRoot, { ignore })
      ]);
      if (!new Set(["ready", "ready-with-notes"]).has(latestCandidate.state)) {
        throw Object.assign(new Error("该候选未通过正文往返检查或已经被采纳。"), { code: "CANDIDATE_NOT_ADOPTABLE", statusCode: 409 });
      }
      if (openConflicts.length) {
        throw Object.assign(new Error("当前项目存在未解决冲突，禁止采纳 LyX 候选。"), {
          code: "LOCAL_CONFLICTS_BLOCK_RECONCILIATION",
          statusCode: 409,
          details: { conflictId: openConflicts[0].conflictId }
        });
      }
      if (!expectedCanonicalDigest || currentCanonicalDigest !== String(expectedCanonicalDigest).toLowerCase() || currentCanonicalDigest !== latestCandidate.baselineCanonicalDigest) {
        throw Object.assign(new Error("LyX 文档在候选生成后已经变化，请重新生成候选。"), { code: "TEX_TO_LYX_CANONICAL_CHANGED", statusCode: 409 });
      }
      if (currentPublishTree.digest !== latestCandidate.sourcePublishDigest) {
        throw Object.assign(new Error("本地 TeX 在候选生成后已经变化，请重新生成候选。"), { code: "TEX_TO_LYX_SOURCE_CHANGED", statusCode: 409 });
      }
      await confinedExistingPath(project.dataRoot, latestCandidate.rootPath, "TeX-to-LyX candidate");
      await confinedExistingPath(latestCandidate.rootPath, latestCandidate.lyxPath, "LyX candidate");
      const candidateTree = await digestTree(latestCandidate.rootPath);
      if (!latestCandidate.metadata?.candidateTreeDigest || candidateTree.digest !== latestCandidate.metadata.candidateTreeDigest) {
        throw Object.assign(new Error("不可变 LyX 候选目录摘要校验失败。"), { code: "CANDIDATE_DIGEST_MISMATCH", statusCode: 409 });
      }
      if (await sha256File(latestCandidate.lyxPath) !== latestCandidate.candidateDigest) {
        throw Object.assign(new Error("不可变 LyX 候选摘要校验失败。"), { code: "CANDIDATE_DIGEST_MISMATCH", statusCode: 409 });
      }
      const reportPath = await confinedExistingPath(latestCandidate.rootPath, path.join(latestCandidate.rootPath, "report.json"), "TeX-to-LyX report");
      if (!latestCandidate.metadata?.reportDigest || await sha256File(reportPath) !== latestCandidate.metadata.reportDigest) {
        throw Object.assign(new Error("不可变候选报告摘要校验失败。"), { code: "CANDIDATE_DIGEST_MISMATCH", statusCode: 409 });
      }
      const persistedReport = await readJson(reportPath);
      const proof = persistedReport.canonicalReview;
      if (persistedReport.syncMergeProof || proof?.contentAlreadyMerged) {
        const syncProof = await this.#assertSyncedCandidateProof(project, latestCandidate, { sessionId, currentExcludedPaths });
        if (!proof?.contentAlreadyMerged || proof.syncMergeProofDigest !== digestObject(syncProof)) {
          throw Object.assign(new Error("同步候选缺少对应的内容合并记录。"), { code: "SYNC_MERGE_PROOF_INVALID", statusCode: 409 });
        }
        const policy = texConversionReviewPolicy(persistedReport);
        const acceptedContent = latestCandidate.metadata?.reviewConsumption && policy.canChooseVersions;
        if (!policy.canChooseVersions || (policy.requiresExplicitChoices && !acceptedContent)
          || (persistedReport.destructiveWarnings || []).length || persistedReport.sourceChanged
          || persistedReport.checks?.find((item) => item.name === "fixed-point")?.status !== "pass") {
          throw Object.assign(new Error("不可变转换报告未通过内容安全检查，不能采纳。"), { code: "TEX_TO_LYX_SYNC_CONVERSION_UNSAFE", statusCode: 409 });
        }
      }
      if (!proof || proof.schemaVersion !== 1 || !Array.isArray(proof.reviewItems) || proof.baselineCanonicalDigest !== currentCanonicalDigest) throw Object.assign(new Error("该候选缺少 canonical 内容对照证据，请重新生成候选。"), { code: "CANONICAL_REVIEW_EVIDENCE_REQUIRED", statusCode: 409 });
      const { digest: proofDigest, ...evidence } = proof;
      if (digestObject(evidence) !== proofDigest) throw Object.assign(new Error("canonical 内容对照证据摘要无效。"), { code: "CANDIDATE_DIGEST_MISMATCH", statusCode: 409 });
      if (proof.reviewItems.length && (canonicalReviewDigest !== proofDigest || !Array.isArray(canonicalReviewDecisions) || canonicalReviewDecisions.length !== proof.reviewItems.length || new Set(canonicalReviewDecisions.map((item) => item?.reviewId)).size !== proof.reviewItems.length || proof.reviewItems.some((item) => !canonicalReviewDecisions.some((decision) => decision?.reviewId === item.reviewId && decision.choice === "keep-candidate")))) throw Object.assign(new Error("候选将改变现有 LyX 内容；请逐项审阅 canonical 对照并明确接受这些变化。若要保留当前内容，请返回修正合并稿后重新生成候选。"), { code: "CANONICAL_CONTENT_REVIEW_REQUIRED", statusCode: 409, details: { candidateId, canonicalReviewDigest: proofDigest, reviewItems: proof.reviewItems } });
      await this.#assertCandidateLyxToolchain(project, latestCandidate);
      await this.#assertCandidateReviewConsumption(projectId, latestCandidate, { currentExcludedPaths });
      return { candidate: latestCandidate, canonicalDigest: currentCanonicalDigest };
    };

    const borrowedNativeLease = Boolean(this.superLyxMode && nativeLeaseId);
    const assertBorrowedLease = async () => {
      if (!borrowedNativeLease) return;
      const current = await this.leases.read(projectId);
      if (!canBorrowNativeLyxLease(current, sessionId) || current.leaseId !== nativeLeaseId || current.dirty) {
        throw Object.assign(new Error("原生编辑会话占用已变化或存在未保存修改。"), { code: "LEASE_CHANGED", statusCode: 409 });
      }
    };
    if (!borrowedNativeLease) await this.leases.acquire(projectId, {
      owner: "sync",
      sessionId,
      purpose: "tex-to-lyx-adoption",
      baselineProvider: () => digestTextFile(project.canonicalLyxPath)
    });
    leaseHeld = !borrowedNativeLease;
    try {
      await assertBorrowedLease();
      const initial = await frozenState();
      candidate = initial.candidate;
      baselineCanonicalDigest = initial.canonicalDigest;
      await confinedWritePath(authoringRoot, canonicalRelative, "Canonical LyX");
      const excluded = new Set([canonicalRelative, candidate.metadata?.roundTripRootFile || project.rootTexFile, "report.json"]);
      const supportManifest = (await treeManifest(candidate.rootPath, { ignore: ["validation/"] }))
        .filter((item) => !excluded.has(item.path) && !isEpsProjectPath(item.path));
      const storedResourceMerge = candidate.metadata?.resourceMerge?.schemaVersion === 1
        ? candidate.metadata.resourceMerge
        : null;
      let activeResourceMerge = null;
      if (storedResourceMerge) {
        for (const item of storedResourceMerge.paths.filter((entry) => entry.candidate)) {
          await confinedWritePath(authoringRoot, item.path, `Candidate resource ${item.path}`);
        }
        activeResourceMerge = await this.#candidateResourceMergePlan(project, candidate);
        const activeResourceConflicts = await this.#texToLyxResourceConflicts(project, candidate, activeResourceMerge);
        const conflictsByPath = new Map(activeResourceConflicts.map((item) => [item.path, item]));
        const conflictPaths = new Set(conflictsByPath.keys());
        for (const filePath of Object.keys(normalizedResourceDecisions)) {
          if (!conflictPaths.has(filePath)) {
            throw Object.assign(new Error(`候选资源决策包含非冲突路径：${filePath}`), { code: "CONFLICT_DECISION_INVALID", statusCode: 400 });
          }
        }
        for (const filePath of conflictPaths) {
          if (!normalizedResourceDecisions[filePath]) {
            throw Object.assign(new Error(`候选资源冲突尚未选择处理方式：${filePath}`), {
              code: "TEX_TO_LYX_RESOURCE_CONFLICT",
              statusCode: 409,
              details: { candidateId, ...conflictsByPath.get(filePath) }
            });
          }
        }
        for (const item of activeResourceMerge.paths) {
          await confinedWritePath(authoringRoot, item.path, `Candidate resource ${item.path}`);
          if (item.candidate) {
            await confinedExistingPath(candidate.rootPath, path.join(candidate.rootPath, ...item.path.split("/")), `Candidate resource ${item.path}`);
          }
        }
      } else {
        for (const item of supportManifest) {
          await confinedExistingPath(candidate.rootPath, path.join(candidate.rootPath, item.path), `Candidate resource ${item.path}`);
          await confinedWritePath(authoringRoot, item.path, `Candidate resource ${item.path}`);
        }
      }
      this.reconciliationStatus.set(projectId, { status: "snapshotting", source: "tex-to-lyx-adopt", requestedDigest: candidate.candidateDigest, startedAt: new Date().toISOString() });
      await this.#setOperation(project, { status: "snapshotting", source: "tex-to-lyx-adopt", digest: candidate.candidateDigest, startedAt: new Date().toISOString() });
      preAdoptionRevision = await this.#ensureAuthoringRevision(project, baselineCanonicalDigest, { status: "pre-tex-to-lyx-adoption" });
      sourcePublishRevision = await this.#ensurePublishTreeRevision(project, candidate.sourcePublishDigest, { status: "tex-to-lyx-source" });
      const authoringBeforeBackup = await authoringSourceState(project);
      await mkdir(path.dirname(backupRoot), { recursive: true });
      await cp(authoringRoot, backupRoot, { recursive: true, errorOnExist: true, filter: authoringSourceFilter(project, { includeCanonical: true }) });
      const backupManifest = await treeManifest(backupRoot, { ignore: [".promotion-originals/"] });
      if (digestObject(backupManifest) !== authoringBeforeBackup.digest || await digestTextFile(backupCanonicalPath) !== baselineCanonicalDigest) {
        throw Object.assign(new Error("LyX 候选采纳前的完整备份未通过摘要核验。"), { code: "TEX_TO_LYX_BACKUP_INVALID", statusCode: 500 });
      }
      backupReady = true;

      if (storedResourceMerge) {
        for (const item of activeResourceMerge.paths) {
          let decision = item.status === "candidate-only" ? "keep-candidate" : null;
          if (item.status === "conflict") decision = normalizedResourceDecisions[item.path];
          if (!decision || decision === "keep-current") continue;
          const [currentEvidence, candidateEvidence] = await Promise.all([
            this.#readConflictSource(authoringRoot, item.path),
            this.#readConflictSource(candidate.rootPath, item.path)
          ]);
          if (!evidenceMatchesManifestEntry(currentEvidence, item.current)
            || !evidenceMatchesManifestEntry(candidateEvidence, item.candidate)) {
            throw Object.assign(new Error(`候选资源证据已经变化：${item.path}`), {
              code: "TEX_TO_LYX_RESOURCE_STATE_CHANGED",
              statusCode: 409,
              details: { path: item.path }
            });
          }
          const destination = await confinedWritePath(authoringRoot, item.path, `Candidate resource ${item.path}`);
          if (decision === "keep-candidate" && !item.candidate) {
            if (item.current) stagedFiles.push({ temporary: null, destination, relativePath: item.path, replacesExisting: true, delete: true, expectedDigest: null, expectedCurrentDigest: item.current.sha256 });
            continue;
          }
          await mkdir(path.dirname(destination), { recursive: true });
          const temporary = `${destination}.${candidateId}.candidate`;
          if (decision === "manual") {
            await writeFile(temporary, normalizedResourceManualText[item.path], "utf8");
          } else {
            const source = await confinedExistingPath(candidate.rootPath, path.join(candidate.rootPath, ...item.path.split("/")), `Candidate resource ${item.path}`);
            await copyFile(source, temporary);
          }
          const expectedDigest = decision === "manual" ? await sha256File(temporary) : item.candidate.sha256;
          if (await sha256File(temporary) !== expectedDigest) throw new Error(`Staged candidate resource failed its digest check: ${item.path}`);
          stagedFiles.push({ temporary, destination, relativePath: item.path, replacesExisting: Boolean(item.current), expectedDigest, expectedCurrentDigest: item.current?.sha256 || "absent" });
        }
      } else {
        for (const item of supportManifest) {
          const source = await confinedExistingPath(candidate.rootPath, path.join(candidate.rootPath, item.path), `Candidate resource ${item.path}`);
          const destination = await confinedWritePath(authoringRoot, item.path, `Candidate resource ${item.path}`);
          try {
            const existingDigest = await sha256File(destination);
            if (existingDigest !== item.sha256) {
              const decision = normalizedResourceDecisions[item.path];
              if (decision === "keep-current") continue;
              if (!new Set(["keep-candidate", "manual"]).has(decision)) {
                const [currentEvidence, candidateEvidence] = await Promise.all([
                  this.#readConflictSource(authoringRoot, item.path),
                  this.#readConflictSource(candidate.rootPath, item.path)
                ]);
                const normalizedCurrentEvidence = normalizedConflictSource(currentEvidence);
                const normalizedCandidateEvidence = normalizedConflictSource(candidateEvidence);
                const reviewable = !normalizedCurrentEvidence.unavailable && !normalizedCandidateEvidence.unavailable
                  && CONFLICT_REVIEW_TEXT_EXTENSIONS.has(path.extname(item.path).toLowerCase());
                throw Object.assign(new Error(`候选资源会覆盖不同内容：${item.path}`), {
                  code: "TEX_TO_LYX_RESOURCE_CONFLICT",
                  statusCode: 409,
                  details: {
                    path: item.path,
                    currentDigest: existingDigest,
                    candidateDigest: item.sha256,
                    candidateId,
                    current: normalizedCurrentEvidence,
                    candidate: normalizedCandidateEvidence,
                    reviewable,
                    reviewItems: reviewable ? localTransferReviewItems(item.path, normalizedCurrentEvidence.content, normalizedCandidateEvidence.content) : []
                  }
                });
              }
              const temporary = `${destination}.${candidateId}.candidate`;
              if (decision === "manual") await writeFile(temporary, normalizedResourceManualText[item.path], "utf8");
              else await copyFile(source, temporary);
              const expectedDigest = decision === "manual" ? await sha256File(temporary) : item.sha256;
              if (await sha256File(temporary) !== expectedDigest) throw new Error(`Staged candidate resource failed its digest check: ${item.path}`);
              stagedFiles.push({ temporary, destination, relativePath: item.path, replacesExisting: true, expectedDigest, expectedCurrentDigest: existingDigest });
            }
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
            await mkdir(path.dirname(destination), { recursive: true });
            await confinedWritePath(authoringRoot, item.path, `Candidate resource ${item.path}`);
            const temporary = `${destination}.${candidateId}.candidate`;
            await copyFile(source, temporary);
            if (await sha256File(temporary) !== item.sha256) throw new Error(`Staged candidate resource failed its digest check: ${item.path}`);
            stagedFiles.push({ temporary, destination, relativePath: item.path, replacesExisting: false, expectedDigest: item.sha256, expectedCurrentDigest: "absent" });
          }
        }
      }

      canonicalTemporary = `${project.canonicalLyxPath}.${candidateId}.candidate`;
      await copyFile(candidate.lyxPath, canonicalTemporary);
      if (await sha256File(canonicalTemporary) !== candidate.candidateDigest) throw new Error("Staged LyX candidate failed its digest check.");
      const ignoredTemporaryPaths = [canonicalTemporary, ...stagedFiles.filter((item) => item.temporary).map((item) => item.temporary)]
        .map((filePath) => path.relative(authoringRoot, filePath).split(path.sep).join("/"));
      await assertBorrowedLease();
      candidate = (await frozenState(ignoredTemporaryPaths)).candidate;
      if (activeResourceMerge) {
        const finalResourceMerge = await this.#candidateResourceMergePlan(project, candidate, {
          currentExcludedPaths: ignoredTemporaryPaths
        });
        if (finalResourceMerge.baselineDigest !== activeResourceMerge.baselineDigest
          || finalResourceMerge.currentDigest !== activeResourceMerge.currentDigest
          || finalResourceMerge.candidateDigest !== activeResourceMerge.candidateDigest) {
          throw Object.assign(new Error("处理候选期间本地项目资源已经变化，请重新检查冲突。"), {
            code: "TEX_TO_LYX_RESOURCE_STATE_CHANGED",
            statusCode: 409
          });
        }
      }
      await assertLiveSyncSource?.();
      for (const item of stagedFiles) {
        await confinedWritePath(authoringRoot, item.relativePath, `Candidate resource ${item.relativePath}`);
        const rollbackPath = path.join(backupRoot, ".promotion-originals", ...item.relativePath.split("/"));
        if (item.delete) {
          await removeFileWithDigestCas({ targetPath: item.destination, expectedCurrentDigest: item.expectedCurrentDigest, backupPath: rollbackPath });
          deletedFiles.push({ filePath: item.destination, replacementDigest: null, backupPath: rollbackPath, backupDigest: item.expectedCurrentDigest });
        } else {
          const installed = await installFileWithDigestCas({
            targetPath: item.destination,
            stagedPath: item.temporary,
            expectedCurrentDigest: item.expectedCurrentDigest,
            desiredDigest: item.expectedDigest,
            backupPath: item.replacesExisting ? rollbackPath : null
          });
          // Record ownership immediately: cleanup itself can fail, and the
          // installed resource must still be included in rollback in that case.
          if (item.replacesExisting) replacedFiles.push({ filePath: item.destination, replacementDigest: item.expectedDigest, backupPath: installed.backupPath, backupDigest: item.expectedCurrentDigest });
          else createdFiles.push({ filePath: item.destination, replacementDigest: item.expectedDigest });
          await rm(item.temporary, { force: true });
          item.temporary = null;
        }
      }
      if (await digestTextFile(project.canonicalLyxPath) !== baselineCanonicalDigest) {
        throw Object.assign(new Error("LyX 文档在候选提交前发生变化，采纳已停止。"), { code: "TEX_TO_LYX_CANONICAL_CHANGED", statusCode: 409 });
      }
      if (candidate.metadata?.syncMergeProof) {
        const installedResources = resourceManifest(await treeManifest(authoringRoot), project, {
          excludedPaths: [path.relative(authoringRoot, canonicalTemporary).split(path.sep).join("/")]
        });
        if (digestObject(installedResources) !== candidate.metadata.resourceMerge.candidateDigest) {
          throw Object.assign(new Error("提交前资源与第一轮合并稿不一致，已停止并恢复原文件。"), { code: "TEX_TO_LYX_RESOURCE_STATE_CHANGED", statusCode: 409 });
        }
      }
      await confinedWritePath(authoringRoot, canonicalRelative, "Canonical LyX");
      await assertBorrowedLease();
      await installFileWithDigestCas({
        targetPath: project.canonicalLyxPath,
        stagedPath: canonicalTemporary,
        expectedCurrentDigest: baselineCanonicalDigest,
        desiredDigest: candidate.candidateDigest,
        backupPath: canonicalRollbackPath
      });
      // The canonical file is owned as soon as CAS succeeds, even if removing
      // the staging file subsequently fails.
      canonicalReplaced = true;
      await rm(canonicalTemporary, { force: true });
      canonicalTemporary = null;
      adoptedDigest = await digestTextFile(project.canonicalLyxPath);
      if (adoptedDigest !== candidate.candidateDigest) throw new Error("Adopted LyX candidate failed its digest check.");

      const adoptionProvenance = {
        candidateId,
        sourcePublishDigest: candidate.sourcePublishDigest,
        sourcePublishRevisionId: sourcePublishRevision?.revisionId || null
      };
      const adoptedAuthoringRevision = await this.#ensureAuthoringRevision(project, adoptedDigest, {
        status: "tex-to-lyx-adopted",
        texToLyxAdoption: adoptionProvenance
      });
      const adoptedAuthoringSourceTree = await authoringSourceState(project);
      adopted = await this.candidates.update(projectId, candidateId, {
        state: "adopted",
        adoptedAt: new Date().toISOString(),
        backupRoot,
        adoptedDigest,
        adoptedSupportFiles: [...createdFiles, ...replacedFiles, ...deletedFiles].map((item) => path.relative(authoringRoot, item.filePath).split(path.sep).join("/")),
        resourceDecisions: normalizedResourceDecisions,
        metadata: {
          ...(candidate.metadata || {}),
          canonicalReviewAcceptance: { digest: canonicalReviewDigest, decisions: canonicalReviewDecisions, acceptedAt: new Date().toISOString() },
          adoptedAuthoringRevisionId: adoptedAuthoringRevision.revisionId,
          adoptedAuthoringSourceTreeDigest: adoptedAuthoringSourceTree.digest,
          sourcePublishRevisionId: sourcePublishRevision?.revisionId || null
        }
      });
      if (project.initialLyxReviewRequired) {
        await this.registry.update(projectId, { initialLyxReviewRequired: false });
      }
      await updateSyncWorkflow(project, { pending: null, publishedBaseline: null });
    } catch (error) {
      const rollbackErrors = [];
      if (canonicalTemporary) await rm(canonicalTemporary, { force: true }).catch((rollbackError) => rollbackErrors.push(rollbackError));
      for (const item of stagedFiles) {
        if (item.temporary) await rm(item.temporary, { force: true }).catch((rollbackError) => rollbackErrors.push(rollbackError));
      }
      if (canonicalReplaced && backupReady) {
        try {
          await restoreFileIfOwned({
            targetPath: project.canonicalLyxPath,
            replacementDigest: candidate.candidateDigest,
            backupPath: canonicalRollbackPath,
            backupDigest: baselineCanonicalDigest
          });
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      for (const item of [...replacedFiles, ...deletedFiles].reverse()) {
        try {
          await restoreFileIfOwned({
            targetPath: item.filePath,
            replacementDigest: item.replacementDigest,
            backupPath: item.backupPath,
            backupDigest: item.backupDigest
          });
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      for (const item of createdFiles.reverse()) {
        await removeCreatedFileIfOwned({ targetPath: item.filePath, replacementDigest: item.replacementDigest })
          .catch((rollbackError) => rollbackErrors.push(rollbackError));
      }
      try {
        const currentCandidate = await this.candidates.get(projectId, candidateId);
        if (currentCandidate.state === "adopted") {
          await this.candidates.update(projectId, candidateId, {
            state: candidate.state,
            adoptedAt: candidate.adoptedAt || null,
            backupRoot: candidate.backupRoot || null,
            adoptedDigest: candidate.adoptedDigest || null,
            adoptedSupportFiles: candidate.adoptedSupportFiles || [],
            resourceDecisions: candidate.resourceDecisions || {},
            metadata: candidate.metadata || {}
          });
        }
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
      try {
        const latestAuthoring = await this.revisions.latest(projectId, "authoring");
        if (preAdoptionRevision && latestAuthoring?.digest === candidate.candidateDigest && latestAuthoring.revisionId !== preAdoptionRevision.revisionId) {
          await this.revisions.supersede(projectId, latestAuthoring.revisionId, preAdoptionRevision.revisionId);
        }
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
      if (leaseHeld) {
        await this.leases.release(projectId, { owner: "sync", sessionId, discardDirty: true })
          .then(() => { leaseHeld = false; })
          .catch((rollbackError) => rollbackErrors.push(rollbackError));
      }
      this.reconciliationStatus.set(projectId, { status: "error", source: "tex-to-lyx-adopt", message: error.message, log: error.log || "", completedAt: new Date().toISOString() });
      await this.#setOperation(project, { status: "error", source: "tex-to-lyx-adopt", digest: candidate.candidateDigest, message: error.message, completedAt: new Date().toISOString() }).catch(() => {});
      if (rollbackErrors.length) {
        throw Object.assign(new Error(`LyX 候选采纳失败，自动回滚未完整完成；完整备份保留在 ${backupRoot}`), {
          code: "TEX_TO_LYX_ROLLBACK_FAILED",
          statusCode: 500,
          cause: error,
          details: { backupRoot, errors: rollbackErrors.map((rollbackError) => rollbackError.message) }
        });
      }
      throw error;
    }

    let leaseWarning = null;
    try {
      if (leaseHeld) {
        await this.leases.update(projectId, { owner: "sync", sessionId, dirty: false, baselineDigest: adoptedDigest });
        await this.leases.release(projectId, { owner: "sync", sessionId });
        leaseHeld = false;
      }
    } catch (error) {
      leaseWarning = error.message;
      if (leaseHeld) {
        await this.leases.release(projectId, { owner: "sync", sessionId, discardDirty: true })
          .then(() => { leaseHeld = false; })
          .catch(() => {});
      }
    }

    let build = null;
    if (rebuild) {
      try {
        build = await this.requestAuthoringBuild(projectId, { sessionId });
      } catch (error) {
        build = { status: "error", message: error.message, log: error.log || "" };
      }
    }
    const operationMessage = build?.status === "error"
      ? "LyX 候选已采纳，但重新编译失败。"
      : leaseWarning
        ? "LyX 候选已采纳，但独占状态释放需要检查。"
        : "LyX 候选已采纳并保留采纳前备份。";
    await this.#setOperation(project, { status: "complete", source: "tex-to-lyx-adopt", digest: adoptedDigest, message: operationMessage, completedAt: new Date().toISOString() }).catch(() => {});
    this.reconciliationStatus.set(projectId, build?.status === "error" || leaseWarning
      ? { status: "error", source: "tex-to-lyx-adopt", message: operationMessage, log: build?.log || leaseWarning || "", completedAt: new Date().toISOString() }
      : { status: "ready", source: "tex-to-lyx-adopt", message: "LyX 候选已采纳。", completedAt: new Date().toISOString() });
    return {
      status: build?.status === "error" ? "adopted-with-build-error" : leaseWarning ? "adopted-with-lease-warning" : "adopted",
      candidate: candidateView(adopted),
      build,
      leaseWarning
    };
  }

  async recordRemoteSnapshot(projectId, { digest, rootPath = null, archivePath = null, pdfPath = null, reproducePdf = false, metadata = {} }) {
    const project = await this.registry.get(projectId);
    const snapshotStage = path.join(project.stagingRoot, `remote-snapshot-${randomUUID()}`);
    const snapshotRoot = project.remoteSnapshotRoot || path.join(project.revisionsRoot, "remote-snapshots");
    const immutablePath = path.join(snapshotRoot, revisionSlug(digest));
    await mkdir(snapshotStage, { recursive: true });
    try {
      let immutableRootPath = null;
      let immutablePdfPath = null;
      let stagedTreePath = null;
      let nextMetadata = { ...metadata };
      if (rootPath) {
        stagedTreePath = path.join(snapshotStage, "tree");
        await cp(path.resolve(rootPath), stagedTreePath, { recursive: true, errorOnExist: true });
        immutableRootPath = path.join(immutablePath, "tree");
      }
      if (archivePath) {
        const contentArchive = await readContentArchive(archivePath);
        if (contentArchive) {
          nextMetadata.remoteArchivePath = path.resolve(archivePath);
          if (!stagedTreePath) {
            stagedTreePath = path.join(snapshotStage, "tree");
            await contentArchive.store.materialize(contentArchive.manifest, stagedTreePath, { immutable: true });
            immutableRootPath = path.join(immutablePath, "tree");
          }
        } else {
          await copyFile(path.resolve(archivePath), path.join(snapshotStage, "snapshot.zip"));
          nextMetadata.remoteArchivePath = path.join(immutablePath, "snapshot.zip");
        }
        if (!stagedTreePath && typeof this.overleafAuthority.extractSnapshot === "function") {
          const extractedTreePath = path.join(snapshotStage, "tree");
          try {
            await this.overleafAuthority.extractSnapshot(project, path.resolve(archivePath), extractedTreePath);
            stagedTreePath = extractedTreePath;
            immutableRootPath = path.join(immutablePath, "tree");
            nextMetadata.remoteTreeExtracted = true;
          } catch (error) {
            await rm(extractedTreePath, { recursive: true, force: true });
            nextMetadata.remoteTreeExtracted = false;
            nextMetadata.remoteTreeExtractionError = error.message;
          }
        }
      }
      if (pdfPath) {
        await copyFile(path.resolve(pdfPath), path.join(snapshotStage, "remote.pdf"));
        immutablePdfPath = path.join(immutablePath, "remote.pdf");
        nextMetadata.remotePdfStatus = nextMetadata.remotePdfStatus || "same-snapshot-archived";
        nextMetadata.remotePdfProvenance = "overleaf-authority";
      } else if (reproducePdf && stagedTreePath) {
        const compileSettings = nextMetadata.compileSettings || {};
        const rootTexFile = normalizeRelativeTexPath(compileSettings.rootDocPath || project.rootTexFile);
        const engine = ["pdflatex", "xelatex", "lualatex"].includes(compileSettings.compiler) ? compileSettings.compiler : project.engine;
        const buildStage = path.join(project.stagingRoot, `remote-build-${randomUUID()}`);
        try {
          await access(path.join(stagedTreePath, ...rootTexFile.split("/")));
          const execution = await this.texFactory(project).compile({ sourceRoot: stagedTreePath, rootTexFile, engine, outputDirectory: buildStage });
          await copyFile(execution.pdfPath, path.join(snapshotStage, "remote.pdf"));
          immutablePdfPath = path.join(immutablePath, "remote.pdf");
          nextMetadata.remotePdfStatus = "locally-reproduced-from-remote-snapshot";
          nextMetadata.remotePdfProvenance = "local-texlive";
          nextMetadata.remotePdfEngine = engine;
          nextMetadata.remotePdfRootFile = rootTexFile;
          nextMetadata.remotePdfLog = execution.log || "";
        } catch (error) {
          nextMetadata.remotePdfStatus = "local-reproduction-failed";
          nextMetadata.remotePdfProvenance = "local-texlive";
          nextMetadata.remotePdfError = error.message;
        } finally {
          await rm(buildStage, { recursive: true, force: true });
        }
      }
      nextMetadata.remoteTreeExtracted = Boolean(immutableRootPath?.endsWith(`${path.sep}tree`));
      await mkdir(path.dirname(immutablePath), { recursive: true });
      await rename(snapshotStage, immutablePath);
      return await this.revisions.record({
        projectId,
        layer: "remote",
        digest,
        rootPath: immutableRootPath,
        pdfPath: immutablePdfPath,
        metadata: { ...nextMetadata, archivedLocally: true }
      });
    } finally {
      await rm(snapshotStage, { recursive: true, force: true });
    }
  }

  async refreshRemoteMetadata(projectId) {
    const project = await this.registry.get(projectId);
    const snapshot = await this.overleafState.inspect({ publishRoot: project.publishRoot });
    const latest = await this.revisions.latest(projectId, "remote");
    let revision = latest?.metadata?.archivedLocally === true
      && latest.digest === snapshot.digest
      && Boolean(latest.pdfPath) === Boolean(snapshot.pdfPath)
      ? latest
      : await this.recordRemoteSnapshot(projectId, { ...snapshot, reproducePdf: false });
    const readableTree = revision?.rootPath
      ? await this.sourceBrowser.list(revision.rootPath).then((files) => files.length > 0, () => false)
      : false;
    if (!readableTree && revision && typeof this.overleafAuthority.extractSnapshot === "function") {
      const archiveCandidates = [
        revision.metadata?.remoteArchivePath,
        revision.rootPath ? path.join(revision.rootPath, "snapshot.zip") : null,
        revision.rootPath ? path.join(path.dirname(revision.rootPath), "snapshot.zip") : null
      ].filter(Boolean);
      let retainedArchive = null;
      for (const candidate of archiveCandidates) {
        if (await access(candidate).then(() => true, () => false)) {
          retainedArchive = candidate;
          break;
        }
      }
      if (retainedArchive) {
        const replacement = await this.recordRemoteSnapshot(projectId, {
          digest: revision.digest,
          archivePath: retainedArchive,
          pdfPath: revision.pdfPath,
          reproducePdf: false,
          metadata: { ...revision.metadata, repairedFromRevisionId: revision.revisionId }
        });
        await this.revisions.supersede(projectId, revision.revisionId, replacement.revisionId);
        revision = replacement;
      }
    }
    await this.#migrateLegacyRemoteRecords(projectId);
    this.remoteMetadataStatus.set(projectId, { status: "ready", checkedAt: new Date().toISOString(), remotePdfCaptured: Boolean(revision.pdfPath) });
    return revision;
  }

  async listConflicts(projectId, { status = "open" } = {}) {
    const project = await this.registry.get(projectId);
    if (status === "open") return this.#activeLocalConflicts(project);
    return this.conflicts.list(projectId, { status });
  }

  async listRevisions(projectId, { layer = null, limit = 100 } = {}) {
    await this.registry.get(projectId);
    if (layer) return (await this.revisions.list(projectId, { layer, limit })).map(revisionView);
    // Figure Inspector generations are implementation-private preview
    // artifacts. Do not let frequent parameter edits crowd ordinary document
    // history out of the bounded Dashboard list.
    const boundedLimit = Math.max(1, Math.min(Number(limit) || 100, 1000));
    return (await this.revisions.listAll(projectId))
      .filter((revision) => revision.layer !== "figure-preview")
      .slice(0, boundedLimit)
      .map(revisionView);
  }

  async compareRevisions(projectId, revisionId, againstRevisionId) {
    await this.registry.get(projectId);
    const [from, to] = await Promise.all([
      this.revisions.get(projectId, revisionId),
      this.revisions.get(projectId, againstRevisionId)
    ]);
    if (from.layer !== "authoring" || to.layer !== "authoring") throw new Error("LyX comparison requires two authoring revisions.");
    const [fromText, toText] = await Promise.all([
      readFile(this.#authoringSnapshotFile(from), "utf8"),
      readFile(this.#authoringSnapshotFile(to), "utf8")
    ]);
    const changes = diffLines(fromText, toText);
    let addedLines = 0;
    let removedLines = 0;
    let emitted = 0;
    const chunks = [];
    for (const change of changes) {
      const count = change.count || change.value.split(/\r?\n/).length;
      if (change.added) addedLines += count;
      if (change.removed) removedLines += count;
      if (!change.added && !change.removed) continue;
      const remaining = Math.max(0, 200000 - emitted);
      if (!remaining) break;
      const value = change.value.slice(0, remaining);
      emitted += value.length;
      chunks.push({ type: change.added ? "added" : "removed", count, value, truncated: value.length !== change.value.length });
    }
    const contentLimit = 400000;
    return {
      from: revisionView(from),
      to: revisionView(to),
      addedLines,
      removedLines,
      chunks,
      truncated: emitted >= 200000,
      fromContent: fromText.slice(0, contentLimit),
      toContent: toText.slice(0, contentLimit),
      contentTruncated: fromText.length > contentLimit || toText.length > contentLimit
    };
  }

  async restoreAuthoring(projectId, { revisionId, expectedCurrentDigest, sessionId, rebuild = false }) {
    const project = await this.registry.get(projectId);
    const openConflicts = await this.#activeLocalConflicts(project);
    if (openConflicts.length) throw Object.assign(new Error("请先在冲突工作室中处理当前冲突。"), {
      code: "CONFLICTS_BLOCK_RESTORE",
      statusCode: 409,
      details: { conflictId: openConflicts[0].conflictId }
    });
    const revision = await this.revisions.get(projectId, revisionId);
    const lease = await this.leases.acquire(projectId, {
      owner: "human",
      sessionId,
      purpose: "authoring-restore",
      baselineProvider: () => digestTextFile(project.canonicalLyxPath)
    });
    let replacement;
    try {
      replacement = await this.#replaceCanonicalFromRevision(project, revision, expectedCurrentDigest);
    } finally {
      await this.leases.release(projectId, { owner: "human", sessionId, discardDirty: true }).catch(() => {});
    }
    const build = rebuild ? await this.requestAuthoringBuild(projectId) : null;
    return { restored: revisionView(revision), previousDigest: lease.baselineDigest, ...replacement, build };
  }

  async #readConflictSource(rootPath, filePath) {
    if (!rootPath) return { exists: false, content: "", digest: null, size: 0 };
    try {
      return { exists: true, ...(await this.sourceBrowser.read(rootPath, filePath)) };
    } catch (error) {
      if (error.code === "ENOENT") return { exists: false, content: "", digest: null, size: 0 };
      if (CONFLICT_REVIEW_TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
        try {
          const target = await confinedExistingPath(rootPath, path.resolve(rootPath, ...String(filePath).split(/[\\/]+/)), `Conflict evidence ${filePath}`);
          const info = await lstat(target);
          if (!info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024) throw error;
          const bytes = await readFile(target);
          if (bytes.includes(0)) throw error;
          return { exists: true, path: filePath, size: info.size, content: bytes.toString("utf8"), digest: await sha256File(target) };
        } catch (fallbackError) {
          if (fallbackError.code === "ENOENT") return { exists: false, content: "", digest: null, size: 0 };
        }
      }
      return { exists: false, unavailable: true, message: error.message, content: "", digest: null, size: 0 };
    }
  }

  async #localTransferConflictWorkshop(project, conflict, revisions) {
    const projectTree = await digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE });
    const treeConflicts = [];
    for (const filePath of conflict.paths || []) {
      const [baseline, current, candidate] = await Promise.all([
        this.#readConflictSource(revisions.baseline?.rootPath, filePath),
        this.#readConflictSource(project.publishRoot, filePath),
        this.#readConflictSource(revisions.candidate?.rootPath, filePath)
      ]);
      const normalizedBaseline = normalizedConflictSource(baseline);
      const normalizedCurrent = normalizedConflictSource(current);
      const normalizedCandidate = normalizedConflictSource(candidate);
      const reviewable = normalizedCurrent.exists && normalizedCandidate.exists && !normalizedCurrent.unavailable && !normalizedCandidate.unavailable
        && MANUAL_MERGE_TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase());
      const analysis = !conflict.details?.incomingReviewPaths?.includes(filePath) && reviewable && normalizedBaseline.exists && /\.(tex|ltx)$/i.test(filePath)
        ? mergeLatexThreeWay({ filePath, baseline: normalizedBaseline.content, local: normalizedCurrent.content, remote: normalizedCandidate.content }) : null;
      treeConflicts.push({
        path: filePath,
        baseline: normalizedBaseline,
        current: normalizedCurrent,
        candidate: normalizedCandidate,
        reviewable,
        mergeDraftText: analysis?.draftText ?? analysis?.text,
        autoMerged: analysis?.clean === true,
        reviewItems: analysis ? analysis.reviewItems : reviewable ? localTransferReviewItems(filePath, normalizedCurrent.content, normalizedCandidate.content) : []
      });
    }
    return {
      currentChanged: projectTree.digest !== conflict.currentDigest,
      currentDigest: projectTree.digest,
      expectedCurrentDigest: conflict.currentDigest,
      baselineProof: conflict.details?.baselineProof || null,
      paths: treeConflicts
    };
  }

  async conflictWorkshop(projectId, conflictId) {
    const project = await this.registry.get(projectId);
    const conflict = await this.conflicts.get(projectId, conflictId);
    const revisionRecords = {};
    const revisions = {};
    for (const [name, revisionId] of Object.entries({
      baseline: conflict.baselineRevisionId,
      current: conflict.currentRevisionId,
      candidate: conflict.candidateRevisionId
    })) {
      revisionRecords[name] = revisionId ? await this.revisions.get(projectId, revisionId) : null;
      revisions[name] = revisionView(revisionRecords[name]);
    }
    if (conflict.kind === "lyx-to-local-transfer") {
      return {
        conflict,
        revisions,
        comparison: null,
        treeMerge: await this.#localTransferConflictWorkshop(project, conflict, revisionRecords)
      };
    }
    let comparison = null;
    if (conflict.baselineRevisionId && conflict.currentRevisionId) {
      comparison = await this.compareRevisions(projectId, conflict.baselineRevisionId, conflict.currentRevisionId).catch((error) => ({ unavailable: true, message: error.message }));
    }
    const filePath = conflict.paths?.[0] || "main.lyx";
    const [baselineSource, currentSource, candidateSource] = await Promise.all([
      this.#readConflictSource(revisionRecords.baseline?.rootPath, filePath),
      this.#readConflictSource(revisionRecords.current?.rootPath, filePath),
      this.#readConflictSource(revisionRecords.candidate?.rootPath, filePath)
    ]);
    const hasCandidate = Boolean(revisionRecords.candidate);
    const normalizedBaseline = normalizedConflictSource(baselineSource);
    const normalizedCurrent = normalizedConflictSource(currentSource);
    const normalizedCandidate = normalizedConflictSource(candidateSource);
    const leftSource = hasCandidate ? normalizedCurrent : normalizedBaseline;
    const rightSource = hasCandidate ? normalizedCandidate : normalizedCurrent;
    const reviewable = !leftSource.unavailable && !rightSource.unavailable && leftSource.exists && rightSource.exists;
    return {
      conflict,
      revisions,
      comparison,
      canonicalReview: {
        path: filePath,
        baseline: normalizedBaseline,
        current: leftSource,
        candidate: rightSource,
        reviewable,
        reviewItems: reviewable ? localTransferReviewItems(filePath, leftSource.content, rightSource.content) : [],
        leftLabel: hasCandidate ? "当前 LyX" : "共同版本",
        rightLabel: hasCandidate ? "候选 LyX" : "当前 LyX",
        leftResolution: hasCandidate ? "accept-current" : "restore-baseline",
        rightResolution: hasCandidate ? "accept-candidate" : "accept-current",
        leftDisabled: hasCandidate ? !revisionRecords.current : !revisionRecords.baseline,
        rightDisabled: hasCandidate ? !revisionRecords.candidate : !revisionRecords.current,
        showBaseline: hasCandidate
      }
    };
  }

  async #resolveLocalTransferConflict(project, conflict, {
    decisions,
    manualText = {},
    reviewDecisions = [],
    expectedCurrentDigest,
    sessionId
  }) {
    if (!sessionId) throw Object.assign(new Error("冲突处理必须绑定当前 Dashboard 会话。"), { code: "SESSION_REQUIRED", statusCode: 401 });
    const conflictPaths = new Set(conflict.paths || []);
    const requestedDecisions = decisions && typeof decisions === "object" ? decisions : {};
    const allowedDecisions = new Set(["keep-local", "keep-candidate", "delete", "manual", "review-items"]);
    if (!Array.isArray(reviewDecisions)) throw Object.assign(new Error("逐项冲突决定格式无效。"), { code: "CONFLICT_REVIEW_DECISION_INVALID", statusCode: 400 });
    for (const filePath of Object.keys(requestedDecisions)) {
      if (!conflictPaths.has(filePath)) throw Object.assign(new Error(`冲突决策包含未知路径：${filePath}`), { code: "CONFLICT_DECISION_INVALID", statusCode: 400 });
    }
    for (const filePath of conflictPaths) {
      const decision = requestedDecisions[filePath];
      if (!allowedDecisions.has(decision)) throw Object.assign(new Error(`冲突路径尚未选择处理方式：${filePath}`), { code: "CONFLICT_DECISION_REQUIRED", statusCode: 400 });
      if (decision === "manual" && !MANUAL_MERGE_TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
        throw Object.assign(new Error(`二进制资源不能使用文本手工合并：${filePath}`), { code: "CONFLICT_DECISION_INVALID", statusCode: 400 });
      }
      if (decision === "manual" && typeof manualText[filePath] !== "string") {
        throw Object.assign(new Error(`手工合并内容缺失：${filePath}`), { code: "CONFLICT_MANUAL_TEXT_REQUIRED", statusCode: 400 });
      }
      if (decision === "review-items" && !MANUAL_MERGE_TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
        throw Object.assign(new Error(`二进制资源不能使用逐项文本合并：${filePath}`), { code: "CONFLICT_DECISION_INVALID", statusCode: 400 });
      }
    }
    for (const item of reviewDecisions) {
      if (!item || typeof item !== "object" || !conflictPaths.has(item.path) || requestedDecisions[item.path] !== "review-items") {
        throw Object.assign(new Error(`逐项冲突决定包含未知路径：${item?.path || "(empty)"}`), { code: "CONFLICT_REVIEW_DECISION_INVALID", statusCode: 400 });
      }
    }

    const currentTree = await digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE });
    if (!expectedCurrentDigest || expectedCurrentDigest !== conflict.currentDigest || currentTree.digest !== conflict.currentDigest) {
      throw Object.assign(new Error("本地 TeX 在冲突生成后已经变化，请重新执行传输并审阅新的冲突。"), {
        code: "SOURCE_DIGEST_MISMATCH",
        statusCode: 409,
        details: { conflictId: conflict.conflictId, expectedDigest: conflict.currentDigest, currentDigest: currentTree.digest }
      });
    }

    const [baselineRevision, candidateRevision] = await Promise.all([
      this.revisions.get(project.projectId, conflict.baselineRevisionId),
      this.revisions.get(project.projectId, conflict.candidateRevisionId)
    ]);
    const [baselineTree, candidateTree] = await Promise.all([
      digestTree(baselineRevision.rootPath).catch(() => null),
      digestTree(candidateRevision.rootPath).catch(() => null)
    ]);
    if (baselineTree?.digest !== conflict.baselineDigest || candidateTree?.digest !== conflict.candidateDigest) {
      throw Object.assign(new Error("冲突引用的不可变版本无法通过摘要核验。"), { code: "CONFLICT_REVISION_UNAVAILABLE", statusCode: 409 });
    }
    assertLatexRoundtripSafety(
      await auditProjectLatexRoundtripSafety(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE }),
      "当前 Overleaf 本地副本已含反斜杠转义污染，必须先恢复后才能应用冲突。"
    );
    assertLatexRoundtripSafety(
      await auditProjectLatexRoundtripSafety(candidateRevision.rootPath),
      "最新 LyX 导出候选含反斜杠转义污染，禁止将其用于冲突合并。"
    );

    const adapterDecisions = {};
    const adapterManualText = { ...manualText };
    for (const [filePath, decision] of Object.entries(requestedDecisions)) {
      if (decision !== "review-items") {
        adapterDecisions[filePath] = decision === "keep-candidate" ? "keep-remote" : decision;
        continue;
      }
      const [currentSource, candidateSource, baselineSource] = await Promise.all([
        this.#readConflictSource(project.publishRoot, filePath),
        this.#readConflictSource(candidateRevision.rootPath, filePath),
        this.#readConflictSource(baselineRevision.rootPath, filePath)
      ]);
      if (!currentSource.exists || !candidateSource.exists || currentSource.unavailable || candidateSource.unavailable) {
        throw Object.assign(new Error(`逐项冲突证据不可用：${filePath}`), { code: "CONFLICT_REVIEW_EVIDENCE_UNAVAILABLE", statusCode: 409 });
      }
      const currentItems = localTransferReviewItems(filePath, currentSource.content, candidateSource.content);
      const analysis = !conflict.details?.incomingReviewPaths?.includes(filePath) && baselineSource.exists && /\.(tex|ltx)$/i.test(filePath)
        ? mergeLatexThreeWay({ filePath, baseline: baselineSource.content, local: currentSource.content, remote: candidateSource.content }) : null;
      adapterManualText[filePath] = analysis ? resolveLatexThreeWayReview(analysis, reviewDecisions.filter((item) => item.path === filePath)) : resolveLocalTransferReviewItems(
        currentSource.content,
        currentItems,
        reviewDecisions.filter((item) => item.path === filePath)
      );
      adapterDecisions[filePath] = "manual";
    }
    // main.lyx is the frozen canonical source represented by the successfully
    // audited LyX export. It is not an independently mergeable binary file,
    // including when this second reconciliation follows reviewed TeX conflicts.
    adapterDecisions[normalizeRelativeProjectPath(path.basename(project.canonicalLyxPath))] = "keep-remote";
    for (const [filePath, content] of Object.entries(adapterManualText)) {
      if (!isLatexRoundtripSourcePath(filePath)) continue;
      assertLatexRoundtripSafety(
        auditLatexRoundtripSafety(content, { filePath }),
        `冲突合并稿 ${filePath} 含重复 textbackslash 转义，禁止应用。`
      );
    }
    const manualBytes = Object.values(adapterManualText).reduce((total, content) => total + Buffer.byteLength(String(content), "utf8"), 0);
    if (manualBytes > 4 * 1024 * 1024) throw Object.assign(new Error("手工合并内容总计不得超过 4 MiB。"), { code: "CONFLICT_MANUAL_TEXT_TOO_LARGE", statusCode: 413 });
    const leaseSessionId = `local-conflict-${randomUUID()}`;
    await this.leases.acquire(project.projectId, {
      owner: "conflict",
      sessionId: leaseSessionId,
      baselineProvider: () => digestTextFile(project.canonicalLyxPath)
    });
    let reconciled;
    try {
      reconciled = await this.overleafAuthority.reconcileLocalTree(project, {
        baselineRoot: baselineRevision.rootPath,
        incomingRoot: candidateRevision.rootPath,
        message: `Resolve LyX to local TeX conflict ${conflict.conflictId}`,
        decisions: adapterDecisions,
        manualText: adapterManualText,
        incomingReviewPaths: conflict.details?.incomingReviewPaths || []
      });
      if (reconciled.status !== "applied") {
        throw Object.assign(new Error("冲突决策未覆盖当前三方差异，请重新载入冲突窗口。"), {
          code: "CONFLICT_DECISION_REQUIRED",
          statusCode: 409,
          details: { conflictId: conflict.conflictId, paths: reconciled.conflicts?.map((item) => item.path) || [] }
        });
      }
      reconciled = { ...reconciled, ignoredLyxArtifacts: await listIgnoredPublishLyxArtifacts(project) };
      await this.#assertPublishTreeSafeForWriteback(project);
      await this.conflicts.resolve(project.projectId, conflict.conflictId, {
        resolution: "merge-tree",
        decisions: requestedDecisions,
        reviewDecisions: reviewDecisions.map(({ path: filePath, reviewId, choice }) => ({ path: filePath, reviewId, choice }))
      });
    } finally {
      await this.finishLease(project.projectId, { owner: "conflict", sessionId: leaseSessionId, discardDirty: true }).catch(() => {});
    }
    // The merged local tree is only an intermediate branch. A concurrent
    // Overleaf update may add resources referenced by the selected TeX, so it
    // must not be compiled until the continuation has pulled the complete
    // remote tree.
    const requiresCanonicalReview = Boolean(conflict.details?.incomingReviewPaths?.length)
      && (await synchronizedTreeDifferences(candidateRevision.rootPath, project.publishRoot)).length > 0;
    return { status: "ready", resolved: true, reconciled, compiled: null, requiresCanonicalReview };
  }

  async resolveConflict(projectId, conflictId, { resolution, expectedCurrentDigest = null, rebuild = false, sessionId, decisions = null, manualText = {}, reviewDecisions = [], manualContent = null }) {
    const project = await this.registry.get(projectId);
    const conflict = await this.conflicts.get(projectId, conflictId);
    if (conflict.status !== "open") throw new Error("Conflict is already resolved.");
    if (conflict.kind === "lyx-to-local-transfer") {
      if (resolution !== "merge-tree") throw new Error("LyX 到本地 TeX 冲突必须提供逐路径合并决策。");
      return this.#resolveLocalTransferConflict(project, conflict, { decisions, manualText, reviewDecisions, expectedCurrentDigest, sessionId });
    }
    const normalized = resolution === "accept-canonical" ? "accept-current" : resolution;
    if (!new Set(["accept-current", "restore-baseline", "accept-candidate", "manual-merge"]).has(normalized)) {
      throw new Error("Unsupported conflict resolution.");
    }
    let selectedRevision = null;
    let backupPath = null;
    let resolvedConflict = null;
    if (normalized === "restore-baseline" || normalized === "accept-candidate") {
      const revisionId = normalized === "restore-baseline" ? conflict.baselineRevisionId : conflict.candidateRevisionId;
      if (!revisionId) throw Object.assign(new Error("该冲突没有可恢复的不可变版本。"), { code: "CONFLICT_REVISION_UNAVAILABLE" });
      selectedRevision = await this.revisions.get(projectId, revisionId);
      await this.leases.acquire(projectId, {
        owner: "human",
        sessionId,
        purpose: "conflict-resolution",
        baselineProvider: () => digestTextFile(project.canonicalLyxPath)
      });
      try {
        const replacement = await this.#replaceCanonicalFromRevision(project, selectedRevision, expectedCurrentDigest || conflict.currentDigest);
        backupPath = replacement.backupPath;
        resolvedConflict = await this.conflicts.resolve(projectId, conflictId, { resolution: normalized, revisionId });
      } finally {
        await this.leases.release(projectId, { owner: "human", sessionId, discardDirty: true }).catch(() => {});
      }
    } else if (normalized === "manual-merge") {
      if (typeof manualContent !== "string" || Buffer.byteLength(manualContent, "utf8") > 4 * 1024 * 1024) {
        throw Object.assign(new Error("LyX 手工审阅稿无效或超过 4 MiB。"), { code: "CONFLICT_MANUAL_TEXT_REQUIRED", statusCode: 400 });
      }
      await this.leases.acquire(projectId, {
        owner: "human",
        sessionId,
        purpose: "conflict-resolution",
        baselineProvider: () => digestTextFile(project.canonicalLyxPath)
      });
      try {
        const replacement = await this.#replaceCanonicalWithText(project, manualContent, expectedCurrentDigest || conflict.currentDigest);
        backupPath = replacement.backupPath;
        selectedRevision = await this.#ensureAuthoringRevision(project, replacement.restoredDigest, { status: normalized });
        resolvedConflict = await this.conflicts.resolve(projectId, conflictId, { resolution: normalized, revisionId: selectedRevision.revisionId });
      } finally {
        await this.leases.release(projectId, { owner: "human", sessionId, discardDirty: true }).catch(() => {});
      }
    } else {
      const currentDigest = await digestTextFile(project.canonicalLyxPath);
      if (expectedCurrentDigest && currentDigest !== expectedCurrentDigest) {
        throw Object.assign(new Error("LyX 文件已再次变化，请重新载入冲突工作室。"), { code: "SOURCE_DIGEST_MISMATCH", statusCode: 409 });
      }
      selectedRevision = await this.#ensureAuthoringRevision(project, currentDigest, { status: normalized });
      resolvedConflict = await this.conflicts.resolve(projectId, conflictId, { resolution: normalized, revisionId: selectedRevision.revisionId });
    }
    const build = rebuild ? await this.requestAuthoringBuild(projectId) : null;
    return { resolved: resolvedConflict, resolution: normalized, selectedRevision: revisionView(selectedRevision), backupPath, build };
  }

  async openProjectFolder(projectId, { layer = "lyx" } = {}) {
    if (!new Set(["lyx", "working"]).has(layer)) throw Object.assign(new Error("只能打开当前 LyX 项目或 Overleaf 本地副本文件夹。"), { code: "PROJECT_FOLDER_LAYER_INVALID", statusCode: 400 });
    const selection = await this.#sourceSelection(projectId, layer, null);
    return { ...(await this.folderOpener(selection.rootPath)), layer };
  }

  async sourceTree(projectId, { layer = "working", revisionId = null } = {}) {
    const selection = await this.#sourceSelection(projectId, layer, revisionId);
    const { rootPath, ...publicSelection } = selection;
    return { ...publicSelection, files: await this.sourceBrowser.list(rootPath) };
  }

  async sourceFile(projectId, { layer = "working", revisionId = null, filePath, encoding = "auto" }) {
    const selection = await this.#sourceSelection(projectId, layer, revisionId);
    const { rootPath, ...publicSelection } = selection;
    return { ...publicSelection, ...(await this.sourceBrowser.read(rootPath, filePath, { encoding })) };
  }

  async sourcePreview(projectId, { layer = "working", revisionId = null, filePath }) {
    const selection = await this.#sourceSelection(projectId, layer, revisionId);
    return this.sourceBrowser.preview(selection.rootPath, filePath);
  }

  async localConflictPreview(projectId, conflictId, { side, filePath }) {
    if (!new Set(["baseline", "current", "candidate"]).has(side)) throw new Error("Invalid local conflict evidence side.");
    const project = await this.registry.get(projectId);
    const conflict = await this.conflicts.get(projectId, conflictId);
    if (!(conflict.paths || []).includes(filePath)) throw new Error("Path is not part of this conflict.");
    const revisionId = side === "baseline" ? conflict.baselineRevisionId : side === "current" ? conflict.currentRevisionId : conflict.candidateRevisionId;
    const revision = revisionId ? await this.revisions.get(projectId, revisionId) : null;
    const rootPath = revision?.rootPath || (side === "current" && conflict.kind === "lyx-to-local-transfer" ? project.publishRoot : null);
    if (!rootPath) throw Object.assign(new Error("Conflict evidence is unavailable."), { code: "CONFLICT_EVIDENCE_UNAVAILABLE", statusCode: 404 });
    return this.sourceBrowser.preview(rootPath, filePath);
  }

  async authorityConflictPreview(projectId, conflictId, { side, filePath }) {
    if (!new Set(["baseline", "local", "remote"]).has(side)) throw new Error("Invalid Overleaf conflict evidence side.");
    const project = await this.registry.get(projectId);
    const conflict = await this.overleafAuthority.getConflict(project, conflictId);
    if (!(conflict.conflicts || []).some((item) => item.path === filePath)) throw new Error("Path is not part of this conflict.");
    const rootPath = await this.overleafAuthority.conflictEvidenceRoot(project, conflictId, side);
    if (!rootPath) throw Object.assign(new Error("Conflict evidence is unavailable."), { code: "CONFLICT_EVIDENCE_UNAVAILABLE", statusCode: 404 });
    return this.sourceBrowser.preview(rootPath, filePath);
  }

  async sourceWrite(projectId, { layer = "working", filePath, content, expectedDigest, encoding = "utf8", sessionId }) {
    if (!sessionId) throw Object.assign(new Error("本地编辑必须绑定当前 Dashboard 会话。"), { code: "SESSION_REQUIRED", statusCode: 401 });
    if (!new Set(["lyx", "working"]).has(layer)) throw Object.assign(new Error("只能编辑当前 canonical LyX 或本地 TeX 层。"), { code: "SOURCE_LAYER_IMMUTABLE", statusCode: 409 });
    if (!/^[a-f0-9]{64}$/i.test(String(expectedDigest || "")) && expectedDigest !== "absent") throw Object.assign(new Error("编辑前必须提供当前文件 SHA-256 摘要，创建新文件时使用 absent。"), { code: "EXPECTED_DIGEST_REQUIRED", statusCode: 400 });
    const project = await this.registry.get(projectId);
    const lease = await this.leases.read(projectId);
    if (lease.owner === "human") {
      if (lease.sessionId !== sessionId || lease.purpose !== "manual-tex-edit" || layer !== "working") {
        throw Object.assign(new Error("用户只能在已取得本地 TeX 编辑权限时修改本地 TeX。"), { code: "LEASE_MISMATCH", statusCode: 409 });
      }
    } else {
      await this.leases.assert(projectId, { owner: "codex", sessionId });
    }
    const selection = await this.#sourceSelection(projectId, layer, null);
    const result = await this.sourceBrowser.write(selection.rootPath, filePath, content, {
      expectedDigest,
      encoding,
      backupRoot: path.join(project.dataRoot, "source-write-backups")
    });
    const canonicalDigest = lease.owner === "codex" ? await digestTextFile(project.canonicalLyxPath) : null;
    const updatedLease = await this.leases.update(projectId, {
      owner: lease.owner,
      sessionId,
      dirty: true,
      ...(lease.owner === "codex" ? { baselineDigest: canonicalDigest } : {})
    });
    return { ...result, layer, canonicalDigest, lease: updatedLease };
  }

  async syncStatus(projectId, { sessionId, nativeLeaseId } = {}) {
    const project = await this.registry.get(projectId);
    const authority = await this.overleafAuthority.binding(project);
    const [conflicts, { pending }] = await Promise.all([
      authority.bound ? this.overleafAuthority.listConflicts(project) : [], readSyncWorkflow(project)
    ]);
    const operation = this.syncOperationStatus.get(projectId) || null;
    const adoption = this.#nativeSyncAdoptions.get(projectId);
    const receipt = nativeLeaseId && adoption?.nativeLeaseId === nativeLeaseId && adoption.sessionId === sessionId
      && operation?.progressId === adoption.receipt.progressId ? adoption.receipt : null;
    return {
      authority,
      operation: receipt ? { ...operation, ...receipt } : operation,
      conflicts: conflicts.map((conflict) => ({ ...conflict, status: authorityConflictStatus(conflict, pending) }))
    };
  }

  async #archiveAuthoritySnapshot(project, result, source) {
    const conflict = result?.conflict || null;
    const snapshot = result?.snapshot || null;
    const digest = String(result?.remoteDigest || conflict?.remoteDigest || "");
    const zipCandidate = snapshot?.zipPath || conflict?.remoteZipPath || null;
    const checkedAt = new Date().toISOString();
    if (!zipCandidate || !/^[a-f0-9]{64}$/i.test(digest)) return null;

    const latest = await this.revisions.latest(project.projectId, "remote");
    const authorityStateRoot = path.resolve(project.publishRoot, ".overleaf-sync");
    const remoteZipPath = await confinedExistingPath(authorityStateRoot, zipCandidate, "Authority snapshot ZIP");
    const candidatePdf = snapshot?.pdfPath || snapshot?.remotePdfPath || null;
    let remotePdfPath = null;
    if (candidatePdf) remotePdfPath = await confinedExistingPath(authorityStateRoot, candidatePdf, "Authority snapshot PDF");
    const compileSettings = result?.compileSettings || snapshot?.compileSettings || latest?.metadata?.compileSettings || null;
    const capturedAt = snapshot?.capturedAt || conflict?.createdAt || checkedAt;
    const remoteEditedAt = snapshot?.remoteEditedAt || latest?.metadata?.remoteEditedAt || null;
    const revision = await this.recordRemoteSnapshot(project.projectId, {
      digest,
      archivePath: remoteZipPath,
      pdfPath: remotePdfPath,
      reproducePdf: false,
      metadata: {
        source,
        capturedAt,
        remoteEditedAt,
        projectId: project.overleafProjectId,
        remotePdfCaptured: Boolean(remotePdfPath),
        remotePdfStatus: remotePdfPath ? "same-snapshot-archived" : "authority-pdf-not-provided",
        compileSettings,
        archivedLocally: true
      }
    });
    this.remoteMetadataStatus.set(project.projectId, {
      status: "ready",
      checkedAt,
      capturedAt,
      remoteEditedAt,
      remotePdfCaptured: Boolean(revision.pdfPath)
    });
    return revision;
  }

  async runSyncOperation(projectId, operation, input = {}) {
    const project = await this.registry.get(projectId);
    if (!new Set(["refresh", "pull", "prepare-commit", "prepare-both", "execute"]).has(operation)) throw new Error("Unsupported synchronization operation.");
    const openConflicts = await this.#activeLocalConflicts(project);
    if (openConflicts.length && operation !== "refresh") {
      const error = new Error("Workbench 本地冲突尚未解决，已阻止同步操作。");
      error.code = "LOCAL_CONFLICTS_BLOCK_SYNC";
      error.statusCode = 409;
      error.details = { conflictId: openConflicts[0].conflictId, ...(this.superLyxMode ? { conflictKind: "local" } : {}) };
      throw error;
    }
    if (operation === "execute") {
      if (input.confirmed !== true || typeof input.transactionId !== "string" || typeof input.intentDigest !== "string") {
        const error = new Error("远端写回需要当前点击确认、冻结事务和意图摘要。");
        error.code = "WRITEBACK_CONFIRMATION_REQUIRED";
        error.statusCode = 409;
        throw error;
      }
    }
    if (new Set(["prepare-commit", "prepare-both", "execute"]).has(operation)) {
      await this.#assertPublishTreeSafeForWriteback(project);
      // Reviewed merges can introduce new text after the local preflight.
      await this.#assertSyncLanguage(project.publishRoot, project.rootTexFile);
    }
    const sessionId = `sync-${randomUUID()}`;
    const currentLease = await this.leases.read(projectId);
    const borrowedNativeLease = Boolean(input.leaseSessionId
      && currentLease.owner === "human"
      && currentLease.sessionId === input.leaseSessionId
      && currentLease.purpose === "native-lyx-edit");
    if (!borrowedNativeLease) {
      await this.leases.acquire(projectId, { owner: "sync", sessionId, baselineProvider: () => digestTextFile(project.canonicalLyxPath) });
    }
    const startedAt = new Date().toISOString();
    const task = await this.#setOperation(project, { source: `sync:${operation}`, status: "running", startedAt });
    const progressIdentity = syncProgressIdentity(input.progressId);
    this.syncOperationStatus.set(projectId, { operation, status: "running", phase: "starting", message: "正在准备同步", timings: {}, startedAt, taskId: task.taskId, ...progressIdentity });
    const onProgress = (progress = {}) => {
      // The legacy dashboard uses its own phase list.
      const phase = (progressIdentity.progressId && progress.nativePhase) || progress.phase;
      if (progress.nativePhase && !phase) return;
      const current = this.syncOperationStatus.get(projectId) || {};
      let timings = progress.timings || (progress.phase && progress.phaseElapsedMs != null
        ? { ...(current.timings || {}), [progress.phase]: progress.phaseElapsedMs }
        : current.timings || {});
      const captureTimings = { ...(current.captureTimings || {}) };
      if (progress.captureId) {
        const capture = { ...(captureTimings[progress.captureId] || {}) };
        if (progress.timings) Object.assign(capture, progress.timings);
        else if (progress.phase && progress.phaseElapsedMs != null) capture[progress.phase] = progress.phaseElapsedMs;
        captureTimings[progress.captureId] = capture;
        timings = {};
        for (const phases of Object.values(captureTimings)) for (const [phase, elapsed] of Object.entries(phases)) timings[phase] = (timings[phase] || 0) + elapsed;
      }
      this.syncOperationStatus.set(projectId, {
        ...current,
        operation,
        status: "running",
        phase: phase || current.phase,
        message: progress.message || current.message,
        elapsedMs: Date.now() - Date.parse(startedAt),
        captureElapsedMs: progress.elapsedMs ?? current.captureElapsedMs,
        captureTimings,
        timings,
        startedAt,
        taskId: task.taskId,
        ...progressIdentity
      });
      performanceTrace("overleaf.sync.phase", { projectId, operation, ...progress });
    };
    let executionEntered = false;
    try {
      if (new Set(["prepare-commit", "prepare-both", "execute"]).has(operation)) {
        await this.#assertPublishTreeSafeForWriteback(project);
      }
      let result;
      if (operation === "refresh") result = await this.overleafAuthority.refresh(project, { onProgress });
      else if (operation === "pull") {
        const baselineRoot = input.baselineRoot
          ? await confinedExistingPath(project.dataRoot, input.baselineRoot, "Overleaf pull baseline")
          : null;
        const displacedBaselineRoot = input[SYNC_DISPLACED_BASELINE]
          ? await confinedExistingPath(project.dataRoot, input[SYNC_DISPLACED_BASELINE], "Displaced local merge baseline")
          : null;
        result = await this.overleafAuthority.pull(project, {
          onProgress,
          reviewConcurrentChanges: input.reviewConcurrentChanges === true,
          conflictContext: input.conflictContext || null,
          baselineRoot,
          displacedBaselineRoot,
          ...(input.excludeCompiledPdf ? { compiledPdfPath: compiledPdfRelativePath(project) } : {}),
          ...(input[GUARD_REMOTE_ENTRY_PDF] ? { guardRemoteEntryPdf: true } : {})
        });
      }
      else if (operation === "prepare-commit") result = await this.overleafAuthority.prepareCommit(project, { purpose: String(input.purpose || "workbench-commit").slice(0, 200), conflictContext: input.conflictContext || null, onProgress });
      else if (operation === "prepare-both") result = await this.overleafAuthority.prepareBoth(project, { purpose: String(input.purpose || "workbench-sync").slice(0, 200), onProgress });
      else {
        await input[LIVE_SYNC_SOURCE]?.();
        executionEntered = true;
        result = await this.overleafAuthority.execute(project, { transactionId: input.transactionId, intentDigest: input.intentDigest, operation: input.operation === "sync" ? "sync" : "commit", confirmed: input.confirmed === true, onProgress });
      }
      if (new Set(["prepare-commit", "prepare-both"]).has(operation)) await this.#assertPublishTreeSafeForWriteback(project);
      if (operation === "execute" && result?.executed !== true) {
        const outcome = unverifiedWritebackOutcome(result, input.transactionId);
        const error = new Error(`${outcome.message}${result?.error?.message ? ` 原因：${result.error.message}` : ""}`);
        error.code = result?.error?.code || "REMOTE_WRITEBACK_NOT_VERIFIED";
        error.statusCode = 409;
        error.details = { writeback: outcome };
        throw error;
      }
      if (operation === "prepare-both" && result?.status === "conflict") {
        const error = new Error("LyX 导出与 Overleaf 最新版本存在待审阅冲突。");
        error.code = "OVERLEAF_PREPARE_CONFLICT";
        error.statusCode = 409;
        error.details = { conflictKind: "authority", conflictId: result.conflict?.id || result.conflict?.conflictId || null };
        throw error;
      }
      let remoteRevision = null;
      if (["refresh", "pull"].includes(operation)) {
        remoteRevision = await this.#archiveAuthoritySnapshot(project, result, `overleaf-codex-sync-authority-${operation}`);
      }
      if (!remoteRevision && operation === "pull") remoteRevision = await this.refreshRemoteMetadata(projectId).catch(() => null);
      if (operation === "execute") await this.refreshRemoteMetadata(projectId).catch(() => {});
      if (remoteRevision && result && typeof result === "object") {
        const remoteTreeDigest = remoteRevision.rootPath
          ? await digestTree(remoteRevision.rootPath, { ignore: PUBLISH_TREE_IGNORE }).then((tree) => tree.digest, () => null)
          : null;
        result = { ...result, remoteRevision: revisionView(remoteRevision), remoteTreeDigest };
      }

      if (operation === "pull" && result?.status !== "applied") throw unappliedSyncPull(result);

      let completionMessage;
      if (operation === "pull") {
        const { digest: workingDigest } = await digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE });
        result = { ...result, workingDigest };
        completionMessage = `Overleaf Pull 已应用到本地 TeX；工作树摘要 ${workingDigest}。`;
      } else if (operation === "refresh") {
        completionMessage = "Overleaf 远端快照已保存；本地 TeX 未改变。";
      }
      const completedAt = new Date().toISOString();
      await this.#setOperation(project, { taskId: task.taskId, source: `sync:${operation}`, status: "complete", startedAt, completedAt, message: completionMessage });
      const current = this.syncOperationStatus.get(projectId) || {};
      this.syncOperationStatus.set(projectId, { ...current, operation, status: "complete", phase: "complete", message: completionMessage || current.message, startedAt, completedAt, elapsedMs: Date.now() - Date.parse(startedAt), taskId: task.taskId });
      return result;
    } catch (error) {
      const completedAt = new Date().toISOString();
      if (operation === "execute" && !error.details?.writeback) {
        const attempted = typeof error.remoteMutationAttempted === "boolean" ? error.remoteMutationAttempted : executionEntered ? null : false;
        const outcome = unverifiedWritebackOutcome(attempted === null ? {} : { remoteMutationAttempted: attempted }, input.transactionId);
        error.details = { ...(error.details || {}), writeback: outcome };
        error.message = `${outcome.message} 原因：${error.message}`;
      }
      await this.#setOperation(project, { taskId: task.taskId, source: `sync:${operation}`, status: "error", startedAt, completedAt, message: error.message, reason: error.code || null, recovery: error.details?.writeback || null }).catch(() => {});
      const current = this.syncOperationStatus.get(projectId) || {};
      this.syncOperationStatus.set(projectId, { ...current, operation, status: "error", phase: "error", startedAt, completedAt, elapsedMs: Date.now() - Date.parse(startedAt), message: error.message, code: error.code || null, recovery: error.details?.writeback || null, taskId: task.taskId });
      throw error;
    } finally {
      if (!borrowedNativeLease) {
        await this.finishLease(projectId, { owner: "sync", sessionId, discardDirty: true }).catch(() => {});
      }
    }
  }

  async authorityConflict(projectId, conflictId) {
    const project = await this.registry.get(projectId);
    const conflict = await this.overleafAuthority.getConflict(project, conflictId);
    const { pending } = conflict.workflowContext ? await readSyncWorkflow(project) : {};
    return {
      ...conflict,
      status: authorityConflictStatus(conflict, pending),
      conflicts: (conflict.conflicts || []).map((item) => {
        const baselineText = typeof item.text?.baseline === "string" ? item.text.baseline.replace(/\r\n?/g, "\n") : item.text?.baseline;
        const currentText = typeof item.text?.local === "string" ? item.text.local.replace(/\r\n?/g, "\n") : item.text?.local;
        const candidateText = typeof item.text?.remote === "string" ? item.text.remote.replace(/\r\n?/g, "\n") : item.text?.remote;
        const reviewable = typeof currentText === "string" && typeof candidateText === "string"
          && CONFLICT_REVIEW_TEXT_EXTENSIONS.has(path.extname(item.path).toLowerCase());
        const analysis = reviewable && typeof baselineText === "string" && /\.(tex|ltx)$/i.test(item.path)
          ? mergeLatexThreeWay({ filePath: item.path, baseline: baselineText, local: currentText, remote: candidateText }) : null;
        let reviewProof = null;
        const storedProof = conflict.reviewProofs?.[item.path];
        if (analysis && storedProof?.schemaVersion === 1 && storedProof.inputDigest === digestObject(item.text)) {
          try {
            const resolved = resolveLatexThreeWayReview(analysis, storedProof.decisions);
            if (resolved === conflict.manualText?.[item.path] && createHash("sha256").update(resolved).digest("hex") === storedProof.resultDigest) reviewProof = storedProof;
          } catch { /* Changed evidence cannot carry previous decisions. */ }
        }
        return {
          ...item,
          text: { ...(item.text || {}), baseline: baselineText, local: currentText, remote: candidateText },
          reviewable,
          mergeDraftText: analysis?.draftText ?? analysis?.text,
          autoMerged: analysis?.clean === true,
          reviewProof,
          reviewItems: analysis ? analysis.reviewItems : reviewable ? localTransferReviewItems(item.path, currentText, candidateText) : []
        };
      })
    };
  }

  async resolveAuthorityConflictPath(projectId, conflictId, input) {
    const project = await this.registry.get(projectId);
    const conflict = await this.overleafAuthority.getConflict(project, conflictId);
    assertSyncConflictSession(conflict, input.sessionId);
    const { pending } = conflict.workflowContext ? await readSyncWorkflow(project) : {};
    assertCurrentSyncConflict(conflict, pending);
    return this.overleafAuthority.resolveConflictPath(project, { conflictId, filePath: input.path, decision: input.choice, content: input.content, reviewDecisions: input.reviewDecisions });
  }

  async supersedeAuthorityConflict(projectId, conflictId, input = {}) {
    const project = await this.registry.get(projectId);
    assertSyncConflictSession(await this.overleafAuthority.getConflict(project, conflictId), input.sessionId);
    return this.overleafAuthority.supersedeConflict(project, conflictId, input.reason);
  }

  async applyAuthorityConflict(projectId, conflictId, input = {}) {
    return this.runSimpleSyncTask(projectId, () => this.applyAuthorityConflictFrozen(projectId, conflictId, input));
  }

  async applyAuthorityConflictFrozen(projectId, conflictId, { sessionId = null, nativeSyncAuthorized = false } = {}) {
    await this.assertSyncClient(projectId, nativeSyncAuthorized);
    const project = await this.registry.get(projectId);
    const conflict = await this.overleafAuthority.getConflict(project, conflictId);
    assertSyncConflictSession(conflict, sessionId);
    const workflow = conflict.workflowContext;
    const { pending } = workflow ? await readSyncWorkflow(project) : {};
    assertCurrentSyncConflict(conflict, pending);
    if (workflow && syncConflictMatchesExport(pending, workflow)) {
      const [canonicalDigest, sourceTree] = await Promise.all([digestTextFile(project.canonicalLyxPath), authoringSourceState(project)]);
      if (!sameFrozenSource(pending, canonicalDigest, sourceTree.digest)) throw Object.assign(new Error("处理冲突期间本地 LyX 或资源已变化，原决定没有覆盖这些新修改。请重新开始同步。"), { code: "SYNC_FROZEN_SOURCE_CHANGED", statusCode: 409 });
    }
    const applied = await this.overleafAuthority.applyConflict(project, conflictId);
    if (applied?.applied !== true) {
      throw Object.assign(new Error("Overleaf 冲突决策未能安全应用到本地 TeX。"), { code: "CONFLICT_APPLY_BLOCKED", statusCode: 409 });
    }
    if (workflow && syncConflictMatchesExport(pending, workflow)) {
      await this.#rememberAppliedSyncConflict(project, { ...applied.conflict, id: conflictId });
    }
    const remote = await this.refreshRemoteMetadata(projectId).catch(() => null);
    return { status: "ready", applied, remote, compiled: null };
  }

  async reviewSummary(projectId) {
    const project = await this.registry.get(projectId);
    const revisions = await this.revisionSummary(projectId);
    const generatedManifest = revisions.generated?.metadata?.manifest || [];
    const publishManifest = revisions.publish?.metadata?.manifest || [];
    const generated = new Map(generatedManifest.map((item) => [item.path, item]));
    const publish = new Map(publishManifest.map((item) => [item.path, item]));
    const paths = [...new Set([...generated.keys(), ...publish.keys()])].sort((left, right) => left.localeCompare(right));
    const changes = paths.map((filePath) => {
      const left = generated.get(filePath);
      const right = publish.get(filePath);
      const status = !left ? "publish-only" : !right ? "generated-only" : left.sha256 === right.sha256 ? "unchanged" : "modified";
      return { path: filePath, status, generated: left || null, publish: right || null };
    }).filter((item) => item.status !== "unchanged");
    return {
      projectId,
      rootTexFile: project.rootTexFile,
      generatedRevision: revisions.generated,
      publishRevision: revisions.publish,
      remoteRevision: revisions.remote,
      changes
    };
  }

  async pdfRevision(projectId, source, revisionId = null) {
    await this.registry.get(projectId);
    const expectedLayer = { authoring: "generated", publish: "publish", remote: "remote" }[source];
    if (!expectedLayer) throw new Error("Invalid PDF source.");
    let revision;
    if (revisionId) {
      const replacementId = source === "remote" ? await this.revisions.replacementFor(projectId, revisionId) : null;
      revision = await this.revisions.get(projectId, replacementId || revisionId);
      if (revision.layer !== expectedLayer) throw new Error("PDF revision does not belong to the requested source.");
    } else {
      const summary = await this.revisionSummary(projectId);
      revision = source === "authoring" ? summary.authoringPdf : source === "publish" ? summary.publishPdf : summary.remotePdf;
    }
    if (!revision?.pdfPath) {
      const error = new Error(`${source} PDF is not available.`);
      error.code = "PDF_UNAVAILABLE";
      error.statusCode = 404;
      throw error;
    }
    return revision;
  }

  #authoringSnapshotFile(revision) {
    if (revision.layer !== "authoring" || revision.metadata?.immutableSnapshot !== true || !revision.rootPath) {
      const error = new Error("Legacy authoring revision is not safely restorable.");
      error.code = "LEGACY_AUTHORING_REVISION";
      throw error;
    }
    return path.join(revision.rootPath, revision.metadata.canonicalRelativePath);
  }

  #setReadyAuthoringBuild(projectId, ready, trigger) {
    const generation = ready.generatedRevision;
    // Only a successful PDF build changes the selected preview. A cache hit
    // can select an older revision, so revision order alone cannot restore it.
    if (generation.pdfPath) this.nativePreviewGenerations.set(projectId, generation);
    this.buildStatus.set(projectId, { ...ready, trigger, completedAt: new Date().toISOString() });
  }

  async #nativePreviewGeneration(projectId, canonicalDigest) {
    return this.nativePreviewGenerations.get(projectId)
      || this.#lastSuccessfulAuthoringGeneration(projectId, canonicalDigest);
  }

  async #lastSuccessfulAuthoringGeneration(projectId, preferredSourceDigest = null) {
    const generated = await this.revisions.list(projectId, { layer: "generated", limit: 1000 });
    const previews = generated.filter((revision) => revision.metadata?.status === "ready" && revision.pdfPath);
    return (preferredSourceDigest && previews.find((revision) => revision.metadata.sourceDigest === preferredSourceDigest))
      || previews[0] || null;
  }

  async #resolveSynctexGeneration(projectId, revisionId, expectedDigest = null) {
    const project = await this.registry.get(projectId);
    const currentDigest = await digestTextFile(project.canonicalLyxPath);
    if (expectedDigest && currentDigest !== String(expectedDigest).toLowerCase()) throw Object.assign(new Error("Canonical LyX digest is stale for SyncTeX navigation."), { code: "SOURCE_DIGEST_MISMATCH", statusCode: 409, expectedDigest, currentDigest });
    const revision = await this.revisions.get(projectId, revisionId);
    const latest = await this.#nativePreviewGeneration(projectId, currentDigest);
    if (revision.layer !== "generated" || revision.metadata?.status !== "ready" || !revision.synctexPath || !revision.pdfPath) throw Object.assign(new Error("Requested generation has no immutable SyncTeX pair."), { code: "SYNCTEX_UNAVAILABLE", statusCode: 404 });
    if (!latest || latest.revisionId !== revision.revisionId) throw Object.assign(new Error("Requested SyncTeX generation is stale."), { code: "SYNCTEX_GENERATION_STALE", statusCode: 409, currentDigest, currentRevisionId: latest?.revisionId || null });
    if (revision.metadata?.pdfDigest && await sha256File(revision.pdfPath) !== revision.metadata.pdfDigest) throw Object.assign(new Error("Immutable PDF artifact digest failed."), { code: "ARTIFACT_DIGEST_MISMATCH", statusCode: 409 });
    if (revision.metadata?.synctexDigest && await sha256File(revision.synctexPath) !== revision.metadata.synctexDigest) throw Object.assign(new Error("Immutable SyncTeX artifact digest failed."), { code: "ARTIFACT_DIGEST_MISMATCH", statusCode: 409 });
    return { project, revision, currentDigest };
  }

  async #ensureAuthoringRevision(project, expectedDigest, {
    status = "saved",
    toolchain = null,
    texToLyxAdoption = null
  } = {}) {
    const existing = (await this.revisions.list(project.projectId, { layer: "authoring", limit: 1000 }))
      .find((revision) => revision.digest === expectedDigest && revision.metadata?.immutableSnapshot === true);
    if (existing && !texToLyxAdoption) return existing;
    if (existing && texToLyxAdoption) {
      const parent = await this.revisions.latest(project.projectId, "authoring");
      if (
        parent?.revisionId === existing.revisionId
        && existing.metadata?.texToLyxAdoption?.candidateId === texToLyxAdoption.candidateId
      ) return existing;
    }
    const snapshotStage = path.join(project.stagingRoot, `authoring-snapshot-${randomUUID()}`);
    const snapshotTree = path.join(snapshotStage, "tree");
    const snapshotsRoot = project.authoringSnapshotsRoot || path.join(project.dataRoot, "authoring-snapshots");
    const immutablePath = path.join(snapshotsRoot, revisionSlug(expectedDigest));
    const canonicalRelativePath = path.relative(path.dirname(project.canonicalLyxPath), project.canonicalLyxPath).split(path.sep).join("/");
    await mkdir(snapshotTree, { recursive: true });
    try {
      await copyAuthoringSource(project, snapshotTree, { includeCanonical: true });
      const snapshotFile = path.join(snapshotTree, canonicalRelativePath);
      const snapshotDigest = await digestTextFile(snapshotFile);
      if (snapshotDigest !== expectedDigest) {
        const error = new Error("Canonical LyX changed while its immutable snapshot was being created.");
        error.code = "SOURCE_DIGEST_MISMATCH";
        throw error;
      }
      const tree = await digestTree(snapshotTree);
      await mkdir(snapshotsRoot, { recursive: true });
      await rename(snapshotStage, immutablePath);
      const parent = await this.revisions.latest(project.projectId, "authoring");
      return await this.revisions.record({
        projectId: project.projectId,
        layer: "authoring",
        digest: expectedDigest,
        parentRevisionId: parent?.revisionId || null,
        rootPath: path.join(immutablePath, "tree"),
        metadata: {
          status,
          immutableSnapshot: true,
          canonicalRelativePath,
          canonicalLyxPath: project.canonicalLyxPath,
          manifest: tree.manifest,
          toolchain,
          ...(texToLyxAdoption ? { texToLyxAdoption } : {})
        }
      });
    } finally {
      await rm(snapshotStage, { recursive: true, force: true });
    }
  }

  async #replaceCanonicalFromRevision(project, revision, expectedCurrentDigest) {
    const source = this.#authoringSnapshotFile(revision);
    const currentDigest = await digestTextFile(project.canonicalLyxPath);
    if (!expectedCurrentDigest || currentDigest !== expectedCurrentDigest) {
      const error = new Error("LyX 文件已变化，恢复操作已停止。");
      error.code = "SOURCE_DIGEST_MISMATCH";
      error.statusCode = 409;
      error.expectedDigest = expectedCurrentDigest;
      error.currentDigest = currentDigest;
      throw error;
    }
    if (await digestTextFile(source) !== revision.digest) throw new Error("Immutable authoring snapshot failed its digest check.");
    const backupDirectory = path.join(project.dataRoot, "restore-backups");
    const backupPath = path.join(backupDirectory, `${new Date().toISOString().replace(/[:.]/g, "-")}-${currentDigest.slice(0, 12)}.lyx`);
    const temporary = `${project.canonicalLyxPath}.${randomUUID()}.restore`;
    await mkdir(backupDirectory, { recursive: true });
    try {
      await copyFile(source, temporary);
      await installFileWithDigestCas({
        targetPath: project.canonicalLyxPath,
        stagedPath: temporary,
        expectedCurrentDigest,
        desiredDigest: revision.digest,
        backupPath
      });
      return { backupPath, restoredDigest: revision.digest };
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async #replaceCanonicalWithText(project, content, expectedCurrentDigest) {
    const currentDigest = await digestTextFile(project.canonicalLyxPath);
    if (!expectedCurrentDigest || currentDigest !== expectedCurrentDigest) {
      throw Object.assign(new Error("LyX 文件已变化，手工合并操作已停止。"), {
        code: "SOURCE_DIGEST_MISMATCH",
        statusCode: 409,
        expectedDigest: expectedCurrentDigest,
        currentDigest
      });
    }
    const backupDirectory = path.join(project.dataRoot, "restore-backups");
    const backupPath = path.join(backupDirectory, `${new Date().toISOString().replace(/[:.]/g, "-")}-${currentDigest.slice(0, 12)}.lyx`);
    const temporary = `${project.canonicalLyxPath}.${randomUUID()}.merge`;
    await mkdir(backupDirectory, { recursive: true });
    try {
      await writeFile(temporary, content, "utf8");
      const restoredDigest = await digestTextFile(temporary);
      await installFileWithDigestCas({
        targetPath: project.canonicalLyxPath,
        stagedPath: temporary,
        expectedCurrentDigest,
        desiredDigest: restoredDigest,
        backupPath
      });
      return { backupPath, restoredDigest };
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async #sourceSelection(projectId, layer, revisionId) {
    const project = await this.registry.get(projectId);
    if (layer === "lyx") return { layer, revisionId: null, rootPath: path.dirname(project.canonicalLyxPath), immutable: false };
    if (layer === "working") return { layer, revisionId: null, rootPath: project.publishRoot, immutable: false };
    if (!new Set(["authoring", "generated", "publish", "remote"]).has(layer)) throw new Error("Invalid source layer.");
    const revision = revisionId ? await this.revisions.get(projectId, revisionId) : await this.revisions.latest(projectId, layer);
    if (!revision || revision.layer !== layer) throw new Error("Source revision does not belong to the selected layer.");
    if (!revision.rootPath) throw new Error("Selected source revision has no readable tree.");
    return { layer, revisionId: revision.revisionId, rootPath: revision.rootPath, immutable: true };
  }

  async #migrateLegacyRemoteRecords(projectId) {
    const records = await this.revisions.listAll(projectId, { layer: "remote" });
    for (const record of records) {
      if (record.metadata?.archivedLocally === true) continue;
      const { zipPath = null, ...legacyMetadata } = record.metadata || {};
      const archiveAvailable = zipPath ? await access(zipPath).then(() => true, () => false) : false;
      const pdfAvailable = record.pdfPath ? await access(record.pdfPath).then(() => true, () => false) : false;
      const replacement = await this.recordRemoteSnapshot(projectId, {
        digest: record.digest,
        archivePath: archiveAvailable ? zipPath : null,
        pdfPath: pdfAvailable ? record.pdfPath : null,
        metadata: {
          ...legacyMetadata,
          migratedFromRevisionId: record.revisionId,
          migrationSourceUnavailable: !archiveAvailable && !pdfAvailable
        }
      });
      await this.revisions.supersede(projectId, record.revisionId, replacement.revisionId);
    }
  }

  async #blockedByLease(project, currentDigest, allowedSessionId = null, nativeLaunchId = null, expectedLeaseId = null, { ephemeral = false, refreshLocalTransferConflict = false } = {}) {
    // A Figure Inspector build is an isolated, immutable preview. It neither
    // transfers nor promotes the local TeX layer, so an unrelated transfer
    // conflict must not prevent it from rendering the current LyX snapshot.
    if (!ephemeral && !nativeLaunchId) {
      const openConflicts = await this.#activeLocalConflicts(project);
      const blockingConflicts = refreshLocalTransferConflict
        ? openConflicts.filter((conflict) => !new Set(["lyx-to-local-transfer", "canonical-changed-during-lease"]).has(conflict.kind))
        : openConflicts;
      if (blockingConflicts.length) return { status: "blocked", reason: "conflict", conflicts: blockingConflicts };
    }
    const lease = await this.leases.read(project.projectId);
    if (!BUILD_BLOCKING_LEASE_OWNERS.has(lease.owner)) return null;
    if (nativeLaunchId) {
      const launch = await this.nativeLaunches.get(nativeLaunchId);
      const currentNativeLease = launch && launch.projectId === project.projectId && launch.sessionId === allowedSessionId
        && launch.leaseId === expectedLeaseId && lease.state === "human-active" && lease.owner === "human"
        && lease.purpose === "native-lyx-edit" && lease.leaseId === expectedLeaseId && lease.sessionId === allowedSessionId;
      if (currentNativeLease) return null;
    }
    if (allowedSessionId && lease.sessionId === allowedSessionId && new Set(["human", "codex"]).has(lease.owner)) {
      if (lease.owner === "human" && lease.purpose === "native-lyx-edit") return null;
      if (!lease.baselineDigest || currentDigest === lease.baselineDigest) return null;
      const conflict = await this.#recordExternalConflict(project.projectId, lease, currentDigest);
      return { status: "blocked", reason: "lease-baseline-changed", lease: publicLease(lease), conflict };
    }
    const conflict = EXTERNAL_CHANGE_LEASE_OWNERS.has(lease.owner) && lease.baselineDigest && currentDigest !== lease.baselineDigest
      ? await this.#recordExternalConflict(project.projectId, lease, currentDigest)
      : null;
    return { status: "blocked", reason: "lease", lease: publicLease(lease), conflict };
  }

  async #assertSyncLanguage(root, rootTexFile) {
    const language = await inspectPreviewSource(root, rootTexFile);
    if (language.hasChinese) {
      throw Object.assign(new Error("还剩中文字符"), { code: "SYNC_CHINESE_REMAINING", statusCode: 409 });
    }
  }

  async #assertPublishTreeSafeForWriteback(project) {
    const inspection = await inspectLyxExportMetadataTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE });
    if (inspection.count) {
      const error = new Error(`本地 TeX 仍包含 LyX 导出注释：${inspection.files.join(", ")}。请先执行 LyX 到本地 TeX 传输或手动清理，再重新准备写回。`);
      error.code = "PUBLISH_CONTAINS_LYX_METADATA";
      error.statusCode = 409;
      error.details = { paths: inspection.files };
      throw error;
    }
    const roundtripSafety = await auditProjectLatexRoundtripSafety(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE });
    assertLatexRoundtripSafety(roundtripSafety, "本地发布树包含 LyX 往返反斜杠转义污染，禁止准备或执行远端写回。");
    return { metadata: inspection, roundtripSafety };
  }

  async #promotionLeaseIsCurrent(project, allowedSessionId = null, nativeLaunchId = null, expectedLeaseId = null) {
    const lease = await this.leases.read(project.projectId);
    if (nativeLaunchId) {
      const launch = await this.nativeLaunches.get(nativeLaunchId);
      return Boolean(launch && launch.launchId === nativeLaunchId && launch.projectId === project.projectId
        && launch.sessionId === allowedSessionId && launch.leaseId === expectedLeaseId
        && lease?.state === "human-active" && lease.owner === "human" && lease.purpose === "native-lyx-edit"
        && lease.leaseId === expectedLeaseId && lease.sessionId === allowedSessionId);
    }
    if (allowedSessionId) {
      return Boolean(expectedLeaseId && lease?.leaseId === expectedLeaseId
        && lease.sessionId === allowedSessionId && new Set(["human", "codex"]).has(lease.owner));
    }
    return true;
  }

  async #commitIfUnblocked(project, source, digest, commit, allowedSessionId = null, nativeLaunchId = null, expectedLeaseId = null, { ephemeral = false, refreshLocalTransferConflict = false } = {}) {
    let result;
    if (allowedSessionId && !(await this.#promotionLeaseIsCurrent(project, allowedSessionId, nativeLaunchId, expectedLeaseId))) {
      result = { status: "blocked", reason: nativeLaunchId ? "native-lease" : "lease" };
    } else if (ephemeral || nativeLaunchId) {
      // Native LyX preview builds only read the canonical document and publish
      // immutable generated PDF artifacts. Keep the exact native lease check
      // above, but do not let an unrelated local-transfer conflict block the
      // main preview or an isolated Figure Inspector preview. Transfer,
      // adoption, publish and sync entry points retain their own conflict gates.
      result = await commit();
    } else if (allowedSessionId) {
      const openConflicts = await this.conflicts.list(project.projectId, { status: "open" });
      const blockingConflicts = refreshLocalTransferConflict
        ? openConflicts.filter((conflict) => !new Set(["lyx-to-local-transfer", "canonical-changed-during-lease"]).has(conflict.kind))
        : openConflicts;
      result = blockingConflicts.length
        ? { status: "blocked", reason: "conflict", conflicts: blockingConflicts }
        : await commit();
    } else {
      const guarded = await this.leases.runIfIdle(project.projectId, async () => {
        const openConflicts = await this.conflicts.list(project.projectId, { status: "open" });
        const blockingConflicts = refreshLocalTransferConflict
          ? openConflicts.filter((conflict) => !new Set(["lyx-to-local-transfer", "canonical-changed-during-lease"]).has(conflict.kind))
          : openConflicts;
        if (blockingConflicts.length) return { status: "blocked", reason: "conflict", conflicts: blockingConflicts };
        return commit();
      });
      result = guarded.executed ? guarded.value : { status: "blocked", reason: "lease", lease: guarded.lease };
    }
    if (result.status === "blocked" && !ephemeral) {
      this.buildStatus.set(project.projectId, result);
      await this.#setOperation(project, { status: "blocked", source, digest, reason: result.reason, completedAt: new Date().toISOString() });
    }
    return result;
  }

  async #recordExternalConflict(projectId, lease, currentDigest) {
    const project = await this.registry.get(projectId);
    const currentRevision = await this.#ensureAuthoringRevision(project, currentDigest, { status: "conflict-current" });
    const authoring = await this.revisions.list(projectId, { layer: "authoring", limit: 1000 });
    const baselineRevision = authoring.find((revision) => revision.digest === lease.baselineDigest && revision.metadata?.immutableSnapshot === true) || null;
    return this.conflicts.createOrGetOpen({
      projectId,
      kind: "canonical-changed-during-lease",
      baselineDigest: lease.baselineDigest,
      currentDigest,
      baselineRevisionId: baselineRevision?.revisionId || null,
      currentRevisionId: currentRevision.revisionId,
      paths: [currentRevision.metadata.canonicalRelativePath],
      details: { leaseOwner: lease.owner, sessionId: lease.sessionId, acquiredAt: lease.acquiredAt }
    });
  }

  async #reuseAuthoringBuild(project, candidate, options) {
    const { expectedDigest, expectedSourceTreeDigest, allowedSessionId, trigger, launchId, expectedLeaseId, compilePdf, ephemeral, traceStartedAt, traceFields, beforeExport } = options;
    const result = await this.#commitIfUnblocked(project, "authoring", expectedDigest, async () => {
      const [finalDigest, finalTree] = await Promise.all([digestTextFile(project.canonicalLyxPath), authoringSourceState(project)]);
      if (finalDigest !== expectedDigest || finalTree.digest !== expectedSourceTreeDigest) {
        return this.#sourceChanged(project, "authoring", finalDigest, { sourceTreeDigest: finalTree.digest }, { ephemeral });
      }
      if (!(await this.#promotionLeaseIsCurrent(project, allowedSessionId, launchId, expectedLeaseId))) return { status: "blocked", reason: launchId ? "native-lease" : "lease" };
      const localCopies = !ephemeral && compilePdf ? await this.#syncCompiledProjectFiles(project, candidate) : {};
      const ready = { status: "ready", digest: expectedDigest, sourceTreeDigest: expectedSourceTreeDigest, generatedRevision: candidate, cacheHit: true, ...localCopies };
      if (!ephemeral) {
        this.#setReadyAuthoringBuild(project.projectId, ready, trigger);
        await this.#setOperation(project, { status: "complete", source: "authoring", digest: expectedDigest, revisionId: candidate.revisionId, generationId: candidate.metadata?.generationId || null, trigger, cacheHit: true, completedAt: new Date().toISOString() });
      }
      performanceTrace("authoring.build.completed", { ...traceFields, durationMs: Date.now() - traceStartedAt, cacheHit: true, beforeExport, generationId: candidate.metadata?.generationId || null });
      return ready;
    }, allowedSessionId, launchId, expectedLeaseId, { ephemeral, refreshLocalTransferConflict: trigger === "transfer" });
    if (result.status === "blocked" && !ephemeral) await this.#finishAuthoringBuild(project, { status: "blocked", digest: expectedDigest, trigger, launchId, reason: result.reason, message: result.message || null });
    return result;
  }

  async #buildAuthoring(project, expectedDigest, expectedSourceTreeDigest, allowedSessionId = null, trigger = "manual", launchId = null, expectedLeaseId = null, sourceSnapshot = null, requestedEngine = project.engine, compilePdf = true, ephemeral = false) {
    const adaptivePreview = requestedEngine === ADAPTIVE_PREVIEW_ENGINE;
    const previewMetadata = adaptivePreview ? { previewEngine: ADAPTIVE_PREVIEW_ENGINE } : {};
    let engine = adaptivePreview ? null : requestedEngine;
    const traceStartedAt = Date.now();
    const traceFields = {
      projectId: project.projectId,
      trigger,
      engine,
      ...previewMetadata,
      digest: expectedDigest,
      sourceTreeDigest: expectedSourceTreeDigest,
      compilePdf
    };
    performanceTrace("authoring.build.started", traceFields);
    let exportStage = null;
    let generatedPath = null;
    try {
      if (!ephemeral) {
        this.buildStatus.set(project.projectId, { status: "exporting", requestedDigest: expectedDigest, sourceTreeDigest: expectedSourceTreeDigest, engine, trigger, launchId, startedAt: new Date().toISOString() });
        await this.#setOperation(project, { status: "exporting", source: "authoring", digest: expectedDigest, sourceTreeDigest: expectedSourceTreeDigest, engine, trigger, launchId, startedAt: new Date().toISOString() });
      }
      const [currentDigest, currentSourceTree] = await performanceSpan(
        "authoring.build.preflight",
        traceFields,
        () => Promise.all([
          digestTextFile(project.canonicalLyxPath),
          authoringSourceState(project)
        ])
      );
      if (currentDigest !== expectedDigest) return this.#sourceChanged(project, "authoring", currentDigest, {}, { ephemeral });
      if (currentSourceTree.digest !== expectedSourceTreeDigest) {
        return this.#sourceChanged(project, "authoring", currentDigest, { sourceTreeDigest: currentSourceTree.digest }, { ephemeral });
      }
      const lyx = this.lyxFactory(this.#projectWithDefaultLyx(project));
      const [lyxFingerprint, policyDigests] = await Promise.all([
        typeof lyx.fingerprint === "function" ? lyx.fingerprint() : null,
        Promise.all(["./workbench-service.mjs", "../core/lyx-export-normalizer.mjs", "../core/latex-roundtrip-safety.mjs", "../core/preview-language.mjs", "../adapters/lyx-cli.mjs", "../adapters/texlive.mjs"]
          .map((relative) => sha256File(new URL(relative, import.meta.url))))
      ]);
      const includeCanonical = trigger === "transfer";
      const sourceSnapshotDigest = sourceSnapshot ? createHash("sha256").update(sourceSnapshot).digest("hex") : null;
      const exportInputCacheKey = digestObject({
        source: expectedDigest, dependencies: expectedSourceTreeDigest, compilePdf, includeCanonical, sourceSnapshotDigest,
        lyxFingerprint, policyDigests, rootTexFile: project.rootTexFile, defaultEngine: project.engine, ...previewMetadata
      });
      const resolveBuildContext = async (actualEngine) => {
        const compiler = compilePdf ? await this.#previewCompiler(project, actualEngine) : null;
        const texLiveFingerprint = typeof compiler?.fingerprint === "function" ? await compiler.fingerprint(actualEngine) : null;
        const toolchain = {
          lyx: lyxFingerprint, texLive: texLiveFingerprint, expectedTexLiveVersion: project.expectedTexLiveVersion,
          texLiveMatchesExpected: !project.expectedTexLiveVersion || !texLiveFingerprint?.texLiveVersion ? null : texLiveFingerprint.texLiveVersion === project.expectedTexLiveVersion
        };
        const toolchainDigest = digestObject(toolchain);
        const exportCacheKey = digestObject({ exportInputCacheKey, engine: actualEngine, toolchainDigest });
        return { compiler, toolchain, toolchainDigest, exportCacheKey };
      };
      let buildContext = adaptivePreview ? null : await resolveBuildContext(engine);
      const revisionLayer = ephemeral ? "figure-preview" : "generated";
      const reusableCandidates = trigger === "manual" ? [] : (await this.revisions.list(project.projectId, { layer: revisionLayer, limit: 100 }))
        .filter((candidate) => candidate.metadata?.status === "ready"
          && (candidate.metadata.previewEngine === ADAPTIVE_PREVIEW_ENGINE) === adaptivePreview);
      const adaptiveContexts = new Map();
      const reuseOptions = { expectedDigest, expectedSourceTreeDigest, allowedSessionId, trigger, launchId, expectedLeaseId, compilePdf, ephemeral, traceStartedAt, traceFields };
      const candidateIsIntact = async (candidate) => {
        const tree = await digestTree(candidate.rootPath).catch(() => null);
        if (tree?.digest !== candidate.digest) return false;
        if (!compilePdf) return true;
        const { pdfDigest, synctexDigest } = candidate.metadata;
        if (!pdfDigest || !synctexDigest) return false;
        const [actualPdfDigest, actualSynctexDigest] = await Promise.all([
          sha256File(candidate.pdfPath).catch(() => null),
          sha256File(candidate.synctexPath).catch(() => null)
        ]);
        return actualPdfDigest === pdfDigest && actualSynctexDigest === synctexDigest;
      };
      for (const candidate of reusableCandidates) {
        const candidateEngine = candidate.metadata.engine;
        if (adaptivePreview) {
          if (candidate.metadata.exportInputCacheKey !== exportInputCacheKey
            || !["pdflatex", "xelatex", "lualatex"].includes(candidateEngine)) continue;
          if (!adaptiveContexts.has(candidateEngine)) adaptiveContexts.set(candidateEngine, await resolveBuildContext(candidateEngine));
        }
        const context = adaptivePreview ? adaptiveContexts.get(candidateEngine) : buildContext;
        if (candidate.metadata.exportCacheKey !== context.exportCacheKey || !(await candidateIsIntact(candidate))) continue;
        traceFields.engine = candidateEngine;
        return await this.#reuseAuthoringBuild(project, candidate, { ...reuseOptions, beforeExport: true });
      }
      exportStage = path.join(project.stagingRoot, `lyx-export-${randomUUID()}`);
      const destinationTexPath = path.join(exportStage, project.rootTexFile);
      await mkdir(exportStage, { recursive: true });
      if (sourceSnapshot) {
        await performanceSpan("authoring.source_copy", traceFields, () => copyAuthoringSource(project, exportStage, { includeCanonical }));
        await mkdir(path.dirname(destinationTexPath), { recursive: true });
        await writeFile(destinationTexPath, sourceSnapshot);
      } else {
        const exported = await performanceSpan(
          "authoring.lyx_export",
          traceFields,
          () => lyx.exportDocument({ sourceLyxPath: project.canonicalLyxPath, destinationTexPath })
        );
        if (exported.sourceDigestBefore !== expectedDigest || exported.sourceDigestAfter !== expectedDigest) {
          return this.#sourceChanged(project, "authoring", exported.sourceDigestAfter, {}, { ephemeral });
        }
        await performanceSpan("authoring.source_copy", traceFields, () => copyAuthoringSource(project, exportStage, { includeCanonical }));
      }
      const stableSourceTree = await performanceSpan(
        "authoring.post_export_snapshot",
        traceFields,
        () => authoringSourceState(project)
      );
      if (stableSourceTree.digest !== expectedSourceTreeDigest) {
        return this.#sourceChanged(project, "authoring", await digestTextFile(project.canonicalLyxPath), { sourceTreeDigest: stableSourceTree.digest }, { ephemeral });
      }
      await performanceSpan(
        "authoring.normalize_export",
        traceFields,
        async () => {
          await stripLyxExportMetadataTree(exportStage);
          await normalizeProjectGraphics(exportStage, { includeLyx: false });
          await removeProjectEpsFiles(exportStage);
          assertLatexRoundtripSafety(
            await auditProjectLatexRoundtripSafety(exportStage),
            "LyX 导出阶段产生了重复 textbackslash 转义，已停止生成候选。"
          );
        }
      );
      let previewCjkCompatibility = false;
      if (compilePdf && (adaptivePreview || engine === "xelatex" || engine === "lualatex")) {
        const language = await inspectPreviewSource(exportStage, project.rootTexFile);
        if (adaptivePreview) {
          engine = language.engine;
          traceFields.engine = engine;
          buildContext = adaptiveContexts.get(engine) || await resolveBuildContext(engine);
        }
        if ((language.needsCjk || language.hasChinese) && (engine === "xelatex" || engine === "lualatex")) {
          const texSource = await readFile(destinationTexPath, "utf8");
          const preview = withPreviewCjk(texSource, language, { adaptive: adaptivePreview });
          previewCjkCompatibility = preview !== texSource;
          if (previewCjkCompatibility) await writeFile(destinationTexPath, preview, "utf8");
        }
      }
      const { compiler, toolchain, toolchainDigest, exportCacheKey } = buildContext;
      const authoring = await performanceSpan(
        "authoring.revision_snapshot",
        traceFields,
        () => this.#ensureAuthoringRevision(project, expectedDigest, { status: "built", toolchain })
      );
      const generatedTree = await performanceSpan(
        "authoring.generated_digest",
        traceFields,
        () => digestTree(exportStage)
      );
      // Older revisions may predate the cache key. Verify the re-export against
      // their immutable files before reusing them.
      for (const candidate of reusableCandidates) {
        const metadata = candidate.metadata;
        const candidateToolchainDigest = metadata.toolchainDigest
          || (metadata.toolchain ? digestObject(metadata.toolchain) : null);
        if (candidate.digest !== generatedTree.digest
          || metadata.engine !== engine
          || metadata.defaultEngine !== project.engine
          || Boolean(metadata.previewCompiled) !== Boolean(compilePdf)
          || metadata.sourceDigest !== expectedDigest
          || metadata.sourceTreeDigest !== expectedSourceTreeDigest
          || Boolean(metadata.sourceSnapshot) !== Boolean(sourceSnapshot)
          || (sourceSnapshot && metadata.sourceSnapshotDigest !== sourceSnapshotDigest)
          || Boolean(metadata.includeCanonical) !== includeCanonical
          || candidateToolchainDigest !== toolchainDigest
          || !(await candidateIsIntact(candidate))) continue;
        return await this.#reuseAuthoringBuild(project, candidate, { ...reuseOptions, beforeExport: false });
      }
      const generationId = randomUUID();
      performanceTrace("authoring.generation.assigned", { ...traceFields, generationId });
      generatedPath = path.join(project.generatedRoot, `${revisionSlug(generatedTree.digest)}-${engine}-${generationId}`);
      await rename(exportStage, generatedPath);
      if (!compilePdf) {
        const result = await this.#commitIfUnblocked(project, "authoring", expectedDigest, async () => {
          const [finalDigest, finalSourceTree] = await Promise.all([
            digestTextFile(project.canonicalLyxPath),
            authoringSourceState(project)
          ]);
          if (finalDigest !== expectedDigest) return this.#sourceChanged(project, "authoring", finalDigest, {}, { ephemeral });
          if (finalSourceTree.digest !== expectedSourceTreeDigest) {
            return this.#sourceChanged(project, "authoring", finalDigest, { sourceTreeDigest: finalSourceTree.digest }, { ephemeral });
          }
          if (!(await this.#promotionLeaseIsCurrent(project, allowedSessionId, launchId, expectedLeaseId))) {
            return { status: "blocked", reason: launchId ? "native-lease" : "lease" };
          }
          const generated = await this.revisions.record({
            projectId: project.projectId,
            layer: revisionLayer,
            digest: generatedTree.digest,
            sourceRevisionId: authoring.revisionId,
            rootPath: generatedPath,
            metadata: { status: "ready", manifest: generatedTree.manifest, engine, defaultEngine: project.engine, previewCompiled: false, expectedTexLiveVersion: project.expectedTexLiveVersion, toolchain, toolchainDigest, exportCacheKey, sourceDigest: expectedDigest, sourceTreeDigest: expectedSourceTreeDigest, sourceManifest: currentSourceTree.manifest, sourceSnapshot: Boolean(sourceSnapshot), sourceSnapshotDigest, includeCanonical, generatedDigest: generatedTree.digest, generationId, trigger }
          });
          const ready = { status: "ready", digest: expectedDigest, sourceTreeDigest: expectedSourceTreeDigest, generatedRevision: generated, compiled: null };
          if (!ephemeral) {
            this.#setReadyAuthoringBuild(project.projectId, ready, trigger);
            await this.#setOperation(project, { status: "complete", source: "authoring", digest: expectedDigest, revisionId: generated.revisionId, generationId, trigger, previewCompiled: false, completedAt: new Date().toISOString() });
          }
          performanceTrace("authoring.build.completed", { ...traceFields, durationMs: Date.now() - traceStartedAt, cacheHit: false, generationId });
          return ready;
        }, allowedSessionId, launchId, expectedLeaseId, {
          ephemeral,
          refreshLocalTransferConflict: trigger === "transfer"
        });
        if (result.status !== "ready") {
          await rm(generatedPath, { recursive: true, force: true });
          generatedPath = null;
        }
        return result;
      }
      // This key must remain stable across revisions. revisionSlug() is
      // intentionally unique (timestamp + nonce) and therefore cannot identify
      // a reusable latexmk cache.
      // Main authoring and Figure Inspector requests have independent queue
      // keys and may run concurrently. They therefore must not mutate the same
      // latexmk source/output cache. Figure caches remain stable per launch.
      const buildCacheScope = ephemeral ? `figure-preview:${launchId}` : "authoring";
      const buildCacheKey = digestObject({ buildCacheScope, engine, rootTexFile: project.rootTexFile, toolchainDigest }).slice(0, 24);
      const buildCacheRoot = path.join(project.stagingRoot, "authoring-build-cache", buildCacheKey);
      const buildSourceStage = path.join(buildCacheRoot, "source");
      const buildStage = path.join(buildCacheRoot, "output");
      let artifactStage = null;
      if (!ephemeral) {
        this.buildStatus.set(project.projectId, { status: "compiling", requestedDigest: expectedDigest, sourceTreeDigest: expectedSourceTreeDigest, generatedDigest: generatedTree.digest, engine, trigger, launchId, startedAt: new Date().toISOString() });
        await this.#setOperation(project, { status: "compiling", source: "authoring", digest: expectedDigest, sourceTreeDigest: expectedSourceTreeDigest, generatedDigest: generatedTree.digest, engine, trigger, launchId, startedAt: new Date().toISOString() });
      }
      try {
        const execution = await performanceSpan(
          "authoring.compile",
          { ...traceFields, generationId },
          () => compiler.compile({
            sourceRoot: generatedPath,
            rootTexFile: project.rootTexFile,
            engine,
            outputDirectory: buildStage,
            incremental: true,
            incrementalSourceDirectory: buildSourceStage,
            publishedSourceRoot: generatedPath,
            timeoutMs: null
          })
        );
        const result = await performanceSpan(
          "authoring.publish_generation",
          { ...traceFields, generationId },
          () => this.#commitIfUnblocked(project, "authoring", expectedDigest, async () => {
          const [finalDigest, finalSourceTree] = await Promise.all([
            digestTextFile(project.canonicalLyxPath),
            authoringSourceState(project)
          ]);
          if (finalDigest !== expectedDigest) return this.#sourceChanged(project, "authoring", finalDigest, {}, { ephemeral });
          if (finalSourceTree.digest !== expectedSourceTreeDigest) {
            return this.#sourceChanged(project, "authoring", finalDigest, { sourceTreeDigest: finalSourceTree.digest }, { ephemeral });
          }
          if (!(await this.#promotionLeaseIsCurrent(project, allowedSessionId, launchId, expectedLeaseId))) {
            return { status: "blocked", reason: launchId ? "native-lease" : "lease" };
          }
          artifactStage = path.join(project.stagingRoot, `authoring-artifacts-${generationId}`);
          const artifactRoot = path.join(project.pdfRoot, ephemeral ? "figure-preview" : "authoring", generationId);
          const artifacts = await compiler.publishArtifacts({ sourcePdfPath: execution.pdfPath, sourceSynctexPath: execution.synctexPath, destinationDirectory: artifactStage, pdfName: "preview.pdf", synctexName: "preview.synctex.gz" });
          if (!artifacts?.pdfPath || !artifacts?.synctexPath || !artifacts?.pdfDigest || !artifacts?.synctexDigest
            || path.resolve(artifacts.pdfPath) !== path.resolve(path.join(artifactStage, "preview.pdf"))
            || path.resolve(artifacts.synctexPath) !== path.resolve(path.join(artifactStage, "preview.synctex.gz"))) {
            throw Object.assign(new Error("Authoring build did not produce the immutable PDF and SyncTeX artifact pair."), { code: "SYNCTEX_ARTIFACT_INVALID", statusCode: 502 });
          }
          if (!(await this.#promotionLeaseIsCurrent(project, allowedSessionId, launchId, expectedLeaseId))) {
            return { status: "blocked", reason: launchId ? "native-lease" : "lease" };
          }
          await mkdir(path.dirname(artifactRoot), { recursive: true });
          await rename(artifactStage, artifactRoot);
          artifactStage = null;
          if (!(await this.#promotionLeaseIsCurrent(project, allowedSessionId, launchId, expectedLeaseId))) {
            await rm(artifactRoot, { recursive: true, force: true });
            return { status: "blocked", reason: launchId ? "native-lease" : "lease" };
          }
          const pdfPath = path.join(artifactRoot, "preview.pdf");
          const synctexPath = path.join(artifactRoot, "preview.synctex.gz");
          if (!(await this.#promotionLeaseIsCurrent(project, allowedSessionId, launchId, expectedLeaseId))) {
            await rm(artifactRoot, { recursive: true, force: true });
            return { status: "blocked", reason: launchId ? "native-lease" : "lease" };
          }
          const generated = await this.revisions.record({
            projectId: project.projectId,
            layer: revisionLayer,
            digest: generatedTree.digest,
            sourceRevisionId: authoring.revisionId,
            rootPath: generatedPath,
            pdfPath,
            synctexPath,
            metadata: { status: "ready", manifest: generatedTree.manifest, engine, defaultEngine: project.engine, ...previewMetadata, previewCompiled: true, previewCjkCompatibility, expectedTexLiveVersion: project.expectedTexLiveVersion, toolchain, toolchainDigest, exportCacheKey, ...(adaptivePreview ? { exportInputCacheKey } : {}), incrementalBuildCache: true, log: execution.log, sourceDigest: expectedDigest, sourceTreeDigest: expectedSourceTreeDigest, sourceManifest: currentSourceTree.manifest, sourceSnapshot: Boolean(sourceSnapshot), sourceSnapshotDigest, generatedDigest: generatedTree.digest, generationId, trigger, pdfPath, synctexPath, pdfDigest: artifacts.pdfDigest, synctexDigest: artifacts.synctexDigest, texLiveMatchesExpected: toolchain.texLiveMatchesExpected }
          });
          const localCopies = !ephemeral ? await this.#syncCompiledProjectFiles(project, generated) : {};
          const ready = { status: "ready", digest: expectedDigest, sourceTreeDigest: expectedSourceTreeDigest, generatedRevision: generated, ...localCopies };
          if (!ephemeral) {
            this.#setReadyAuthoringBuild(project.projectId, ready, trigger);
            await this.#setOperation(project, { status: "complete", source: "authoring", digest: expectedDigest, revisionId: generated.revisionId, generationId, trigger, completedAt: new Date().toISOString() });
          }
          return ready;
          }, allowedSessionId, launchId, expectedLeaseId, {
            ephemeral,
            refreshLocalTransferConflict: trigger === "transfer"
          })
        );
        if (result.status === "ready") {
          performanceTrace("authoring.build.completed", {
            ...traceFields,
            durationMs: Date.now() - traceStartedAt,
            cacheHit: false,
            generationId
          });
        }
        if (result.status !== "ready") {
          if (result.status === "blocked") {
            if (!ephemeral) await this.#finishAuthoringBuild(project, {
              status: "blocked",
              digest: expectedDigest,
              trigger,
              launchId,
              reason: result.reason,
              message: result.message || null
            });
          }
          await rm(generatedPath, { recursive: true, force: true });
          generatedPath = null;
        }
        return result;
      } catch (error) {
        await this.revisions.record({
          projectId: project.projectId,
          layer: revisionLayer,
          digest: generatedTree.digest,
          sourceRevisionId: authoring.revisionId,
          rootPath: generatedPath,
          metadata: { status: "error", manifest: generatedTree.manifest, engine, defaultEngine: project.engine, ...previewMetadata, previewCjkCompatibility, expectedTexLiveVersion: project.expectedTexLiveVersion, toolchain, log: error.log || error.message }
        });
        throw error;
      } finally {
        if (artifactStage) await rm(artifactStage, { recursive: true, force: true });
      }
    } catch (error) {
      performanceTrace("authoring.build.error", {
        ...traceFields,
        durationMs: Date.now() - traceStartedAt,
        errorCode: error?.code || null,
        errorMessage: error?.message || String(error)
      });
      if (!ephemeral) await this.#finishAuthoringBuild(project, { status: "error", digest: expectedDigest, trigger, launchId, error });
      throw error;
    } finally {
      if (exportStage && !generatedPath) await rm(exportStage, { recursive: true, force: true });
    }
  }

  async #syncCompiledProjectFiles(project, generation) {
    const texPath = normalizeRelativeProjectPath(project.rootTexFile);
    const localTex = await this.#syncCompiledFile(project, texPath, generation.rootPath, path.join(generation.rootPath, texPath));
    const localPdf = await this.#syncCompiledFile(project, compiledPdfRelativePath(project), project.pdfRoot, generation.pdfPath);
    return { localTex, localPdf };
  }

  async #syncCompiledFile(project, relativePath, sourceRoot, compiledPath) {
    const authoringRoot = path.dirname(project.canonicalLyxPath);
    const targetPath = await confinedWritePath(authoringRoot, relativePath, "Compiled project copy");
    const sourcePath = await confinedExistingPath(sourceRoot, compiledPath, "Compiled project source");
    const desiredDigest = await sha256File(sourcePath);
    const currentDigest = await sha256File(targetPath).catch((error) => { if (error.code === "ENOENT") return "absent"; throw error; });
    if (currentDigest === desiredDigest) return { path: targetPath, digest: desiredDigest, changed: false, backupPath: null };
    // Keep staging and preserved originals on the same volume as the target.
    // This directory is already excluded from authoring input digests/exports.
    const updateId = `${Date.now()}-${randomUUID()}`;
    const suffix = path.posix.extname(relativePath);
    const stagedPath = await confinedWritePath(authoringRoot, `.overleaf-preview/compiled-file-backups/${updateId}.new${suffix}`, "Compiled file staging");
    const backupPath = await confinedWritePath(authoringRoot, `.overleaf-preview/compiled-file-backups/${updateId}.previous${suffix}`, "Compiled file backup");
    await mkdir(path.dirname(stagedPath), { recursive: true });
    await mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await copyFile(sourcePath, stagedPath);
      const installed = await installFileWithDigestCas({ targetPath, stagedPath, expectedCurrentDigest: currentDigest, desiredDigest, backupPath });
      return { path: targetPath, digest: installed.installedDigest, changed: true, backupPath: installed.backupPath };
    } catch (cause) {
      throw Object.assign(new Error(`编译产物无法同步到项目文件 ${targetPath}：${cause.message}`, { cause }), { code: "COMPILED_FILE_SYNC_FAILED", statusCode: 409, details: cause.details });
    } finally {
      await rm(stagedPath, { force: true });
    }
  }

  async #buildPublish(project, expectedDigest, allowedSessionId = null, sourceGeneratedRevisionId = null, expectedLeaseId = null) {
    const ignore = [".git/", ".overleaf-sync/", ".overleaf-preview/"];
    const parentRevision = await this.revisions.latest(project.projectId, "publish");
    const snapshotStage = path.join(project.stagingRoot, `publish-snapshot-${randomUUID()}`);
    const snapshotTree = path.join(snapshotStage, "tree");
    this.buildStatus.set(project.projectId, { status: "snapshotting", source: "publish", requestedDigest: expectedDigest, startedAt: new Date().toISOString() });
    await this.#setOperation(project, { status: "snapshotting", source: "publish", digest: expectedDigest, startedAt: new Date().toISOString() });
    await mkdir(snapshotTree, { recursive: true });
    const shouldCopy = (source) => {
      const relative = path.relative(project.publishRoot, source).split(path.sep).join("/");
      if (!relative) return true;
      return !ignore.some((item) => relative === item.slice(0, -1) || relative.startsWith(item));
    };
    let immutablePath = null;
    try {
      await cp(project.publishRoot, snapshotTree, { recursive: true, errorOnExist: true, filter: shouldCopy });
      const [snapshot, current] = await Promise.all([
        digestTree(snapshotTree),
        digestTree(project.publishRoot, { ignore })
      ]);
      if (snapshot.digest !== expectedDigest || current.digest !== expectedDigest) return this.#sourceChanged(project, "publish", current.digest);
      immutablePath = path.join(project.revisionsRoot, "publish-trees", revisionSlug(snapshot.digest));
      await mkdir(path.dirname(immutablePath), { recursive: true });
      await rename(snapshotTree, immutablePath);
      const buildStage = path.join(project.stagingRoot, `publish-build-${randomUUID()}`);
      this.buildStatus.set(project.projectId, { status: "compiling", source: "publish", requestedDigest: expectedDigest, startedAt: new Date().toISOString() });
      await this.#setOperation(project, { status: "compiling", source: "publish", digest: expectedDigest, startedAt: new Date().toISOString() });
      const compiler = this.texFactory(project);
      try {
        const execution = await compiler.compile({ sourceRoot: immutablePath, rootTexFile: project.rootTexFile, engine: project.engine, outputDirectory: buildStage });
        const result = await this.#commitIfUnblocked(project, "publish", expectedDigest, async () => {
          const current = await digestTree(project.publishRoot, { ignore });
          if (current.digest !== expectedDigest) return this.#sourceChanged(project, "publish", current.digest);
          if (!(await this.#promotionLeaseIsCurrent(project, allowedSessionId, null, expectedLeaseId))) return { status: "blocked", reason: "lease" };
          const pdfPath = await compiler.publishPdf({ sourcePdfPath: execution.pdfPath, destinationDirectory: path.join(project.pdfRoot, "publish"), name: `${revisionSlug(snapshot.digest)}.pdf` });
          if (!(await this.#promotionLeaseIsCurrent(project, allowedSessionId, null, expectedLeaseId))) {
            await rm(pdfPath, { force: true }).catch(() => {});
            return { status: "blocked", reason: "lease" };
          }
          const metadata = { manifest: snapshot.manifest, status: "ready", engine: project.engine, log: execution.log };
          if (sourceGeneratedRevisionId) metadata.sourceGeneratedRevisionId = sourceGeneratedRevisionId;
          if (!(await this.#promotionLeaseIsCurrent(project, allowedSessionId, null, expectedLeaseId))) {
            await rm(pdfPath, { force: true }).catch(() => {});
            return { status: "blocked", reason: "lease" };
          }
          const revision = await this.revisions.record({
            projectId: project.projectId,
            layer: "publish",
            digest: snapshot.digest,
            parentRevisionId: parentRevision?.revisionId || null,
            rootPath: immutablePath,
            pdfPath,
            metadata
          });
          const ready = { status: "ready", digest: snapshot.digest, publishRevision: revision };
          this.buildStatus.set(project.projectId, { ...ready, completedAt: new Date().toISOString() });
          await this.#setOperation(project, { status: "complete", source: "publish", digest: snapshot.digest, revisionId: revision.revisionId, completedAt: new Date().toISOString() });
          return ready;
        }, allowedSessionId, null, expectedLeaseId);
        if (result.status !== "ready") {
          await rm(immutablePath, { recursive: true, force: true });
          immutablePath = null;
        }
        return result;
      } catch (error) {
        await this.revisions.record({
          projectId: project.projectId,
          layer: "publish",
          digest: snapshot.digest,
          parentRevisionId: parentRevision?.revisionId || null,
          rootPath: immutablePath,
          metadata: { manifest: snapshot.manifest, status: "error", engine: project.engine, log: error.log || error.message }
        });
        this.#setBuildError(project, error, "publish");
        await this.#setOperation(project, { status: "error", source: "publish", digest: snapshot.digest, message: error.message, completedAt: new Date().toISOString() });
        throw error;
      } finally {
        await rm(buildStage, { recursive: true, force: true });
      }
    } finally {
      await rm(snapshotStage, { recursive: true, force: true });
    }
  }

  async #ensurePublishTreeRevision(project, expectedDigest, { status = "snapshot" } = {}) {
    const existing = (await this.revisions.list(project.projectId, { layer: "publish", limit: 1000 }))
      .find((revision) => revision.digest === expectedDigest && revision.rootPath);
    if (existing) {
      const verified = await digestTree(existing.rootPath).catch(() => null);
      if (verified?.digest === expectedDigest) return existing;
    }
    const parent = await this.revisions.latest(project.projectId, "publish");
    const stage = path.join(project.stagingRoot, `publish-baseline-${randomUUID()}`);
    const snapshotRoot = path.join(stage, "tree");
    let immutablePath = null;
    await mkdir(snapshotRoot, { recursive: true });
    try {
      await cp(project.publishRoot, snapshotRoot, {
        recursive: true,
        errorOnExist: true,
        filter: projectTreeCopyFilter(project.publishRoot)
      });
      const [snapshot, current] = await Promise.all([
        digestTree(snapshotRoot),
        digestTree(project.publishRoot, { ignore: PUBLISH_TREE_IGNORE })
      ]);
      if (snapshot.digest !== expectedDigest || current.digest !== expectedDigest) {
        throw Object.assign(new Error("本地 TeX 项目树在建立 LyX 资源共同基线时发生变化。"), {
          code: "TEX_TO_LYX_SOURCE_CHANGED",
          statusCode: 409,
          details: { expectedDigest, snapshotDigest: snapshot.digest, currentDigest: current.digest }
        });
      }
      immutablePath = path.join(project.revisionsRoot, "publish-trees", revisionSlug(snapshot.digest));
      await mkdir(path.dirname(immutablePath), { recursive: true });
      await rename(snapshotRoot, immutablePath);
      return await this.revisions.record({
        projectId: project.projectId,
        layer: "publish",
        digest: snapshot.digest,
        parentRevisionId: parent?.revisionId || null,
        rootPath: immutablePath,
        metadata: { manifest: snapshot.manifest, status, immutableSnapshot: true }
      });
    } catch (error) {
      if (immutablePath) await rm(immutablePath, { recursive: true, force: true }).catch(() => {});
      throw error;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  operationPath(project) {
    return path.join(project.dataRoot, "operation.json");
  }

  async #setOperation(project, value) {
    const key = `${project.projectId}:${value.source || "unknown"}`;
    let taskId = value.taskId || this.activeTaskIds.get(key) || null;
    if (!taskId) {
      const task = await this.tasks.create(project.projectId, {
        type: taskTypeFor(value.source),
        source: value.source || null,
        status: value.status,
        digest: value.digest || null,
        startedAt: value.startedAt || value.requestedAt || new Date().toISOString(),
        message: value.message || null,
        reason: value.reason || null,
        completedAt: value.completedAt || null,
        recovery: value.recovery || null
      });
      taskId = task.taskId;
      if (!TERMINAL_TASK_STATUSES.has(value.status)) this.activeTaskIds.set(key, taskId);
    } else {
      this.activeTaskIds.set(key, taskId);
      await this.tasks.update(project.projectId, taskId, {
        status: value.status,
        digest: value.digest || null,
        message: value.message || null,
        reason: value.reason || null,
        completedAt: value.completedAt || (TERMINAL_TASK_STATUSES.has(value.status) ? new Date().toISOString() : null),
        recovery: value.recovery || null
      });
    }
    const operation = { schemaVersion: 2, projectId: project.projectId, ...value, taskId };
    await writeJsonAtomic(this.operationPath(project), operation);
    if (TERMINAL_TASK_STATUSES.has(value.status)) this.activeTaskIds.delete(key);
    return operation;
  }

  async #finishAuthoringBuild(project, { status, digest, trigger, launchId = null, reason = null, message = null, error = null }) {
    const completedAt = new Date().toISOString();
    const resolvedMessage = message || error?.message || null;
    this.buildStatus.set(project.projectId, {
      status,
      source: "authoring",
      digest,
      trigger,
      launchId,
      reason,
      message: resolvedMessage,
      log: error?.log || error?.execution?.stderr || "",
      completedAt
    });
    await this.#setOperation(project, {
      status,
      source: "authoring",
      digest,
      trigger,
      launchId,
      reason,
      message: resolvedMessage,
      completedAt
    });
    performanceTrace("authoring.build.finished", {
      projectId: project.projectId,
      trigger,
      digest,
      status,
      reason,
      errorCode: error?.code || null,
      errorMessage: resolvedMessage
    });
  }

  async #sourceChanged(project, source, digest, details = {}, { ephemeral = false } = {}) {
    const result = { status: "source-changed", source, digest, ...details, queuedAt: new Date().toISOString() };
    if (!ephemeral) {
      this.buildStatus.set(project.projectId, result);
      await this.#setOperation(project, { status: "queued", source, digest, ...details, requestedAt: result.queuedAt });
    }
    return result;
  }

  #setBuildError(project, error, source = null) {
    this.buildStatus.set(project.projectId, { status: "error", source, message: error.message, log: error.log || "", completedAt: new Date().toISOString() });
  }

  async #recoverProject(project) {
    if (project.overleafProjectId) await this.overleafAuthority.recoverLocalPromotion?.(project);
    await this.revisions.reconcile(project.projectId);
    await this.conflicts.reconcile(project.projectId);
    await this.candidates.reconcile(project.projectId);
    await this.#migrateLegacyLocalTransferConflicts(project);
    const operation = await readJson(this.operationPath(project), null);
    const active = new Set(["queued", "exporting", "snapshotting", "compiling", "running"]);
    const interrupted = active.has(operation?.status);
    await rm(project.stagingRoot, { recursive: true, force: true });
    await mkdir(project.stagingRoot, { recursive: true });
    if (interrupted) {
      const recoveredAt = new Date().toISOString();
      const errorState = { status: "error", source: operation.source, message: "服务重启中断了上一次任务。", interruptedDigest: operation.digest, recoveredAt };
      const statusStore = operation.source?.startsWith("tex-to-lyx") ? this.reconciliationStatus : this.buildStatus;
      statusStore.set(project.projectId, errorState);
      await this.#setOperation(project, {
        taskId: operation.taskId,
        status: "interrupted",
        source: operation.source,
        digest: operation.digest,
        startedAt: operation.startedAt || operation.requestedAt || null,
        completedAt: recoveredAt,
        message: errorState.message,
        recovery: {
          detectedAt: recoveredAt,
          action: operation.source === "authoring" ? "requeue-authoring" : "manual-review"
        }
      });
    }
    return { resumeAuthoring: interrupted && operation.source === "authoring" };
  }

  async #migrateLegacyLocalTransferConflicts(project) {
    if (typeof this.overleafAuthority.manifestDigest !== "function") return [];
    const openConflicts = await this.conflicts.list(project.projectId, { status: "open" });
    const migrated = [];
    for (const conflict of openConflicts) {
      if (conflict.kind !== "lyx-to-local-transfer" || conflict.details?.authorityManifestDigests) continue;
      if (!conflict.baselineRevisionId || !conflict.candidateRevisionId) continue;
      const [baselineRevision, candidateRevision] = await Promise.all([
        this.revisions.get(project.projectId, conflict.baselineRevisionId).catch(() => null),
        this.revisions.get(project.projectId, conflict.candidateRevisionId).catch(() => null)
      ]);
      if (!baselineRevision?.rootPath || !candidateRevision?.rootPath) continue;
      const [legacyBaselineDigest, legacyCandidateDigest] = await Promise.all([
        this.overleafAuthority.manifestDigest(baselineRevision.rootPath).catch(() => null),
        this.overleafAuthority.manifestDigest(candidateRevision.rootPath).catch(() => null)
      ]);
      if (conflict.baselineDigest !== legacyBaselineDigest || conflict.candidateDigest !== legacyCandidateDigest) continue;
      await this.conflicts.resolve(project.projectId, conflict.conflictId, {
        resolution: "superseded-digest-scheme",
        replacementRequired: true
      });
      migrated.push(conflict.conflictId);
    }
    return migrated;
  }

  async #heartbeatLeases() {
    const { projects } = await this.registry.list();
    for (const project of projects) await this.leases.heartbeat(project.projectId, { whenDue: true }).catch(() => {});
    await this.nativeLaunches.cleanup().catch(() => {});
  }

  async #monitorNativeLaunches() {
    await this.#reapExitedNativeLaunches().catch(() => {});
    await this.nativeLaunches.cleanup({ maxEntries: 256 }).catch(() => {});
  }

  async #reapExitedNativeLaunches({ projectId = null } = {}) {
    const records = (await this.nativeLaunches.list()).filter((record) => !projectId || record.projectId === projectId);
    const groups = new Map();
    for (const record of records) {
      const key = `${record.projectId}\u0000${record.leaseId}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(record);
    }
    const releasedProjectIds = [];
    const revokedLaunchIds = [];
    for (const group of groups.values()) {
      const states = await Promise.all(group.map(async (record) => {
        if (!Number.isInteger(record.processId) || record.processId <= 0) return { record, state: "unknown" };
        try {
          return { record, state: (await this.nativeProcessIsAlive(record.processId)) === false ? "dead" : "alive" };
        } catch {
          return { record, state: "unknown" };
        }
      }));
      const dead = states.filter((entry) => entry.state === "dead");
      for (const { record } of dead) {
        const revoked = await this.nativeLaunches.revoke(record.launchId).catch(() => ({ revoked: false }));
        if (revoked.revoked) revokedLaunchIds.push(record.launchId);
      }
      if (!dead.length || dead.length !== states.length) continue;
      const record = dead[0].record;
      const lease = await this.leases.read(record.projectId);
      if (lease.owner !== "human" || lease.purpose !== "native-lyx-edit" || lease.leaseId !== record.leaseId || lease.sessionId !== record.sessionId) continue;
      const released = await this.leases.releaseIfMatches(record.projectId, {
        owner: "human",
        sessionId: record.sessionId,
        leaseId: record.leaseId
      });
      if (released.released) {
        await this.nativeLaunches.revokeForLease(record.projectId, record.leaseId).catch(() => {});
        releasedProjectIds.push(record.projectId);
      }
    }
    return { releasedProjectIds, revokedLaunchIds };
  }

}
import { findAdoptedCanonicalAlignment } from "../core/canonical-publish-alignment.mjs";
import { auditProjectGraphics, isEpsProjectPath, normalizeProjectGraphics, normalizeTexGraphicsToSupportedFormats, removeProjectEpsFiles } from "../core/pdf-graphics-policy.mjs";
