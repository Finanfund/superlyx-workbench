import assert from "node:assert/strict";
import test from "node:test";
import { sourceDiffHunks, sourceUpdatePreview } from "../src/core/source-diff-preview.mjs";
import { texConversionDiagnosticItems, texConversionReviewPolicy } from "../src/core/tex-conversion-review.mjs";
import { renderSourceUpdatePreview } from "../src/ui/assets/simple-conflict.js";

test("update preview separates distant edits and preserves exact line/character ranges", () => {
  const before = "First old.\n" + "Unchanged.\n".repeat(300) + "Last old.\n";
  const after = before.replaceAll("old", "new");
  const hunks = sourceDiffHunks(before.replaceAll("\n", "\r\n"), after);
  assert.equal(hunks.length, 2);
  assert.equal(hunks[1].before.startLine, 302);
  for (const hunk of hunks) for (const side of ["before", "after"]) {
    assert.equal((side === "before" ? before : after).slice(hunk[side].startOffset, hunk[side].endOffset), hunk[side].text);
    assert.doesNotMatch(hunk[side].text, /Unchanged/);
  }
});

test("insertions, deletions, missing terminal newline and CRLF-only changes have bounded ranges", () => {
  assert.deepEqual(sourceDiffHunks("same\r\n", "same\n"), []);
  for (const [a, b] of [["", "insert"], ["delete", ""], ["A\nB", "A\nC"]]) {
    const [hunk] = sourceDiffHunks(a, b);
    assert.equal(a.slice(hunk.before.startOffset, hunk.before.endOffset), hunk.before.text);
    assert.equal(b.slice(hunk.after.startOffset, hunk.after.endOffset), hunk.after.text);
  }
});

test("large sparse diffs keep line locations and dense diffs enclose the changed region", () => {
  const body = Array.from({ length: 18000 }, (_, index) => `Synthetic line ${index}.`).join("\n");
  const before = `Retained header.\n${body}\nRetained end.`;
  const sparse = before.replace("line 345.", "line left.").replace("line 12345.", "line right.");
  assert.deepEqual(sourceDiffHunks(before, sparse).map((hunk) => hunk.before.startLine), [347, 12347]);

  const dense = before.replaceAll("Synthetic line", "Replacement line");
  const [hunk] = sourceDiffHunks(before, dense);
  assert.equal(hunk.enclosingRange, true);
  for (const [side, source] of [["before", before], ["after", dense]]) {
    const range = hunk[side];
    assert.equal(range.startLine, 2);
    assert.equal(range.endLine, 18001);
    assert.equal(source.slice(range.startOffset, range.endOffset), range.text);
    assert.doesNotMatch(range.text, /Retained/);
  }
  const checks = [{ name: "fixed-point", status: "fail", required: true }];
  const report = { checks, fixedPoint: { serializationStability: { compliant: false } } };
  const items = texConversionDiagnosticItems(report, before, dense);
  assert.equal(items.length, 1);
  assert.match(items[0].reason, /包含多处改动/);
  assert.deepEqual(items[0].roundTrip, hunk.after);
});

test("plain-text diagnostics only highlight an exact and unique source snippet", () => {
  const report = {
    checks: [{ name: "fixed-point", status: "fail", required: true }],
    fixedPoint: { reviewItems: [{ kind: "plain-text", original: { text: "same sentence", startLine: 1 }, roundTrip: { text: "added here", startLine: 1 } }] }
  };
  const before = "% same sentence\nsame sentence\n";
  const after = `${before}added here\n`;
  const item = texConversionDiagnosticItems(report, before, after).at(-1);
  assert.deepEqual(item.original, { text: "same sentence" });
  assert.equal(item.roundTrip.startLine, 3);
  assert.equal(after.slice(item.roundTrip.startOffset, item.roundTrip.endOffset), "added here");
});

test("a text extraction warning with no editable TeX range still has a diagnostic", () => {
  const report = { status: "review", reviewItems: [], checks: [
    { name: "plain-text-format", status: "warning", label: "正文标点与文本格式" },
    { name: "fixed-point", status: "pass", required: true }
  ] };
  assert.equal(texConversionReviewPolicy(report).canChooseVersions, false);
  const [warning] = texConversionDiagnosticItems(report, "", "");
  assert.equal(warning.label, "正文标点与文本格式");
  assert.match(warning.reason, /重新生成候选/);
});

test("missing or incomplete command inventories never invent a source range for a failed check", () => {
  const report = {
    checks: [{ name: "semantic-commands", status: "fail", required: true }, { name: "fixed-point", status: "pass", required: true }],
    original: { semanticCommands: ["label::eq:x", "ref::eq:x"] }, roundTrip: { semanticCommands: ["label::eq:x"] }, reviewItems: []
  };
  const [missing] = texConversionDiagnosticItems(report, "", null);
  assert.match(missing.reason, /第 2 项.*导出结果中没有这一项/);
  assert.deepEqual(missing.original, { text: "ref::eq:x" });
  assert.deepEqual(missing.roundTrip, { text: "" });
  const [legacy] = texConversionDiagnosticItems({ checks: report.checks }, "", null);
  assert.equal(legacy.label, "semantic-commands");
  assert.match(legacy.reason, /重新生成候选/);
  assert.equal(legacy.original, undefined);
  assert.equal(legacy.roundTrip, undefined);
});

test("update preview keeps content edits separate from conversion and escapes manuscript HTML", () => {
  const preview = sourceUpdatePreview({ path: "main.tex", current: "Old <script>bad</script>", merged: "New <script>bad</script>", candidate: "New <script>bad</script>\n" });
  assert.equal(preview.sections[0].kind, "content");
  assert.equal(preview.sections[1].kind, "conversion");
  const html = renderSourceUpdatePreview(preview);
  assert.match(html, /本次同步内容/); assert.match(html, /LyX 转换变化/);
  assert.doesNotMatch(html, /<script>/); assert.match(html, /&lt;/);
});

test("moving an appendix switch across blank lines is formatting, while a missing switch is content", () => {
  const original = "\\begin{document}\nMain.\n\n\\appendix\n\nAppendix text.\n\\end{document}";
  const normalized = original.replace("\\appendix\n\n", "\n\\appendix\n");
  const preview = sourceUpdatePreview({ current: original, merged: original, candidate: normalized, path: "main.tex" });
  assert.ok(preview.sections[1].hunks.length);
  assert.equal(preview.sections[1].hunks.every((hunk) => hunk.autoAccepted), true);
  const missing = sourceUpdatePreview({ current: original, merged: original, candidate: original.replace("\\appendix", ""), path: "main.tex" });
  assert.equal(missing.sections[1].hunks.every((hunk) => hunk.autoAccepted), false);
  for (const hunk of preview.sections[1].hunks) for (const side of ["before", "after"]) assert.equal((side === "before" ? original : normalized).slice(hunk[side].startOffset, hunk[side].endOffset), hunk[side].text);
});
