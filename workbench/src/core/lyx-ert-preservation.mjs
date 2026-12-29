function lineOffset(text, lineNumber) {
  if (!Number.isInteger(lineNumber) || lineNumber < 2) return 0;
  let offset = 0;
  for (let line = 1; line < lineNumber; line += 1) {
    const next = text.indexOf("\n", offset);
    if (next < 0) return text.length;
    offset = next + 1;
  }
  return offset;
}

function markerSuffix(index) {
  if (!Number.isInteger(index) || index < 0 || index >= 26 ** 4) throw new Error("Too many source preservation fragments.");
  let value = index;
  let result = "";
  for (let digit = 0; digit < 4; digit += 1) {
    result = String.fromCharCode(97 + (value % 26)) + result;
    value = Math.floor(value / 26);
  }
  return result;
}

function locateFragment(source, fragment, startLine, startOffset) {
  if (Number.isInteger(startOffset)) {
    if (startOffset >= 0 && source.slice(startOffset, startOffset + fragment.length) === fragment) return startOffset;
    throw Object.assign(new Error("审阅片段的位置与当前源文件不一致。"), { code: "ERT_FRAGMENT_NOT_FOUND" });
  }
  const matches = [];
  for (let offset = source.indexOf(fragment); offset >= 0; offset = source.indexOf(fragment, offset + Math.max(1, fragment.length))) {
    matches.push(offset);
  }
  if (!matches.length) throw Object.assign(new Error("审阅片段不在当前审阅稿中，无法写入 LyX ERT。"), { code: "ERT_FRAGMENT_NOT_FOUND" });
  if (matches.length === 1) return matches[0];
  if (!Number.isInteger(startLine)) {
    throw Object.assign(new Error("审阅片段在文档中出现多次且没有定位信息，无法安全写入 LyX ERT。"), { code: "ERT_FRAGMENT_AMBIGUOUS" });
  }
  const expected = lineOffset(source, startLine);
  return matches.reduce((best, offset) => Math.abs(offset - expected) < Math.abs(best - expected) ? offset : best, matches[0]);
}

export function prepareTexErtPreservations(sourceTex, fragments = [], { markerPrefix = "WBReview" } = {}) {
  const source = String(sourceTex || "").replace(/\r\n?/g, "\n");
  const located = fragments.map((fragment, index) => {
    const text = String(fragment?.text || "").replace(/\r\n?/g, "\n");
    if (!text) throw Object.assign(new Error("空审阅片段不能写入 LyX ERT。"), { code: "ERT_FRAGMENT_EMPTY" });
    const start = locateFragment(source, text, Number(fragment?.startLine), fragment?.startOffset);
    const suffix = markerSuffix(index);
    return {
      reviewId: String(fragment?.reviewId || `review-${index + 1}`),
      text,
      start,
      end: start + text.length,
      startMarker: `${markerPrefix}Start${suffix}`,
      endMarker: `${markerPrefix}End${suffix}`
    };
  }).sort((left, right) => left.start - right.start);
  for (let index = 1; index < located.length; index += 1) {
    if (located[index].start < located[index - 1].end) {
      throw Object.assign(new Error("两个审阅片段发生重叠，无法安全写入 LyX ERT。"), { code: "ERT_FRAGMENT_OVERLAP" });
    }
  }
  let markedTex = source;
  for (const fragment of [...located].reverse()) {
    markedTex = `${markedTex.slice(0, fragment.start)}\\${fragment.startMarker}{}${fragment.text}\\${fragment.endMarker}{}${markedTex.slice(fragment.end)}`;
  }
  return { markedTex, fragments: located.map(({ start, end, ...fragment }) => fragment) };
}

function ertInsetRangeContaining(lyx, marker) {
  const markerIndex = lyx.indexOf(marker);
  if (markerIndex < 0 || lyx.indexOf(marker, markerIndex + marker.length) >= 0) {
    throw Object.assign(new Error(`LyX 候选中的审阅标记 ${marker} 缺失或不唯一。`), { code: "ERT_MARKER_INVALID" });
  }
  const start = lyx.lastIndexOf("\\begin_inset ERT", markerIndex);
  const endToken = "\\end_inset";
  const endIndex = lyx.indexOf(endToken, markerIndex);
  if (start < 0 || endIndex < 0) throw Object.assign(new Error(`LyX 候选中的审阅标记 ${marker} 不在有效 ERT 中。`), { code: "ERT_MARKER_INVALID" });
  return { start, end: endIndex + endToken.length };
}

function adjacentEmptyGroupEnd(lyx, offset) {
  const start = lyx.indexOf("\\begin_inset ERT", offset);
  if (start < 0 || lyx.slice(offset, start).trim()) return offset;
  const endToken = "\\end_inset";
  const endIndex = lyx.indexOf(endToken, start);
  if (endIndex < 0) return offset;
  const end = endIndex + endToken.length;
  const inset = lyx.slice(start, end);
  return /\r?\n\{\}\r?\n/.test(inset) ? end : offset;
}

export function lyxErtInset(tex) {
  const normalized = String(tex || "").replace(/\r\n?/g, "\n");
  let body = "";
  for (const character of normalized) {
    if (character === "\\") body += "\n\\backslash\n";
    else if (character === "\n") body += "\n\\end_layout\n\n\\begin_layout Plain Layout\n";
    else body += character;
  }
  return `\\begin_inset ERT\nstatus collapsed\n\n\\begin_layout Plain Layout\n${body}\n\\end_layout\n\n\\end_inset`;
}

export function applyTexErtPreservations(candidateLyx, fragments = []) {
  let lyx = String(candidateLyx || "");
  const replacements = fragments.map((fragment) => {
    const startRange = ertInsetRangeContaining(lyx, fragment.startMarker);
    const endRange = ertInsetRangeContaining(lyx, fragment.endMarker);
    const end = adjacentEmptyGroupEnd(lyx, endRange.end);
    if (endRange.start <= startRange.start) {
      throw Object.assign(new Error("LyX 候选中的审阅标记顺序无效。"), { code: "ERT_MARKER_INVALID" });
    }
    return { start: startRange.start, end, text: fragment.text, reviewId: fragment.reviewId };
  }).sort((left, right) => right.start - left.start);
  for (const replacement of replacements) {
    lyx = `${lyx.slice(0, replacement.start)}${lyxErtInset(replacement.text)}${lyx.slice(replacement.end)}`;
  }
  return {
    lyx,
    preservations: replacements.reverse().map((item) => ({ reviewId: item.reviewId, mode: "ert", bytes: Buffer.byteLength(item.text, "utf8") }))
  };
}
