import { digestObject } from "./digest.mjs";
import { diffLines } from "diff";
import { canonicalFigureAlignment, canonicalGraphicsOptions, commandIsEscaped, documentBody, LEGACY_GROUPED_TEXT_DECLARATIONS, stripTexComments, texCommandRequiredArity, TEX_SEMANTIC_COMMANDS as SEMANTIC_COMMANDS } from "./tex-syntax.mjs";
import { synchronizedTextEvidence } from "./tex-source-evidence.mjs";
import { executableTexMask } from "./tex-source-preservation.mjs";
import { comparisonDocumentBody } from "./tex-lyx-serialization.mjs";
export { documentBody, stripTexComments, texCommandRequiredArity } from "./tex-syntax.mjs";

const CONTENT_COMMANDS = new Set(["part", "chapter", "section", "subsection", "subsubsection", "paragraph", "subparagraph", "footnote", "caption"]);
const MATH_ENVIRONMENTS = new Set([
  "math", "displaymath", "equation", "equation*", "align", "align*", "alignat", "alignat*",
  "gather", "gather*", "multline", "multline*", "split", "cases", "matrix", "pmatrix", "bmatrix"
]);
const MATH_COMMAND_ARITY = new Map([
  ...["frac", "dfrac", "tfrac", "binom", "dbinom", "tbinom", "overset", "underset", "stackrel"].map((name) => [name, 2]),
  ...[
    "mathrm", "mathbf", "mathit", "mathsf", "mathtt", "mathcal", "mathbb", "mathfrak", "boldsymbol", "bm",
    "operatorname", "operatorname*", "text", "textrm", "textnormal", "textbf", "textit", "textsf", "texttt", "mbox",
    "hat", "widehat", "tilde", "widetilde", "bar", "vec", "dot", "ddot", "overline", "underline", "overbrace", "underbrace",
    "sqrt", "substack", "left", "right", "middle", "big", "Big", "bigg", "Bigg", "bigl", "bigr", "Bigl", "Bigr",
    "biggl", "biggr", "Biggl", "Biggr"
  ].map((name) => [name, 1])
]);
const MATH_TEXT_COMMANDS = new Set(["text", "textrm", "textnormal", "textbf", "textit", "textsf", "texttt", "mbox"]);
const SUSPICIOUS_MATH_LINEBREAK = /(?<!\\)\\\\(?!\\)\s*(?:mathrm|mathbf|mathit|mathsf|mathtt|mathcal|mathbb|mathfrak|operatorname|text)\b/;
const TRAILING_MATH_ROW = /\\\\\s*(?=\\end\s*\{(?:aligned|alignedat|split|cases|matrix|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|gathered)\})/g;

function normalizeNewlines(value) {
  return String(value || "").replace(/\r\n?/g, "\n");
}

function readBalanced(source, start, open, close) {
  if (source[start] !== open) return null;
  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === open && !commandIsEscaped(source, index)) depth += 1;
    else if (source[index] === close && !commandIsEscaped(source, index)) {
      depth -= 1;
      if (depth === 0) return { value: source.slice(start + 1, index), end: index + 1 };
    }
  }
  return null;
}

function scanCommands(body, executable = executableTexMask(body)) {
  const commands = [];
  for (let index = 0; index < body.length; index += 1) {
    if (executable[index] !== "\\") continue;
    const word = body.slice(index + 1).match(/^([A-Za-z@]+|.)/s);
    if (!word) continue;
    let name = word[1];
    let cursor = index + 1 + word[0].length;
    if (/^[A-Za-z@]+$/.test(name) && body[cursor] === "*") {
      name += "*";
      cursor += 1;
    }
    // Only commands with a known signature own a comparison range. Guessing
    // arguments for a wrapper such as \textbf swallowed citations, labels and
    // even adjacent groups. Leave its contents in the lexical scan; the body
    // and source checks still compare the wrapper itself and opaque arguments.
    const requiredLimit = texCommandRequiredArity(name);
    if (requiredLimit === null) {
      commands.push({ name, optional: [], required: [], index, end: cursor, raw: body.slice(index, cursor) });
      index = cursor - 1;
      continue;
    }
    while (/\s/.test(body[cursor] || "")) cursor += 1;
    const optional = [];
    while (body[cursor] === "[") {
      const group = readBalanced(body, cursor, "[", "]");
      if (!group) break;
      optional.push(group.value);
      cursor = group.end;
      while (/\s/.test(body[cursor] || "")) cursor += 1;
    }
    const required = [];
    while (body[cursor] === "{" && required.length < requiredLimit) {
      const group = readBalanced(body, cursor, "{", "}");
      if (!group) break;
      required.push(group.value);
      cursor = group.end;
      while (/\s/.test(body[cursor] || "")) cursor += 1;
    }
    commands.push({ name, optional, required, index, end: cursor, raw: body.slice(index, cursor) });
    index = Math.max(index, cursor - 1);
  }
  return commands;
}

