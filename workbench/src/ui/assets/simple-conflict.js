import { captureAuthorityDecisionCarryover, restoreAuthorityDecisionCarryover } from "./simple-conflict-carryover.js";
import { conflictIsEditable, terminalConflictError, conflictErrorRecovery } from "./conflict-state.js";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);

function extension(filePath = "") { const name = filePath.split("/").pop() || ""; const dot = name.lastIndexOf("."); return dot > 0 ? name.slice(dot).toLowerCase() : ""; }
function escapeHtml(value) { return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"); }
function isMediaPath(filePath = "") { const ext = extension(filePath); return ext === ".pdf" || IMAGE_EXTENSIONS.has(ext); }
function visibleContent(evidence) {
  if (typeof evidence === "string") return evidence;
  if (typeof evidence?.content === "string") return evidence.content;
  if (typeof evidence?.text === "string") return evidence.text;
  if (evidence?.unavailable || evidence?.exists === false) return evidence?.message || "此侧没有该文件。";
  if (evidence && typeof evidence === "object") return JSON.stringify(evidence, null, 2);
  return "此侧没有可显示的文本证据。";
}
function tokenize(value) {
  const tokens = []; const pattern = /\s|\\[A-Za-z@]+|\\.|[A-Za-z0-9_]+|[^\s]/gu; const text = String(value);
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) tokens.push({ value: match[0], key: match[0], start: match.index, end: match.index + match[0].length });
  return tokens;
}
function sparseTokenMatches(a, b, keepA, keepB) {
  // Myers follows the small edit distance instead of allocating an N*M
  // table or falsely treating everything between two distant edits as new.
  const frontier = new Map([[1, 0]]); const trace = [];
  for (let distance = 0; distance <= Math.min(a.length + b.length, 1024); distance += 1) {
    trace.push(new Map(frontier));
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      let x = diagonal === -distance || (diagonal !== distance && (frontier.get(diagonal - 1) ?? -1) < (frontier.get(diagonal + 1) ?? -1))
        ? frontier.get(diagonal + 1) ?? 0 : (frontier.get(diagonal - 1) ?? 0) + 1;
      let y = x - diagonal;
      while (x < a.length && y < b.length && a[x].key === b[y].key) { x += 1; y += 1; }
      frontier.set(diagonal, x);
      if (x < a.length || y < b.length) continue;
      for (let step = distance; step >= 0; step -= 1) {
        const previous = trace[step]; const k = x - y;
        const previousK = k === -step || (k !== step && (previous.get(k - 1) ?? -1) < (previous.get(k + 1) ?? -1)) ? k + 1 : k - 1;
        const previousX = previous.get(previousK) ?? 0; const previousY = previousX - previousK;
        while (x > previousX && y > previousY) { keepA.add(--x); keepB.add(--y); }
        x = previousX; y = previousY;
      }
      return;
    }
  }
  // Bound pathological unrelated inputs. Exact prefix/suffix are still safe
  // matches; localized server ranges limit this fallback to the changed block.
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix].key === b[prefix].key) { keepA.add(prefix); keepB.add(prefix++); }
  let ai = a.length - 1; let bi = b.length - 1;
  while (ai >= prefix && bi >= prefix && a[ai].key === b[bi].key) { keepA.add(ai--); keepB.add(bi--); }
}
function changedTokenIndexes(left, right) {
  const a = tokenize(left); const b = tokenize(right); const keepA = new Set(); const keepB = new Set();
  if (a.length * b.length > 1_000_000) {
    sparseTokenMatches(a, b, keepA, keepB);
  } else {
  const table = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i -= 1) for (let j = b.length - 1; j >= 0; j -= 1) table[i][j] = a[i].key === b[j].key ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    let i = 0; let j = 0;
    while (i < a.length && j < b.length) { if (a[i].key === b[j].key) { keepA.add(i); keepB.add(j); i += 1; j += 1; } else if (table[i + 1][j] >= table[i][j + 1]) i += 1; else j += 1; }
  }
  return { a, b, left: new Set(a.map((_, k) => k).filter((k) => !keepA.has(k))), right: new Set(b.map((_, k) => k).filter((k) => !keepB.has(k))) };
}
function sideRange(item, side) {
  const source = item?.[side]
    || item?.[side === "current" ? "local" : side === "incoming" ? "remote" : side]
    || item?.[side === "current" ? "original" : side === "incoming" ? "candidate" : side]
    || item?.[side === "incoming" ? "roundTrip" : side] || {};
  const start = Number(source.startLine || item?.startLine); const end = Number(source.endLine || item?.endLine || start);
  const offset = (value) => value == null || value === "" ? null : Number(value);
  return start > 0 ? { start, end: Math.max(start, end || start), startOffset: offset(source.startOffset), endOffset: offset(source.endOffset) } : null;
}
function rangeBounds(text, range) {
  if (!range) return null;
  if (range.startOffset != null && range.endOffset != null && Number.isFinite(range.startOffset) && Number.isFinite(range.endOffset) && range.startOffset >= 0 && range.endOffset >= range.startOffset && range.endOffset <= text.length) return { start: range.startOffset, end: range.endOffset };
  const starts = [0]; for (let index = 0; index < text.length; index += 1) if (text[index] === "\n") starts.push(index + 1);
  return { start: starts[Math.max(0, range.start - 1)] ?? text.length, end: starts[range.end] ?? text.length };
}
function changedSpans(content, otherContent, range, otherRange) {
  const bounds = rangeBounds(content, range); const otherBounds = rangeBounds(otherContent, otherRange); if (!bounds || !otherBounds) return [];
  const diff = changedTokenIndexes(content.slice(bounds.start, bounds.end), otherContent.slice(otherBounds.start, otherBounds.end));
  if (bounds.start === bounds.end && otherBounds.start !== otherBounds.end) return [{ start: bounds.start, end: bounds.end, empty: true }];
  const anchors = [];
  const matchesA = diff.a.map((_, index) => index).filter((index) => !diff.left.has(index));
  const matchesB = diff.b.map((_, index) => index).filter((index) => !diff.right.has(index));
  let previousA = -1; let previousB = -1;
  for (let index = 0; index <= matchesA.length; index += 1) {
    const a = matchesA[index] ?? diff.a.length; const b = matchesB[index] ?? diff.b.length;
    if (a === previousA + 1 && b > previousB + 1) {
      const start = bounds.start + (diff.a[a]?.start ?? bounds.end - bounds.start);
      anchors.push({ start, end: start, empty: true });
    }
    previousA = a; previousB = b;
  }
  return [...anchors, ...[...diff.left].map((index) => ({ start: bounds.start + diff.a[index].start, end: bounds.start + diff.a[index].end }))].sort((left, right) => left.start - right.start || left.end - right.end);
}
function visibleWhitespace(value) {
  return [...String(value)].map((character) => {
    const symbol = { " ": "·", "\t": "⇥", "\u00a0": "⍽", "\n": "↵" }[character];
    const label = { " ": "空格", "\t": "制表符", "\u00a0": "不换行空格", "\n": "换行" }[character];
    return symbol ? `<span class="diff-whitespace" data-symbol="${symbol}" title="${label}">${character === "\n" ? "" : character}</span>` : escapeHtml(character);
  }).join("");
}
function emptyAnchor(tone = "conflict") {
  return `<mark class="field-diff ${tone}-diff empty-diff" role="img" aria-label="另一侧新增位置" title="另一侧在此处有新增内容；竖线是差异标记，不属于文件"></mark>`;
}
function highlightedLine(line, offset, spans, tone) {
  let cursor = 0; let output = "";
  for (const span of spans) {
    if (span.empty && span.start >= offset && span.start <= offset + line.length) {
      const anchor = span.start - offset;
      output += escapeHtml(line.slice(cursor, anchor)) + emptyAnchor(tone);
      cursor = anchor; continue;
    }
    const start = Math.max(0, span.start - offset); const end = Math.min(line.length, span.end - offset); if (end <= start || start < cursor) continue;
    output += escapeHtml(line.slice(cursor, start)); output += `<mark class="field-diff ${tone}-diff">${visibleWhitespace(line.slice(start, end))}</mark>`; cursor = end;
  }
  return `${output}${escapeHtml(line.slice(cursor))}` || " ";
}
function renderCode(content, otherContent, range, otherRange, tone = "conflict") {
  const text = String(content ?? "").replace(/\r\n?/g, "\n"); const other = String(otherContent ?? "").replace(/\r\n?/g, "\n"); const lines = text.split("\n"); const spans = changedSpans(text, other, range, otherRange); let offset = 0;
  return `<pre class="conflict-code">${lines.map((line, index) => {
    let body = highlightedLine(line, offset, spans, tone);
    const end = offset + line.length;
    if (index < lines.length - 1 && spans.some((span) => span.start <= end && span.end > end)) body += `<mark class="field-diff ${tone}-diff">${visibleWhitespace("\n")}</mark>`;
    offset += line.length + 1;
    const active = range && index + 1 >= range.start && index + 1 <= range.end ? ` conflict-range ${tone}-range` : "";
    return `<span class="conflict-code-line${active}" data-line="${index + 1}"><span class="conflict-line-no">${index + 1}</span><span class="conflict-line-text">${body}</span></span>`;
  }).join("")}</pre>`;
}
function renderFocusedDifference(content, otherContent, range, otherRange, tone = "conflict") {
  const text = String(content ?? "").replace(/\r\n?/g, "\n");
  const other = String(otherContent ?? "").replace(/\r\n?/g, "\n");
  const spans = changedSpans(text, other, range, otherRange);
  if (!spans.length) return '<p class="diff-empty-note">此侧没有改动字符；可查看另一侧新增或删除的内容。</p>';
  const bounds = rangeBounds(text, range);
  if (bounds && bounds.start === bounds.end) return `<p class="diff-empty-note">${emptyAnchor(tone)}此侧无内容；请查看另一侧的新增或删除。</p>`;
  const windows = [];
  for (const span of spans) {
    const start = Math.max(0, span.start - 28); const end = Math.min(text.length, span.end + 28);
    const previous = windows.at(-1);
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
    else windows.push({ start, end });
  }
  return windows.map(({ start, end }) => {
    let cursor = start; let body = "";
    for (const span of spans.filter((span) => span.start >= start && span.end <= end)) {
      body += escapeHtml(text.slice(cursor, span.start));
      body += span.empty ? emptyAnchor(tone)
        : `<mark class="field-diff ${tone}-diff">${visibleWhitespace(text.slice(span.start, span.end))}</mark>`;
      cursor = span.end;
    }
    return `<pre>${start ? "…" : ""}${body}${escapeHtml(text.slice(cursor, end))}${end < text.length ? "…" : ""}</pre>`;
  }).join("");
}
function reviewTone(review) { return ["safe", "caution", "conflict"].includes(review?.riskLevel) ? review.riskLevel : "conflict"; }
export { renderFocusedDifference };

