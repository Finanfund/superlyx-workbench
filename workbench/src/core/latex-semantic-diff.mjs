import path from "node:path";
import { diffArrays, diffLines } from "diff";

const LATEX_EXTENSIONS = new Set([".tex", ".ltx"]);
const VERBATIM_ENVIRONMENTS = new Set(["verbatim", "verbatim*", "lstlisting", "minted"]);
const MATH_ENVIRONMENT = /^(?:math|displaymath|equation|eqnarray|align|alignat|aligned|alignedat|flalign|gather|gathered|multline|multlined|split)\*?$/;

function lineCount(value) {
  const text = String(value || "").replace(/\r\n?/g, "\n");
  if (!text) return 0;
  return text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
}

function blockType(text) {
  const begin = /^\s*\\begin\{([^}]+)\}/m.exec(text);
  if (begin) {
    if (/^(figure|figure\*|wrapfigure)$/i.test(begin[1])) return "figure";
    if (/^(table|table\*|tabular|tabularx|longtable)$/i.test(begin[1])) return "table";
    if (MATH_ENVIRONMENT.test(begin[1])) return "math";
    return "environment";
  }
  if (/^\s*\\(?:part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?\b/.test(text)) return "heading";
  if (/^\s*%/.test(text)) return "comment";
  return "paragraph";
}

function fingerprint(block) {
  if (block.verbatim) return `${block.type}:${block.text.trim()}`;
  return `${block.type}:${block.text.replace(/%[^\n]*/g, " ").replace(/\s+/g, " ").trim()}`;
}

export function splitLatexSemanticBlocks(value) {
  const text = String(value || "").replace(/\r\n?/g, "\n");
  const lines = text.match(/.*(?:\n|$)/g).filter(Boolean);
  const blocks = [];
  let offset = 0;
  let line = 1;
  let pending = null;

  const emit = (raw, startOffset, startLine, verbatim = false) => {
    if (!raw) return;
    const type = blockType(raw);
    const block = {
      type,
      text: raw,
      startOffset,
      endOffset: startOffset + raw.length,
      startLine,
      endLine: Math.max(startLine, startLine + lineCount(raw) - 1),
      verbatim
    };
    block.fingerprint = fingerprint(block);
    blocks.push(block);
  };
  const flush = () => {
    if (!pending) return;
    emit(pending.text, pending.startOffset, pending.startLine, pending.verbatim);
    pending = null;
  };

  for (let index = 0; index < lines.length;) {
    const raw = lines[index];
    const begin = /^\s*\\begin\{([^}]+)\}/.exec(raw);
    if (begin) {
      flush();
      const environment = begin[1];
      const beginToken = `\\begin{${environment}}`;
      const endToken = `\\end{${environment}}`;
      const startOffset = offset;
      const startLine = line;
      let depth = 0;
      let captured = "";
      do {
        const current = lines[index];
        depth += current.split(beginToken).length - 1;
        depth -= current.split(endToken).length - 1;
        captured += current;
        offset += current.length;
        line += lineCount(current);
        index += 1;
      } while (index < lines.length && depth > 0);
      emit(captured, startOffset, startLine, VERBATIM_ENVIRONMENTS.has(environment));
      continue;
    }
    const structural = /^\s*\\(?:part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?\b/.test(raw);
    const blank = /^\s*$/.test(raw.replace(/\n$/, ""));
    if (blank) {
      flush();
      offset += raw.length;
      line += lineCount(raw);
      index += 1;
      continue;
    }
    if (structural) {
      flush();
      emit(raw, offset, line);
      offset += raw.length;
      line += lineCount(raw);
      index += 1;
      continue;
    }
    pending ||= { text: "", startOffset: offset, startLine: line, verbatim: false };
    pending.text += raw;
    offset += raw.length;
    line += lineCount(raw);
    index += 1;
  }
  flush();
  return blocks;
}

function semanticLabel(filePath, currentBlocks, candidateBlocks) {
  const types = new Set([...currentBlocks, ...candidateBlocks].map((block) => block.type));
  if (types.has("figure")) return { semanticType: "figure", label: `${filePath} 的插图环境冲突`, reason: "插图作为独立 LaTeX 结构审阅，不与相邻正文合并。" };
  if (types.has("table")) return { semanticType: "table", label: `${filePath} 的表格环境冲突`, reason: "表格作为独立 LaTeX 结构审阅。" };
  if (types.has("math")) return { semanticType: "math", label: `${filePath} 的数学环境冲突`, reason: "数学环境作为独立结构审阅。" };
  if (types.has("heading")) return { semanticType: "heading", label: `${filePath} 的章节结构冲突`, reason: "章节命令与相邻正文分开审阅。" };
  return { semanticType: "paragraph", label: `${filePath} 的正文段落冲突`, reason: "正文按段落语义边界对齐，物理换行变化不会扩散到相邻内容。" };
}

function sideRange(blocks, index, count, text) {
  const selected = blocks.slice(index, index + count);
  const start = selected[0]?.startOffset ?? blocks[index]?.startOffset ?? text.length;
  const end = selected.at(-1)?.endOffset ?? start;
  const startLine = selected[0]?.startLine ?? (blocks[index]?.startLine || lineCount(text.slice(0, start)) + 1);
  const endLine = selected.at(-1)?.endLine ?? startLine;
  return { text: text.slice(start, end), startLine, endLine, startOffset: start, endOffset: end };
}

function lineReviewItems(filePath, current, candidate) {
  const changes = diffLines(current, candidate);
  const items = [];
  let currentOffset = 0;
  let candidateOffset = 0;
  let currentLine = 1;
  let candidateLine = 1;
  let pending = null;
  const flush = () => {
    if (!pending) return;
    pending.current.endOffset = currentOffset;
    pending.current.endLine = Math.max(pending.current.startLine, currentLine - 1);
    pending.candidate.endOffset = candidateOffset;
    pending.candidate.endLine = Math.max(pending.candidate.startLine, candidateLine - 1);
    items.push(pending);
    pending = null;
  };
  for (const change of changes) {
    const raw = String(change.value || "").replace(/\r\n?/g, "\n");
    const lines = lineCount(raw);
    if (!change.added && !change.removed) {
      flush();
      currentOffset += raw.length;
      candidateOffset += raw.length;
      currentLine += lines;
      candidateLine += lines;
      continue;
    }
    pending ||= {
      reviewId: `${filePath}:${items.length + 1}`,
      semanticType: "line",
      label: `${filePath} 的内容冲突`,
      reason: "该文件类型按连续差异片段审阅。",
      current: { text: "", startLine: currentLine, endLine: currentLine, startOffset: currentOffset, endOffset: currentOffset },
      candidate: { text: "", startLine: candidateLine, endLine: candidateLine, startOffset: candidateOffset, endOffset: candidateOffset }
    };
    if (change.removed) {
      pending.current.text += raw;
      currentOffset += raw.length;
      currentLine += lines;
    } else {
      pending.candidate.text += raw;
      candidateOffset += raw.length;
      candidateLine += lines;
    }
  }
  flush();
  return items;
}

