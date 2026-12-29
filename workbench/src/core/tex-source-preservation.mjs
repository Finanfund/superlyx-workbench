import { prepareTexErtPreservations } from "./lyx-ert-preservation.mjs";

// Same-length mask: offsets remain positions in the original source. Neither
// comments nor literal examples may declare macros or delimit paragraphs.
function maskTex(value, onComment, onLiteral) {
  const source = String(value);
  // Use UTF-16 offsets, as RegExp and String.slice do.
  const out = source.split("");
  const hide = (start, end) => {
    for (let i = start; i < end; i += 1) if (source[i] !== "\n") out[i] = " ";
  };
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === "%") {
      const end = source.indexOf("\n", i);
      onComment?.(source.slice(i, end < 0 ? source.length : end));
      hide(i, end < 0 ? source.length : end);
      i = end < 0 ? source.length : end;
    } else if (source[i] === "\\") {
      if (source[i + 1] === "\\") { hide(i, i + 2); i += 1; continue; }
      if (source[i + 1] === "%") { i += 1; continue; }
      const literal = source.slice(i).match(/^\\begin\s*\{(verbatim\*?|lstlisting|minted)\}/);
      const verb = source.slice(i).match(/^\\verb\*?([^A-Za-z\s])/);
      if (literal) {
        const endToken = `\\end{${literal[1]}}`;
        const end = source.indexOf(endToken, i + literal[0].length);
        const stop = end < 0 ? source.length : end + endToken.length;
        onLiteral?.(source.slice(i, stop));
        hide(i, stop); i = stop - 1;
      } else if (verb) {
        const end = source.indexOf(verb[1], i + verb[0].length);
        const stop = end < 0 ? source.length : end + 1;
        onLiteral?.(source.slice(i, stop));
        hide(i, stop); i = stop - 1;
      }
    }
  }
  return out.join("");
}

export function executableTexMask(value) {
  return maskTex(value);
}

export function splitTexSegments(value) {
  const comments = [];
  const literals = [];
  const mask = maskTex(value, (segment) => comments.push(segment), (segment) => literals.push(segment));
  return { mask, comments, literals };
}

// The mask preserves source offsets and hides comments and literal examples.
// A declaration in a replacement argument, a group or a TeX branch cannot
// safely be relocated as if it were an unconditional preamble declaration.
export function unconditionalTexCommandOffsets(mask, offsets) {
  const pending = new Set(offsets);
  const unconditional = new Set();
  let braceDepth = 0;
  let groupDepth = 0;
  let conditionalDepth = 0;
  let definingConditional = false;
  for (const token of mask.matchAll(/\\([A-Za-z@]+|[^\r\n])|[{}]/g)) {
    if (pending.delete(token.index) && braceDepth === 0 && groupDepth === 0 && conditionalDepth === 0) {
      unconditional.add(token.index);
    }
    if (!pending.size) break;
    const command = token[1];
    if (token[0] === "{") braceDepth += 1;
    if (token[0] === "}") braceDepth = Math.max(0, braceDepth - 1);
    if (command === "begingroup" || command === "bgroup") groupDepth += 1;
    if (command === "endgroup" || command === "egroup") groupDepth = Math.max(0, groupDepth - 1);
    if (command === "fi") conditionalDepth = Math.max(0, conditionalDepth - 1);
    if (command?.startsWith("if") && !definingConditional) conditionalDepth += 1;
    definingConditional = command === "newif";
  }
  return unconditional;
}