export function renderSourceUpdatePreview(preview) {
  if (!preview) return "";
  const sections = preview.sections.map((section) => {
    const hunks = section.hunks.map((hunk) => {
      const range = (side) => ({ start: 1, end: side.text.split("\n").length, startOffset: 0, endOffset: side.text.length });
      return `${hunk.label ? `<p class="conversion-change-label ${hunk.autoAccepted ? "safe-text" : ""}">${escapeHtml(hunk.label)}</p>` : ""}<div class="update-diff-hunk">${["before", "after"].map((side, index) => {
        const before = hunk[side].text, after = hunk[index ? "before" : "after"].text, tone = index ? "safe" : "conflict";
        return `<article><h4>${escapeHtml(index ? section.afterLabel : section.beforeLabel)} · 第 ${hunk[side].startLine}–${hunk[side].endLine} 行</h4><div class="update-focused">${renderFocusedDifference(before, after, range(hunk[side]), range(hunk[index ? "before" : "after"]), tone)}</div><details class="update-full"><summary>查看完整变化片段</summary>${renderCode(before, after, range(hunk[side]), range(hunk[index ? "before" : "after"]), tone)}</details></article>`;
      }).join("")}</div>`;
    }).join("");
    const accepted = section.hunks.filter((hunk) => hunk.autoAccepted).length;
    return `<details open><summary>${escapeHtml(section.label)} · ${section.hunks.length} 处差异${accepted ? ` · ${accepted} 处等价格式默认接受` : ""}</summary>${hunks || "<p>没有变化。</p>"}</details>`;
  }).join("");
  return `<div class="update-diff"><p>${escapeHtml(preview.path)} · 红色为原稿差异，绿色为更新后差异。空白差异：· 空格，⇥ 制表符，↵ 换行。细竖线表示另一侧新增位置；这些标记不属于文件。未修改段落已折叠。</p>${sections}</div>`;
}

export function scrollConflictFieldIntoView(container, line, fragmentText = "") {
  if (!line) return;
  const command = String(fragmentText).match(/\\[A-Za-z@]+\*?/)?.[0];
  const field = (command ? [...line.querySelectorAll("mark.field-diff")].find((mark) => mark.textContent === command) : null) || line.querySelector("mark.field-diff") || line;
  const view = container.getBoundingClientRect();
  const target = field.getBoundingClientRect();
  container.scrollTop = Math.max(0, container.scrollTop + target.top - view.top - (container.clientHeight - target.height) / 2);
  container.scrollLeft = field === line ? 0 : Math.max(0, container.scrollLeft + target.left - view.left - (container.clientWidth - Math.min(target.width, container.clientWidth)) / 2);
}
function riskLabel(entry, review) { return review?.riskLabel || (entry.reviewable === false || entry.media ? "资源冲突" : entry.reviewItems?.length ? "语义差异" : "内容差异"); }
function pendingConflict(conflict) { return conflictIsEditable(conflict, "local"); }
function pendingAuthorityConflict(conflict) { return conflictIsEditable(conflict); }
function visibleCandidateWarning(item) {
  const line = typeof item === "string" ? item : item?.message || JSON.stringify(item);
  return /^(?:table\[\d+\]:|Sorted:|Number of tags:)/i.test(line) ? null : line;
}
const TERMINAL_CANDIDATE_STATES = new Set(["adopted", "superseded", "rejected"]);
const DIRECT_ADOPTION_CANDIDATE_STATES = new Set(["ready", "ready-with-notes"]);
export function texCandidateUsesSyncNormalization(candidate) {
  return candidate?.metadata?.syncMergeProof?.schemaVersion === 1
    && candidate.metadata.syncMergeProof.workflow === "overleaf-to-lyx"
    && candidate.metadata.syncMergeProof.stage === "merged";
}
export function texCandidateAllowsDirectAdoption(candidate, entries = []) {
  return Boolean(candidate
    && DIRECT_ADOPTION_CANDIDATE_STATES.has(candidate.state)
    && entries.length
    && entries.every((entry) => !entry.resource && !(entry.reviewItems?.length)));
}
export function texCandidateBlockingDiagnostics(candidate) {
  if (candidate?.state !== "blocked") return [];
  const report = candidate?.report || {};
  const failedChecks = (report.checks || []).filter((item) => item.status === "fail");
  return [
    report.summary,
    ...(report.destructiveWarnings || []).map((item) => typeof item === "string" ? item : [item?.code, item?.message].filter(Boolean).join("：")),
    ...failedChecks.map((item) => `${item.label || item.name || "检查"}：${item.status || "fail"}`)
  ].filter(Boolean);
}
export function recordTexResourceDecision(entry, decision, resourceDecisions = {}, resourceManualText = {}) {
  if (!entry?.resource || !entry.path || !decision) return { resourceDecisions, resourceManualText };
  const mapped = { current: "keep-current", incoming: "keep-candidate", manual: "manual" }[decision.choice];
  if (!mapped) return { resourceDecisions, resourceManualText };
  const nextDecisions = { ...resourceDecisions, [entry.path]: mapped };
  const nextManualText = { ...resourceManualText };
  if (mapped === "manual" && typeof decision.resolvedText === "string") nextManualText[entry.path] = decision.resolvedText;
  else delete nextManualText[entry.path];
  return { resourceDecisions: nextDecisions, resourceManualText: nextManualText };
}
export function composeTexReviewDraft(entry, decisions = new Map()) {
  const reviews = entry?.reviewItems || [];
  const choices = reviews.map((review) => decisions.get(review.reviewId)?.choice);
  if (reviews.length && choices.every((choice) => choice === "current")) return visibleContent(entry.current);
  if (reviews.length && choices.every((choice) => choice === "incoming")) return visibleContent(entry.incoming);

  const source = visibleContent(entry?.current).replace(/\r\n?/g, "\n");
  const replacements = [];
  for (const review of reviews) {
    const decision = decisions.get(review.reviewId);
    const frozen = visibleContent(review.original || review.current || review.local || {}).replace(/\r\n?/g, "\n");
    const exactStart = Number(review.original?.startOffset);
    const exactEnd = Number(review.original?.endOffset);
    const exact = Number.isInteger(exactStart) && Number.isInteger(exactEnd)
      && exactStart >= 0 && exactEnd >= exactStart && exactEnd <= source.length
      && source.slice(exactStart, exactEnd) === frozen
      ? { start: exactStart, end: exactEnd }
      : null;
    const approximate = rangeBounds(source, sideRange(review, "original"));
    let start = -1;
    if (frozen) {
      for (let offset = source.indexOf(frozen); offset >= 0; offset = source.indexOf(frozen, offset + 1)) {
        if (start < 0 || Math.abs(offset - (approximate?.start || 0)) < Math.abs(start - (approximate?.start || 0))) start = offset;
      }
    }
    const bounds = exact || (start >= 0 ? { start, end: start + frozen.length } : approximate);
    if (!bounds) continue;
    replacements.push({
      start: bounds.start,
      end: bounds.end,
      text: decision?.resolvedText ?? source.slice(bounds.start, bounds.end)
    });
  }
  replacements.sort((left, right) => left.start - right.start || left.end - right.end);
  let cursor = 0;
  let text = "";
  for (const replacement of replacements) {
    if (replacement.start < cursor) throw new Error("TeX 审阅范围发生重叠，请重新生成候选。");
    text += source.slice(cursor, replacement.start);
    text += replacement.text;
    cursor = replacement.end;
  }
  return `${text}${source.slice(cursor)}`;
}
function isMissingCandidateError(error) {
  if (new Set(["CANDIDATE_NOT_FOUND", "TEX_TO_LYX_CANDIDATE_STALE"]).has(error?.code)) return true;
  return /ENOENT|candidate[^\n]*(?:not found|unavailable)|候选[^\n]*(?:不存在|失效)/i.test(`${error?.message || ""}\n${JSON.stringify(error?.details || {})}`);
}