function reviewResolutionError(message, code = "CONFLICT_REVIEW_DECISION_INVALID") {
  return Object.assign(new Error(message), { code, statusCode: 400 });
}

export function resolveLocalTransferReviewItems(currentValue, reviewItems, reviewDecisions) {
  const current = String(currentValue || "").replace(/\r\n?/g, "\n");
  if (!Array.isArray(reviewItems) || !reviewItems.length) throw reviewResolutionError("当前路径没有可逐项处理的语义冲突。");
  if (!Array.isArray(reviewDecisions)) throw reviewResolutionError("逐项冲突决定格式无效。");
  const items = new Map(reviewItems.map((item) => [item.reviewId, item]));
  const decisions = new Map();
  for (const decision of reviewDecisions) {
    const reviewId = String(decision?.reviewId || "");
    if (!items.has(reviewId)) throw reviewResolutionError(`逐项冲突决定包含未知项目：${reviewId || "(empty)"}`);
    if (decisions.has(reviewId)) throw reviewResolutionError(`逐项冲突决定重复：${reviewId}`);
    if (!new Set(["keep-local", "keep-candidate", "manual"]).has(decision?.choice)) throw reviewResolutionError(`逐项冲突处理方式无效：${reviewId}`);
    if (decision.choice === "manual" && typeof decision.resolvedText !== "string") throw reviewResolutionError(`逐项手工合并内容缺失：${reviewId}`, "CONFLICT_REVIEW_MANUAL_TEXT_REQUIRED");
    decisions.set(reviewId, decision);
  }
  const replacements = reviewItems.map((item) => {
    const decision = decisions.get(item.reviewId);
    if (!decision) throw reviewResolutionError(`语义冲突尚未选择处理方式：${item.reviewId}`, "CONFLICT_REVIEW_DECISION_REQUIRED");
    const start = Number(item.current?.startOffset); const end = Number(item.current?.endOffset);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > current.length || current.slice(start, end) !== String(item.current?.text || "")) {
      throw reviewResolutionError(`语义冲突范围已经失效：${item.reviewId}`, "CONFLICT_REVIEW_RANGE_MISMATCH");
    }
    const replacement = decision.choice === "keep-local" ? String(item.current?.text || "")
      : decision.choice === "keep-candidate" ? String(item.candidate?.text || "")
        : decision.resolvedText;
    return { reviewId: item.reviewId, start, end, replacement };
  }).sort((left, right) => left.start - right.start || left.end - right.end);
  for (let index = 1; index < replacements.length; index += 1) if (replacements[index].start < replacements[index - 1].end) {
    throw reviewResolutionError(`语义冲突范围互相重叠：${replacements[index].reviewId}`, "CONFLICT_REVIEW_RANGE_MISMATCH");
  }
  let resolved = current;
  for (const item of [...replacements].reverse()) resolved = `${resolved.slice(0, item.start)}${item.replacement}${resolved.slice(item.end)}`;
  return resolved;
}

function significantLatexTokens(value) {
  return String(value || "").match(/\\[A-Za-z@]+|\\.|[A-Za-z0-9_]+|[^\s]/g) || [];
}

function standaloneCommentOnly(value) {
  return String(value || "").split(/\r?\n/).every((line) => !line.trim() || /^\s*%/.test(line));
}

function preambleDeclarationOnly(value) {
  return String(value || "").split(/\r?\n/).every((line) =>
    !line.trim()
    || /^\s*%/.test(line)
    || /^\s*\\(?:documentclass|usepackage|RequirePackage|PassOptionsToPackage|newcommand|renewcommand|providecommand|Declare\w+|setcounter|makeatletter|makeatother)\b/.test(line)
  );
}

function reviewRisk(current, candidate) {
  const currentTokens = significantLatexTokens(current.text);
  const candidateTokens = significantLatexTokens(candidate.text);
  const sameTokens = currentTokens.length === candidateTokens.length && currentTokens.every((token, index) => token === candidateTokens[index]);
  if (sameTokens) return {
    riskLevel: "safe",
    riskCode: "token-equivalent",
    riskLabel: "低风险等价，可任选一侧",
    riskReason: "两侧有效 LaTeX token 完全一致，仅空白、换行或排版布局不同。",
    choicePolicy: "either"
  };
  if (standaloneCommentOnly(current.text) && standaloneCommentOnly(candidate.text)) return {
    riskLevel: "safe",
    riskCode: "standalone-comments",
    riskLabel: "仅注释差异，可任选一侧",
    riskReason: "差异只包含独立注释行，不参与正常 TeX 编译输出；选择会保留对应一侧的注释文本。",
    choicePolicy: "either"
  };
  if (preambleDeclarationOnly(current.text) && preambleDeclarationOnly(candidate.text)) return {
    riskLevel: "caution",
    riskCode: "preamble-order",
    riskLabel: "导言区顺序差异，需要确认",
    riskReason: "宏包和导言命令可能仍能编译，但加载顺序、选项和钩子可能改变结果，不能仅凭可编译性判为等价。",
    choicePolicy: "review"
  };
  return {
    riskLevel: "conflict",
    riskCode: "semantic-change",
    riskLabel: "语义差异，需要明确选择",
    riskReason: "有效 LaTeX token 或结构不同，可能影响正文、数学、引用、标签、浮动体或编译结果。",
    choicePolicy: "review"
  };
}

