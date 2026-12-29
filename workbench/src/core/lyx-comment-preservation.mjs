import { lyxErtInset } from "./lyx-ert-preservation.mjs";
import { splitTexSegments } from "./tex-source-preservation.mjs";

function normalizeNewlines(text) {
  return text.replace(/\r\n?/g, "\n");
}

function withLineEndings(text, template) {
  const newline = template.match(/\r\n?|\n/)?.[0] || "\n";
  return newline === "\n" ? text : text.replace(/\n/g, newline);
}

function noteComments(lyx) {
  const startOfBody = /^\\begin_body$/m.exec(lyx);
  const endOfBody = /^\\end_body$/m.exec(lyx);
  if (!startOfBody || !endOfBody) return [];
  const bodyOffset = startOfBody.index + startOfBody[0].length;
  const body = lyx.slice(bodyOffset, endOfBody.index);
  const stack = [];
  const comments = [];
  let commentDepth = 0;
  for (const token of body.matchAll(/^\\(?:begin_inset[ \t]+([^\n]+)|end_inset)[ \t]*$/gm)) {
    if (token[1]) {
      const comment = token[1].trimEnd() === "Note Comment";
      if (comment) commentDepth += 1;
      stack.push({ start: bodyOffset + token.index, comment });
      continue;
    }
    const open = stack.pop();
    if (!open) return [];
    if (!open.comment) continue;
    commentDepth -= 1;
    if (commentDepth) continue;
    const end = bodyOffset + token.index + token[0].length;
    comments.push({ start: open.start, end, block: lyx.slice(open.start, end) });
  }
  return stack.length ? [] : comments;
}

function flattenedPayload(block) {
  const wrapper = /^\\begin_inset Note Comment\n\n*status (?:open|collapsed)\n([\s\S]*?)\n\\end_inset$/.exec(block);
  if (!wrapper) return null;
  const body = wrapper[1];
  const paragraphs = [];
  let cursor = 0;
  for (const layout of body.matchAll(/^\\begin_layout Plain Layout\n([\s\S]*?)^\\end_layout$/gm)) {
    if (body.slice(cursor, layout.index).trim()) return null;
    const lines = layout[1].split("\n");
    if (lines.some((line) => line.startsWith("\\") && line !== "\\backslash")) return null;
    paragraphs.push(lines.map((line) => line === "\\backslash" ? "\\" : line).join(""));
    cursor = layout.index + layout[0].length;
  }
  return paragraphs.length && !body.slice(cursor).trim() ? paragraphs.join("\n") : null;
}

function replaceRanges(text, replacements) {
  const parts = [];
  let cursor = 0;
  for (const { start, end, value } of replacements.sort((a, b) => a.start - b.start)) {
    parts.push(text.slice(cursor, start), value);
    cursor = end;
  }
  return parts.join("") + text.slice(cursor);
}

export function markNativeLyxComments(originalLyx, nonce) {
  const lyx = normalizeNewlines(originalLyx);
  const comments = noteComments(lyx)
    .filter(({ block }) => flattenedPayload(block) === null)
    .map((comment, index) => ({
      ...comment,
      startMarker: `WBComment${nonce}S${index}Z`,
      endMarker: `WBComment${nonce}E${index}Z`
    }));
  if (!comments.length) return { lyx: originalLyx, comments };
  const marked = replaceRanges(lyx, comments.map(({ start, end, block, startMarker, endMarker }) => ({
    start, end, value: `${lyxErtInset(startMarker)}\n\n${block}\n\n${lyxErtInset(endMarker)}`
  })));
  return { lyx: withLineEndings(marked, originalLyx), comments };
}

function exportedComment(tex, { startMarker, endMarker }) {
  const start = tex.indexOf(startMarker);
  const end = tex.indexOf(endMarker, start + startMarker.length);
  if (start < 0 || end < 0 || tex.indexOf(startMarker, start + startMarker.length) >= 0
    || tex.indexOf(endMarker) !== end || tex.indexOf(endMarker, end + endMarker.length) >= 0) return null;
  const region = tex.slice(start + startMarker.length, end);
  const lines = region.split("\n");
  if (lines.pop() !== "" || !lines.length || lines.some((line) => !line.startsWith("%"))) return null;
  return lines.map((line) => line.slice(1)).join("\n");
}

function commentOccurrences(tex) {
  const { comments } = splitTexSegments(tex);
  const starts = new Map();
  for (const [index, line] of comments.entries()) {
    const occurrences = starts.get(line) || [];
    occurrences.push(index);
    starts.set(line, occurrences);
  }
  return (payload) => {
    const lines = payload.split("\n").map((line) => `%${line}`);
    return (starts.get(lines[0]) || []).filter((start) => lines.every((line, index) => comments[start + index] === line)).length;
  };
}

export function restoreNativeLyxComments({ candidateLyx, sourceTex, markedExport, comments }) {
  const candidate = normalizeNewlines(candidateLyx);
  const exported = normalizeNewlines(markedExport);
  const candidateByPayload = new Map();
  for (const comment of noteComments(candidate)) {
    const payload = flattenedPayload(comment.block);
    if (payload === null) continue;
    const matches = candidateByPayload.get(payload) || [];
    matches.push(comment);
    candidateByPayload.set(payload, matches);
  }
  // Counting all comment tokens is deliberately conservative. Duplicate TeX
  // anywhere in a source can make an otherwise matching candidate ambiguous.
  const inBaseline = commentOccurrences(exported);
  const inSource = commentOccurrences(normalizeNewlines(sourceTex));
  const replacements = [];
  const payloads = comments.map((comment) => exportedComment(exported, comment));
  let count = 0;
  for (let i = 0; i < comments.length; ++i) {
    let payload = payloads[i];
    if (payload === null) continue;
    let last = i;
    // tex2lyx coalesces consecutive percent lines. Only join proven
    // neighbours, and only replace the entire incoming comment.
    while (!candidateByPayload.has(payload) && last + 1 < comments.length
           && payloads[last + 1] !== null
           && exported.includes(comments[last].endMarker + comments[last + 1].startMarker)) {
      payload += "\n" + payloads[++last];
    }
    const matches = candidateByPayload.get(payload);
    if (!matches || matches.length !== 1 || inBaseline(payload) !== 1 || inSource(payload) !== 1) continue;
    const value = comments.slice(i, last + 1).map((comment) => comment.block).join("\n\n");
    replacements.push({ ...matches[0], value });
    count += last - i + 1;
    i = last;
  }
  return {
    lyx: replacements.length ? withLineEndings(replaceRanges(candidate, replacements), candidateLyx) : candidateLyx,
    count
  };
}