function tokenize(body) {
  const tokens = [];
  const pattern = /\\[A-Za-z@]+\*?|\\.|[{}\[\]&_^#$~]|[^\\{}\[\]&_^#$~\s]+/gs;
  for (const match of body.matchAll(pattern)) tokens.push(match[0]);
  return tokens;
}

function normalizeLegacyGroupedTextDeclarations(tokens) {
  const output = [];
  for (let index = 0; index < tokens.length;) {
    const modern = tokens[index] === "{" ? LEGACY_GROUPED_TEXT_DECLARATIONS.get(tokens[index + 1]) : null;
    if (!modern) { output.push(tokens[index]); index += 1; continue; }
    let depth = 1; let end = index + 2;
    while (end < tokens.length && depth > 0) {
      if (tokens[end] === "{") depth += 1;
      else if (tokens[end] === "}") depth -= 1;
      end += 1;
    }
    if (depth !== 0) { output.push(tokens[index]); index += 1; continue; }
    output.push(modern, "{", ...normalizeLegacyGroupedTextDeclarations(tokens.slice(index + 2, end - 1)), "}");
    index = end;
  }
  return output;
}

function normalizeFragment(value) {
  return normalizeLegacyGroupedTextDeclarations(tokenize(stripTexComments(value))).join(" ")
    .replace(/(^|[=,{(\s])\.([0-9]+)/g, (_match, prefix, digits) => `${prefix}0.${digits}`)
    .replace(/([_^]) \{ ([^{}\s]+) \}/g, "$1 $2");
}

function lexMath(value) {
  const source = stripTexComments(value).replace(TRAILING_MATH_ROW, "");
  const tokens = [];
  for (let index = 0; index < source.length;) {
    if (/\s/.test(source[index])) {
      const start = index;
      while (/\s/.test(source[index] || "")) index += 1;
      tokens.push({ type: "space", raw: source.slice(start, index) });
      continue;
    }
    if (source[index] === "\\") {
      const word = source.slice(index + 1).match(/^[A-Za-z@]+/);
      if (word) {
        let raw = `\\${word[0]}`;
        index += raw.length;
        if (raw === "\\operatorname" && source[index] === "*") {
          raw += "*";
          index += 1;
        }
        tokens.push({ type: "command", raw, name: raw.slice(1) });
      } else {
        const raw = source.slice(index, Math.min(source.length, index + 2));
        tokens.push({ type: "command", raw, name: raw.slice(1) });
        index += raw.length;
      }
      continue;
    }
    const raw = source[index];
    tokens.push({ type: raw === "{" || raw === "}" || raw === "_" || raw === "^" ? raw : "character", raw });
    index += 1;
  }
  return tokens;
}

function mathParser(tokens, { preserveSpaces = false } = {}) {
  let index = 0;

  const skipSpaces = () => {
    while (tokens[index]?.type === "space") index += 1;
  };

  const parseList = (stopAtBrace = false, keepSpaces = preserveSpaces) => {
    const nodes = [];
    while (index < tokens.length) {
      if (stopAtBrace && tokens[index].type === "}") break;
      if (tokens[index].type === "space") {
        if (keepSpaces && nodes.at(-1)?.type !== "space") nodes.push({ type: "space" });
        index += 1;
        continue;
      }
      let base = parseAtom(keepSpaces);
      if (!base) continue;
      const scripts = {};
      for (;;) {
        const beforeSpaces = index;
        skipSpaces();
        const marker = tokens[index]?.type;
        if (marker !== "_" && marker !== "^") {
          index = beforeSpaces;
          break;
        }
        index += 1;
        scripts[marker] = parseArgument(false);
      }
      if (scripts._ || scripts["^"]) base = { type: "scripted", base, subscript: scripts._ || null, superscript: scripts["^"] || null };
      nodes.push(base);
    }
    if (keepSpaces && nodes.at(-1)?.type === "space") nodes.pop();
    return nodes;
  };

  const parseGroup = (keepSpaces = false) => {
    if (tokens[index]?.type !== "{") return null;
    index += 1;
    const children = parseList(true, keepSpaces);
    if (tokens[index]?.type === "}") index += 1;
    return { type: "group", children };
  };

  const parseArgument = (keepSpaces = false) => {
    skipSpaces();
    if (tokens[index]?.type === "{") {
      const group = parseGroup(keepSpaces);
      return { type: "argument", children: group.children };
    }
    const atom = parseAtom(keepSpaces);
    return atom ? { type: "argument", children: [atom] } : { type: "missing" };
  };

  const parseAtom = (keepSpaces = false) => {
    const token = tokens[index];
    if (!token) return null;
    if (token.type === "{") return parseGroup(keepSpaces);
    if (token.type === "}") {
      index += 1;
      return { type: "character", raw: "}" };
    }
    index += 1;
    if (token.type !== "command") return { type: token.type === "space" ? "space" : "character", raw: token.raw };
    const arity = MATH_COMMAND_ARITY.get(token.name) || 0;
    const args = [];
    for (let argument = 0; argument < arity; argument += 1) {
      args.push(parseArgument(MATH_TEXT_COMMANDS.has(token.name)));
    }
    return { type: "command", raw: token.raw, name: token.name, args };
  };

  return parseList(false, preserveSpaces);
}

function serializeMathNode(node) {
  if (!node) return "missing";
  if (node.type === "space") return "S";
  if (node.type === "missing") return "M";
  if (node.type === "character") return `A[${JSON.stringify(node.raw)}]`;
  if (node.type === "group") return `G[${node.children.map(serializeMathNode).join(",")}]`;
  if (node.type === "argument") {
    let children = node.children;
    while (children.length === 1 && children[0]?.type === "group") children = children[0].children;
    return `P[${children.map(serializeMathNode).join(",")}]`;
  }
  if (node.type === "command") return `C[${JSON.stringify(node.name)}]${node.args.map((item) => `(${serializeMathNode(item)})`).join("")}`;
  if (node.type === "scripted") {
    return `X[${serializeMathNode(node.base)}]_[${serializeMathNode(node.subscript)}]^[${serializeMathNode(node.superscript)}]`;
  }
  return JSON.stringify(node);
}

function normalizeMathFragment(value) {
  const nodes = mathParser(lexMath(value));
  if (nodes.at(-1)?.type === "command" && nodes.at(-1).raw === "\\\\") nodes.pop();
  return nodes.map(serializeMathNode).join("|");
}

function normalizeEquationFragment(value) {
  // A label anywhere at the outer level of one equation refers to the same
  // number. Keep its binding to this equation, but not its serialization spot.
  // Multi-row numbered environments and labels inside groups stay untouched.
  const labels = [];
  let depth = 0;
  let content = "";
  for (let index = 0; index < value.length;) {
    const label = depth === 0 && value[index] === "\\" ? /^\\label\s*\{([^{}]*)\}/.exec(value.slice(index)) : null;
    if (label) { labels.push(label[1]); index += label[0].length; continue; }
    const character = value[index++];
    content += character;
    if (character === "\\" && /[{}\\]/.test(value[index] || "")) { content += value[index++]; continue; }
    if (character === "{") depth++;
    if (character === "}") depth--;
  }
  return `${normalizeMathFragment(content)}:labels=${JSON.stringify(labels)}`;
}

function environmentSequence(commands) {
  return environmentDetails(commands).map((item) => item.normalized);
}

function environmentDetails(commands) {
  return commands
    .filter((command) => (command.name === "begin" || command.name === "end") && command.required[0])
    .map((command) => ({ ...command, normalized: `${command.name}:${normalizeFragment(command.required[0])}` }));
}

function semanticCommandSequence(commands) {
  return semanticCommandDetails(commands).map((item) => item.normalized);
}

function semanticCommandDetails(commands) {
  return commands
    .filter((command) => SEMANTIC_COMMANDS.has(command.name.replace(/\*$/, "")))
    .map((command) => {
      const baseName = command.name.replace(/\*$/, "");
      if (CONTENT_COMMANDS.has(baseName)) {
        return {
          ...command,
          // Content arguments can contain mathematics too. Use the same math
          // representation as the body guard rather than comparing its braces.
          normalized: `${command.name}:${JSON.stringify(command.optional.map(bodyTokenSequence))}:content=${JSON.stringify(command.required.map(bodyTokenSequence))}`
        };
      }
      const required = command.required.map((value, index) => {
        const normalized = normalizeFragment(value);
        if (/^(?:cite|citep|citet|citealp|citeauthor|citeyear|nocite)$/.test(baseName) && index === 0) return normalized.replace(/\s*,\s*/g, ",");
        if (baseName === "includegraphics" && index === 0) return normalized.replace(/\.(?:pdf|png|jpe?g|eps|mps)$/i, "");
        return normalized;
      });
      const graphicsOptions = baseName === "includegraphics" ? canonicalGraphicsOptions(command.name, command.optional) : null;
      if (graphicsOptions !== null) return { ...command, normalized: `${baseName}:${graphicsOptions}:${required.join("|")}` };
      return { ...command, normalized: `${command.name}:${command.optional.map(normalizeFragment).join("|")}:${required.join("|")}` };
    });
}

function mathDetails(body) {
  const segments = [];
  const patterns = [
    /\$\$([\s\S]*?)\$\$/g,
    /(?<!\\)\$(?!\$)([\s\S]*?)(?<!\\)\$/g,
    /\\\[([\s\S]*?)\\\]/g,
    /\\\(([\s\S]*?)\\\)/g
  ];
  for (const pattern of patterns) {
    for (const match of body.matchAll(pattern)) segments.push({ index: match.index, sourceStart: match.index, sourceEnd: match.index + match[0].length, raw: match[1], normalized: normalizeMathFragment(match[1]) });
  }
  const environmentPattern = /\\begin\s*\{([^{}]+)\}([\s\S]*?)\\end\s*\{\1\}/g;
  for (const match of body.matchAll(environmentPattern)) {
    if (MATH_ENVIRONMENTS.has(match[1])) segments.push({ index: match.index, sourceStart: match.index, sourceEnd: match.index + match[0].length, raw: match[2], environment: match[1], normalized: `env:${match[1]}:${match[1] === "equation" ? normalizeEquationFragment(match[2]) : normalizeMathFragment(match[2])}` });
  }
  return segments.sort((left, right) => left.index - right.index);
}

function mathSequence(body) {
  return mathDetails(body).map((item) => item.normalized);
}

function bodyTokenSequence(body) {
  body = canonicalFigureAlignment(body);
  if (body.includes("\\includegraphics")) {
    const executable = executableTexMask(body);
    const commands = scanCommands(body, executable).filter(({ name, required }) => /^includegraphics\*?$/.test(name) && required.length === 1);
    for (const { name, optional, required, index, end, raw } of commands.reverse()) {
      const suffix = raw.match(/\s*$/)[0];
      if (executable.slice(index, end - suffix.length) !== raw.trimEnd()) continue;
      const options = canonicalGraphicsOptions(name, optional);
      if (options === null) continue;
      body = `${body.slice(0, index)}\\includegraphics${options ? `[${options}]` : ""}{${required[0]}}${suffix}${body.slice(end)}`;
    }
  }
  const tokens = []; let cursor = 0;
  for (const segment of mathDetails(body)) {
    if (segment.sourceStart < cursor) continue;
    tokens.push(...tokenize(body.slice(cursor, segment.sourceStart)), `MATH[${segment.normalized}]`);
    cursor = segment.sourceEnd;
  }
  tokens.push(...tokenize(body.slice(cursor)));
  return normalizeLegacyGroupedTextDeclarations(tokens);
}

function lineRangeForSnippet(normalized, snippet, cursor, mask) {
  // The lexical scan consumes following whitespace. Comment removal can
  // change that suffix and otherwise send us to a later identical command.
  const value = mask ? normalizeNewlines(snippet).trimEnd() : normalizeNewlines(snippet);
  let index = normalized.indexOf(value, cursor);
  if (mask) {
    while (index >= 0 && mask[index] !== "\\") index = normalized.indexOf(value, index + 1);
  } else if (index < 0) index = normalized.indexOf(value);
  if (index < 0) return { startLine: null, endLine: null, startOffset: null, endOffset: null, cursor };
  const startLine = normalized.slice(0, index).split("\n").length;
  const endLine = startLine + value.split("\n").length - 1;
  return { startLine, endLine, startOffset: index, endOffset: index + value.length, cursor: index + value.length };
}

function locateDetails(source, details, commandMask = null) {
  const normalized = normalizeNewlines(source);
  let cursor = commandMask ? rawDocumentBodyRange(commandMask).start : 0;
  return details.map((item) => {
    const location = lineRangeForSnippet(normalized, item.raw, cursor, commandMask);
    cursor = location.cursor;
    return { ...item, startLine: location.startLine, endLine: location.endLine, startOffset: location.startOffset, endOffset: location.endOffset };
  });
}

function sequenceHunks(original, roundTrip, key = (item) => item.normalized) {
  // Most round trips keep the entire sequence. Avoid a quadratic diff table
  // for long bibliographies (including those inside text formatting).
  if (original.length === roundTrip.length && original.every((item, i) => key(item) === key(roundTrip[i]))) return [];
  const rows = original.length + 1;
  const columns = roundTrip.length + 1;
  const table = Array.from({ length: rows }, () => new Uint32Array(columns));
  for (let left = original.length - 1; left >= 0; left -= 1) {
    for (let right = roundTrip.length - 1; right >= 0; right -= 1) {
      table[left][right] = key(original[left]) === key(roundTrip[right])
        ? table[left + 1][right + 1] + 1
        : Math.max(table[left + 1][right], table[left][right + 1]);
    }
  }
  const hunks = [];
  let left = 0;
  let right = 0;
  let current = null;
  const append = (side, item) => {
    if (!current) current = { original: [], roundTrip: [] };
    current[side].push(item);
  };
  const flush = () => {
    if (current) hunks.push(current);
    current = null;
  };
  while (left < original.length || right < roundTrip.length) {
    if (left < original.length && right < roundTrip.length && key(original[left]) === key(roundTrip[right])) {
      flush();
      left += 1;
      right += 1;
    } else if (right >= roundTrip.length || (left < original.length && table[left + 1][right] >= table[left][right + 1])) {
      append("original", original[left]);
      left += 1;
    } else {
      append("roundTrip", roundTrip[right]);
      right += 1;
    }
  }
  flush();
  return hunks;
}

function reviewSide(items, source) {
  if (!items.length) return { startLine: null, endLine: null, startOffset: null, endOffset: null, text: "", normalized: [] };
  const first = items.find((item) => Number.isInteger(item.startOffset));
  const last = items.findLast((item) => Number.isInteger(item.endOffset));
  const exact = first && last && last.endOffset >= first.startOffset
    ? normalizeNewlines(source).slice(first.startOffset, last.endOffset)
    : null;
  return {
    startLine: items.find((item) => item.startLine !== null)?.startLine ?? null,
    endLine: items.findLast((item) => item.endLine !== null)?.endLine ?? null,
    startOffset: first?.startOffset ?? null,
    endOffset: last?.endOffset ?? null,
    text: exact ?? items.map((item) => item.raw).join("\n"),
    normalized: items.map((item) => item.normalized)
  };
}

function rawDocumentBodyRange(value) {
  const source = normalizeNewlines(value);
  const begin = /\\begin\s*\{document\}/.exec(source);
  const start = begin ? begin.index + begin[0].length : 0;
  const endings = [...source.matchAll(/\\end\s*\{document\}/g)];
  const ending = endings.findLast((match) => match.index >= start);
  return { source, start, end: ending?.index ?? source.length };
}

function expandedChangedRange(side, sharedPrefix, sharedSuffix, documentOffset = 0, documentSource = side) {
  const rawStart = Math.min(sharedPrefix, side.length);
  const rawEnd = Math.max(rawStart, side.length - sharedSuffix);
  const start = side.lastIndexOf("\n", Math.max(0, rawStart - 1)) + 1;
  const nextNewline = side.indexOf("\n", rawEnd);
  const end = nextNewline < 0 ? side.length : nextNewline + 1;
  const absoluteStart = start + documentOffset;
  const absoluteEnd = end + documentOffset;
  const startLine = documentSource.slice(0, absoluteStart).split("\n").length;
  const endLine = Math.max(startLine, documentSource.slice(0, Math.max(absoluteStart, absoluteEnd - 1)).split("\n").length);
  return { startLine, endLine, startOffset: absoluteStart, endOffset: absoluteEnd, text: side.slice(start, end), normalized: [] };
}

export function texFormattingEquivalent(originalTex, roundTripTex) {
  return comparisonTokenDigest(originalTex, roundTripTex) === comparisonTokenDigest(roundTripTex, originalTex)
    && digestObject(synchronizedTextEvidence(originalTex, roundTripTex)) === digestObject(synchronizedTextEvidence(roundTripTex, originalTex));
}

function comparisonTokenDigest(tex, referenceTex) {
  return digestObject(bodyTokenSequence(comparisonDocumentBody(tex, referenceTex)));
}

function bodyTokenReviewItems(originalTex, roundTripTex) {
  const originalBody = rawDocumentBodyRange(originalTex);
  const roundTripBody = rawDocumentBodyRange(roundTripTex);
  const left = originalBody.source.slice(originalBody.start, originalBody.end);
  const right = roundTripBody.source.slice(roundTripBody.start, roundTripBody.end);
  const items = [];
  const originalTokensDigest = comparisonTokenDigest(originalBody.source, originalBody.source);
  const originalEvidenceDigest = digestObject(synchronizedTextEvidence(originalBody.source, originalBody.source));
  let leftOffset = 0; let rightOffset = 0; let pending = null;
  const side = (body, start, end) => {
    const startOffset = body.start + start; const endOffset = body.start + end;
    const startLine = body.source.slice(0, startOffset).split("\n").length;
    const endLine = body.source.slice(0, Math.max(startOffset, endOffset - 1)).split("\n").length;
    return { startLine, endLine, startOffset, endOffset, text: body.source.slice(startOffset, endOffset), normalized: [] };
  };
  const flush = () => {
    if (!pending) return;
    const original = side(originalBody, pending.left, leftOffset);
    const roundTrip = side(roundTripBody, pending.right, rightOffset);
    // Compare this change in its full original context: hunks may start/end
    // inside a formula or at a paragraph boundary. A separate genuine loss
    // must not turn harmless whitespace elsewhere into another author choice.
    const changedSource = originalBody.source.slice(0, original.startOffset) + roundTrip.text + originalBody.source.slice(original.endOffset);
    const equivalent = originalTokensDigest === comparisonTokenDigest(changedSource, originalBody.source)
      && originalEvidenceDigest === digestObject(synchronizedTextEvidence(changedSource, originalBody.source));
    if (!equivalent) items.push({
      reviewId: `body-token-${items.length + 1}`, kind: "body-token", severity: "conflict",
      label: "TeX 正文结构或格式不同",
      reason: "此片段的命令、分组或格式结构发生变化；相邻未修改内容不属于本项。",
      original, roundTrip, decision: null
    });
    pending = null;
  };
  for (const change of diffLines(left, right)) {
    if (!change.added && !change.removed) flush();
    else pending ||= { left: leftOffset, right: rightOffset };
    if (!change.added) leftOffset += change.value.length;
    if (!change.removed) rightOffset += change.value.length;
  }
  flush();
  return items;
}

export function texSemanticReviewItems(originalTex, roundTripTex) {
  const originalBody = documentBody(originalTex);
  const roundTripBody = documentBody(roundTripTex);
  const originalMath = locateDetails(originalTex, mathDetails(documentBody(originalTex)));
  const roundTripMath = locateDetails(roundTripTex, mathDetails(documentBody(roundTripTex)));
  const items = sequenceHunks(originalMath, roundTripMath).map((hunk, index) => ({
    reviewId: `math-${index + 1}`,
    kind: "math",
    severity: "conflict",
    label: "数学表达式语义不同",
    reason: "两侧数学语法树不同，不能自动判断作者意图。",
    original: reviewSide(hunk.original, originalTex),
    roundTrip: reviewSide(hunk.roundTrip, roundTripTex),
    decision: null
  }));
  for (const [index, segment] of originalMath.entries()) {
    if (!SUSPICIOUS_MATH_LINEBREAK.test(segment.raw)) continue;
    const overlappingConflict = items.find((item) =>
      item.kind === "math" && item.original.normalized.includes(segment.normalized)
    );
    if (overlappingConflict) {
      overlappingConflict.ambiguous = true;
      overlappingConflict.label = "数学表达式不同且原始写法有歧义";
      overlappingConflict.reason = "两侧数学语法树不同，且原始数学换行命令后紧接类似命令名的字母串；必须人工确认作者意图。";
      continue;
    }
    items.push({
      reviewId: `ambiguous-math-linebreak-${index + 1}`,
      kind: "ambiguous-math",
      severity: "review",
      ambiguous: true,
      label: "数学换行写法需要人工确认",
      reason: "数学换行命令后紧接类似命令名的字母串；可能是有意换行，也可能是遗漏了反斜杠。",
      original: reviewSide([segment], originalTex),
      roundTrip: reviewSide(roundTripMath[index] ? [roundTripMath[index]] : [], roundTripTex),
      decision: null
    });
  }
  const appendSequenceReview = ({ kind, label, reason, original, roundTrip }) => {
    const offset = items.length;
    for (const [index, hunk] of sequenceHunks(original, roundTrip).entries()) {
      items.push({
        reviewId: `${kind}-${offset + index + 1}`,
        kind,
        severity: "conflict",
        label,
        reason,
        original: reviewSide(hunk.original, originalTex),
        roundTrip: reviewSide(hunk.roundTrip, roundTripTex),
        decision: null
      });
    }
  };
  const originalCommands = scanCommands(originalBody);
  const roundTripCommands = scanCommands(roundTripBody);
  const originalMask = executableTexMask(normalizeNewlines(originalTex));
  const roundTripMask = executableTexMask(normalizeNewlines(roundTripTex));
  appendSequenceReview({
    kind: "structure",
    label: "环境结构或顺序不同",
    reason: "环境的新增、删除或移动可能改变段落、列表、公式或浮动体结构。",
    original: locateDetails(originalTex, environmentDetails(originalCommands), originalMask),
    roundTrip: locateDetails(roundTripTex, environmentDetails(roundTripCommands), roundTripMask)
  });
  appendSequenceReview({
    kind: "semantic-command",
    label: "引用、标签、章节或图表命令不同",
    reason: "语义命令的参数或顺序不同，必须明确选择预期版本。",
    original: locateDetails(originalTex, semanticCommandDetails(originalCommands), originalMask),
    roundTrip: locateDetails(roundTripTex, semanticCommandDetails(roundTripCommands), roundTripMask)
  });
  if (comparisonTokenDigest(originalTex, roundTripTex) !== comparisonTokenDigest(roundTripTex, originalTex)) {
    const overlaps = (a, b) => a.startLine !== null && b.startLine !== null
      && a.startLine <= b.endLine && b.startLine <= a.endLine;
    items.push(...bodyTokenReviewItems(originalTex, roundTripTex).filter((item) =>
      !items.some((specialized) => overlaps(item.original, specialized.original) || overlaps(item.roundTrip, specialized.roundTrip))));
  }
  return items;
}

export function texConversionReviewItems(originalTex, roundTripTex, { force = false } = {}) {
  const semantic = texSemanticReviewItems(originalTex, roundTripTex);
  if (!semantic.length && (!force || texFormattingEquivalent(originalTex, roundTripTex))) return [];
  // Independent line hunks cover every conversion change, including inserted
  // and deleted material. Specialized AST fragments alone can overlap, omit
  // neighboring changes or have no position on the absent side.
  return bodyTokenReviewItems(originalTex, roundTripTex, { force }).map((item, index) => {
    const related = semantic.filter((entry) => ["original", "roundTrip"].some((side) =>
      entry[side]?.startLine !== null && entry[side]?.startLine <= item[side].endLine && entry[side]?.endLine >= item[side].startLine));
    const specialized = related.find((entry) => entry.kind !== "body-token");
    return { ...item, reviewId: `conversion-${index + 1}`, kind: specialized?.kind || item.kind,
      label: specialized?.label || item.label, reason: specialized?.reason || item.reason,
      ...(related.some((entry) => entry.ambiguous) ? { ambiguous: true } : {}) };
  });
}

function texWordLocations(value) {
  const source = normalizeNewlines(value);
  const tokens = [];
  const pattern = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    if (match.index > 0 && source[match.index - 1] === "\\") continue;
    tokens.push({
      word: match[0].normalize("NFD").replace(/\p{M}+/gu, ""),
      offset: match.index,
      endOffset: match.index + match[0].length
    });
  }
  return { source, tokens };
}

function locatePlainTextWords(sourceTex, words, divergenceStart, divergenceEnd) {
  const { source, tokens } = texWordLocations(sourceTex);
  if (!tokens.length || !words.length) return null;
  const pivots = [...new Set([divergenceStart, Math.max(divergenceStart, divergenceEnd - 1)])];
  const expectedToken = Math.round((Math.min(divergenceStart, words.length) / Math.max(1, words.length)) * tokens.length);
  let best = null;
  for (let length = Math.min(8, words.length); length >= 3; length -= 1) {
    const starts = [];
    for (const pivot of pivots) {
      const first = Math.max(0, pivot - length - 8);
      const last = Math.min(words.length - length, pivot + 8);
      for (let start = first; start <= last; start += 1) starts.push(start);
    }
    for (const start of [...new Set(starts)]) {
      const anchor = words.slice(start, start + length);
      for (let index = 0; index <= tokens.length - length; index += 1) {
        if (!anchor.every((word, offset) => tokens[index + offset].word === word)) continue;
        const distance = Math.abs(index - expectedToken);
        if (!best || length > best.length || (length === best.length && distance < best.distance)) {
          best = { index, length, distance };
        }
      }
    }
    if (best?.length === length) break;
  }
  if (!best) return null;
  const startOffset = tokens[best.index].offset;
  const endOffset = tokens[best.index + best.length - 1].endOffset;
  return {
    startLine: source.slice(0, startOffset).split("\n").length,
    endLine: source.slice(0, endOffset).split("\n").length
  };
}

function backfillPlainTextReviewSide(sourceTex, side) {
  if (!side || (Number.isInteger(Number(side.startLine)) && Number(side.startLine) > 0)) return side;
  const words = normalizePlainText(side.text || "").split(/\s+/).filter(Boolean);
  if (!words.length) return side;
  const pivot = Math.floor(words.length / 2);
  const location = locatePlainTextWords(sourceTex, words, pivot, Math.min(words.length, pivot + 1));
  return location ? { ...side, ...location } : side;
}

export function backfillPlainTextReviewItemLocations(originalTex, roundTripTex, item) {
  if (item?.kind !== "plain-text") return item;
  return {
    ...item,
    original: backfillPlainTextReviewSide(originalTex, item.original),
    roundTrip: backfillPlainTextReviewSide(roundTripTex, item.roundTrip)
  };
}

function plainTextReviewItem(originalTex, roundTripTex, originalPlainText, roundTripPlainText) {
  const originalWords = normalizePlainText(originalPlainText).split(/\s+/).filter(Boolean);
  const roundTripWords = normalizePlainText(roundTripPlainText).split(/\s+/).filter(Boolean);
  let prefix = 0;
  while (prefix < originalWords.length && prefix < roundTripWords.length && originalWords[prefix] === roundTripWords[prefix]) prefix += 1;
  let originalSuffix = originalWords.length;
  let roundTripSuffix = roundTripWords.length;
  while (originalSuffix > prefix && roundTripSuffix > prefix && originalWords[originalSuffix - 1] === roundTripWords[roundTripSuffix - 1]) {
    originalSuffix -= 1;
    roundTripSuffix -= 1;
  }
  const contextStart = Math.max(0, prefix - 12);
  const originalEnd = Math.min(originalWords.length, originalSuffix + 12);
  const roundTripEnd = Math.min(roundTripWords.length, roundTripSuffix + 12);
  const originalLocation = locatePlainTextWords(originalTex, originalWords, prefix, originalSuffix);
  const roundTripLocation = locatePlainTextWords(roundTripTex, roundTripWords, prefix, roundTripSuffix);
  return {
    reviewId: "plain-text-1",
    kind: "plain-text",
    severity: "conflict",
    label: "正文词序或内容不同",
    reason: "编译后提取的正文词序不同；请在两侧 TeX 中定位并确认预期内容。",
    original: { startLine: originalLocation?.startLine ?? null, endLine: originalLocation?.endLine ?? null, text: originalWords.slice(contextStart, originalEnd).join(" "), normalized: [] },
    roundTrip: { startLine: roundTripLocation?.startLine ?? null, endLine: roundTripLocation?.endLine ?? null, text: roundTripWords.slice(contextStart, roundTripEnd).join(" "), normalized: [] },
    decision: null
  };
}

function normalizePlainText(value) {
  return normalizeNewlines(value).replace(/\s+/g, " ").trim();
}

function normalizePlainTextWords(value) {
  const comparable = normalizePlainText(value).normalize("NFD").replace(/\p{M}+/gu, "");
  return comparable.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)?.join(" ") || "";
}

export function texBodyForPlainText(value) {
  return documentBody(value)
    .replace(/\\protect\s*\\inputencoding\s*\{[^{}]*\}/g, "")
    .replace(/\\inputencoding\s*\{[^{}]*\}/g, "");
}

export function texSemanticInventory(value, { plainText = null, referenceTex = null } = {}) {
  const body = documentBody(value);
  const commands = scanCommands(body);
  const tokens = bodyTokenSequence(referenceTex === null ? body : comparisonDocumentBody(value, referenceTex));
  const environments = environmentSequence(commands);
  const semanticCommands = semanticCommandSequence(commands);
  const math = mathSequence(body);
  const normalizedPlainText = plainText === null ? null : normalizePlainText(plainText);
  const normalizedPlainTextWords = plainText === null ? null : normalizePlainTextWords(plainText);
  return {
    bodyDigest: digestObject(tokens),
    bodyTokenCount: tokens.length,
    environments,
    environmentsDigest: digestObject(environments),
    semanticCommands,
    semanticCommandsDigest: digestObject(semanticCommands),
    math,
    mathDigest: digestObject(math),
    plainText: normalizedPlainText,
    plainTextDigest: normalizedPlainText === null ? null : digestObject(normalizedPlainText),
    plainTextWords: normalizedPlainTextWords,
    plainTextWordsDigest: normalizedPlainTextWords === null ? null : digestObject(normalizedPlainTextWords),
    commandCount: commands.length
  };
}

function check(name, label, left, right, { required = true } = {}) {
  const comparable = left !== null && left !== undefined && right !== null && right !== undefined;
  return {
    name,
    label,
    status: comparable ? (left === right ? "pass" : required ? "fail" : "warning") : "unavailable",
    required,
    original: left,
    roundTrip: right
  };
}

function warningLines(value) {
  return normalizeNewlines(value)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^(?:tex2lyx warning:\s*)?Creating file\b/i.test(line))
    .filter((line) =>
      /warning|error|fatal|unable to|discard(?:ed|ing)|ignored|unknown command|undefined (?:reference|citation)|No file .*\.bbl\b|File [`'][^`']+[`'] not found/i.test(line)
    )
    .slice(-200);
}