export function localTransferReviewItems(filePath, currentValue, candidateValue) {
  const current = String(currentValue || "").replace(/\r\n?/g, "\n");
  const candidate = String(candidateValue || "").replace(/\r\n?/g, "\n");
  if (!LATEX_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return lineReviewItems(filePath, current, candidate);
  const currentBlocks = splitLatexMergeUnits(current);
  const candidateBlocks = splitLatexMergeUnits(candidate);
  const changes = diffArrays(currentBlocks.map((block) => block.semanticKey), candidateBlocks.map((block) => block.semanticKey));
  const items = [];
  let currentIndex = 0;
  let candidateIndex = 0;
  let removed = 0;
  let added = 0;
  let groupCurrentIndex = 0;
  let groupCandidateIndex = 0;
  const flush = () => {
    if (!removed && !added) return;
    const currentSelection = currentBlocks.slice(groupCurrentIndex, groupCurrentIndex + removed);
    const candidateSelection = candidateBlocks.slice(groupCandidateIndex, groupCandidateIndex + added);
    const currentRange = sideRange(currentBlocks, groupCurrentIndex, removed, current);
    const candidateRange = sideRange(candidateBlocks, groupCandidateIndex, added, candidate);
    items.push({
      reviewId: `${filePath}:${items.length + 1}`,
      ...semanticLabel(filePath, currentSelection, candidateSelection),
      ...reviewRisk(currentRange, candidateRange),
      current: currentRange,
      candidate: candidateRange
    });
    removed = 0;
    added = 0;
  };
  for (const change of changes) {
    const count = change.count || change.value.length;
    if (!change.added && !change.removed) {
      flush();
      currentIndex += count;
      candidateIndex += count;
      continue;
    }
    if (!removed && !added) {
      groupCurrentIndex = currentIndex;
      groupCandidateIndex = candidateIndex;
    }
    if (change.removed) {
      removed += count;
      currentIndex += count;
    } else {
      added += count;
      candidateIndex += count;
    }
  }
  flush();
  return items;
}

const MERGE_CONTAINER_ENVIRONMENTS = new Set(["document"]);
const MERGE_SENSITIVE_COMMAND = /\\(?:verb\*?|lstinline|catcode|obeyspaces|obeylines|scantokens|directlua|write|read)\b/;
const LEGACY_MATH_STYLE = String.raw`\\(?:rm|it|bf|cal|tt|sf)`;

function matchingBrace(text, start) {
  if (text[start] !== "{") return -1;
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (character === "\\") {
      if (/[A-Za-z@]/.test(text[index + 1] || "")) {
        while (/[A-Za-z@]/.test(text[index + 1] || "")) index += 1;
      } else {
        index += 1;
      }
      continue;
    }
    if (character === "%") {
      while (index < text.length && text[index] !== "\n") index += 1;
      continue;
    }
    if (character === "{") depth += 1;
    else if (character === "}" && --depth === 0) return index;
  }
  return -1;
}

function safeRedundantMathGroup(value) {
  const normalized = String(value || "").replace(/\s+/g, " ").trim();
  if (!normalized || /[#%&_$^~{}]/.test(normalized)) return null;
  const safe = new RegExp(`^(?:${LEGACY_MATH_STYLE}\\s+)?[A-Za-z0-9.,;:+\\- ]+$`);
  return safe.test(normalized) ? normalized : null;
}

function normalizeSafeScriptGroups(value) {
  let text = String(value || "");
  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false;
    let output = "";
    for (let index = 0; index < text.length;) {
      if ((text[index] === "_" || text[index] === "^") && text[index + 1] === "{") {
        const outerEnd = matchingBrace(text, index + 1);
        if (outerEnd > index + 2) {
          const outerBody = text.slice(index + 2, outerEnd).trim();
          if (outerBody.startsWith("{")) {
            const innerEnd = matchingBrace(outerBody, 0);
            if (innerEnd === outerBody.length - 1) {
              const safeBody = safeRedundantMathGroup(outerBody.slice(1, -1));
              if (safeBody !== null) {
                output += `${text[index]}{${safeBody}}`;
                index = outerEnd + 1;
                changed = true;
                continue;
              }
            }
          }
        }
      }
      output += text[index];
      index += 1;
    }
    text = output;
    if (!changed) break;
  }
  return text;
}

function mergeUnitType(text, environment = null) {
  if (environment) {
    if (/^(figure|figure\*|wrapfigure)$/i.test(environment)) return "figure";
    if (/^(table|table\*|tabular|tabularx|longtable)$/i.test(environment)) return "table";
    if (MATH_ENVIRONMENT.test(environment)) return "math";
    if (VERBATIM_ENVIRONMENTS.has(environment)) return "verbatim";
    return "environment";
  }
  if (/^\s*\\(?:part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?\b/.test(text)) return "heading";
  if (/^\s*%/.test(text)) return "comment";
  if (/^\s*\\(?:begin|end)\{document\}/.test(text)) return "document-boundary";
  if (/^\s*$/.test(text)) return "separator";
  return "paragraph";
}

function canonicalMergeUnit(unit) {
  const normalized = normalizeSafeScriptGroups(String(unit.text || "").replace(/\r\n?/g, "\n"));
  if (unit.type === "separator") return "separator";
  if (unit.verbatim || unit.type === "comment" || normalized.includes("%") || MERGE_SENSITIVE_COMMAND.test(normalized)) {
    return `${unit.type}:${normalized}`;
  }
  return `${unit.type}:${normalized.replace(/\s+/g, " ").trim()}`;
}

function splitTrailingInlineComments(units) {
  return units.flatMap((unit) => {
    if (unit.type !== "paragraph" || MERGE_SENSITIVE_COMMAND.test(unit.text)) return [unit];
    const tokens = latexTokens(unit.text, true);
    const commentIndex = tokens.findIndex((token) => token.raw.startsWith("%"));
    if (commentIndex < 1 || tokens.slice(commentIndex + 1).some((token) => !/^\s*$/.test(token.raw))) return [unit];
    const cut = tokens.slice(0, commentIndex).reduce((offset, token) => offset + token.raw.length, 0);
    const body = unit.text.slice(0, cut);
    // Only detach a final comment separated from prose by existing whitespace.
    // The lexer keeps math, macro arguments and verbatim content opaque. Keep
    // word%\ncontinuation together: its missing space can change the prose.
    if (!/\S/.test(body) || !/\s$/.test(body)) return [unit];
    const bodyUnit = { ...unit, text: body, endOffset: unit.startOffset + cut,
      endLine: Math.max(unit.startLine, unit.startLine + lineCount(body) - 1) };
    const commentUnit = { ...unit, type: "comment", text: unit.text.slice(cut),
      startOffset: unit.startOffset + cut, startLine: unit.startLine + (body.match(/\n/g) || []).length };
    bodyUnit.semanticKey = canonicalMergeUnit(bodyUnit);
    commentUnit.semanticKey = canonicalMergeUnit(commentUnit);
    return [bodyUnit, commentUnit];
  });
}

export function splitLatexMergeUnits(value) {
  const text = String(value || "").replace(/\r\n?/g, "\n");
  const lines = text.match(/.*(?:\n|$)/g).filter(Boolean);
  const units = [];
  let offset = 0;
  let line = 1;
  let pending = null;

  const emit = (raw, startOffset, startLine, environment = null) => {
    if (!raw) return;
    const type = mergeUnitType(raw, environment);
    const unit = {
      type,
      text: raw,
      startOffset,
      endOffset: startOffset + raw.length,
      startLine,
      endLine: Math.max(startLine, startLine + lineCount(raw) - 1),
      verbatim: type === "verbatim"
    };
    unit.semanticKey = canonicalMergeUnit(unit);
    units.push(unit);
  };
  const flush = () => {
    if (!pending) return;
    emit(pending.text, pending.startOffset, pending.startLine);
    pending = null;
  };

  for (let index = 0; index < lines.length;) {
    const raw = lines[index];
    const begin = /^\s*\\begin\{([^}]+)\}/.exec(raw);
    const documentBoundary = /^\s*\\(?:begin|end)\{document\}/.test(raw);
    const heading = /^\s*\\(?:part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?\b/.test(raw);
    const blank = /^\s*$/.test(raw.replace(/\n$/, ""));
    const comment = /^\s*%/.test(raw);

    if (begin && !MERGE_CONTAINER_ENVIRONMENTS.has(begin[1])) {
      flush();
      const environment = begin[1];
      const beginToken = `\\begin{${environment}}`;
      const endToken = `\\end{${environment}}`;
      const startOffset = offset;
      const startLine = line;
      let depth = 0;
      let captured = "";
      do {
        const current = lines[index];
        depth += current.split(beginToken).length - 1;
        depth -= current.split(endToken).length - 1;
        captured += current;
        offset += current.length;
        line += lineCount(current);
        index += 1;
      } while (index < lines.length && depth > 0);
      emit(captured, startOffset, startLine, environment);
      continue;
    }

    if (blank) {
      flush();
      const startOffset = offset;
      const startLine = line;
      let captured = "";
      while (index < lines.length && /^\s*$/.test(lines[index].replace(/\n$/, ""))) {
        captured += lines[index];
        offset += lines[index].length;
        line += lineCount(lines[index]);
        index += 1;
      }
      emit(captured, startOffset, startLine);
      continue;
    }

    if (documentBoundary || heading || comment) {
      flush();
      emit(raw, offset, line);
      offset += raw.length;
      line += lineCount(raw);
      index += 1;
      continue;
    }

    pending ||= { text: "", startOffset: offset, startLine: line };
    pending.text += raw;
    offset += raw.length;
    line += lineCount(raw);
    index += 1;
  }
  flush();
  return protectAtomicUnitBoundaries(splitTrailingInlineComments(units), text);
}

function wholeRange(text) {
  return {
    text,
    startLine: 1,
    endLine: Math.max(1, lineCount(text)),
    startOffset: 0,
    endOffset: text.length
  };
}

export function validateLatexStructure(value) {
  const text = String(value || "").replace(/\r\n?/g, "\n");
  const environments = [];
  let braces = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "%") {
      while (index < text.length && text[index] !== "\n") index += 1;
      continue;
    }
    if (text[index] === "\\") {
      const verb = /^\\verb\*?(.)/.exec(text.slice(index));
      if (verb && !/\s/.test(verb[1])) {
        const close = text.indexOf(verb[1], index + verb[0].length);
        if (close < 0) return { valid: false, reason: "unterminated-verb" };
        index = close;
        continue;
      }
      const begin = /^\\begin\{([^}]+)\}/.exec(text.slice(index));
      if (begin) {
        const environment = begin[1];
        if (VERBATIM_ENVIRONMENTS.has(environment)) {
          const token = `\\end{${environment}}`;
          const close = text.indexOf(token, index + begin[0].length);
          if (close < 0) return { valid: false, reason: `unclosed-environment:${environment}` };
          index = close + token.length - 1;
          continue;
        }
        environments.push(environment);
        index += begin[0].length - 1;
        continue;
      }
      const end = /^\\end\{([^}]+)\}/.exec(text.slice(index));
      if (end) {
        if (environments.pop() !== end[1]) return { valid: false, reason: `environment-order:${end[1]}` };
        index += end[0].length - 1;
        continue;
      }
      if (!/[A-Za-z@]/.test(text[index + 1] || "")) index += 1;
      continue;
    }
    if (text[index] === "{") braces += 1;
    else if (text[index] === "}" && --braces < 0) return { valid: false, reason: "unmatched-closing-brace" };
  }
  if (braces !== 0) return { valid: false, reason: "unbalanced-braces" };
  if (environments.length) return { valid: false, reason: `unclosed-environment:${environments.at(-1)}` };
  if (/^(?:<{7}|={7}|>{7}|\|{7})/m.test(text)) return { valid: false, reason: "conflict-marker" };
  return { valid: true, reason: null };
}