export function expandVerifiedEquationAliases(value) {
  const source = String(value);
  const mask = executableTexMask(source);
  const begin = /\\begin\s*\{document\}/.exec(mask);
  if (!begin) return { tex: source, count: 0, supported: false };
  const preamble = mask.slice(0, begin.index);
  const declarations = [...mask.matchAll(/\\(?:def|gdef|edef|xdef|let)\s*\\(?:be|ee)(?![A-Za-z@])|\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand|newrobustcmd|renewrobustcmd)\*?\s*\{?\s*\\(?:be|ee)(?![A-Za-z@])/g)];
  const definitions = [...preamble.matchAll(/\\def\s*\\(be|ee)\s*\{\s*\\(begin|end)\s*\{equation\}\s*\}/g)];
  const topLevel = (offset) => {
    let depth = 0;
    for (let i = 0; i < offset; i += 1) {
      if (preamble[i] === "\\" && /[{}\\]/.test(preamble[i + 1] || "")) { i += 1; continue; }
      if (preamble[i] === "{") depth += 1;
      if (preamble[i] === "}") depth -= 1;
    }
    return depth === 0;
  };
  const supported = declarations.length === 2 && definitions.length === 2
    && definitions.every((m) => topLevel(m.index))
    && definitions.some((m) => m[1] === "be" && m[2] === "begin")
    && definitions.some((m) => m[1] === "ee" && m[2] === "end")
    && !/\\(?:input|include|csname|catcode|begingroup|endgroup)(?![A-Za-z@])/.test(preamble)
    && !/\\(?:if[a-zA-Z@]*|else|fi)(?![A-Za-z@])/.test(preamble);
  if (!supported) return { tex: source, count: 0, supported: false };
  const tokens = [...mask.slice(begin.index + begin[0].length).matchAll(/\\(be|ee)(?![A-Za-z@])/g)]
    .map((m) => ({ name: m[1], start: begin.index + begin[0].length + m.index, end: begin.index + begin[0].length + m.index + m[0].length }));
  if (tokens.length % 2 || tokens.some((m, i) => m.name !== (i % 2 ? "ee" : "be"))) {
    return { tex: source, count: 0, supported: false };
  }
  let tex = source;
  for (const token of [...tokens].reverse()) {
    tex = `${tex.slice(0, token.start)}\\${token.name === "be" ? "begin" : "end"}{equation}${tex.slice(token.end)}`;
  }
  return { tex, count: tokens.length / 2, supported: true };
}

const DISPLAY_ENVIRONMENTS = new Set(["equation", "equation*", "align", "align*", "gather", "gather*", "multline", "multline*"]);
const INNER_MATH_ENVIRONMENTS = new Set(["aligned", "alignedat", "gathered", "split", "cases", "matrix", "pmatrix", "bmatrix", "Bmatrix", "vmatrix", "Vmatrix", "smallmatrix"]);

function selfContainedMathEnvironments(source) {
  const stack = [];
  for (const match of source.matchAll(/\\(begin|end)\s*\{([^{}]+)\}/g)) {
    const [, command, name] = match;
    if (command === "begin") {
      if (!stack.length ? !DISPLAY_ENVIRONMENTS.has(name) : !INNER_MATH_ENVIRONMENTS.has(name)) return false;
      stack.push(name);
    } else if (stack.pop() !== name) return false;
  }
  return stack.length === 0;
}