export function createSimpleConflictStudio({ api, getProject, onClose, onChanged, showToast }) {
  const ids = ["conflictStudio", "conflictBack", "conflictTaskLabel", "conflictPendingBadge", "conflictProgressText", "conflictProgressBar", "conflictFilter", "conflictAllCount", "conflictPendingCount", "conflictPathList", "conflictQueueResolvedLabel", "conflictQueuePendingLabel", "conflictQueueHint", "conflictEditor", "conflictPrevious", "conflictNext", "conflictLocate", "conflictCounter", "toggleBaseline", "copyConflictDebug", "conflictCompare", "baselinePane", "baselineTitle", "currentTitle", "incomingTitle", "baselineEvidence", "currentEvidence", "incomingEvidence", "conflictMergeTitle", "conflictMergeMode", "conflictMergeLegend", "conflictMergeText", "conflictMergeHighlight", "conflictMergeMedia", "conflictInfoPath", "conflictInfoType", "conflictInfoRisk", "chooseCurrent", "chooseIncoming", "chooseDelete", "conflictBulkChoices", "chooseAllCurrent", "chooseAllIncoming", "conflictBaselineSummary", "candidateDiagnostics", "candidateDiagnosticsBody", "conflictItemState", "conflictItemCount", "conflictDifferenceType", "saveConflictItem", "conflictRemainingText", "conflictResolvedText", "conflictLater", "applyConflictDecisions", "conflictApplyHint", "conflictConfirmDialog", "conflictConfirmSummary"];
  const el = Object.fromEntries(ids.map((id) => [id, document.getElementById(id)]));
  el.previewSyncChanges = document.getElementById("previewSyncChanges");
  el.conflictFieldSummary = document.getElementById("conflictFieldSummary");
  el.conflictFieldSummaryBody = document.getElementById("conflictFieldSummaryBody");
  const state = { open: false, kind: null, projectId: null, id: null, taskLabel: "同步任务", raw: null, entries: [], entryIndex: 0, reviewIndex: 0, filter: "all", decisions: new Map(), manual: new Map(), resourceDecisions: {}, resourceManualText: {}, busy: false, syncingScroll: false, settingMergeText: false, baselineVisible: false, mergeDraft: null, resume: null, continuationConflictId: null, decisionCarryover: null };

  function currentEntry() { return state.entries[state.entryIndex] || null; }
  let studioGeneration = 0;
  let locationGeneration = 0;
  async function studioApi(url, options) {
    const generation = studioGeneration;
    const result = await api(url, options);
    if (generation !== studioGeneration) throw Object.assign(new Error("审阅任务已切换，已忽略旧响应。"), { code: "STUDIO_CHANGED" });
    return result;
  }
  function currentReview() { const entry = currentEntry(); return entry?.reviewItems?.[state.reviewIndex] || null; }
  function itemDecisionsEnabled(entry) { return Boolean((!entry?.resource || entry?.canonical) && entry?.reviewItems?.length && (state.kind !== "local" || state.raw?.treeMerge)); }
  function directTexAdoption() { return state.kind === "tex" && texCandidateAllowsDirectAdoption(state.raw?.candidate, state.entries); }
  function syncNormalization() { return state.kind === "tex" && texCandidateUsesSyncNormalization(state.raw?.candidate); }
  function texReviewPolicy() { return state.raw?.reviewPolicy || state.raw?.candidate?.report?.reviewPolicy || {}; }
  function blockedTexCandidate() { return state.kind === "tex" && state.raw?.candidate?.state === "blocked" && !texReviewPolicy().canChooseVersions; }
  function diagnosticOnlyEntry(entry) { return blockedTexCandidate() && !entry?.resource; }
  function decisionKey(entry = currentEntry()) { if (!entry) return ""; const review = currentReview(); return itemDecisionsEnabled(entry) && review ? review.reviewId : entry.path; }
  function entryDecisionKeys(entry) { if (entry.autoMerged) return []; if (itemDecisionsEnabled(entry)) return entry.reviewItems.map((review) => review.reviewId); if (state.kind === "tex" && !entry.resource) return []; return [entry.path]; }
  function decisionUnits() { return directTexAdoption() || blockedTexCandidate() ? [] : state.entries.flatMap((entry) => entryDecisionKeys(entry).map((key) => ({ entry, key }))); }
  function resolvedCount() { return decisionUnits().filter((item) => state.decisions.has(item.key)).length; }
  function pendingCount() { return Math.max(0, decisionUnits().length - resolvedCount()); }
  function allReviewItems() { return state.entries.flatMap((entry, entryIndex) => { if (!directTexAdoption() && !entryDecisionKeys(entry).length) return []; return (entry.reviewItems?.length ? entry.reviewItems : [null]).map((review, reviewIndex) => ({ entryIndex, reviewIndex, review })); }); }

  function normalizeAuthority(result) {
    return (result.conflicts || []).map((item) => {
      const tex = /\.(?:tex|ltx)$/i.test(item.path || "");
      return {
        path: item.path,
        baseline: item.text?.baseline ?? item.baseline,
        current: item.text?.local ?? item.local,
        incoming: item.text?.remote ?? item.remote,
        reviewable: item.reviewable !== false,
        reviewItems: item.reviewItems || [], mergeDraftText: item.mergeDraftText, autoMerged: item.autoMerged === true, reviewProof: item.reviewProof,
        media: isMediaPath(item.path),
        sideNames: { baseline: "baseline", current: "local", incoming: "remote" },
        labels: tex
          ? ["共同 TeX 基线", "本地 LyX 导出的 TeX", "Overleaf 最新 TeX"]
          : ["共同文件基线", "本地 LyX 项目文件", "Overleaf 最新项目文件"],
        choiceLabels: tex
          ? ["保留本地 LyX 冲突片段", "采用 Overleaf 冲突片段"]
          : ["保留本地项目文件", "采用 Overleaf 项目文件"]
      };
    });
  }
  function normalizeLocal(result) {
    if (result.treeMerge) { const lyxToLocal = result.conflict?.kind === "lyx-to-local-transfer"; return (result.treeMerge.paths || []).map((item) => ({ path: item.path, baseline: item.baseline, current: item.current, incoming: item.candidate, reviewable: item.reviewable !== false, reviewItems: item.reviewItems || [], mergeDraftText: item.mergeDraftText, autoMerged: item.autoMerged === true, reviewProof: item.reviewProof, media: isMediaPath(item.path), sideNames: { baseline: "baseline", current: "current", incoming: "candidate" }, labels: lyxToLocal ? ["共同基线", "Overleaf 本地副本（当前）", "最新 LyX 导出候选"] : ["共同基线", "当前版本", "候选版本"], choiceLabels: lyxToLocal ? ["保留 Overleaf 本地副本", "采用最新 LyX 导出"] : null })); }
    const item = result.canonicalReview || {}; return [{ path: item.path || result.conflict?.paths?.[0] || "main.lyx", baseline: item.baseline, current: item.current, incoming: item.candidate, reviewable: item.reviewable !== false, reviewItems: item.reviewItems || [], mergeDraftText: item.mergeDraftText, autoMerged: item.autoMerged === true, reviewProof: item.reviewProof, media: isMediaPath(item.path), labels: ["共同版本", item.leftLabel || "LyX 当前版本", item.rightLabel || "候选版本"], leftResolution: item.leftResolution, rightResolution: item.rightResolution, leftDisabled: item.leftDisabled, rightDisabled: item.rightDisabled }];
  }
  function normalizeTex(result) {
    const original = result.workshop?.documents?.original || result.documents?.original || {}; const roundTrip = result.workshop?.documents?.roundTrip || result.documents?.roundTrip || {};
    const candidate = result.candidate || result.workshop?.candidate || {}; const reviewItems = result.workshop?.reviewItems || result.reviewItems || candidate.report?.reviewItems || [];
    const resourceConflicts = result.workshop?.resourceConflicts || result.resourceConflicts || [];
    const canonical = result.workshop?.canonicalReview || result.canonicalReview;
    return [
      { path: candidate.report?.mainTexPath || "main.tex", baseline: original, current: original, incoming: roundTrip, reviewable: true, reviewItems, media: false, labels: ["原始 TeX", "当前审阅稿", "LyX 往返 TeX"] },
      ...(canonical?.reviewItems?.length ? [{ path: "canonical LyX 内容变化", canonical: true, resource: true, current: canonical.current, incoming: canonical.candidate, reviewable: true, reviewItems: canonical.reviewItems.map((item) => ({ ...item, original: item.current, roundTrip: item.candidate })), leftDisabled: true, labels: ["", "当前 canonical LyX 导出", "将采纳的 LyX 候选内容"], choiceLabels: ["保留当前（请返回修正合并稿）", "明确接受此项内容变化"] }] : []),
      ...resourceConflicts.map((item) => ({ path: item.path, baseline: item.baseline || null, current: item.current, incoming: item.candidate, reviewable: item.reviewable !== false, reviewItems: item.reviewItems || [], mergeDraftText: item.mergeDraftText, autoMerged: item.autoMerged === true, reviewProof: item.reviewProof, media: isMediaPath(item.path), resource: true, labels: ["共同资源基线", "LyX 当前资源", "Overleaf 候选资源"], choiceLabels: ["保留 LyX 当前资源", "采用 Overleaf 候选资源"] }))
    ];
  }

  async function loadAuthority(conflictId) {
    const result = await studioApi(`/projects/${encodeURIComponent(state.projectId)}/sync/conflicts/${encodeURIComponent(conflictId)}`);
    const terminal = terminalConflictError(result);
    if (terminal) throw terminal;
    state.raw = result; state.id = conflictId; state.entries = normalizeAuthority(result);
    if (!state.resume && new Set(["overleaf-to-lyx", "lyx-to-overleaf-prepare"]).has(result.workflowContext?.workflow)) state.resume = result.workflowContext.workflow;
    const reverse = { "keep-local": "current", "keep-remote": "incoming", manual: "manual", delete: "delete" }; for (const [path, choice] of Object.entries(result.decisions || {})) { const normalized = reverse[choice]; if (normalized) state.decisions.set(path, { choice: normalized, resolvedText: result.manualText?.[path] || "" }); if (result.manualText?.[path]) state.manual.set(path, result.manualText[path]); }
    for (const entry of state.entries) {
      for (const decision of entry.reviewProof?.decisions || []) {
        const review = entry.reviewItems.find((item) => item.reviewId === decision.reviewId);
        if (!review) continue;
        const choice = { "keep-local": "current", "keep-candidate": "incoming", manual: "manual" }[decision.choice];
        if (!choice) continue;
        state.decisions.set(decision.reviewId, { choice, resolvedText: choice === "manual" ? decision.resolvedText : visibleContent(reviewSide(review, choice)) });
      }
    }
    const carryover = restoreAuthorityDecisionCarryover(state.entries, state.decisionCarryover);
    for (const [key, decision] of carryover.decisions) {
      if (state.decisions.has(key)) continue;
      state.decisions.set(key, decision);
      if (decision.choice === "manual") state.manual.set(key, decision.resolvedText);
    }
    return carryover;
  }
  async function loadLocal(conflictId) { const result = await studioApi(`/projects/${encodeURIComponent(state.projectId)}/conflicts/${encodeURIComponent(conflictId)}/workshop`); const terminal = terminalConflictError(result.conflict, "local"); if (terminal) throw terminal; state.raw = result; state.id = conflictId; state.entries = normalizeLocal(result); }
  function clearCandidateReviewState() { state.id = null; state.raw = null; state.entries = []; state.decisions.clear(); state.manual.clear(); state.resourceDecisions = {}; state.resourceManualText = {}; state.entryIndex = 0; state.reviewIndex = 0; state.mergeDraft = null; }
  async function recoverTexCandidate(staleCandidateId) {
    const latest = await studioApi(`/projects/${encodeURIComponent(state.projectId)}/transfer/local-to-lyx/candidate`);
    const replacement = latest.candidate;
    if (!replacement || replacement.candidateId === staleCandidateId || TERMINAL_CANDIDATE_STATES.has(replacement.state)) {
      const error = new Error("原审阅候选已失效，且当前没有不同的新候选。请重新执行更新或发布准备，生成新的冻结证据后再审阅。");
      error.code = "TEX_TO_LYX_CANDIDATE_STALE"; error.details = { candidateId: staleCandidateId }; throw error;
    }
    clearCandidateReviewState();
    await loadTex(replacement.candidateId, { recoverStale: false });
    showToast("原审阅候选已失效，已加载最新候选。请重新审阅并再次确认。", true);
  }
  async function loadTex(candidateId = null, { recoverStale = true } = {}) {
    const latest = candidateId ? { candidate: { candidateId } } : await studioApi(`/projects/${encodeURIComponent(state.projectId)}/transfer/local-to-lyx/candidate`);
    const id = candidateId || latest.candidate?.candidateId; if (!id) throw new Error("当前没有待审阅的 TeX→LyX 候选。");
    try {
      const result = await studioApi(`/projects/${encodeURIComponent(state.projectId)}/transfer/local-to-lyx/candidates/${encodeURIComponent(id)}/workshop`); state.raw = { ...result, candidate: result.candidate || latest.candidate }; state.id = id; state.entries = normalizeTex(state.raw); for (const entry of state.entries.filter((item) => item.resource && !item.canonical)) { const saved = state.resourceDecisions[entry.path]; const choice = { "keep-current": "current", "keep-candidate": "incoming", manual: "manual" }[saved]; if (choice) state.decisions.set(entry.path, { choice, resolvedText: choice === "manual" ? state.resourceManualText[entry.path] || "" : visibleContent(choice === "current" ? entry.current : entry.incoming) }); } if (!blockedTexCandidate() && !state.entries[0]?.reviewItems?.length && state.entries.some((entry) => entry.resource)) state.entryIndex = state.entries.findIndex((entry) => entry.resource);
      if (syncNormalization() && !blockedTexCandidate()) {
        state.entries[0].labels = ["合并稿", "合并后的 TeX（原始写法）", "LyX 往返 TeX"];
        if (!texReviewPolicy().requiresExplicitChoices) {
        for (const review of state.entries[0].reviewItems || []) {
          const resolvedText = review.roundTrip?.text || "";
          state.decisions.set(review.reviewId, { choice: "incoming", resolvedText });
          state.manual.set(review.reviewId, resolvedText);
        }
        }
      }
    } catch (error) {
      if (candidateId && recoverStale && isMissingCandidateError(error)) return recoverTexCandidate(candidateId);
      throw error;
    }
  }
  async function discover() {
    const local = await studioApi(`/projects/${encodeURIComponent(state.projectId)}/conflicts`); const conflict = (local.conflicts || []).find(pendingConflict);
    if (conflict) { state.kind = "local"; await loadLocal(conflict.conflictId || conflict.id); return; }
    const sync = await studioApi(`/projects/${encodeURIComponent(state.projectId)}/sync`); const authority = (sync.conflicts || []).find(pendingAuthorityConflict);
    if (authority) { state.kind = "authority"; await loadAuthority(authority.id || authority.conflictId); return; }
    const latest = await studioApi(`/projects/${encodeURIComponent(state.projectId)}/transfer/local-to-lyx/candidate`);
    if (!latest.candidate || TERMINAL_CANDIDATE_STATES.has(latest.candidate.state)) throw new Error("当前没有待处理冲突或待审阅 LyX 候选。");
    state.kind = "tex"; await loadTex(latest.candidate.candidateId);
  }

  function setOpen(open) { state.open = open; el.conflictStudio.hidden = !open; document.querySelector(".simple-app")?.classList.toggle("conflict-active", open); }
  function setBaselineVisible(visible) {
    state.baselineVisible = Boolean(visible);
    el.conflictCompare.classList.toggle("baseline-collapsed", !state.baselineVisible);
    el.baselinePane.setAttribute("aria-hidden", String(!state.baselineVisible));
    el.baselinePane.inert = !state.baselineVisible;
    el.toggleBaseline.setAttribute("aria-expanded", String(state.baselineVisible));
    el.toggleBaseline.textContent = state.baselineVisible ? "隐藏共同基线" : "显示共同基线";
  }
  async function open({ kind = "discover", conflictId = null, candidateId = null, taskLabel = "同步任务", projectId = null, resume = null, continuationConflictId = null, decisionCarryover = null } = {}) {
    if (state.busy) throw new Error("正在提交当前审阅，请等待完成后再切换任务。");
    const generation = ++studioGeneration;
    el.conflictConfirmDialog.close();
    state.id = null; state.raw = null;
    state.projectId = projectId || getProject()?.projectId; if (!state.projectId) throw new Error("请先选择项目。");
    state.kind = kind; state.taskLabel = taskLabel; state.resume = resume; state.continuationConflictId = continuationConflictId; state.decisionCarryover = decisionCarryover; state.entries = []; state.decisions.clear(); state.manual.clear(); state.resourceDecisions = {}; state.resourceManualText = {}; state.entryIndex = 0; state.reviewIndex = 0; state.filter = "all"; setBaselineVisible(false); setOpen(false);
    try { const carryover = kind === "authority" ? await loadAuthority(conflictId) : null; if (kind === "local") await loadLocal(conflictId); else if (kind === "tex") await loadTex(candidateId); else if (kind === "discover") await discover(); if (!state.entries.length) throw new Error("当前任务没有可处理的冲突项。"); render(); setOpen(true); if (kind === "authority" && decisionCarryover) showToast(carryover?.restored ? `远端证据已更新；${carryover.restored} 项未变化的决定已安全保留，${carryover.dropped} 项需要重新审阅。` : "远端证据已更新；旧决定涉及已变化内容，必须重新审阅。"); }
    catch (error) { if (generation !== studioGeneration) return; setOpen(false); throw error; }
  }
  function close() { if (state.busy) return; ++studioGeneration; setOpen(false); el.conflictConfirmDialog.close(); onClose?.(); }

  function previewUrl(entry, side) {
    if (state.kind === "tex" && entry.resource) {
      const sideName = side === "baseline" ? "baseline" : side === "current" ? "current" : side === "incoming" ? "candidate" : null;
      return sideName ? `/api/projects/${encodeURIComponent(state.projectId)}/transfer/local-to-lyx/candidates/${encodeURIComponent(state.id)}/resource-preview?${new URLSearchParams({ side: sideName, path: entry.path })}` : null;
    }
    const sideName = entry.sideNames?.[side]; if (!sideName) return null; const base = state.kind === "authority" ? `/projects/${encodeURIComponent(state.projectId)}/sync/conflicts/${encodeURIComponent(state.id)}/preview` : `/projects/${encodeURIComponent(state.projectId)}/conflicts/${encodeURIComponent(state.id)}/preview`;
    return `/api${base}?${new URLSearchParams({ side: sideName, path: entry.path })}`;
  }
  function evidenceContent(entry, side, otherSide) {
    const target = el[`${side}Evidence`]; const evidence = entry[side]; const url = previewUrl(entry, side);
    if (entry.media && url) { if (evidence == null || evidence?.exists === false) { target.innerHTML = '<div class="conflict-media-evidence"><p>此版本中没有该资源。</p></div>'; return; } const tag = extension(entry.path) === ".pdf" ? `<iframe title="${escapeHtml(side)} PDF 证据" src="${escapeHtml(url)}"></iframe>` : `<img alt="${escapeHtml(side)} 图片证据" src="${escapeHtml(url)}">`; target.innerHTML = `<div class="conflict-media-evidence">${tag}</div>`; return; }
    const content = visibleContent(evidence); const other = visibleContent(entry[otherSide]); const review = currentReview(); const sourceSide = side === "current" ? (state.kind === "tex" ? "original" : "current") : side === "incoming" ? (state.kind === "tex" ? "roundTrip" : "incoming") : "baseline"; const otherSourceSide = otherSide === "current" ? (state.kind === "tex" ? "original" : "current") : otherSide === "incoming" ? (state.kind === "tex" ? "roundTrip" : "incoming") : "baseline";
    target.innerHTML = renderCode(content, other, sideRange(review, sourceSide), sideRange(review, otherSourceSide), reviewTone(review));
  }
  function renderQueue() {
    const directAdoption = directTexAdoption(); el.conflictPathList.replaceChildren(); const entries = state.entries.map((entry, index) => ({ entry, index })).filter(({ entry }) => { const keys = entryDecisionKeys(entry); if (!directAdoption && !keys.length && !diagnosticOnlyEntry(entry)) return false; return state.filter === "all" || diagnosticOnlyEntry(entry) || keys.some((key) => !state.decisions.has(key)); });
    for (const { entry, index } of entries) { const button = document.createElement("button"); const keys = entryDecisionKeys(entry); const done = keys.filter((key) => state.decisions.has(key)).length; const resolved = keys.length > 0 && done === keys.length; const status = diagnosticOnlyEntry(entry) ? '<small class="warning-text">阻断原因</small>' : directAdoption ? '<small class="resolved">✓ 可复核采纳</small>' : resolved ? '<small class="resolved">✓ 已处理</small>' : `<small>○ 待处理 ${keys.length - done}/${keys.length}</small>`; button.className = `conflict-path${index === state.entryIndex ? " active" : ""}`; button.type = "button"; button.innerHTML = `<span class="conflict-path-icon">${entry.media ? extension(entry.path) === ".pdf" ? "PDF" : "IMG" : /\.(?:tex|ltx)$/i.test(entry.path) ? "TeX" : "FILE"}</span><span><strong>${escapeHtml(entry.path)}</strong>${status}</span>`; button.addEventListener("click", () => { state.entryIndex = index; state.reviewIndex = 0; render(); }); el.conflictPathList.append(button); }
    if (!entries.length) el.conflictPathList.innerHTML = '<p class="conflict-list-empty">当前筛选下没有冲突项。</p>';
  }
  function renderProgress() {
    if (blockedTexCandidate()) {
      const differences = allReviewItems().length;
      el.conflictAllCount.textContent = differences; el.conflictPendingCount.textContent = "0";
      el.conflictPendingBadge.textContent = "安全检查阻断"; el.conflictProgressText.textContent = "候选不可采纳";
      el.conflictProgressBar.style.width = "0%"; el.conflictRemainingText.textContent = "候选被阻断，需要重新检查转换";
      el.conflictResolvedText.textContent = `${differences} 处差异可定位查看`; return;
    }
    const resolved = resolvedCount(); const pending = pendingCount(); const total = decisionUnits().length;
    const directAdoption = directTexAdoption(); el.conflictAllCount.textContent = total; el.conflictPendingCount.textContent = pending; el.conflictPendingBadge.textContent = `${pending} 项待处理`; el.conflictProgressText.textContent = directAdoption ? "候选诊断已完成" : `已处理 ${resolved} / ${total}`; el.conflictProgressBar.style.width = `${directAdoption ? 100 : total ? resolved / total * 100 : 0}%`; el.conflictRemainingText.textContent = directAdoption ? "没有需要逐项处理的冲突" : pending ? `还有 ${pending} 项未处理` : "所有项目均已处理"; el.conflictResolvedText.textContent = directAdoption ? "可直接复核采纳" : `已处理 ${resolved} 项（共 ${total} 项）`;
  }
  function reviewSide(review, side) { return side === "current" ? review?.original || review?.current || review?.local || {} : review?.roundTrip || review?.incoming || review?.candidate || review?.remote || {}; }
  function buildEntryDraft(entry = currentEntry()) {
    const source = entry?.mergeDraftText ?? visibleContent(entry?.current);
    if (!itemDecisionsEnabled(entry)) { const decision = state.decisions.get(entry?.path); const text = decision?.resolvedText ?? source; return { text, ranges: new Map(decision ? [[entry.path, { start: 0, end: text.length, decided: true }]] : []) }; }
    const ranges = new Map(); const replacements = [];
    for (const review of entry.reviewItems) { const bounds = rangeBounds(source, sideRange(review, review.draft ? "draft" : state.kind === "tex" ? "original" : "current")); if (!bounds) continue; const decision = state.decisions.get(review.reviewId); replacements.push({ reviewId: review.reviewId, start: bounds.start, end: bounds.end, text: decision?.resolvedText ?? source.slice(bounds.start, bounds.end), decided: Boolean(decision) }); }
    replacements.sort((left, right) => left.start - right.start || left.end - right.end); let cursor = 0; let text = "";
    for (const replacement of replacements) { text += source.slice(cursor, replacement.start); const start = text.length; text += replacement.text; ranges.set(replacement.reviewId, { start, end: text.length, decided: replacement.decided }); cursor = replacement.end; }
    text += source.slice(cursor); return { text, ranges };
  }
  function renderMergeHighlight(draft = state.mergeDraft) {
    if (!draft) { el.conflictMergeHighlight.textContent = ""; return; } const activeKey = decisionKey(); const ranges = [...draft.ranges.entries()].filter(([key, range]) => range.decided || key === activeKey).sort((left, right) => left[1].start - right[1].start); let cursor = 0; let html = "";
    for (const [key, range] of ranges) {
      html += escapeHtml(draft.text.slice(cursor, range.start));
      const text = draft.text.slice(range.start, range.end);
      const review = currentReview();
      const side = state.decisions.get(key)?.choice === "incoming" ? "incoming" : "current";
      const fragment = String(reviewSide(review, side).text || "").replace(/\r\n?/g, "\n").trim();
      const offset = key === activeKey && fragment ? text.indexOf(fragment) : -1;
      const body = offset < 0 ? escapeHtml(text) : `${escapeHtml(text.slice(0, offset))}<span data-merge-location data-offset="${range.start + offset}">${escapeHtml(fragment)}</span>${escapeHtml(text.slice(offset + fragment.length))}`;
      html += `<mark class="${key === activeKey ? "current" : ""}">${body}</mark>`; cursor = range.end;
    }
    el.conflictMergeHighlight.innerHTML = `${html}${escapeHtml(draft.text.slice(cursor))}`;
  }
  function setMergeDraft() { state.mergeDraft = buildEntryDraft(); state.settingMergeText = true; el.conflictMergeText.value = state.mergeDraft.text; renderMergeHighlight(); queueMicrotask(() => { state.settingMergeText = false; }); }
  function render() {
    const entry = currentEntry(); if (!entry) return; const review = currentReview(); const key = decisionKey(entry); const choice = state.decisions.get(key)?.choice || "";
    const scrollPositions = [el.baselineEvidence, el.currentEvidence, el.incomingEvidence, el.conflictMergeText, el.conflictMergeHighlight].map((pane) => [pane, pane.scrollTop, pane.scrollLeft]);
    const directAdoption = directTexAdoption(); const diagnosticOnly = diagnosticOnlyEntry(entry); const blockers = texCandidateBlockingDiagnostics(state.raw?.candidate);
    el.previewSyncChanges.hidden = !state.raw?.updatePreview;
    el.conflictEditor.classList.toggle("direct-adoption", directAdoption || diagnosticOnly); el.conflictQueueResolvedLabel.hidden = directAdoption || diagnosticOnly; el.conflictQueuePendingLabel.hidden = directAdoption || diagnosticOnly; el.conflictQueueHint.textContent = diagnosticOnly ? "候选已被安全检查阻断；下方直接显示完整原因。" : directAdoption ? "查看候选诊断后，再明确复核采纳。" : "逐项选择后，再统一复核并应用。"; el.conflictMergeTitle.textContent = diagnosticOnly ? "阻断诊断" : directAdoption ? "候选状态" : "合并稿"; el.conflictMergeMode.textContent = entry.autoMerged ? "三方自动合并，已保留双方独立修改" : directAdoption || diagnosticOnly || entry.canonical ? "只读" : entry.mergeDraftText !== undefined ? "三方草稿，独立修改已保留" : "可编辑"; el.conflictMergeLegend.textContent = diagnosticOnly ? "无需资源决定" : directAdoption ? "无需逐项决定" : "已处理区域以轻色标记";
    el.conflictTaskLabel.textContent = state.taskLabel; el.baselineTitle.textContent = entry.labels?.[0] || "共同版本"; el.currentTitle.textContent = entry.labels?.[1] || "LyX 当前版本"; el.incomingTitle.textContent = entry.labels?.[2] || "候选版本";
    evidenceContent(entry, "baseline", "current"); evidenceContent(entry, "current", "incoming"); evidenceContent(entry, "incoming", "current");
    const hasFieldSummary = Boolean(review && !entry.media);
    if (el.conflictFieldSummary) el.conflictFieldSummary.hidden = !hasFieldSummary;
    el.conflictEditor.classList.toggle("with-field-summary", hasFieldSummary);
    if (hasFieldSummary && el.conflictFieldSummaryBody) {
      const current = sideRange(review, state.kind === "tex" ? "original" : "current");
      const incoming = sideRange(review, state.kind === "tex" ? "roundTrip" : "incoming");
      el.conflictFieldSummaryBody.innerHTML = [["current", "incoming", current, incoming], ["incoming", "current", incoming, current]].map(([side, otherSide, range, otherRange], index) => `<article><strong>${escapeHtml(entry.labels?.[index + 1] || (index ? "更新后" : "原稿"))}</strong>${renderFocusedDifference(visibleContent(entry[side]), visibleContent(entry[otherSide]), range, otherRange, index ? "safe" : "conflict")}</article>`).join("");
    }
    setMergeDraft(); el.conflictMergeText.readOnly = Boolean(blockedTexCandidate() || entry.canonical || entry.autoMerged); el.conflictMergeText.hidden = entry.media || directAdoption || diagnosticOnly; el.conflictMergeHighlight.hidden = entry.media || directAdoption || diagnosticOnly; el.conflictMergeMedia.hidden = !(entry.media || directAdoption || diagnosticOnly); if (entry.media || directAdoption || diagnosticOnly) el.conflictMergeMedia.textContent = diagnosticOnly ? blockers.join("\n") || "候选被安全检查阻断。" : directAdoption ? "没有可逐项处理的差异。请查看两侧证据与候选诊断，然后在底部复核采纳。" : "二进制资源不能直接编辑，请选择保留哪一侧。";
    const tone = reviewTone(review); const toneClass = tone === "safe" ? "safe-text" : tone === "caution" ? "warning-text" : "danger-text"; el.conflictInfoPath.textContent = entry.path; el.conflictInfoType.textContent = diagnosticOnly ? "候选安全诊断" : directAdoption ? "候选诊断（文本）" : entry.media ? "资源（二进制）" : tone === "safe" ? "低风险差异（文本）" : "内容差异（文本）"; el.conflictInfoRisk.textContent = diagnosticOnly ? "安全检查阻断" : directAdoption ? "候选诊断" : riskLabel(entry, review); el.conflictInfoRisk.className = diagnosticOnly ? "danger-text" : directAdoption ? "resolved-text" : toneClass; el.conflictItemState.textContent = diagnosticOnly ? "已阻断，不可采纳" : directAdoption ? "诊断完成，可复核采纳" : choice ? "已选择，等待应用" : tone === "safe" ? "低风险，待选择" : "待处理"; el.conflictItemState.className = diagnosticOnly ? "danger-text" : directAdoption || choice || tone === "safe" ? "resolved-text" : "warning-text"; el.conflictItemCount.textContent = directAdoption || diagnosticOnly ? "0 处" : `${Math.max(1, entry.reviewItems?.length || 0)} 处`; el.conflictDifferenceType.textContent = diagnosticOnly ? "候选安全检查未通过" : directAdoption ? "无待处理冲突" : riskLabel(entry, review); el.conflictDifferenceType.className = diagnosticOnly ? "danger-text" : directAdoption ? "resolved-text" : toneClass; el.conflictBaselineSummary.textContent = visibleContent(entry.baseline).slice(0, 180) || "共同基线证据不可用。";
    const labels = state.kind === "tex" && !entry.resource ? [review?.originalLabel || "保留原始 TeX", review?.roundTripLabel || "采用 LyX 结构"] : [entry.choiceLabels?.[0] || entry.labels?.[1]?.replace("版本", "") || "保留当前", entry.choiceLabels?.[1] || entry.labels?.[2]?.replace("版本", "") || "采用候选"];
    [el.chooseCurrent.textContent, el.chooseIncoming.textContent] = labels; el.chooseCurrent.hidden = directAdoption || diagnosticOnly || entry.autoMerged; el.chooseIncoming.hidden = directAdoption || diagnosticOnly || entry.autoMerged; el.chooseCurrent.disabled = directAdoption || diagnosticOnly || Boolean(entry.leftDisabled); el.chooseIncoming.disabled = directAdoption || diagnosticOnly || Boolean(entry.rightDisabled); for (const button of [el.chooseCurrent, el.chooseIncoming, el.chooseDelete]) button.classList.toggle("active", button.dataset.choice === choice); el.chooseDelete.hidden = directAdoption || diagnosticOnly || entry.autoMerged || !new Set(["authority", "local"]).has(state.kind) || Boolean(review);
    el.conflictBulkChoices.hidden = directAdoption || diagnosticOnly || state.kind !== "tex" || entry.resource || !entry.reviewItems?.length; el.saveConflictItem.hidden = directAdoption || diagnosticOnly || entry.autoMerged; const report = state.raw?.candidate?.report || {}; const diagnostics = [...blockers.map((item) => `阻断：${item}`), ...(report.checks || []).map((item) => `${["pass", "passed", "ready"].includes(item.status) ? "✓" : "•"} ${item.label || item.name}: ${item.status}`), ...(report.normalizations || []).map((item) => `规范化：${item.message || item.code}`), ...(report.warnings || []).map(visibleCandidateWarning).filter(Boolean).map((item) => `警告：${item}`)]; el.candidateDiagnostics.hidden = state.kind !== "tex" || !diagnostics.length; el.candidateDiagnosticsBody.innerHTML = diagnostics.map((item) => `<p>${escapeHtml(item)}</p>`).join("");
    const items = directAdoption ? [] : allReviewItems(); const globalIndex = Math.max(0, items.findIndex((item) => item.entryIndex === state.entryIndex && item.reviewIndex === state.reviewIndex)); el.conflictCounter.textContent = items.length ? `${globalIndex + 1} / ${items.length}` : "0 / 0"; el.conflictPrevious.disabled = globalIndex <= 0; el.conflictNext.disabled = globalIndex >= items.length - 1;
    el.applyConflictDecisions.textContent = blockedTexCandidate() ? "候选已阻断，查看原因" : directAdoption ? "采纳 LyX 候选" : `应用 ${decisionUnits().length} 项决定`; el.applyConflictDecisions.disabled = blockedTexCandidate(); el.conflictApplyHint.textContent = blockedTexCandidate() ? blockers[0] || "候选未通过安全检查，不能采纳。" : state.kind === "tex" ? "先查看候选诊断，再明确采纳；不会自动编译 PDF。" : "应用后继续本次同步。";
    if (syncNormalization() && !blockedTexCandidate()) {
      el.conflictMergeTitle.textContent = directAdoption ? "候选状态" : "转换审阅稿";
      el.conflictQueueHint.textContent = "可保留原始 TeX、采用 LyX 版本或手工合并。";
      el.applyConflictDecisions.textContent = directAdoption ? "完成更新" : "应用选择并更新 LyX";
      el.conflictApplyHint.textContent = texReviewPolicy().requiresExplicitChoices
        ? "检查发现内容差异；请明确选择各项版本，选择原始写法后会重新验证。"
        : "可改变任意一项版本选择；确认后才更新本地 LyX，不会自动编译 PDF。";
    }
    renderQueue(); renderProgress();
    for (const [pane, top, left] of scrollPositions) { pane.scrollTop = top; pane.scrollLeft = left; }
  }
  function choose(choice) { const entry = currentEntry(); if (!entry) return; if (entry.autoMerged) return; if (entry.canonical && choice !== "incoming") { showToast("若要保留当前 canonical 内容，请返回修正合并稿，再重新生成候选。", true); return; } const key = decisionKey(entry); const review = currentReview(); const itemMode = itemDecisionsEnabled(entry) && review; const source = choice === "current" ? (itemMode ? visibleContent(reviewSide(review, "current")) : visibleContent(entry.current)) : choice === "incoming" ? (itemMode ? visibleContent(reviewSide(review, "incoming")) : visibleContent(entry.incoming)) : itemMode ? (state.decisions.get(key)?.resolvedText ?? visibleContent(reviewSide(review, "current"))) : el.conflictMergeText.value; state.decisions.set(key, { choice, resolvedText: source }); state.manual.set(key, source); if (choice === "current" || choice === "incoming") { const items = allReviewItems(); const position = items.findIndex((item) => item.entryIndex === state.entryIndex && item.reviewIndex === state.reviewIndex); if (position >= 0 && position < items.length - 1) { step(1); return; } } render(); if (choice === "manual") locate(); }
  function chooseAll(choice) { const entry = currentEntry(); if (state.kind !== "tex" || entry?.resource) return; for (const review of entry.reviewItems || []) { const source = choice === "current" ? review.original?.text || review.current?.text || "" : review.roundTrip?.text || review.incoming?.text || ""; state.decisions.set(review.reviewId, { choice, resolvedText: source }); state.manual.set(review.reviewId, source); } render(); showToast(choice === "current" ? "已为全部语义项选择保留原始 TeX。" : "已为全部语义项选择采用 LyX 结构。"); }
  function step(delta) { const items = allReviewItems(); const current = items.findIndex((item) => item.entryIndex === state.entryIndex && item.reviewIndex === state.reviewIndex); const next = items[Math.max(0, Math.min(items.length - 1, current + delta))]; if (next) { state.entryIndex = next.entryIndex; state.reviewIndex = next.reviewIndex; render(); locate(); } }
  function locate() {
    const entry = currentEntry(); const review = currentReview();
    const currentRange = sideRange(review, state.kind === "tex" ? "original" : "current");
    const incomingRange = sideRange(review, state.kind === "tex" ? "roundTrip" : "incoming");
    // Each pane has different line lengths and wrapping. Ratio scroll sync
    // must not overwrite the exact positions chosen by this navigation.
    const generation = ++locationGeneration; state.syncingScroll = true;
    document.querySelectorAll(".conflict-code-line.located").forEach((node) => node.classList.remove("located"));
    for (const [container, range, fragment] of [[el.currentEvidence, currentRange, reviewSide(review, "current")], [el.incomingEvidence, incomingRange, reviewSide(review, "incoming")], ...(state.baselineVisible ? [[el.baselineEvidence, sideRange(review, "baseline"), review?.baseline || {}]] : [])]) {
      const fallback = container.querySelector(`[data-line="${range?.start || 1}"]`) || container.querySelector("[data-line]");
      const command = String(fragment.text || "").match(/\\[A-Za-z@]+\*?/)?.[0];
      const marks = [...container.querySelectorAll("mark.field-diff")];
      const field = (command && marks.find((mark) => mark.textContent === command)) || marks.find((mark) => mark.classList.contains("empty-diff")) || marks.find((mark) => mark.textContent.trim()) || marks[0];
      const node = field?.closest?.(".conflict-code-line") || fallback;
      node?.classList.add("located"); scrollConflictFieldIntoView(container, node, fragment.text);
    }
    const draftRange = state.mergeDraft?.ranges.get(decisionKey(entry));
    if (!el.conflictMergeText.hidden) el.conflictMergeText.focus({ preventScroll: true });
    const draftNode = el.conflictMergeHighlight.querySelector("[data-merge-location]") || el.conflictMergeHighlight.querySelector("mark.current");
    if (draftRange) { const offset = draftNode?.dataset.offset == null ? draftRange.start : Number(draftNode.dataset.offset); el.conflictMergeText.setSelectionRange(offset, offset); }
    if (draftNode) {
      scrollConflictFieldIntoView(el.conflictMergeHighlight, draftNode);
      el.conflictMergeText.scrollTop = el.conflictMergeHighlight.scrollTop;
    }
    requestAnimationFrame(() => requestAnimationFrame(() => { if (generation === locationGeneration) state.syncingScroll = false; }));
  }
  async function saveItem() {
    const entry = currentEntry(); if (entry.canonical && !state.decisions.has(decisionKey(entry))) { showToast("请先明确接受此项内容变化，或返回修正合并稿。", true); return; } const key = decisionKey(entry); let decision = state.decisions.get(key); if (!decision) { choose("manual"); decision = state.decisions.get(key); }
    if (decision.choice === "manual") state.manual.set(key, decision.resolvedText);
    if (state.kind === "tex" && entry.resource) persistCurrentResourceDecision();
    render(); const items = allReviewItems(); const position = items.findIndex((item) => item.entryIndex === state.entryIndex && item.reviewIndex === state.reviewIndex); if (position < items.length - 1) step(1); else showToast("此项决定已保存。完成全部项目后，请在底部统一复核并应用。");
  }
  function debugTask() { return `请只读调和 LaTeX 多模工作台冲突，不要执行写回或覆盖 canonical LyX。\n项目：${state.projectId}\n类型：${state.kind}\n冲突/候选：${state.id}\n路径：${currentEntry()?.path}\n请比较共同版本、当前版本与候选版本，给出最小语义安全的合并建议。`; }
  async function copyDebug() { await navigator.clipboard.writeText(debugTask()); showToast("Codex Debug 调和任务已复制。"); }
  function requestApply() {
    if (state.busy || !state.open) return;
    if (blockedTexCandidate()) { showToast(texCandidateBlockingDiagnostics(state.raw?.candidate).join("；"), true); return; }
    const unresolved = decisionUnits().filter((item) => !state.decisions.has(item.key));
    const candidateReady = directTexAdoption();
    if (state.kind === "local" && state.raw?.treeMerge?.currentChanged) { showToast("当前 LyX 文件树已在工作室打开后变化。请返回并重新生成冲突证据。", true); return; }
    if (state.kind === "tex" && !candidateReady && !allReviewItems().some((item) => item.review)) { const blockers = texCandidateBlockingDiagnostics(state.raw?.candidate); showToast(blockers.join("；") || `候选状态为 ${state.raw?.candidate?.state || "未知"}，当前不能采纳。`, true); return; }
    if (unresolved.length && !candidateReady) { showToast(`还有 ${unresolved.length} 项没有处理决定。`, true); return; }
    return apply();
  }
  function showUpdatePreview() {
    el.conflictConfirmSummary.innerHTML = renderSourceUpdatePreview(state.raw?.updatePreview);
    el.conflictConfirmDialog.showModal();
  }
  function buildReviewedTex() {
    return composeTexReviewDraft(state.entries[0], state.decisions);
  }
  function showTexResourceConflict(details) {
    state.entries = [{ path: details.path, baseline: details.baseline || null, current: details.current, incoming: details.candidate, reviewable: details.reviewable !== false, reviewItems: details.reviewItems || [], media: isMediaPath(details.path), resource: true, labels: ["共同版本", "LyX 当前资源", "候选资源"] }]; state.entryIndex = 0; state.reviewIndex = 0; state.decisions.clear(); state.manual.clear(); el.conflictConfirmDialog.close(); render(); showToast("发现资源冲突。请在同一工作室选择当前资源、候选资源或手工文本；已处理的其他资源决定会继续保留。", true);
  }
  function persistCurrentResourceDecision() {
    for (const entry of state.entries.filter((item) => item.resource && !item.canonical)) {
      const decision = state.decisions.get(entry.path);
      if (!decision) continue;
      const recorded = recordTexResourceDecision(entry, decision, state.resourceDecisions, state.resourceManualText);
      state.resourceDecisions = recorded.resourceDecisions;
      state.resourceManualText = recorded.resourceManualText;
    }
  }
  async function finishAppliedConflict() {
    const result = state.raw;
    const decisionCarryover = state.kind === "authority"
      ? captureAuthorityDecisionCarryover(state.entries, state.decisions)
      : state.decisionCarryover;
    const context = { resume: state.resume, appliedKind: state.kind, conflictId: state.id, resumeConflictId: state.continuationConflictId, decisionCarryover, requiresCanonicalReview: result?.requiresCanonicalReview === true }; state.resume = null; state.continuationConflictId = null;
    state.busy = false;
    el.conflictConfirmDialog.close(); close(); showToast("冲突决定已安全应用；未自动编译 PDF。");
    try { await onChanged?.(result, context); }
    catch (error) { showToast(`冲突已应用，但后续刷新没有完成：${error.message}`, true); }
  }
  async function apply() {
    const generation = studioGeneration;
    state.busy = true; el.conflictStudio.inert = true;
    el.applyConflictDecisions.disabled = true; el.applyConflictDecisions.setAttribute("aria-busy", "true");
    try {
      if (state.kind === "authority") { const map = { current: "keep-local", incoming: "keep-remote", manual: "manual", delete: "delete" }; for (const entry of state.entries) { if (entry.autoMerged || itemDecisionsEnabled(entry)) { const draft = buildEntryDraft(entry); await studioApi(`/projects/${encodeURIComponent(state.projectId)}/sync/conflicts/${encodeURIComponent(state.id)}/resolve-path`, { method: "POST", body: JSON.stringify({ path: entry.path, choice: "manual", content: draft.text, ...(/\.(tex|ltx)$/i.test(entry.path) && entry.mergeDraftText !== undefined ? { reviewDecisions: entry.reviewItems.map((review) => { const decision = state.decisions.get(review.reviewId); return { reviewId: review.reviewId, choice: { current: "keep-local", incoming: "keep-candidate", manual: "manual" }[decision.choice], ...(decision.choice === "manual" ? { resolvedText: decision.resolvedText } : {}) }; }) } : {}) }) }); } else { const decision = state.decisions.get(entry.path); await studioApi(`/projects/${encodeURIComponent(state.projectId)}/sync/conflicts/${encodeURIComponent(state.id)}/resolve-path`, { method: "POST", body: JSON.stringify({ path: entry.path, choice: map[decision.choice], ...(decision.choice === "manual" ? { content: decision.resolvedText } : {}) }) }); } } await studioApi(`/projects/${encodeURIComponent(state.projectId)}/sync/conflicts/${encodeURIComponent(state.id)}/apply`, { method: "POST", body: "{}" }); }
      else if (state.kind === "local") {
        if (state.raw.treeMerge) { const map = { current: "keep-local", incoming: "keep-candidate", manual: "manual", delete: "delete" }; const decisions = {}; const manualText = {}; const reviewDecisions = []; for (const entry of state.entries) { if (entry.autoMerged) { decisions[entry.path] = "manual"; manualText[entry.path] = entry.mergeDraftText; } else if (itemDecisionsEnabled(entry)) { decisions[entry.path] = "review-items"; for (const review of entry.reviewItems) { const decision = state.decisions.get(review.reviewId); reviewDecisions.push({ path: entry.path, reviewId: review.reviewId, choice: map[decision.choice], ...(decision.choice === "manual" ? { resolvedText: decision.resolvedText } : {}) }); } } else { const decision = state.decisions.get(entry.path); decisions[entry.path] = map[decision.choice]; if (decision.choice === "manual") manualText[entry.path] = decision.resolvedText; } } Object.assign(state.raw, await studioApi(`/projects/${encodeURIComponent(state.projectId)}/conflicts/${encodeURIComponent(state.id)}/resolve`, { method: "POST", body: JSON.stringify({ resolution: "merge-tree", expectedCurrentDigest: state.raw.treeMerge.currentDigest, decisions, manualText, reviewDecisions }) })); }
        else { const entry = currentEntry(); const decision = state.decisions.get(entry.path); const resolution = decision.choice === "current" ? entry.leftResolution || "restore-baseline" : decision.choice === "incoming" ? entry.rightResolution || "accept-candidate" : "manual-merge"; await studioApi(`/projects/${encodeURIComponent(state.projectId)}/conflicts/${encodeURIComponent(state.id)}/resolve`, { method: "POST", body: JSON.stringify({ resolution, expectedCurrentDigest: state.raw.conflict.currentDigest, rebuild: false, ...(decision.choice === "manual" ? { manualContent: decision.resolvedText } : {}) }) }); }
      } else if (syncNormalization()) {
        const reviews = state.entries[0]?.reviewItems || [];
        const review = reviews.length ? {
          reviewedTex: buildReviewedTex(), expectedCandidateDigest: state.raw.candidate.candidateDigest,
          reviewDecisions: reviews.map((item) => {
            const decision = state.decisions.get(item.reviewId);
            return { reviewId: item.reviewId, choice: { current: "original", incoming: "roundtrip", manual: "manual" }[decision.choice], resolvedText: decision.resolvedText };
          })
        } : {};
        const result = await studioApi(`/projects/${encodeURIComponent(state.projectId)}/transfer/local-to-lyx/candidates/${encodeURIComponent(state.id)}/complete-sync`, { method: "POST", body: JSON.stringify({ confirmed: true, ...review }) });
        if (result.status === "review-required") {
          el.conflictConfirmDialog.close(); state.decisions.clear(); state.manual.clear(); state.entryIndex = 0; state.reviewIndex = 0;
          await loadTex(result.candidate.candidateId); render();
          showToast(result.candidate.state === "blocked" ? "已按选择重新验证，候选仍有阻断项。" : "验证发现新的差异，请处理后应用。");
          return;
        }
        state.raw = { ...state.raw, ...result };
      } else {
        const candidate = state.raw.candidate; const reviews = allReviewItems().filter((item) => item.review && !state.entries[item.entryIndex]?.resource);
        if (reviews.length) { persistCurrentResourceDecision(); const reviewDecisions = reviews.map(({ review }) => { const decision = state.decisions.get(review.reviewId); const map = { current: "original", incoming: "roundtrip", manual: "manual" }; return { reviewId: review.reviewId, choice: map[decision.choice], resolvedText: decision.resolvedText, startLine: Number(review.original?.startLine || review.startLine || 1) }; }); await studioApi(`/projects/${encodeURIComponent(state.projectId)}/transfer/local-to-lyx/candidates/${encodeURIComponent(state.id)}/review`, { method: "POST", body: JSON.stringify({ reviewedTex: buildReviewedTex(), expectedCandidateDigest: candidate.candidateDigest, reviewDecisions }) }); el.conflictConfirmDialog.close(); state.decisions.clear(); state.manual.clear(); state.entryIndex = 0; state.reviewIndex = 0; await loadTex(); render(); showToast("审阅稿已重验并生成新候选。请复核新状态后再明确采纳。"); return; }
        persistCurrentResourceDecision();
        await studioApi(`/projects/${encodeURIComponent(state.projectId)}/transfer/local-to-lyx/candidates/${encodeURIComponent(state.id)}/adopt`, { method: "POST", body: JSON.stringify({ expectedCanonicalDigest: getProject()?.canonicalDigest, confirmed: true, rebuild: false, resourceDecisions: state.resourceDecisions, resourceManualText: state.resourceManualText, canonicalReviewDigest: state.raw.canonicalReview?.digest || state.raw.workshop?.canonicalReview?.digest, canonicalReviewDecisions: state.entries.filter((entry) => entry.canonical).flatMap((entry) => entry.reviewItems.map((item) => ({ reviewId: item.reviewId, choice: state.decisions.get(item.reviewId)?.choice === "incoming" ? "keep-candidate" : "reject" }))) }) });
      }
      await finishAppliedConflict();
    } catch (error) {
      if (generation !== studioGeneration) return;
      if (conflictErrorRecovery(error) === "refresh-state") {
        const result = state.raw;
        state.busy = false; state.resume = null; state.continuationConflictId = null;
        close(); showToast(error.message, true);
        await onChanged?.(result, null).catch((refreshError) => showToast(refreshError.message, true));
        return;
      }
      const staleCodes = new Set(["CONFLICT_LOCAL_CHANGED", "CONFLICT_REMOTE_CHANGED", "CONFLICT_VERSION_CHANGED"]);
      if (state.kind === "authority" && staleCodes.has(error.code)) {
        const decisionCarryover = captureAuthorityDecisionCarryover(state.entries, state.decisions);
        try {
          await studioApi(`/projects/${encodeURIComponent(state.projectId)}/sync/conflicts/${encodeURIComponent(state.id)}/supersede`, { method: "POST", body: JSON.stringify({ reason: error.code }) });
        } catch (recoveryError) {
          showToast(`无法归档过期冲突：${recoveryError.message}`, true); return;
        }
        state.decisionCarryover = decisionCarryover; state.resume = null; state.continuationConflictId = null;
        state.busy = false; el.conflictConfirmDialog.close(); close(); showToast("文件在处理期间有新修改，本轮已停止。原冲突和选择记录已保留，请重新开始同步。", true);
        await Promise.resolve(onChanged?.(state.raw, null)).catch((recoveryError) => showToast(recoveryError.message, true));
      } else if (state.kind === "local" && error.code === "SOURCE_DIGEST_MISMATCH") {
        state.resume = null; state.continuationConflictId = null;
        state.busy = false; el.conflictConfirmDialog.close(); close();
        showToast("文件在处理期间有新修改，本轮已停止。原冲突记录已保留，请重新开始同步。", true);
        await Promise.resolve(onChanged?.(state.raw, null)).catch((recoveryError) => showToast(recoveryError.message, true));
      } else if (state.kind === "tex" && error.code === "CANONICAL_REVIEW_EVIDENCE_REQUIRED") {
        try {
          const fresh = await studioApi(`/projects/${encodeURIComponent(state.projectId)}/transfer/local-to-lyx/candidate`, { method: "POST", body: JSON.stringify({ compilePdf: false }) });
          if (!fresh.candidate?.candidateId) throw new Error("当前无法重新生成候选，请检查项目占用与冲突状态。");
          el.conflictConfirmDialog.close(); clearCandidateReviewState();
          await loadTex(fresh.candidate.candidateId, { recoverStale: false }); render();
          showToast("旧候选缺少 canonical 对照证据，已生成新候选。请重新审阅后再采纳。");
        } catch (regenerationError) { showToast(regenerationError.message, true); }
      } else if (state.kind === "tex" && isMissingCandidateError(error)) {
        const staleCandidateId = state.id; el.conflictConfirmDialog.close();
        try { await recoverTexCandidate(staleCandidateId); render(); }
        catch (recoveryError) { state.busy = false; close(); showToast(recoveryError.message, true); }
      } else if (state.kind === "tex" && error.details?.path && error.details?.candidate) showTexResourceConflict(error.details);
      else showToast(error.message, true);
    }
    finally {
      if (generation === studioGeneration) state.busy = false;
      el.conflictStudio.inert = state.busy;
      el.applyConflictDecisions.disabled = state.busy || blockedTexCandidate();
      if (!state.busy) el.applyConflictDecisions.removeAttribute("aria-busy");
    }
  }

  el.chooseCurrent.dataset.choice = "current"; el.chooseIncoming.dataset.choice = "incoming"; el.chooseDelete.dataset.choice = "delete";
  el.conflictConfirmDialog.addEventListener("cancel", (event) => { if (state.busy) event.preventDefault(); });
  el.previewSyncChanges.addEventListener("click", showUpdatePreview);
  el.conflictBack.addEventListener("click", close); el.conflictLater.addEventListener("click", close); el.conflictPrevious.addEventListener("click", () => step(-1)); el.conflictNext.addEventListener("click", () => step(1)); el.conflictLocate.addEventListener("click", locate); el.toggleBaseline.addEventListener("click", () => setBaselineVisible(!state.baselineVisible)); el.copyConflictDebug.addEventListener("click", () => void copyDebug().catch((error) => showToast(error.message, true))); el.chooseCurrent.addEventListener("click", () => choose("current")); el.chooseIncoming.addEventListener("click", () => choose("incoming")); el.chooseDelete.addEventListener("click", () => choose("delete")); el.chooseAllCurrent.addEventListener("click", () => chooseAll("current")); el.chooseAllIncoming.addEventListener("click", () => chooseAll("incoming")); el.conflictMergeText.addEventListener("input", () => { if (state.settingMergeText) return; const review = currentReview(); const key = decisionKey(); if (!itemDecisionsEnabled(currentEntry()) || !review) { state.manual.set(key, el.conflictMergeText.value); state.decisions.set(key, { choice: "manual", resolvedText: el.conflictMergeText.value }); state.mergeDraft = { text: el.conflictMergeText.value, ranges: new Map([[key, { start: 0, end: el.conflictMergeText.value.length, decided: true }]]) }; renderMergeHighlight(); for (const button of [el.chooseCurrent, el.chooseIncoming, el.chooseDelete]) button.classList.remove("active"); el.conflictItemState.textContent = "已手工编辑，等待应用"; el.conflictItemState.className = "resolved-text"; renderQueue(); renderProgress(); return; } const before = state.mergeDraft; const range = before?.ranges.get(review.reviewId); const after = el.conflictMergeText.value; if (!range) return; let prefix = 0; while (prefix < before.text.length && prefix < after.length && before.text[prefix] === after[prefix]) prefix += 1; let oldEnd = before.text.length; let newEnd = after.length; while (oldEnd > prefix && newEnd > prefix && before.text[oldEnd - 1] === after[newEnd - 1]) { oldEnd -= 1; newEnd -= 1; } if (prefix < range.start || oldEnd > range.end) { showToast("手工编辑仅限当前冲突区域；其他区域未被修改。", true); setMergeDraft(); locate(); return; } const resolvedEnd = range.end + after.length - before.text.length; const resolvedText = after.slice(range.start, resolvedEnd); state.manual.set(key, resolvedText); state.decisions.set(key, { choice: "manual", resolvedText }); state.mergeDraft = buildEntryDraft(); renderMergeHighlight(); for (const button of [el.chooseCurrent, el.chooseIncoming, el.chooseDelete]) button.classList.remove("active"); el.conflictItemState.textContent = "已手工编辑，等待应用"; el.conflictItemState.className = "resolved-text"; renderQueue(); renderProgress(); }); el.conflictMergeText.addEventListener("scroll", () => { el.conflictMergeHighlight.scrollTop = el.conflictMergeText.scrollTop; el.conflictMergeHighlight.scrollLeft = el.conflictMergeText.scrollLeft; }, { passive: true }); el.saveConflictItem.addEventListener("click", () => void saveItem().catch((error) => showToast(error.message, true))); el.applyConflictDecisions.addEventListener("click", requestApply);
  document.querySelectorAll("[data-conflict-filter]").forEach((button) => button.addEventListener("click", () => { state.filter = button.dataset.conflictFilter; document.querySelectorAll("[data-conflict-filter]").forEach((item) => item.classList.toggle("active", item === button)); renderQueue(); }));
  // Evidence panes scroll independently. Percentage coupling cannot align
  // documents with insertions, deletions or different horizontal line lengths.

  return { open, close, isOpen: () => state.open };
}