function sequenceComparison(baseItems, sideItems, keyFor) {
  const changes = diffArrays(baseItems.map(keyFor), sideItems.map(keyFor));
  const equalMap = new Map();
  const hunks = [];
  let baseIndex = 0;
  let sideIndex = 0;
  let pending = null;
  const flush = () => {
    if (!pending) return;
    pending.end = baseIndex;
    pending.sideEnd = sideIndex;
    pending.replacement = sideItems.slice(pending.sideStart, pending.sideEnd);
    hunks.push(pending);
    pending = null;
  };
  for (const change of changes) {
    const count = change.count || change.value.length;
    if (!change.added && !change.removed) {
      flush();
      for (let offset = 0; offset < count; offset += 1) equalMap.set(baseIndex + offset, sideItems[sideIndex + offset]);
      baseIndex += count;
      sideIndex += count;
      continue;
    }
    pending ||= { start: baseIndex, end: baseIndex, sideStart: sideIndex, sideEnd: sideIndex, replacement: [] };
    if (change.removed) baseIndex += count;
    if (change.added) sideIndex += count;
  }
  flush();
  return { hunks, equalMap };
}

function alignParagraphInsertions(comparison, other, baselineUnits, sideUnits) {
  for (const hunk of comparison.hunks) {
    const overlaps = other.hunks.filter((edit) => editsOverlap(hunk, edit));
    if (hunk.start !== hunk.end || !overlaps.length || overlaps.some((edit) => edit.start === edit.end)) continue;
    // Blank lines are interchangeable diff anchors. Rotate an insertion across
    // its neighbouring separator when that proves it is beside (not inside)
    // the other edit. Both source texts and their exact review offsets survive.
    const canMove = (direction) => {
      const baseIndex = direction < 0 ? hunk.start - 1 : hunk.start;
      const sideIndex = direction < 0 ? hunk.sideStart - 1 : hunk.sideEnd;
      const insertionEdge = direction < 0 ? hunk.sideEnd - 1 : hunk.sideStart;
      return baselineUnits[baseIndex]?.type === "separator"
        && sideUnits[sideIndex]?.type === "separator"
        && sideUnits[insertionEdge]?.type === "separator"
        && comparison.equalMap.get(baseIndex) === sideUnits[sideIndex]
        && !other.hunks.some((edit) => editsOverlap({ ...hunk, start: hunk.start + direction, end: hunk.end + direction }, edit));
    };
    const direction = canMove(-1) ? -1 : canMove(1) ? 1 : 0;
    if (!direction) continue;
    const baseIndex = direction < 0 ? hunk.start - 1 : hunk.start;
    const sideIndex = direction < 0 ? hunk.sideEnd - 1 : hunk.sideStart;
    comparison.equalMap.set(baseIndex, sideUnits[sideIndex]);
    hunk.start += direction;
    hunk.end += direction;
    hunk.sideStart += direction;
    hunk.sideEnd += direction;
    hunk.replacement = sideUnits.slice(hunk.sideStart, hunk.sideEnd);
  }
}