export function expandReviewedTexFragments(value, fragments = []) {
  if (!fragments.length) return [];
  const source = String(value).replace(/\r\n?/g, "\n");
  const mask = executableTexMask(source);
  const spans = [];
  const environments = [];
  const groups = [];
  const aliases = expandVerifiedEquationAliases(source).supported;
  let mathStart = null;
  let mathClose = null;
  for (let index = 0; index < mask.length; index++) {
    const token = /^\\(begin|end)\s*\{([^{}]+)\}/.exec(mask.slice(index));
    const alias = aliases ? /^\\(be|ee)(?![A-Za-z@])/.exec(mask.slice(index)) : null;
    if (token || alias) {
      const command = token?.[1] || (alias[1] === "be" ? "begin" : "end");
      const name = token?.[2] || "equation";
      const length = (token || alias)[0].length;
      if (name !== "document") {
        if (command === "begin") environments.push({ name, start: index });
        else if (environments.at(-1)?.name === name) spans.push({ start: environments.pop().start, end: index + length });
      }
      index += length - 1;
      continue;
    }
    if (mask[index] === "\\" && /[{}%\\$]/.test(mask[index + 1] || "")) { index++; continue; }
    if (mask[index] === "{") groups.push(index);
    if (mask[index] === "}" && groups.length) spans.push({ start: groups.pop(), end: index + 1 });
    const delimiter = mask[index] === "$" ? (mask[index + 1] === "$" ? "$$" : "$")
      : /^\\[()[\]]/.exec(mask.slice(index))?.[0];
    if (delimiter) {
      if (mathStart === null && !["\\)", "\\]"].includes(delimiter)) {
        mathStart = index; mathClose = ({ "\\(": "\\)", "\\[": "\\]" })[delimiter] || delimiter;
      } else if (delimiter === mathClose) {
        spans.push({ start: mathStart, end: index + delimiter.length }); mathStart = null; mathClose = null;
      }
      index += delimiter.length - 1;
    }
  }
  const ranges = fragments.filter((fragment) => fragment.text).map((fragment) => {
    const text = String(fragment.text).replace(/\r\n?/g, "\n");
    let start = fragment.startOffset;
    if (!Number.isInteger(start)) {
      const matches = [...source.matchAll(new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))].map((match) => match.index);
      if (matches.length === 1) start = matches[0];
      else if (matches.length && Number.isInteger(fragment.startLine)) {
        const expected = source.split("\n").slice(0, fragment.startLine - 1).join("\n").length;
        start = matches.reduce((best, offset) => Math.abs(offset - expected) < Math.abs(best - expected) ? offset : best, matches[0]);
      }
    }
    if (!Number.isInteger(start) || source.slice(start, start + text.length) !== text) {
      throw Object.assign(new Error("人工选择的片段与审阅稿位置不一致，请重新打开审阅。"), { code: "ERT_FRAGMENT_NOT_FOUND" });
    }
    let range = { start, end: start + text.length, reviewId: fragment.reviewId };
    let changed;
    do {
      changed = false;
      for (const span of spans) {
        if (range.start < span.end && span.start < range.end && (span.start < range.start || span.end > range.end)) {
          range = { ...range, start: Math.min(range.start, span.start), end: Math.max(range.end, span.end) };
          changed = true;
        }
      }
    } while (changed);
    return range;
  }).sort((a, b) => a.start - b.start);
  const merged = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push({ ...range });
  }
  return merged.map((range) => ({ reviewId: range.reviewId, startOffset: range.start, text: source.slice(range.start, range.end) }));
}

// A standalone list starts/ends a paragraph even without a blank line.
// Keep list delimiters and nested items out of the adjacent native paragraphs.
function nativeParagraphBoundaries(source, mask, start, end) {
  const separators = new Map([...source.slice(start, end).matchAll(/\n[\t ]*\n+/g)]
    .map((m) => [start + m.index, m[0].length]));
  const listEdges = new Set();
  const body = mask.slice(start, end);
  const environments = [...body.matchAll(/\\(begin|end)\s*\{([^{}]+)\}/g)];
  const titles = [...body.matchAll(/^([ \t]*)\\maketitle[ \t]*(?=\n)/gm)];
  const safe = unconditionalTexCommandOffsets(body, [
    ...environments.map((m) => m.index), ...titles.map((m) => m.index + m[1].length)
  ]);
  // A standalone title ends the front matter even when the first paragraph
  // follows immediately. Never attach it to the source of that paragraph.
  const titleEdges = new Set();
  for (const title of titles) {
    const after = start + title.index + title[0].length;
    if (safe.has(title.index + title[1].length) && !separators.has(after)
      && source.slice(start + title.index, after) === title[0]) {
      titleEdges.add(after);
      separators.set(after, 1);
    }
  }
  const stack = [];
  for (const match of environments) {
    if (match[1] === "begin") { stack.push(match); continue; }
    const open = stack.pop();
    if (!open || open[2] !== match[2]) break;
    if (stack.length || !/^(?:itemize|enumerate|description)$/.test(open[2])
      || !safe.has(open.index) || !safe.has(match.index)) continue;
    const left = start + open.index;
    const right = start + match.index + match[0].length;
    const before = source.lastIndexOf("\n", left);
    const after = source.indexOf("\n", right);
    if (before >= start && !source.slice(before + 1, left).trim() && !separators.has(before)) {
      listEdges.add(before);
    }
    if (after >= right && after < end && !source.slice(right, after).trim() && !separators.has(after)) {
      listEdges.add(after);
    }
  }
  for (const offset of listEdges) separators.set(offset, 1);
  return { separators, listEdges, titleEdges };
}

