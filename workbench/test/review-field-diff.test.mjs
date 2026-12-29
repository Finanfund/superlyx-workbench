import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { renderFocusedDifference, renderSourceUpdatePreview } from "../src/ui/assets/simple-conflict.js";
import { sourceUpdatePreview } from "../src/core/source-diff-preview.mjs";

const appSource = readFileSync(new URL("../src/ui/assets/simple-conflict.js", import.meta.url), "utf8");
const start = appSource.indexOf("function tokenize(");
const end = appSource.indexOf("function sideRange(", start);
assert.ok(start >= 0 && end > start, "review diff helpers must remain extractable");
const context = {};
vm.runInNewContext(
  `${appSource.slice(start, end)}\nglobalThis.reviewChangedTokenRanges = (left, right) => { const diff = changedTokenIndexes(left, right); return { original: [...diff.left].map((index) => diff.a[index]), roundTrip: [...diff.right].map((index) => diff.b[index]) }; };`,
  context
);

function changedText(value, ranges) {
  return ranges.map((range) => value.slice(range.start, range.end));
}

test("review field diff isolates changed TeX commands and grouping braces", () => {
  const original = String.raw`T_{\rm even} + A_{\rm ref} + C_1`;
  const roundTrip = String.raw`T_{{\rm even}} + A_{\mathrm{ref}} + C_{1}`;
  const changed = context.reviewChangedTokenRanges(original, roundTrip);
  const originalFields = changedText(original, changed.original);
  const roundTripFields = changedText(roundTrip, changed.roundTrip);

  assert.ok(originalFields.some((field) => field.includes(String.raw`\rm`)));
  assert.ok(roundTripFields.some((field) => field.includes(String.raw`\mathrm`)));
  assert.ok(roundTripFields.filter((field) => field === "{").length >= 1);
  assert.ok(roundTripFields.filter((field) => field === "}").length >= 1);
});

test("review field diff leaves identical TeX unmarked", () => {
  const value = String.raw`C_{1}+A_{\mathrm{ref}}`;
  const changed = context.reviewChangedTokenRanges(value, value);
  assert.equal(changed.original.length, 0);
  assert.equal(changed.roundTrip.length, 0);
});

test("whitespace is compared exactly, including deleted spaces, tabs, blank lines and terminal newline", () => {
  for (const [left, right, removed] of [["a  b", "a b", " "], ["a\tb", "a b", "\t"], ["a\n\nb", "a\nb", "\n"], ["end\n", "end", "\n"]]) {
    const diff = context.reviewChangedTokenRanges(left, right);
    assert.ok(changedText(left, diff.original).includes(removed));
  }
  const before = "A  B\tC\n\nD\n", after = "A B C\nD";
  const html = renderSourceUpdatePreview(sourceUpdatePreview({ path: "main.tex", current: before, merged: before, candidate: after }));
  for (const symbol of ["·", "⇥", "↵"]) assert.ok(html.includes(`data-symbol="${symbol}"`));
  assert.doesNotMatch(html, /\u001b/);
});

test("compact differences expose distant changes on a long line without marking intervening prose", () => {
  const before = "Start old. " + "Unchanged text. ".repeat(600) + "End old.";
  const after = before.replaceAll("old", "new");
  const range = (text) => ({ start: 1, end: 1, startOffset: 0, endOffset: text.length });
  const html = renderFocusedDifference(before, after, range(before), range(after));
  assert.equal((html.match(/<pre>/g) || []).length, 2);
  assert.equal((html.match(/<mark /g) || []).length, 2);
  assert.ok(html.length < 600);
  assert.doesNotMatch(renderFocusedDifference("<script>old</script>", "<script>new</script>", range("<script>old</script>"), range("<script>new</script>")), /<script>/);
});

test("empty-side changes show an explicit insertion/deletion anchor", () => {
  const empty = { start: 1, end: 1, startOffset: 0, endOffset: 0 };
  const added = { ...empty, endOffset: 9 };
  const focused = renderFocusedDifference("", "\\appendix", empty, added);
  assert.match(focused, /empty-diff/);
  assert.match(focused, /此侧无内容/);
  assert.doesNotMatch(focused, /∅|�/);
  const html = renderSourceUpdatePreview(sourceUpdatePreview({ path: "main.tex", current: "\\appendix\n", merged: "", candidate: "" }));
  assert.match(html, /empty-diff/);
  assert.doesNotMatch(html, /∅|�/);
});

test("large sparse differences leave the unchanged middle unmarked", () => {
  const original = "First old. " + "Stable middle tokens. ".repeat(1800) + "Last old.";
  const roundTrip = original.replaceAll("old", "new");
  const changed = context.reviewChangedTokenRanges(original, roundTrip);
  assert.deepEqual(Array.from(changedText(original, changed.original)), ["old", "old"]);
  assert.deepEqual(Array.from(changedText(roundTrip, changed.roundTrip)), ["new", "new"]);
});

test("missing character offsets fall back to source lines and highlight the actual citation change", () => {
  const helpers = { escapeHtml: (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") };
  const to = appSource.indexOf("function reviewTone(", start);
  vm.runInNewContext(`${appSource.slice(start, to)}\nglobalThis.renderCode = renderCode; globalThis.sideRange = sideRange; globalThis.rangeBounds = rangeBounds;`, helpers);
  const review = { original: { startLine: 2, endLine: 2, startOffset: null, endOffset: null }, roundTrip: { startLine: 2, endLine: 2, startOffset: null, endOffset: null } };
  const original = "Introduction\n" + "Long line ".repeat(100) + String.raw`\cite{Wevers2026}`;
  const roundTrip = original.replace("\\cite{", "\\citet{");
  const range = helpers.sideRange(review, "original");
  assert.equal(range.startOffset, null);
  assert.equal(helpers.rangeBounds(original, range).start, original.indexOf("\n") + 1);
  const html = helpers.renderCode(original, roundTrip, range, helpers.sideRange(review, "roundTrip"));
  assert.match(html, /<mark class="field-diff conflict-diff">\\cite<\/mark>/);
});

test("conflict navigation centers changed fields horizontally and vertically within each pane", () => {
  const helpers = {};
  const from = appSource.indexOf("export function scrollConflictFieldIntoView(");
  const to = appSource.indexOf("function riskLabel(", from);
  vm.runInNewContext(`${appSource.slice(from, to).replace("export function", "function")}\nglobalThis.locateField = scrollConflictFieldIntoView;`, helpers);
  const field = { getBoundingClientRect: () => ({ top: 1500, left: 2400, height: 21, width: 70 }) };
  const container = { scrollTop: 0, scrollLeft: 0, clientWidth: 600, clientHeight: 300, getBoundingClientRect: () => ({ top: 100, left: 100 }) };
  helpers.locateField(container, { querySelector: () => field });
  assert.equal(container.scrollTop, 1260.5);
  assert.equal(container.scrollLeft, 2035);
  const prefix = { textContent: "Quasi", getBoundingClientRect: () => ({ top: 200, left: 0, height: 21, width: 20 }) };
  field.textContent = String.raw`\citet`;
  container.scrollTop = 0; container.scrollLeft = 0;
  helpers.locateField(container, { querySelector: () => prefix, querySelectorAll: () => [prefix, field] }, String.raw`\citet{Wevers2026}`);
  assert.equal(container.scrollLeft, 2035);
});
