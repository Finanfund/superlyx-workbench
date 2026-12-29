import { access, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const SKIPPED_DIRECTORIES = new Set([".git", ".overleaf-sync", ".overleaf-preview", "node_modules"]);
const POSTSCRIPT_EXTENSIONS = new Set([".eps", ".epsi", ".ps"]);
const SUPPORTED_GRAPHICS_EXTENSIONS = new Set([".pdf", ".png"]);
const GRAPHICS_EXTENSIONS_DECLARATION = ".pdf,.png";
const GRAPHICS_COMMANDS = [
  { name: "includegraphics", arguments: 1, optional: true, starred: true },
  { name: "plotone", arguments: 1, optional: false, starred: false },
  { name: "plottwo", arguments: 2, optional: false, starred: false }
];

function isEscaped(source, index) {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && source[cursor] === "\\"; cursor -= 1) slashes += 1;
  return slashes % 2 === 1;
}

function isCommented(source, index) {
  const lineStart = Math.max(source.lastIndexOf("\n", index - 1) + 1, 0);
  for (let cursor = lineStart; cursor < index; cursor += 1) {
    if (source[cursor] === "%" && !isEscaped(source, cursor)) return true;
  }
  return false;
}

function skipWhitespaceAndComments(source, start) {
  let cursor = start;
  while (cursor < source.length) {
    if (/\s/.test(source[cursor])) { cursor += 1; continue; }
    if (source[cursor] === "%" && !isEscaped(source, cursor)) {
      while (cursor < source.length && source[cursor] !== "\n") cursor += 1;
      continue;
    }
    break;
  }
  return cursor;
}

function balancedGroup(source, start, open, close) {
  if (source[start] !== open) return null;
  let depth = 0;
  for (let cursor = start; cursor < source.length; cursor += 1) {
    if (source[cursor] === "%" && !isEscaped(source, cursor)) {
      while (cursor < source.length && source[cursor] !== "\n") cursor += 1;
      continue;
    }
    if (source[cursor] === open && !isEscaped(source, cursor)) depth += 1;
    else if (source[cursor] === close && !isEscaped(source, cursor)) {
      depth -= 1;
      if (depth === 0) return { valueStart: start + 1, valueEnd: cursor, end: cursor + 1, value: source.slice(start + 1, cursor) };
    }
  }
  return null;
}

function commandArguments(source, spec) {
  const calls = [];
  const pattern = new RegExp(`\\\\${spec.name}${spec.starred ? "\\*?" : ""}(?![A-Za-z@])`, "g");
  for (const match of source.matchAll(pattern)) {
    if (isEscaped(source, match.index) || isCommented(source, match.index)) continue;
    let cursor = skipWhitespaceAndComments(source, match.index + match[0].length);
    if (spec.optional) {
      while (source[cursor] === "[") {
        const optional = balancedGroup(source, cursor, "[", "]");
        if (!optional) break;
        cursor = skipWhitespaceAndComments(source, optional.end);
      }
    }
    const required = [];
    while (required.length < spec.arguments && source[cursor] === "{") {
      const argument = balancedGroup(source, cursor, "{", "}");
      if (!argument) break;
      required.push(argument);
      cursor = skipWhitespaceAndComments(source, argument.end);
    }
    if (required.length === spec.arguments) calls.push({ command: spec.name, arguments: required });
  }
  return calls;
}

function referenceKey(value) {
  return String(value || "").split("\\").join("/").toLowerCase();
}

function graphicsReferenceStem(value) {
  const normalized = String(value || "").split("\\").join("/");
  const extension = path.posix.extname(normalized);
  return referenceKey(extension ? normalized.slice(0, -extension.length) : normalized);
}