export function compileSemanticIssues(value) {
  return warningLines(value).filter((line) =>
    /(?:Reference|Citation) .* undefined|There were undefined references|There were undefined citations|File [`'][^`']+[`'] not found|No file .*\.bbl\b/i.test(line)
  );
}

export function assessTexRoundTrip({ originalTex, roundTripTex, originalPlainText = null, roundTripPlainText = null, toolOutput = "", ertCount = 0, normalizations = [], originalCompileLog = null, roundTripCompileLog = null }) {
  const original = texSemanticInventory(originalTex, { plainText: originalPlainText, referenceTex: roundTripTex });
  const roundTrip = texSemanticInventory(roundTripTex, { plainText: roundTripPlainText, referenceTex: originalTex });
  const checks = [
    check("body-tokens", "正文 TeX 记号", original.bodyDigest, roundTrip.bodyDigest, { required: false }),
    check("plain-text", "正文词序与内容", original.plainTextWordsDigest, roundTrip.plainTextWordsDigest),
    check("plain-text-format", "正文标点与文本格式", original.plainTextDigest, roundTrip.plainTextDigest, { required: false }),
    check("environments", "环境结构与顺序", original.environmentsDigest, roundTrip.environmentsDigest),
    check("semantic-commands", "章节、引用、标签、脚注与图表命令", original.semanticCommandsDigest, roundTrip.semanticCommandsDigest),
    check("math", "数学内容与环境", original.mathDigest, roundTrip.mathDigest),
    check("source-text", "源文件正文、段落、字面内容与宏", digestObject(synchronizedTextEvidence(originalTex, roundTripTex)), digestObject(synchronizedTextEvidence(roundTripTex, originalTex)))
  ];
  const reviewItems = texSemanticReviewItems(originalTex, roundTripTex);
  if (original.plainTextWordsDigest !== null && roundTrip.plainTextWordsDigest !== null && original.plainTextWordsDigest !== roundTrip.plainTextWordsDigest) {
    reviewItems.push(plainTextReviewItem(originalTex, roundTripTex, originalPlainText, roundTripPlainText));
  }
  const ambiguousMath = reviewItems.filter((item) => item.ambiguous || item.kind === "ambiguous-math");
  checks.push({
    name: "math-ambiguities",
    label: "数学写法歧义",
    status: ambiguousMath.length ? "warning" : "pass",
    required: false,
    original: ambiguousMath.map((item) => ({ line: item.original.startLine, text: item.original.text })),
    roundTrip: ambiguousMath.map((item) => ({ line: item.roundTrip.startLine, text: item.roundTrip.text }))
  });
  const compileIssues = [
    ...compileSemanticIssues(originalCompileLog).map((line) => ({ source: "original", line })),
    ...compileSemanticIssues(roundTripCompileLog).map((line) => ({ source: "roundtrip", line }))
  ];
  checks.push({
    name: "compile-semantics",
    label: "编译后的引用、文献与资源完整性",
    status: originalCompileLog === null || roundTripCompileLog === null ? "unavailable" : compileIssues.length ? "fail" : "pass",
    required: true,
    original: compileIssues.filter((item) => item.source === "original").map((item) => item.line),
    roundTrip: compileIssues.filter((item) => item.source === "roundtrip").map((item) => item.line)
  });
  const warnings = warningLines(toolOutput);
  const destructiveWarnings = warnings.filter((line) => /discard(?:ed|ing)|optional argument.*(?:ignored|discarded)|unable to|tex2lyx error:/i.test(line));
  const failedChecks = checks.filter((item) => item.status === "fail");
  const reviewChecks = checks.filter((item) => item.status === "warning");
  const strict = checks[0].status === "pass";
  const hasSemanticReview = reviewItems.length > 0 || reviewChecks.some((item) => item.name === "plain-text-format");
  const hasConversionNotes = warnings.length > 0 || ertCount > 0 || normalizations.length > 0;
  const status = failedChecks.length || destructiveWarnings.length
    ? "blocked"
    : hasSemanticReview
      ? "review"
      : hasConversionNotes
        ? "ready-with-notes"
        : "ready";
  return {
    schemaVersion: 2,
    status,
    level: status === "ready" ? "strict" : status === "ready-with-notes" ? "strict-with-notes" : status === "review" ? "semantic" : "unsafe",
    checks,
    warnings,
    destructiveWarnings,
    compileIssues,
    ertCount,
    normalizations,
    reviewItems,
    original,
    roundTrip,
    summary: status === "ready"
      ? "正文往返记号一致，可进入人工确认。"
      : status === "ready-with-notes"
        ? "正文关键语义检查通过；仅存在无损 ERT 保留、规范化或工具说明，可在确认后采纳。"
      : status === "review"
        ? "正文存在需要明确选择的语义差异或歧义，需要人工审阅。"
        : "正文关键语义或工具警告检查失败，禁止采纳。"
  };
}