function editsOverlap(left, right) {
  const leftInsertion = left.start === left.end;
  const rightInsertion = right.start === right.end;
  if (leftInsertion && rightInsertion) return left.start === right.start;
  if (leftInsertion) return left.start > right.start && left.start < right.end;
  if (rightInsertion) return right.start > left.start && right.start < left.end;
  return Math.max(left.start, right.start) < Math.min(left.end, right.end);
}

// A sequence diff represents a move as a deletion plus a separate insertion.
// If the other side edits the deleted unit, resolving only the original
// location can retain the moved old copy as well as the selected new copy.
// Repeated identical units make move identity ambiguous, so err on the side
// of reviewing the complete file whenever the pieces could be related.
function hasEditedMove(comparison, other, baselineUnits) {
  for (const removal of comparison.hunks) {
    if (removal.start === removal.end || !other.hunks.some((edit) => editsOverlap(removal, edit))) continue;
    const removed = baselineUnits.slice(removal.start, removal.end)
      .filter((unit) => unit.type !== "separator" && unit.type !== "document-boundary");
    if (!removed.length) continue;
    const keys = new Set(removed.map((unit) => unit.semanticKey));
    if (comparison.hunks.some((insertion) => insertion !== removal
      && insertion.replacement.some((unit) => keys.has(unit.semanticKey)))) return true;
  }
  return false;
}

function sameReplacement(left, right, keyFor) {
  return left.start === right.start
    && left.end === right.end
    && left.replacement.map(keyFor).join("\u0000") === right.replacement.map(keyFor).join("\u0000");
}

function matchingOption(text, start) {
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === "\\") { index += 1; continue; }
    if (text[index] === "%") {
      while (index < text.length && text[index] !== "\n") index += 1;
      continue;
    }
    if (text[index] === "{") {
      const end = matchingBrace(text, index);
      if (end < 0) return -1;
      index = end;
    } else if (text[index] === "[") depth += 1;
    else if (text[index] === "]" && --depth === 0) return index;
  }
  return -1;
}

function mathTokenEnd(text, start) {
  const verb = /^\\(?:verb\*?|lstinline\*?(?:\[[^\]]*\])?)([^\sA-Za-z@])/.exec(text.slice(start));
  if (verb) {
    const end = text.indexOf(verb[1], start + verb[0].length);
    return end < 0 ? text.length : end + 1;
  }
  const opening = text.startsWith("$$", start) ? "$$"
    : text[start] === "$" ? "$"
      : text.startsWith("\\(", start) ? "\\("
        : text.startsWith("\\[", start) ? "\\[" : null;
  const environment = /^\\begin\{([^}]+)\}/.exec(text.slice(start));
  if (VERBATIM_ENVIRONMENTS.has(environment?.[1])) {
    const close = `\\end{${environment[1]}}`;
    const end = text.indexOf(close, start + environment[0].length);
    return end < 0 ? text.length : end + close.length;
  }
  if (!opening && !MATH_ENVIRONMENT.test(environment?.[1] || "")) return null;
  const close = opening === "\\(" ? "\\)" : opening === "\\[" ? "\\]"
    : opening || `\\end{${environment[1]}}`;
  let depth = 1;
  for (let index = start + (opening || environment[0]).length; index < text.length; index += 1) {
    if (text.startsWith(close, index)) {
      if (--depth === 0) return index + close.length;
      index += close.length - 1;
      continue;
    }
    if (!opening && text.startsWith(environment[0], index)) {
      depth += 1;
      index += environment[0].length - 1;
      continue;
    }
    if (text[index] === "%") {
      while (index < text.length && text[index] !== "\n") index += 1;
    } else if (text[index] === "\\") index += 1;
  }
  // An incomplete formula is still opaque: never manufacture a new expression
  // by merging pieces of it. Structure validation/review handles the document.
  return text.length;
}

function commandTokenEnd(text, start) {
  const command = /^\\(?:[A-Za-z@]+\*?|.)/s.exec(text.slice(start));
  let end = start + (command?.[0].length || 1);
  if (command?.[0] === "\\input") {
    let filename = end;
    while (/\s/.test(text[filename] || "")) filename += 1;
    if (filename > end && text[filename] && !"{%\\".includes(text[filename])) {
      // Primitive \input also permits an unbraced filename. The directory and
      // basename still form one path, including filenames quoted for spaces.
      let quoted = false;
      for (end = filename; end < text.length; end += 1) {
        if (text[end] === '"') quoted = !quoted;
        else if (text[end] === "%" || (!quoted && /\s/.test(text[end]))) break;
      }
      return end;
    }
  }
  // TeX has extensible command names/arity. Treat the complete call, including
  // optional and required argument groups, as one object rather than trying to
  // splice citation keys, paths, units, labels, or user-defined macro arguments.
  for (;;) {
    let argument = end;
    for (;;) {
      while (/\s/.test(text[argument] || "")) argument += 1;
      if (text[argument] !== "%") break;
      while (argument < text.length && text[argument] !== "\n") argument += 1;
    }
    const close = text[argument] === "{" ? matchingBrace(text, argument)
      : text[argument] === "[" ? matchingOption(text, argument) : -1;
    if (close < 0) return end;
    end = close + 1;
  }
}