function explicitSupportedGraphicsPath(value, { allowExtensionless = false, preferredReferences = new Map() } = {}) {
  const leading = value.match(/^\s*/)?.[0] || "";
  const trailing = value.match(/\s*$/)?.[0] || "";
  const literal = value.slice(leading.length, value.length - trailing.length);
  if (!literal || /[\\${}#]/.test(literal) || /^(?:https?:|data:)/i.test(literal)) {
    return { blocked: `无法证明图形引用是静态 PDF/PNG 路径：${value.trim() || "(empty)"}` };
  }
  const extension = literal.match(/(\.[A-Za-z0-9]+)$/)?.[1]?.toLowerCase() || "";
  if (SUPPORTED_GRAPHICS_EXTENSIONS.has(extension)) {
    return { value, literal, normalized: literal, changed: false, extensionless: false };
  }
  if (POSTSCRIPT_EXTENSIONS.has(extension)) {
    const preferred = preferredReferences.get(graphicsReferenceStem(literal));
    if (preferred && graphicsReferenceStem(preferred) === graphicsReferenceStem(literal)) {
      const supported = explicitSupportedGraphicsPath(preferred);
      if (!supported.blocked) {
        return {
          value: `${leading}${supported.normalized}${trailing}`,
          literal,
          normalized: supported.normalized,
          changed: supported.normalized !== literal,
          extensionless: false
        };
      }
    }
  }
  if (!extension && allowExtensionless) {
    const preferred = preferredReferences.get(referenceKey(literal)) || null;
    if (preferred) {
      return {
        value: `${leading}${preferred}${trailing}`,
        literal,
        normalized: preferred,
        changed: preferred !== literal,
        extensionless: true
      };
    }
    return { value, literal, normalized: literal, changed: false, extensionless: true };
  }
  if (!extension) return { blocked: `LyX 图形引用必须显式包含 .pdf 或 .png 扩展名：${literal}` };
  return { blocked: `不支持的图形格式 ${extension}：${literal}；仅支持 PDF 和 PNG。` };
}

function applyReplacements(source, replacements) {
  let output = source;
  for (const replacement of replacements.sort((left, right) => right.start - left.start)) {
    output = `${output.slice(0, replacement.start)}${replacement.value}${output.slice(replacement.end)}`;
  }
  return output;
}

export function isEpsProjectPath(filePath) {
  return POSTSCRIPT_EXTENSIONS.has(path.extname(String(filePath || "")).toLowerCase());
}

export function normalizeTexGraphicsToSupportedFormats(source, { preferredReferences = new Map() } = {}) {
  const replacements = [];
  const references = [];
  const blockedReasons = [];
  const normalizations = [];
  for (const spec of GRAPHICS_COMMANDS) {
    for (const call of commandArguments(source, spec)) {
      for (const argument of call.arguments) {
        const normalized = explicitSupportedGraphicsPath(argument.value, { allowExtensionless: true, preferredReferences });
        if (normalized.blocked) { blockedReasons.push(normalized.blocked); continue; }
        references.push({ command: call.command, original: normalized.literal, normalized: normalized.normalized, changed: normalized.changed, extensionless: normalized.extensionless });
        if (normalized.changed) replacements.push({ start: argument.valueStart, end: argument.valueEnd, value: normalized.value });
      }
    }
  }
  for (const call of commandArguments(source, { name: "DeclareGraphicsExtensions", arguments: 1, optional: false, starred: false })) {
    const argument = call.arguments[0];
    if (argument.value.trim() !== GRAPHICS_EXTENSIONS_DECLARATION) {
      replacements.push({ start: argument.valueStart, end: argument.valueEnd, value: GRAPHICS_EXTENSIONS_DECLARATION });
      normalizations.push({
        code: "supported-graphics-extensions",
        message: `已将图形扩展声明限制为 PDF/PNG：${argument.value.trim()} -> ${GRAPHICS_EXTENSIONS_DECLARATION}`,
        original: argument.value.trim(),
        normalized: GRAPHICS_EXTENSIONS_DECLARATION
      });
    }
  }
  if (/\\epsfig(?![A-Za-z@])/.test(source)) blockedReasons.push("检测到不允许的 \\epsfig 图形命令。");
  return {
    tex: applyReplacements(source, replacements),
    references,
    blockedReasons: [...new Set(blockedReasons)],
    normalizations: [
      ...references.filter((item) => item.changed).map((item) => ({
        code: "resolved-graphics-extension",
        message: `已按项目资源恢复图形扩展名：${item.original} -> ${item.normalized}`,
        original: item.original,
        normalized: item.normalized
      })),
      ...normalizations
    ]
  };
}

export function normalizeLyxGraphicsToSupportedFormats(source, { preferredReferences = new Map() } = {}) {
  const references = [];
  const blockedReasons = [];
  const replacements = [];
  const normalizations = [];
  source.replace(/\\begin_inset Graphics\b[\s\S]*?\\end_inset/g, (inset, insetOffset) => {
    inset.replace(/^(\s*filename\s+)("([^"]+)"|(\S.*?))(\s*)$/gm, (line, prefix, token, quoted, plain, trailing, lineOffset) => {
      const original = quoted ?? plain;
      const extension = path.posix.extname(String(original).split("\\").join("/")).toLowerCase();
      let normalized = explicitSupportedGraphicsPath(original);
      if (normalized.blocked && (!extension || POSTSCRIPT_EXTENSIONS.has(extension))) {
        const preferred = preferredReferences.get(graphicsReferenceStem(original));
        if (preferred && graphicsReferenceStem(preferred) === graphicsReferenceStem(original)) {
          const supported = explicitSupportedGraphicsPath(preferred);
          if (!supported.blocked) {
            normalized = {
              ...supported,
              changed: supported.normalized !== original,
              literal: original
            };
          }
        }
      }
      if (normalized.blocked) blockedReasons.push(normalized.blocked);
      else {
        const changed = normalized.normalized !== original;
        references.push({ original, normalized: normalized.normalized, changed });
        if (changed) {
          const rendered = quoted === undefined ? normalized.normalized : `"${normalized.normalized}"`;
          replacements.push({
            start: insetOffset + lineOffset + prefix.length,
            end: insetOffset + lineOffset + prefix.length + token.length,
            value: rendered
          });
          normalizations.push({
            code: "restore-source-graphics-format",
            message: `已按输入 TeX 恢复 LyX 图形格式：${original} -> ${normalized.normalized}`,
            original,
            normalized: normalized.normalized
          });
        }
      }
      return line;
    });
    return inset;
  });
  return {
    lyx: applyReplacements(source, replacements),
    references,
    blockedReasons: [...new Set(blockedReasons)],
    normalizations
  };
}

