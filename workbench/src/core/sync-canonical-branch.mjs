import { mergeLatexThreeWay, resolveLatexThreeWayReview } from "./latex-semantic-diff.mjs";

// The canonical document is intentionally not rewritten after an upload.
// Carry forward previous review choices, then apply only subsequent author
// edits. Conflicts with the *fresh remote* are reviewed separately against the
// actual last shared tree, never against this older canonical export.
export function composeCanonicalText({ filePath, baseline, shared, current }) {
  const analysis = mergeLatexThreeWay({ filePath, baseline, local: shared, remote: current });
  if (analysis.validations?.some((validation) => !validation.valid)
    || analysis.reviewItems?.some((item) => item.riskCode !== "overlapping-changes")) {
    throw Object.assign(new Error(`无法安全续接上次合并后的本地修改：${filePath}。已停止同步。`), {
      code: "SYNC_CANONICAL_BRANCH_UNAVAILABLE", statusCode: 409
    });
  }
  return analysis.clean ? analysis.text : resolveLatexThreeWayReview(analysis,
    analysis.reviewItems.map((item) => ({ reviewId: item.reviewId, choice: "keep-candidate" })));
}