function latexTokens(value, sensitiveWhitespace = false) {
  const text = String(value || "");
  const tokens = [];
  for (let index = 0; index < text.length;) {
    const start = index;
    const mathEnd = mathTokenEnd(text, index);
    if (mathEnd !== null) {
      index = mathEnd;
      const raw = text.slice(start, index);
      tokens.push({ raw, key: sensitiveWhitespace ? raw : normalizeSafeScriptGroups(raw).replace(/\s+/g, " "), atomic: true });
      continue;
    }
    if (/\s/.test(text[index])) {
      while (/\s/.test(text[index] || "")) index += 1;
      const raw = text.slice(start, index);
      tokens.push({ raw, key: sensitiveWhitespace ? raw : " " });
      continue;
    }
    if (text[index] === "\\") {
      index = commandTokenEnd(text, index);
      const raw = text.slice(start, index);
      tokens.push({ raw, key: raw, atomic: true });
      continue;
    }
    const number = /^[+\-\u2212]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(?:[eEdD][+\-\u2212]?\d+)?/.exec(text.slice(index));
    if (number) {
      index += number[0].length;
      if (/^\\(?:[A-Za-z@]+|%)/.test(text.slice(index))) index = commandTokenEnd(text, index);
      else {
        const unit = /^[A-Za-z]+/.exec(text.slice(index));
        if (unit) index += unit[0].length;
      }
      const raw = text.slice(start, index);
      tokens.push({ raw, key: raw, atomic: true });
      continue;
    }
    if (text[index] === "%") {
      while (index < text.length && text[index] !== "\n") index += 1;
      const raw = text.slice(start, index);
      tokens.push({ raw, key: raw });
      continue;
    }
    if (/[A-Za-z0-9]/.test(text[index])) {
      while (/[A-Za-z0-9]/.test(text[index] || "")) index += 1;
      const raw = text.slice(start, index);
      tokens.push({ raw, key: raw });
      continue;
    }
    index += 1;
    const raw = text.slice(start, index);
    tokens.push({ raw, key: raw });
  }
  return tokens;
}

function protectAtomicUnitBoundaries(units, text) {
  if (units.length < 2) return units;
  const tokens = latexTokens(text);
  const output = [];
  let tokenIndex = 0;
  let tokenStart = 0;
  let pending = { ...units[0] };
  for (const unit of units.slice(1)) {
    const boundary = unit.startOffset;
    while (tokenIndex < tokens.length && tokenStart + tokens[tokenIndex].raw.length <= boundary) {
      tokenStart += tokens[tokenIndex].raw.length;
      tokenIndex += 1;
    }
    if (tokens[tokenIndex]?.atomic && tokenStart < boundary) {
      // A comment or blank physical line inside a formula/argument cannot turn
      // parts of that object into independently mergeable paragraphs.
      pending.text += unit.text;
      pending.endOffset = unit.endOffset;
      pending.endLine = unit.endLine;
      pending.semanticKey = canonicalMergeUnit(pending);
    } else {
      output.push(pending);
      pending = { ...unit };
    }
  }
  output.push(pending);
  return output;
}

function mergeTokenChanges(baseline, local, remote, { sensitiveWhitespace = false } = {}) {
  if ([baseline, local, remote].some((text) => MERGE_SENSITIVE_COMMAND.test(text))) return { clean: false };
  const baseTokens = latexTokens(baseline, sensitiveWhitespace);
  const localComparison = sequenceComparison(baseTokens, latexTokens(local, sensitiveWhitespace), (item) => item.key);
  const remoteComparison = sequenceComparison(baseTokens, latexTokens(remote, sensitiveWhitespace), (item) => item.key);
  const consumedLocal = new Set();
  const consumedRemote = new Set();
  const merged = [];
  for (let localIndex = 0; localIndex < localComparison.hunks.length; localIndex += 1) {
    const localEdit = localComparison.hunks[localIndex];
    const overlaps = remoteComparison.hunks
      .map((edit, index) => ({ edit, index }))
      .filter(({ edit }) => editsOverlap(localEdit, edit));
    if (!overlaps.length) continue;
    if (overlaps.length !== 1) return { clean: false };
    const { edit: remoteEdit, index: remoteIndex } = overlaps[0];
    const reverseCount = localComparison.hunks.filter((edit) => editsOverlap(edit, remoteEdit)).length;
    if (reverseCount !== 1 || !sameReplacement(localEdit, remoteEdit, (item) => item.key)) return { clean: false };
    consumedLocal.add(localIndex);
    consumedRemote.add(remoteIndex);
    merged.push(localEdit);
  }
  localComparison.hunks.forEach((edit, index) => { if (!consumedLocal.has(index)) merged.push(edit); });
  remoteComparison.hunks.forEach((edit, index) => { if (!consumedRemote.has(index)) merged.push(edit); });
  merged.sort((left, right) => left.start - right.start || left.end - right.end);
  let cursor = 0;
  const selected = [];
  for (const edit of merged) {
    if (edit.start < cursor) return { clean: false };
    selected.push(...baseTokens.slice(cursor, edit.start), ...edit.replacement);
    cursor = edit.end;
  }
  selected.push(...baseTokens.slice(cursor));
  const output = selected.map((item) => item.raw).join("");
  let selectedIndex = 0;
  let selectedOffset = 0;
  let outputOffset = 0;
  for (const token of latexTokens(output, sensitiveWhitespace)) {
    while (selectedIndex < selected.length && selectedOffset + selected[selectedIndex].raw.length <= outputOffset) {
      selectedOffset += selected[selectedIndex].raw.length;
      selectedIndex += 1;
    }
    // Independent insertions beside punctuation can create a *new* number or
    // command after concatenation (e.g. '.' -> '1.' and '.2' -> '1.2'). Every
    // resulting atomic object must come from one complete selected source token.
    if (token.atomic && (!selected[selectedIndex]?.atomic || selectedOffset !== outputOffset || selected[selectedIndex].raw !== token.raw)) return { clean: false };
    outputOffset += token.raw.length;
  }
  return { clean: true, text: output };
}

function rangeFromUnits(units, start, end, text) {
  const selected = units.slice(start, end);
  if (selected.length) {
    return {
      text: selected.map((unit) => unit.text).join(""),
      startLine: selected[0].startLine,
      endLine: selected.at(-1).endLine,
      startOffset: selected[0].startOffset,
      endOffset: selected.at(-1).endOffset
    };
  }
  const anchor = units[start] || units.at(-1);
  const offset = units[start]?.startOffset ?? anchor?.endOffset ?? text.length;
  const anchorLine = units[start]?.startLine ?? anchor?.endLine ?? Math.max(1, lineCount(text));
  return { text: "", startLine: anchorLine, endLine: anchorLine, startOffset: offset, endOffset: offset };
}

