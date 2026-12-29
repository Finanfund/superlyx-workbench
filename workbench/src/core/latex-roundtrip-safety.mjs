import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { splitTexSegments } from "./tex-source-preservation.mjs";

const LATEX_SOURCE_EXTENSIONS = new Set([".tex", ".ltx", ".sty", ".cls", ".bst", ".cfg", ".def", ".clo"]);
export function isLatexRoundtripSourcePath(filePath) {
  return LATEX_SOURCE_EXTENSIONS.has(path.extname(String(filePath || "")).toLowerCase());
}

function textbackslashCount(value) {
  return (String(value || "").match(/(?:\\textbackslash\b|\btextbackslash\b)/g) || []).length;
}

function stableSerialization(value) {
  const normalized = String(value || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[\t ]+$/g, ""))
    .join("\n");
  return `${normalized.replace(/\n+$/g, "")}\n`;
}

function knownLyxSerialization(value) {
  const lines = stableSerialization(value).split("\n");
  const retained = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (/^%+\s*LyX specific LaTeX commands\.\s*$/.test(lines[index])
      && lines[index + 1]?.trim() === String.raw`\DeclareTextSymbolDefault{\textquotedbl}{T1}`) {
      index += lines[index + 2] === "" ? 2 : 1;
      continue;
    }
    retained.push(lines[index]);
  }
  return retained.join("\n")
    .replace(/^[\t ]*%[\t ]*\n/gm, "")
    .replace(/\\begin\{aligned\}([\s\S]*?)\\end\{aligned\}/g, (block) => block
      .replace(/[\t ]*\n[\t ]*/g, " ")
      .replace(/[\t ]+/g, " ")
      .replace(/\\\\(?=\s*\\end\{aligned\})/g, "")
      .replace(/\s+(?=\\end\{aligned\})/g, ""));
}

function roundtripSourceDetails(value) {
  const { mask, comments, literals } = splitTexSegments(String(value || "").replace(/\r\n?/g, "\n"));
  return {
    comments: comments.filter((token) => !/^%\s*$|^%+\s*LyX specific LaTeX commands\.\s*$/.test(token)),
    graphics: [...mask.matchAll(/\\includegraphics\*?(?:\s*\[[^\]]*\])?\s*\{([^{}]+)\}/g)].map((match) => match[1]),
    literalSerialization: JSON.stringify(literals)
  };
}

export function auditLatexFixedPointStability(firstTex, secondTex) {
  const firstStable = knownLyxSerialization(firstTex);
  const secondStable = knownLyxSerialization(secondTex);
  const { comments: firstComments, graphics: firstGraphics, literalSerialization: firstLiterals } = roundtripSourceDetails(firstTex);
  const { comments: secondComments, graphics: secondGraphics, literalSerialization: secondLiterals } = roundtripSourceDetails(secondTex);
  const issues = [];
  if (firstLiterals !== secondLiterals) {
    issues.push({
      code: "LATEX_LITERAL_FIXED_POINT_DRIFT",
      firstDigest: stableDigest(firstLiterals),
      secondDigest: stableDigest(secondLiterals),
      message: "第二次 LyX 往返仍在改写逐字内容（包括空格），禁止采纳。"
    });
  }
  if (JSON.stringify(firstComments) !== JSON.stringify(secondComments)) {
    issues.push({
      code: "LATEX_COMMENT_FIXED_POINT_DRIFT",
      firstCount: firstComments.length,
      secondCount: secondComments.length,
      message: `第二次 LyX 往返仍在改写注释序列（${firstComments.length} -> ${secondComments.length}），禁止采纳。`
    });
  }
  if (JSON.stringify(firstGraphics) !== JSON.stringify(secondGraphics)) {
    issues.push({
      code: "LATEX_GRAPHICS_FIXED_POINT_DRIFT",
      first: firstGraphics,
      second: secondGraphics,
      message: "第二次 LyX 往返仍在改写图形引用，禁止采纳。"
    });
  }
  if (firstStable !== secondStable) {
    issues.push({
      code: "LATEX_SERIALIZATION_FIXED_POINT_DRIFT",
      firstDigest: stableDigest(firstStable),
      secondDigest: stableDigest(secondStable),
      message: "第二次 LyX 往返仍在改写 TeX 序列化结果（包括空行），禁止采纳。"
    });
  }
  return {
    compliant: issues.length === 0,
    firstDigest: stableDigest(firstStable),
    secondDigest: stableDigest(secondStable),
    firstCommentCount: firstComments.length,
    secondCommentCount: secondComments.length,
    firstGraphics,
    secondGraphics,
    issues
  };
}

function stableDigest(value) {
  let hash = 2166136261;
  for (const character of value) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function auditLatexRoundtripSafety(value, { referenceTex = null, filePath = null } = {}) {
  const source = String(value || "");
  const lines = source.split(/\r?\n/);
  const issues = [];
  lines.forEach((line, index) => {
    const count = textbackslashCount(line);
    const hasBareToken = /(^|[^\\])\btextbackslash\b/.test(line);
    const hasEscapedPunctuation = /\\textbackslash\s*\\[$_{}\[\]]/.test(line);
    if (count > 1 || hasBareToken || hasEscapedPunctuation) {
      issues.push({
        code: "LATEX_BACKSLASH_ESCAPE_CASCADE",
        path: filePath,
        line: index + 1,
        count,
        message: `第 ${index + 1} 行包含 LyX 往返产生的重复 textbackslash 转义。`
      });
    }
  });
  const total = textbackslashCount(source);
  const referenceCount = referenceTex === null ? null : textbackslashCount(referenceTex);
  if (referenceCount !== null && total > referenceCount) {
    issues.push({
      code: "LATEX_BACKSLASH_ESCAPE_AMPLIFIED",
      path: filePath,
      count: total,
      referenceCount,
      message: `LyX 往返后的 textbackslash 数量从 ${referenceCount} 增长到 ${total}。`
    });
  }
  return { compliant: issues.length === 0, total, referenceCount, issues };
}

export function auditLyxRoundtripSafety(value, { filePath = null } = {}) {
  const source = String(value || "");
  const lines = source.split(/\r?\n/);
  const insetStack = [];
  const issues = [];
  lines.forEach((line, index) => {
    if (/^\\begin_inset\s+/.test(line)) insetStack.push(/^\\begin_inset\s+Note Comment\b/.test(line));
    if (insetStack.includes(true) && /\btextbackslash\b/.test(line)) {
      issues.push({
        code: "LYX_COMMENT_BACKSLASH_ESCAPE_CASCADE",
        path: filePath,
        line: index + 1,
        message: `LyX 注释第 ${index + 1} 行仍包含不可固定点的 textbackslash 转义。`
      });
    }
    if (line === "\\end_inset" && insetStack.length) insetStack.pop();
  });
  return { compliant: issues.length === 0, issues };
}

export async function auditProjectLatexRoundtripSafety(rootPath, { ignore = [".git/", ".overleaf-sync/", ".overleaf-preview/", "node_modules/"] } = {}) {
  const root = path.resolve(rootPath);
  const files = [];
  const issues = [];
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (ignore.some((prefix) => relative === prefix.slice(0, -1) || relative.startsWith(prefix))) continue;
      if (entry.isDirectory()) await walk(absolute);
      else if (entry.isFile() && isLatexRoundtripSourcePath(relative)) {
        files.push(relative);
        const audit = auditLatexRoundtripSafety(await readFile(absolute, "utf8"), { filePath: relative });
        issues.push(...audit.issues);
      }
    }
  }
  await walk(root);
  return { compliant: issues.length === 0, files, issues };
}
