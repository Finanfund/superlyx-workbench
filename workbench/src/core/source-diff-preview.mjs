import { diffLines } from "diff";
import { digestObject } from "./digest.mjs";
import { texFormattingEquivalent } from "./tex-roundtrip.mjs";

function enclosingLineChanges(before, after) {
  const left = before.match(/[^\n]*\n|[^\n]+$/g) || [];
  const right = after.match(/[^\n]*\n|[^\n]+$/g) || [];
  let start = 0;
  let leftEnd = left.length;
  let rightEnd = right.length;
  while (start < leftEnd && start < rightEnd && left[start] === right[start]) start += 1;
  while (leftEnd > start && rightEnd > start && left[leftEnd - 1] === right[rightEnd - 1]) {
    leftEnd -= 1;
    rightEnd -= 1;
  }
  return [
    { value: left.slice(0, start).join("") },
    { removed: true, value: left.slice(start, leftEnd).join("") },
    { added: true, value: right.slice(start, rightEnd).join("") }
  ];
}

export function sourceDiffHunks(beforeValue, afterValue) {
  const before = String(beforeValue || "").replace(/\r\n?/g, "\n");
  const after = String(afterValue || "").replace(/\r\n?/g, "\n");
  const hunks = [];
  let leftOffset = 0; let rightOffset = 0; let leftLine = 1; let rightLine = 1; let pending = null;
  const flush = () => { if (pending) hunks.push(pending); pending = null; };
  const changes = diffLines(before, after, { maxEditLength: 2048 });
  for (const change of changes || enclosingLineChanges(before, after)) {
    if (!change.added && !change.removed) flush();
    else {
      pending ||= { before: { text: "", startLine: leftLine, startOffset: leftOffset }, after: { text: "", startLine: rightLine, startOffset: rightOffset } };
      const side = change.removed ? pending.before : pending.after;
      side.text += change.value;
    }
    const lines = change.value.match(/\n/g)?.length || 0;
    if (!change.added) { leftOffset += change.value.length; leftLine += lines; }
    if (!change.removed) { rightOffset += change.value.length; rightLine += lines; }
    if (pending) {
      Object.assign(pending.before, { endOffset: leftOffset, endLine: Math.max(pending.before.startLine, leftLine - (pending.before.text.endsWith("\n") ? 1 : 0)) });
      Object.assign(pending.after, { endOffset: rightOffset, endLine: Math.max(pending.after.startLine, rightLine - (pending.after.text.endsWith("\n") ? 1 : 0)) });
    }
  }
  flush();
  return changes ? hunks : hunks.map((hunk) => ({ ...hunk, enclosingRange: true }));
}

export function sourceUpdatePreview({ current, merged, candidate, path }) {
  const original = String(merged || "").replace(/\r\n?/g, "\n");
  const start = /\\begin\s*\{document\}/.exec(original);
  const stop = [...original.matchAll(/\\end\s*\{document\}/g)].at(-1);
  const overallEquivalent = texFormattingEquivalent(merged, candidate);
  const conversionHunks = sourceDiffHunks(merged, candidate).map((hunk) => {
    const bodyChange = !start || (hunk.before.startOffset >= start.index + start[0].length && hunk.before.endOffset <= (stop?.index ?? original.length));
    const changed = original.slice(0, hunk.before.startOffset) + hunk.after.text + original.slice(hunk.before.endOffset);
    const autoAccepted = bodyChange && (overallEquivalent || texFormattingEquivalent(original, changed));
    const label = autoAccepted ? "等价格式 · 默认接受" : bodyChange ? "内容或结构变化 · 需审阅" : "导言区或工具输出变化";
    return { ...hunk, autoAccepted, classification: autoAccepted ? "equivalent-formatting" : bodyChange ? "content-review" : "preamble", label: hunk.enclosingRange ? `${label} · 多处改动的合并范围` : label };
  });
  const sections = [
    { kind: "content", label: "本次同步内容", beforeLabel: "当前本地稿", afterLabel: "合并后的稿件", hunks: sourceDiffHunks(current, merged) },
    { kind: "conversion", label: "LyX 转换变化", beforeLabel: "合并后的 TeX", afterLabel: "LyX 往返导出", hunks: conversionHunks }
  ];
  return { path, digest: digestObject({ current, merged, candidate }), sections };
}