function conflictReviewItem(filePath, index, baselineUnits, localUnits, remoteUnits, baseEdit, localEdit, remoteEdit, texts) {
  const baseline = rangeFromUnits(baselineUnits, baseEdit.start, baseEdit.end, texts.baseline);
  const current = rangeFromUnits(localUnits, localEdit.sideStart, localEdit.sideEnd, texts.local);
  const incoming = rangeFromUnits(remoteUnits, remoteEdit.sideStart, remoteEdit.sideEnd, texts.remote);
  const label = semanticLabel(filePath, localEdit.replacement, remoteEdit.replacement);
  return {
    reviewId: `${filePath}:semantic-three-way:${index + 1}`,
    ...label,
    reason: `${label.reason} 两侧修改落在同一语义范围，无法证明可安全自动组合。`,
    baseline,
    local: current,
    remote: incoming,
    current,
    incoming,
    candidate: incoming
  };
}

function invalidReviewItem(filePath, texts, validations) {
  return {
    reviewId: `${filePath}:semantic-three-way:structure`,
    semanticType: "structure",
    label: `${filePath} 的 LaTeX 结构需要审阅`,
    reason: `至少一个三方版本无法通过保守结构检查：${validations.map((item) => item.reason).filter(Boolean).join(", ") || "unknown"}。`,
    baseline: wholeRange(texts.baseline),
    local: wholeRange(texts.local),
    remote: wholeRange(texts.remote),
    current: wholeRange(texts.local),
    draft: wholeRange(texts.local),
    incoming: wholeRange(texts.remote),
    candidate: wholeRange(texts.remote)
  };
}