async function projectFiles(root) {
  const files = [];
  const visit = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name)) continue;
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(fullPath);
      else if (entry.isFile()) files.push(fullPath);
    }
  };
  await visit(path.resolve(root));
  return files;
}

async function existingGraphics(root, sourceFile, reference) {
  const extension = path.extname(reference).toLowerCase();
  const variants = extension ? [reference] : [
    `${reference}.pdf`,
    `${reference}.png`
  ];
  const found = new Map();
  for (const variant of variants) {
    for (const candidate of [
      path.resolve(path.dirname(sourceFile), variant.split("/").join(path.sep)),
      path.resolve(root, variant.split("/").join(path.sep))
    ]) {
      const relative = path.relative(root, candidate);
      if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
      try {
        await access(candidate);
        found.set(candidate.toLowerCase(), { path: candidate, reference: variant });
      } catch {}
    }
  }
  return [...found.values()];
}

export async function normalizeTexGraphicsAgainstProject(root, sourceFile, source) {
  const preliminary = normalizeTexGraphicsToSupportedFormats(source);
  const preferredReferences = new Map();
  const resolutionErrors = [];
  for (const reference of preliminary.references.filter((item) => item.extensionless)) {
    const candidates = await existingGraphics(root, sourceFile, reference.original);
    if (!candidates.length) {
      resolutionErrors.push(`缺少图形文件 ${reference.original}.pdf 或 ${reference.original}.png`);
    } else if (candidates.length > 1) {
      resolutionErrors.push(`图形引用存在 PDF/PNG 歧义：${reference.original}；请在 LyX 中保留明确的源格式。`);
    } else {
      preferredReferences.set(referenceKey(reference.original), candidates[0].reference);
    }
  }
  for (const spec of GRAPHICS_COMMANDS) {
    for (const call of commandArguments(source, spec)) {
      for (const argument of call.arguments) {
        const literal = argument.value.trim().split("\\").join("/");
        const extension = path.posix.extname(literal).toLowerCase();
        if (!POSTSCRIPT_EXTENSIONS.has(extension)) continue;
        const stem = literal.slice(0, -extension.length);
        const candidates = await existingGraphics(root, sourceFile, stem);
        if (candidates.length === 1) {
          preferredReferences.set(graphicsReferenceStem(literal), candidates[0].reference);
        } else if (candidates.length > 1) {
          resolutionErrors.push(`图形引用存在 PDF/PNG 歧义：${literal}；请明确选择受支持格式。`);
        }
      }
    }
  }
  const normalized = normalizeTexGraphicsToSupportedFormats(source, { preferredReferences });
  return {
    ...normalized,
    blockedReasons: [...new Set([...normalized.blockedReasons, ...resolutionErrors])]
  };
}

