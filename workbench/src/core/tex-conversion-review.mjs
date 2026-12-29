import { sourceDiffHunks } from "./source-diff-preview.mjs";
import { texConversionReviewItems } from "./tex-roundtrip.mjs";

const CONTENT_CHECKS = new Set(["plain-text", "environments", "semantic-commands", "math", "source-text"]);
const failed = (check) => check.required && check.status === "fail";
const NO_REVIEW_RANGE = "无法定位可供选择的 TeX 差异。请对照原始 TeX 和 LyX 导出结果，核对后重新生成候选。";

// The full-document token comparison already removes equivalent LyX spellings.
// A remaining hunk may open or close a style group on a different line. Only
// allow the known plain-prose dash rewrite, never infer scope from a fragment.
function plainDashNormalization(item) {
  const before = item.original?.text;
  const after = item.roundTrip?.text;
  return item.kind === "body-token" && typeof before === "string" && typeof after === "string"
    && before !== after && before.replace(/(?<=\s)--(?=\s)/g, "---") === after;
}

// Unstable output cannot be adopted by choosing a side. With complete
// first-pass evidence, a content choice can still seed a separate conversion.
export function texConversionReviewPolicy(report = {}) {
  const failedChecks = (report.checks || []).filter(failed);
  const contentChecks = failedChecks.filter((check) => CONTENT_CHECKS.has(check.name));
  const hardChecks = failedChecks.filter((check) => !CONTENT_CHECKS.has(check.name));
  const fixedPoint = (report.checks || []).find((check) => check.name === "fixed-point");
  const warnings = report.destructiveWarnings || [];
  const fixedPointWarnings = new Set((report.fixedPoint?.serializationStability?.issues || []).map((issue) => issue.code));
  const independentBlockers = [
    ...hardChecks.filter((check) => check.name !== "fixed-point").map((check) => check.label || check.name),
    ...(report.compileIssues || []).map((issue) => issue.line || String(issue)),
    ...(report.sourceChanged ? ["源文件在转换期间已经变化"] : [])
  ];
  const blockers = [
    ...independentBlockers,
    ...warnings.map((warning) => warning?.message || String(warning)),
    ...(fixedPoint?.status !== "pass"
      ? [report.fixedPoint?.executionError?.message || "转换结果尚未达到稳定固定点"] : [])
  ];
  const missingChoices = !report.reviewItems?.length && (contentChecks.length || ["review", "blocked"].includes(report.status));
  if (missingChoices && !blockers.length) blockers.push(NO_REVIEW_RANGE);
  const requiresExplicitChoices = contentChecks.length > 0
    || (report.reviewItems || []).some((item) => item.ambiguous || !plainDashNormalization(item));
  return {
    canChooseVersions: blockers.length === 0,
    canRevalidate: Boolean(!missingChoices && fixedPoint?.status === "fail" && report.fixedPoint?.checks
      && !report.fixedPoint.executionError && contentChecks.length && !independentBlockers.length
      && warnings.every((warning) => fixedPointWarnings.has(warning?.code))),
    requiresExplicitChoices,
    safeToDefault: blockers.length === 0 && !requiresExplicitChoices,
    contentChecks: contentChecks.map((check) => check.name),
    blockers: [...new Set(blockers)]
  };
}

// Normalized inventory entries are evidence of a failed check, never source
// ranges. In particular, do not attach offsets or offer these as replacements.
function contentDiagnostic(report, check) {
  const field = { "semantic-commands": "semanticCommands", environments: "environments" }[check.name];
  const left = report.original?.[field];
  const right = report.roundTrip?.[field];
  if (!Array.isArray(left) || !Array.isArray(right)) return { reason: NO_REVIEW_RANGE };
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) index++;
  if (index === left.length && index === right.length) return { reason: NO_REVIEW_RANGE };
  const missing = index === left.length ? "原始 TeX 中没有这一项。" : index === right.length ? "LyX 导出结果中没有这一项。" : "";
  return {
    reason: `规范化记录从第 ${index + 1} 项开始不同（原始 ${left.length} 项，导出 ${right.length} 项）。${missing}${NO_REVIEW_RANGE}`,
    original: { text: left[index] ?? "" },
    roundTrip: { text: right[index] ?? "" }
  };
}

function exactPlainTextRange(value, side) {
  const text = side?.text || "";
  if (!text) return { text };
  const source = String(value || "").replace(/\r\n?/g, "\n");
  const startOffset = source.indexOf(text);
  if (startOffset === -1 || source.indexOf(text, startOffset + 1) !== -1) return { text };
  const endOffset = startOffset + text.length;
  const startLine = source.slice(0, startOffset).split("\n").length;
  const endLine = startLine + (text.match(/\n/g)?.length || 0);
  return { text, startOffset, endOffset, startLine, endLine };
}