export function latexSemanticallyEquivalent(leftValue, rightValue) {
  const left = splitLatexMergeUnits(leftValue).map((unit) => unit.semanticKey);
  const right = splitLatexMergeUnits(rightValue).map((unit) => unit.semanticKey);
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

export function mergeLatexThreeWay({ filePath = "document.tex", baseline: baselineValue, local: localValue, remote: remoteValue }) {
  const texts = {
    baseline: String(baselineValue || "").replace(/\r\n?/g, "\n"),
    local: String(localValue || "").replace(/\r\n?/g, "\n"),
    remote: String(remoteValue || "").replace(/\r\n?/g, "\n")
  };
  const validations = Object.values(texts).map(validateLatexStructure);
  if (validations.some((item) => !item.valid)) {
    return { clean: false, strategy: "latex-semantic-three-way", draftText: texts.local, reviewItems: [invalidReviewItem(filePath, texts, validations)], validations };
  }

  const baselineUnits = splitLatexMergeUnits(texts.baseline);
  const localUnits = splitLatexMergeUnits(texts.local);
  const remoteUnits = splitLatexMergeUnits(texts.remote);
  const baseKeys = baselineUnits.map((unit) => unit.semanticKey);
  const localKeys = localUnits.map((unit) => unit.semanticKey);
  const remoteKeys = remoteUnits.map((unit) => unit.semanticKey);
  const keysEqual = (left, right) => left.length === right.length && left.every((key, index) => key === right[index]);

  if (keysEqual(localKeys, remoteKeys)) return { clean: true, text: texts.local, strategy: "semantic-convergence", reviewItems: [], validations };
  if (keysEqual(baseKeys, localKeys)) return { clean: true, text: texts.remote, strategy: "semantic-remote-only", reviewItems: [], validations };
  if (keysEqual(baseKeys, remoteKeys)) return { clean: true, text: texts.local, strategy: "semantic-local-only", reviewItems: [], validations };

  const localComparison = sequenceComparison(baselineUnits, localUnits, (unit) => unit.semanticKey);
  const remoteComparison = sequenceComparison(baselineUnits, remoteUnits, (unit) => unit.semanticKey);
  alignParagraphInsertions(localComparison, remoteComparison, baselineUnits, localUnits);
  alignParagraphInsertions(remoteComparison, localComparison, baselineUnits, remoteUnits);
  if (hasEditedMove(localComparison, remoteComparison, baselineUnits)
    || hasEditedMove(remoteComparison, localComparison, baselineUnits)) {
    const review = {
      ...invalidReviewItem(filePath, texts, []),
      reviewId: `${filePath}:semantic-three-way:move`,
      semanticType: "move",
      label: `${filePath} 的内容移动与修改需要审阅`,
      reason: "一侧移动了另一侧同时修改的内容，无法可靠关联新旧位置；请审阅完整文件，避免重复或遗漏。",
      riskLevel: "conflict",
      riskCode: "ambiguous-move-edit",
      riskLabel: "移动与修改重叠，需要审阅完整文件"
    };
    return { clean: false, strategy: "latex-semantic-three-way", draftText: texts.local, reviewItems: [review], validations };
  }
  const consumedLocal = new Set();
  const consumedRemote = new Set();
  const mergedHunks = [];
  const unresolved = [];

  for (let localIndex = 0; localIndex < localComparison.hunks.length; localIndex += 1) {
    const localEdit = localComparison.hunks[localIndex];
    const overlaps = remoteComparison.hunks
      .map((edit, index) => ({ edit, index }))
      .filter(({ edit }) => editsOverlap(localEdit, edit));
    if (!overlaps.length) continue;
    if (overlaps.length === 1) {
      const { edit: remoteEdit, index: remoteIndex } = overlaps[0];
      const reverseCount = localComparison.hunks.filter((edit) => editsOverlap(edit, remoteEdit)).length;
      if (reverseCount === 1 && sameReplacement(localEdit, remoteEdit, (unit) => unit.semanticKey)) {
        consumedLocal.add(localIndex);
        consumedRemote.add(remoteIndex);
        mergedHunks.push(localEdit);
        continue;
      }
      if (reverseCount === 1 && !localEdit.replacement.length && !remoteEdit.replacement.length) {
        // Concurrent deletions agree about every shared unit, including the
        // separator shared by two adjacent paragraph deletions.
        consumedLocal.add(localIndex);
        consumedRemote.add(remoteIndex);
        let start = Math.min(localEdit.start, remoteEdit.start);
        const end = Math.max(localEdit.end, remoteEdit.end);
        if (baselineUnits[start - 1]?.type === "separator"
          && (!baselineUnits[end] || baselineUnits[end].type === "document-boundary")) start -= 1;
        mergedHunks.push({ start, end, replacement: [] });
        continue;
      }
      if (reverseCount === 1
        && localEdit.end - localEdit.start === 1
        && remoteEdit.end - remoteEdit.start === 1
        && localEdit.replacement.length === 1
        && remoteEdit.replacement.length === 1
        && baselineUnits[localEdit.start]?.type === localEdit.replacement[0].type
        && baselineUnits[localEdit.start]?.type === remoteEdit.replacement[0].type
        && !baselineUnits[localEdit.start]?.verbatim) {
        const sensitiveWhitespace = [baselineUnits[localEdit.start].text, localEdit.replacement[0].text, remoteEdit.replacement[0].text]
          .some((value) => value.includes("%") || MERGE_SENSITIVE_COMMAND.test(value));
        const tokenMerge = mergeTokenChanges(
          baselineUnits[localEdit.start].text,
          localEdit.replacement[0].text,
          remoteEdit.replacement[0].text,
          { sensitiveWhitespace }
        );
        if (tokenMerge.clean) {
          const replacement = { ...localEdit.replacement[0], text: tokenMerge.text };
          replacement.semanticKey = canonicalMergeUnit(replacement);
          consumedLocal.add(localIndex);
          consumedRemote.add(remoteIndex);
          mergedHunks.push({ ...localEdit, replacement: [replacement], strategy: "semantic-token-merge" });
          continue;
        }
      }
    }
    for (const overlap of overlaps) unresolved.push({ localEdit, remoteEdit: overlap.edit });
  }

  // Connected overlapping edits are one decision. Keep every independent edit
  // in the draft, including remote edits outside the ranges needing review.
  const groups = [];
  for (const { localEdit, remoteEdit } of unresolved) {
    const matches = groups.filter((group) => group.local.has(localEdit) || group.remote.has(remoteEdit));
    const group = matches[0] || { local: new Set(), remote: new Set() };
    if (!matches.length) groups.push(group);
    for (const other of matches.slice(1)) {
      for (const edit of other.local) group.local.add(edit);
      for (const edit of other.remote) group.remote.add(edit);
      groups.splice(groups.indexOf(other), 1);
    }
    group.local.add(localEdit);
    group.remote.add(remoteEdit);
  }
  const projectRange = (start, end, edits, comparison, units, source) => {
    const selected = [];
    let cursor = start;
    for (const edit of [...edits].sort((a, b) => a.start - b.start || a.end - b.end)) {
      for (; cursor < edit.start; cursor += 1) selected.push(comparison.equalMap.get(cursor) || baselineUnits[cursor]);
      selected.push(...edit.replacement);
      cursor = edit.end;
    }
    for (; cursor < end; cursor += 1) selected.push(comparison.equalMap.get(cursor) || baselineUnits[cursor]);
    if (!selected.length) return rangeFromUnits(units, Math.min(...[...edits].map((edit) => edit.sideStart)), Math.min(...[...edits].map((edit) => edit.sideStart)), source);
    const first = selected[0]; const last = selected.at(-1);
    return { text: source.slice(first.startOffset, last.endOffset), startOffset: first.startOffset, endOffset: last.endOffset, startLine: first.startLine, endLine: last.endLine };
  };
  const reviews = [];
  for (const group of groups.sort((a, b) => Math.min(...[...a.local, ...a.remote].map((edit) => edit.start)) - Math.min(...[...b.local, ...b.remote].map((edit) => edit.start)))) {
    const edits = [...group.local, ...group.remote];
    const start = Math.min(...edits.map((edit) => edit.start));
    const end = Math.max(...edits.map((edit) => edit.end));
    const current = projectRange(start, end, group.local, localComparison, localUnits, texts.local);
    const incoming = projectRange(start, end, group.remote, remoteComparison, remoteUnits, texts.remote);
    const review = {
      reviewId: `${filePath}:semantic-three-way:${reviews.length + 1}`,
      ...semanticLabel(filePath, [...group.local].flatMap((edit) => edit.replacement), [...group.remote].flatMap((edit) => edit.replacement)),
      riskLevel: "conflict", riskCode: "overlapping-changes", riskLabel: "同一内容被双方修改，需要选择",
      baseline: rangeFromUnits(baselineUnits, start, end, texts.baseline),
      current, local: current, incoming, remote: incoming, candidate: incoming
    };
    reviews.push(review);
    mergedHunks.push({ start, end, replacement: [{ text: current.text }], review });
    for (const edit of group.local) consumedLocal.add(localComparison.hunks.indexOf(edit));
    for (const edit of group.remote) consumedRemote.add(remoteComparison.hunks.indexOf(edit));
  }

  localComparison.hunks.forEach((edit, index) => { if (!consumedLocal.has(index)) mergedHunks.push(edit); });
  remoteComparison.hunks.forEach((edit, index) => { if (!consumedRemote.has(index)) mergedHunks.push(edit); });
  mergedHunks.sort((left, right) => left.start - right.start || left.end - right.end);
  let cursor = 0;
  let output = "";
  for (const edit of mergedHunks) {
    if (edit.start < cursor) {
      return { clean: false, strategy: "latex-semantic-three-way", draftText: texts.local, reviewItems: [invalidReviewItem(filePath, texts, [{ reason: "ambiguous-overlap" }])], validations };
    }
    for (let index = cursor; index < edit.start; index += 1) {
      output += localComparison.equalMap.get(index)?.text || baselineUnits[index].text;
    }
    const replacement = edit.replacement.map((unit) => unit.text).join("");
    if (edit.review) {
      const startLine = lineCount(output) + 1;
      edit.review.draft = { text: replacement, startOffset: output.length, endOffset: output.length + replacement.length, startLine, endLine: startLine + Math.max(0, lineCount(replacement) - 1) };
    }
    output += replacement;
    cursor = edit.end;
  }
  for (let index = cursor; index < baselineUnits.length; index += 1) {
    output += localComparison.equalMap.get(index)?.text || baselineUnits[index].text;
  }
  const mergedValidation = validateLatexStructure(output);
  if (!mergedValidation.valid) {
    return { clean: false, strategy: "latex-semantic-three-way", draftText: texts.local, reviewItems: [invalidReviewItem(filePath, texts, [mergedValidation])], validations: [...validations, mergedValidation] };
  }
  return {
    clean: reviews.length === 0,
    text: reviews.length ? undefined : output,
    draftText: output,
    strategy: "latex-semantic-three-way",
    reviewItems: reviews,
    validations: [...validations, mergedValidation],
    mergedRanges: mergedHunks.length
  };
}

export function resolveLatexThreeWayReview(analysis, decisions = []) {
  if (analysis.clean) {
    if (decisions.length) throw reviewResolutionError("自动合并结果不包含待选择的冲突项。");
    return analysis.text;
  }
  if (typeof analysis.draftText !== "string") throw reviewResolutionError("三方合并草稿不可用。", "CONFLICT_REVIEW_EVIDENCE_UNAVAILABLE");
  const items = analysis.reviewItems.map((item) => ({ ...item, current: item.draft, candidate: item.incoming || item.candidate }));
  const resolved = resolveLocalTransferReviewItems(analysis.draftText, items, decisions);
  const validation = validateLatexStructure(resolved);
  if (!validation.valid) throw reviewResolutionError(`合并结果的 LaTeX 结构无效：${validation.reason}`, "CONFLICT_MERGED_STRUCTURE_INVALID");
  return resolved;
}