export async function normalizeProjectGraphics(root, { includeLyx = true } = {}) {
  const resolvedRoot = path.resolve(root);
  const files = await projectFiles(resolvedRoot);
  const normalizations = [];
  const blockedReasons = [];
  for (const filePath of files) {
    const extension = path.extname(filePath).toLowerCase();
    if (extension !== ".tex" && !(includeLyx && extension === ".lyx")) continue;
    const source = await readFile(filePath, "utf8");
    const result = extension === ".tex"
      ? await normalizeTexGraphicsAgainstProject(resolvedRoot, filePath, source)
      : normalizeLyxGraphicsToSupportedFormats(source);
    blockedReasons.push(...result.blockedReasons.map((reason) => `${path.relative(resolvedRoot, filePath)}: ${reason}`));
    for (const reference of result.references) {
      if (!(await existingGraphics(resolvedRoot, filePath, reference.normalized)).length) {
        blockedReasons.push(`${path.relative(resolvedRoot, filePath)}: 缺少引用所需的图形文件 ${reference.normalized}`);
      }
    }
    if (!result.blockedReasons.length && (result.tex ?? result.lyx) !== source) await writeFile(filePath, result.tex ?? result.lyx, "utf8");
    normalizations.push(...result.normalizations.map((item) => ({ ...item, path: path.relative(resolvedRoot, filePath).split(path.sep).join("/") })));
  }
  if (blockedReasons.length) {
    const details = [...new Set(blockedReasons)];
    throw Object.assign(new Error(`PDF/PNG 图形策略检查失败：${details.join(" ")}`), { code: "GRAPHICS_POLICY_VIOLATION", details });
  }
  return {
    normalizations,
    excludedEpsFiles: files.filter(isEpsProjectPath).map((filePath) => path.relative(resolvedRoot, filePath).split(path.sep).join("/"))
  };
}

export async function auditProjectGraphics(root, { includeLyx = true } = {}) {
  const resolvedRoot = path.resolve(root);
  const files = await projectFiles(resolvedRoot);
  const issues = [];
  const epsFiles = files.filter(isEpsProjectPath).map((filePath) => path.relative(resolvedRoot, filePath).split(path.sep).join("/"));
  for (const filePath of files) {
    const extension = path.extname(filePath).toLowerCase();
    if (extension !== ".tex" && !(includeLyx && extension === ".lyx")) continue;
    const source = await readFile(filePath, "utf8");
    const result = extension === ".tex"
      ? await normalizeTexGraphicsAgainstProject(resolvedRoot, filePath, source)
      : normalizeLyxGraphicsToSupportedFormats(source);
    issues.push(...result.blockedReasons.map((reason) => `${path.relative(resolvedRoot, filePath)}: ${reason}`));
    if ((result.tex ?? result.lyx) !== source) issues.push(`${path.relative(resolvedRoot, filePath)}: 图形扩展声明必须为 .pdf,.png。`);
    for (const reference of result.references) {
      if (!(await existingGraphics(resolvedRoot, filePath, reference.normalized)).length) {
        issues.push(`${path.relative(resolvedRoot, filePath)}: 缺少引用所需的图形文件 ${reference.normalized}`);
      }
    }
  }
  if (epsFiles.length) issues.push(`项目树包含禁止的 EPS/PostScript 文件：${epsFiles.join(", ")}`);
  return { compliant: issues.length === 0, issues: [...new Set(issues)], epsFiles };
}

export async function removeProjectEpsFiles(root) {
  const resolvedRoot = path.resolve(root);
  const files = (await projectFiles(resolvedRoot)).filter(isEpsProjectPath);
  await Promise.all(files.map((filePath) => rm(filePath, { force: true })));
  return files.map((filePath) => path.relative(resolvedRoot, filePath).split(path.sep).join("/"));
}