export function texConversionDiagnosticItems(report, roundTripTex, fixedPointTex) {
  const items = [];
  const add = (scope, label, reason, ranges = {}) => items.push({
    reviewId: `conversion-diagnostic-${items.length + 1}`,
    scope, label, reason, riskLabel: "转换受阻", ...ranges
  });
  const fixedPoint = report.fixedPoint;
  const serialization = fixedPoint?.serializationStability;
  const serializationCodes = new Set((serialization?.issues || []).map((issue) => issue.code));
  for (const warning of report.destructiveWarnings || []) {
    if (!serializationCodes.has(warning?.code)) {
      add("conversion", "LyX 转换警告", warning?.message || String(warning));
    }
  }
  for (const issue of report.compileIssues || []) {
    add("conversion", "编译后的引用、文献与资源完整性", issue.line || String(issue));
  }
  if (report.sourceChanged) {
    add("conversion", "源文件在转换期间发生变化", report.summary);
  }
  for (const check of report.checks || []) {
    if (!failed(check)) continue;
    if (CONTENT_CHECKS.has(check.name)) {
      if (report.reviewItems?.length) continue;
      const { reason, ...evidence } = contentDiagnostic(report, check);
      add("conversion", check.label || check.name, reason, evidence);
    } else if (!["compile-semantics", "fixed-point"].includes(check.name)) {
      add("conversion", check.label || check.name, report.summary);
    }
  }

  const fixedPointCheck = (report.checks || []).find((check) => check.name === "fixed-point");
  if (fixedPointCheck?.status === "pass") {
    if (!items.length && !report.reviewItems?.length && ["review", "blocked"].includes(report.status)) {
      const warnings = (report.checks || []).filter((check) => check.status === "warning");
      add("conversion", warnings.map((check) => check.label || check.name).join("、") || "转换未通过检查",
        [report.summary, NO_REVIEW_RANGE].filter(Boolean).join(" "));
    }
    return items;
  }
  const fixedPointLabel = fixedPointCheck?.label || "第二次 TeX → LyX → TeX 固定点";
  if (fixedPointTex === null) {
    const failure = fixedPoint?.executionError;
    if (failure) {
      add("fixed-point", fixedPointLabel, failure.message, failure.log ? { roundTrip: { text: failure.log } } : {});
    } else {
      add("fixed-point", fixedPointLabel, "这个候选没有保存第二次往返的 TeX，无法定位差异。请使用同一份已确认的合并稿重新生成候选。");
    }
    return items;
  }

  const fixedPointItemStart = items.length;
  if (serialization?.compliant === false) {
    const hunks = sourceDiffHunks(roundTripTex, fixedPointTex);
    for (const hunk of hunks) {
      add("fixed-point", "两次 LyX 导出之间的 TeX 变化", hunk.enclosingRange
        ? "改动较多，此处显示包含多处改动的范围。"
        : "固定点检查失败。此处显示第一次导出与第二次导出的实际差异。", {
        original: hunk.before, roundTrip: hunk.after
      });
    }
    if (!hunks.length) for (const issue of serialization.issues || []) {
      add("fixed-point", fixedPointLabel, issue.message || String(issue));
    }
  } else {
    const semantic = texConversionReviewItems(roundTripTex, fixedPointTex, {
      force: (fixedPoint?.checks || []).some((check) => failed(check) && check.name === "source-text")
    });
    for (const item of semantic) {
      add("fixed-point", item.label, item.reason, { original: item.original, roundTrip: item.roundTrip });
    }
  }
  for (const item of fixedPoint?.reviewItems || []) {
    if (item.kind !== "plain-text") continue;
    add("fixed-point", item.label, item.reason, {
      original: exactPlainTextRange(roundTripTex, item.original),
      roundTrip: exactPlainTextRange(fixedPointTex, item.roundTrip)
    });
  }
  for (const warning of fixedPoint?.destructiveWarnings || []) {
    add("fixed-point", "第二次 LyX 转换警告", warning?.message || String(warning));
  }
  for (const check of fixedPoint?.checks || []) {
    if (failed(check) && check.name === "compile-semantics") {
      for (const log of [...(check.original || []), ...(check.roundTrip || [])]) {
        add("fixed-point", check.label || check.name, log);
      }
    }
  }
  if (items.length === fixedPointItemStart) {
    const details = (fixedPoint?.checks || []).filter(failed).map((check) => check.label || check.name);
    add("fixed-point", fixedPointLabel, details.join("、") || fixedPoint?.summary || report.summary);
  }
  return items;
}