// Only standalone prose/formula paragraphs are eligible. Structural commands,
// resources, macro definitions and manually reviewed fragments remain native
// exports. The native program independently invalidates provenance after edits.
export function prepareNativeSourceParagraphs(value) {
  const source = String(value).replace(/\r\n?/g, "\n");
  const mask = executableTexMask(source);
  const begin = /\\begin\s*\{document\}/.exec(mask);
  const end = [...mask.matchAll(/\\end\s*\{document\}/g)].at(-1);
  if (!begin || !end) return { markedTex: source, fragments: [] };
  const fragments = [];
  const bodyStart = begin.index + begin[0].length;
  const nativeEquationAliases = expandVerifiedEquationAliases(source).supported;
  let ambientDepth = 0;
  let ambientFont = false;
  let scanned = bodyStart;
  const scanAmbient = (stop) => {
    for (; scanned < stop; scanned += 1) {
      if (mask[scanned] === "\\") {
        if (/[{}\\%]/.test(mask[scanned + 1] || "")) { scanned += 1; continue; }
        if (ambientDepth === 0 && /^\\(?:bf|rm|it|sf|tt|sl|sc|normalfont|bfseries|itshape|sffamily|ttfamily|color|selectlanguage)(?![A-Za-z@])/.test(mask.slice(scanned))) ambientFont = true;
      }
      if (mask[scanned] === "{") ambientDepth += 1;
      if (mask[scanned] === "}") ambientDepth -= 1;
    }
  };
  const { separators, listEdges, titleEdges } = nativeParagraphBoundaries(source, mask, bodyStart, end.index);
  let start = bodyStart;
  for (const stop of [...separators.keys(), end.index].sort((a, b) => a - b)) {
    if (stop < start) continue;
    const raw = source.slice(start, stop);
    scanAmbient(start);
    const selfContained = ambientDepth === 0 && !ambientFont;
    scanAmbient(stop);
    // Native export places the appendix switch immediately before its first
    // prose paragraph. It is a paragraph parameter, not part of that prose's
    // original spelling. Keep the switch native while preserving the prose
    // consistently on both the first import and subsequent imports.
    const appendixPrefix = executableTexMask(raw).match(/^\s*\\appendix(?![A-Za-z@])[^\S\n]*\n/)?.[0].length || 0;
    const prose = raw.slice(appendixPrefix);
    const leading = appendixPrefix + prose.length - prose.trimStart().length;
    const listAdjacent = listEdges.has(stop) || listEdges.has(start - 1);
    // Keep horizontal whitespace on the last line as well. LyX supplies the
    // paragraph delimiter itself when replaying the original source.
    const text = listAdjacent ? prose.trimStart().replace(/(?:\n[ \t]*)+$/, "") : prose.trim();
    const executable = executableTexMask(text);
    // Class-specific front matter (email, affiliation, etc.) can be consumed
    // into document parameters and has no corresponding body paragraph.
    const ordinaryStart = !executable.trimStart().startsWith("\\")
      || /^\\(?:be(?![A-Za-z@])|[[(]|begin\s*\{(?:equation\*?|align\*?|gather\*?|multline\*?)\}|(?:emph|textbf|textit|texttt|textrm|textsf|underline|cite|citep|citet)\b)/.test(executable.trimStart());
    const mathExecutable = nativeEquationAliases ? executable.replace(/\\(be|ee)(?![A-Za-z@])/g, (_, name) => `\\${name === "be" ? "begin" : "end"}{equation}`) : executable;
    const unsafe = /\\(?:part|chapter|section|subsection|subsubsection|paragraph|subparagraph|item|maketitle|title|author|date|tableofcontents|bibliography|addbibresource|includegraphics|input|include|appendix|def|gdef|edef|xdef|let|newcommand|renewcommand|providecommand|WBReview[A-Za-z]*)(?![A-Za-z@])/.test(executable)
      || !selfContainedMathEnvironments(mathExecutable)
      || /\\(?:if[a-zA-Z@]*|else|fi)(?![A-Za-z@])/.test(executable)
      || text.includes("\\verb") || text.includes("\\begin{verbatim") || text.includes("\\begin{lstlisting") || text.includes("\\begin{minted");
    let braces = 0;
    for (let i = 0; i < executable.length; i += 1) {
      if (executable[i] === "\\") { if (/[{}\\%]/.test(executable[i + 1] || "")) i += 1; continue; }
      if (executable[i] === "{") braces += 1;
      if (executable[i] === "}") braces -= 1;
      if (braces < 0) break;
    }
    if (text && executable.trim() && ordinaryStart && selfContained && !ambientFont && !unsafe && braces === 0 && Buffer.byteLength(text) <= 128 * 1024) {
      // A trailing comment would consume the closing marker.
      const lastLine = text.slice(text.lastIndexOf("\n") + 1);
      if (executableTexMask(lastLine) === lastLine) fragments.push({
        text, startOffset: start + leading, reviewId: `native-source-${fragments.length + 1}`,
        listAdjacent, verifyNative: listAdjacent || titleEdges.has(start - 1)
          || /\\(?:emph|text[a-z]+|underline|sout|uuline|uwave|xout)\s*\{[^{}]*?\\(?:bf|it|rm|sf|tt|sl|sc|bfseries|mdseries|itshape|upshape|slshape|scshape|rmfamily|ttfamily|sffamily|normalfont)\b/.test(executable)
      });
    }
    start = stop + (separators.get(stop) || 0);
  }
  const prepared = prepareTexErtPreservations(source, fragments, { markerPrefix: "WBSource" });
  prepared.fragments.forEach((fragment, i) => {
    fragment.listAdjacent = fragments[i].listAdjacent;
    fragment.verifyNative = fragments[i].verifyNative;
  });
  return prepared;
}

function markerRange(lyx, marker) {
  const index = lyx.indexOf(marker);
  if (index < 0 || lyx.indexOf(marker, index + marker.length) >= 0) throw new Error(`Native source marker is missing or ambiguous: ${marker}`);
  const start = lyx.lastIndexOf("\\begin_inset ERT", index);
  let end = lyx.indexOf("\\end_inset", index) + "\\end_inset".length;
  if (start < 0 || end < "\\end_inset".length) throw new Error("Invalid native source marker");
  const emptyGroup = lyx.slice(end).match(/^\s*\\begin_inset ERT\s+status \w+\s+\\begin_layout Plain Layout\s+\{\}\s+\\end_layout\s+\\end_inset/);
  if (emptyGroup) end += emptyGroup[0].length;
  return { start, end };
}

function outerParagraph(lyx, offset) {
  const stack = [];
  let deeper = 0;
  for (const token of lyx.slice(0, offset).matchAll(/\\(begin_layout|end_layout|begin_inset|end_inset|begin_deeper|end_deeper)(?: ([^\n]*))?/g)) {
    if (token[1] === "begin_deeper") { deeper += 1; continue; }
    if (token[1] === "end_deeper") { deeper -= 1; continue; }
    if (token[1] === "begin_layout" || token[1] === "begin_inset") stack.push({ type: token[1], name: token[2]?.trim(), start: token.index, headerEnd: token.index + token[0].length });
    else stack.pop();
  }
  return deeper === 0 && stack.length === 1 && stack[0].type === "begin_layout" && stack[0].name === "Standard" ? stack[0] : null;
}

export function applyNativeSourceParagraphs(value, fragments) {
  const lyx = String(value).replace(/\r\n?/g, "\n");
  const edits = [];
  const preserved = [];
  for (const fragment of fragments) {
    const first = markerRange(lyx, fragment.startMarker);
    const last = markerRange(lyx, fragment.endMarker);
    const left = outerParagraph(lyx, first.start);
    const right = outerParagraph(lyx, last.start);
    edits.push({ start: first.start, end: first.end, text: "" }, { start: last.start, end: last.end, text: "" });
    if (left && right && left.start === right.start) {
      // LyX reads paragraph parameters directly after begin_layout. Keep
      // provenance after that complete header, including an appendix marker
      // inherited from a preceding standalone TeX command.
      const header = lyx.slice(left.headerEnd).match(/^(?:[\t ]*\n|\\(?:start_of_appendix|noindent|leftindent|align|paragraph_spacing|labelwidthstring)(?:[\t ][^\n]*)?\n)*/)[0];
      const metadataOffset = left.headerEnd + header.length;
      if (fragment.verifyNative && (lyx.slice(metadataOffset, first.start).trim()
        || !/^\s*\\end_layout\b/.test(lyx.slice(last.end)))) continue;
      const metadata = `\\source_latex ${Buffer.from(fragment.text, "utf8").toString("hex")}\n\\source_native pending-v1\n`;
      edits.push({ start: metadataOffset, end: metadataOffset, text: metadata });
      preserved.push({ reviewId: fragment.reviewId, mode: "native-source", bytes: Buffer.byteLength(fragment.text),
        verifyNative: Boolean(fragment.verifyNative) });
    }
  }
  let output = lyx;
  for (const edit of edits.sort((a, b) => b.start - a.start)) output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
  return { lyx: output, preserved };
}

// applyNativeSourceParagraphs only marks outer Standard paragraphs. An
// inset (e.g. Note Comment) can independently acquire native metadata on
// read. It can neither satisfy nor invalidate an outer paragraph's seal.
function outerSourceRecords(lyx) {
  const records = [];
  let depth = 0;
  let original = null;
  for (const line of lyx.split(/\r?\n/)) {
    if (line.startsWith("\\begin_inset ")) ++depth;
    else if (line === "\\end_inset") --depth;
    else if (depth === 0 && line.startsWith("\\source_native ")) {
      records.push({ original, seal: line.slice("\\source_native ".length) });
    }
    original = depth === 0 && /^\\source_latex (?:[a-f0-9]{2})+$/.test(line) ? line : null;
  }
  return records;
}

export function verifyNativeSourceSeals(draft, sealed, expectedCount) {
  const expected = outerSourceRecords(draft);
  const actual = outerSourceRecords(sealed);
  if (expected.length !== expectedCount || actual.length !== expectedCount
      || expected.some(({ original, seal }, i) => !original || seal !== "pending-v1"
        || original !== actual[i].original || !/^(?:[a-f0-9]{2})+$/.test(actual[i].seal))) {
    throw Object.assign(new Error("LyX 往返转换未能完整保留正文的源文本记录，已停止同步，尚未发布到 Overleaf。"), {
      code: "TEX_SOURCE_PROVENANCE_SEAL_FAILED", details: { expectedCount, actualCount: actual.length }
    });
  }
}

// Comparison only. A legacy font switch resets the enclosing font, whereas
// a series selector retains emphasis. Require a complete, plain-text argument
// at the beginning of a native paragraph. Never rewrite the published source
// or equate formatting merely because the visible words match.
export function nativeFontProofSource(value) {
  const source = String(value).replace(/\r\n?/g, "\n");
  const mask = executableTexMask(source);
  if (!/\\(?:emph|textit)\s*\{\s*\\(?:bf|bfseries)\b/.test(mask)
    || /\\(?:[egx]?def|let|(?:re)?newcommand|providecommand|DeclareRobustCommand|DeclareOldFontCommand|DeclareTextFontCommand)\*?\s*\{?\s*\\(?:bf|bfseries|emph|textbf|textit)\b/.test(mask)) return source;
  const edits = [];
  for (const match of mask.matchAll(/\\(emph|textit)[ \t]*\{\\(bf|bfseries)[ \t]+([^\\{}%$#&^_~\n]+)\}/g)) {
    if (source.slice(match.index, match.index + match[0].length) !== match[0]) continue;
    const before = mask.slice(0, match.index);
    if (!/(?:\\begin\s*\{document\}|\\maketitle|(?:\n[ \t]*){2})\s*$/.test(before)) continue;
    const inner = match[2] === "bf" ? match[3] : "\\" + match[1] + "{" + match[3] + "}";
    edits.push({ start: match.index, end: match.index + match[0].length, text: "\\textbf{" + inner + "}" });
  }
  const safe = unconditionalTexCommandOffsets(mask, edits.map((edit) => edit.start));
  let result = source;
  for (const { start, end, text } of edits.reverse()) {
    if (safe.has(start)) result = result.slice(0, start) + text + result.slice(end);
  }
  return result;
}

// Match by paragraph order, not by spelling: a repeated sentence elsewhere
// in the document may already carry its own independent source annotation.
export function nativeVerificationDraft(lyx, preserved) {
  if (!preserved.some((item) => item.verifyNative)) return null;
  let index = 0;
  const draft = lyx.replace(/^\\source_latex [a-f0-9]+\n\\source_native pending-v1\n/gm,
    (metadata) => preserved[index++]?.verifyNative ? "" : metadata);
  if (index !== preserved.length) {
    throw Object.assign(new Error("Native source verification markers do not match the imported paragraphs."), { code: "TEX_SOURCE_PROVENANCE_SEAL_FAILED" });
  }
  return draft;
}
