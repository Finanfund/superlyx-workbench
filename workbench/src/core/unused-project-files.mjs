import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { sha256File } from "./digest.mjs";

const IGNORED_DIRECTORIES = new Set([".git", ".overleaf-sync", ".overleaf-preview"]);
const TEXT_SOURCE_EXTENSIONS = new Set([
  ".tex", ".ltx", ".lyx", ".bib", ".sty", ".cls", ".bst", ".cfg", ".def", ".clo",
  ".md", ".txt", ".csv", ".tsv", ".svg", ".asy", ".gnuplot"
]);
const GRAPHICS_EXTENSIONS = new Set([".pdf", ".eps", ".png", ".jpg", ".jpeg", ".svg", ".gif", ".webp", ".bmp"]);
const INPUT_EXTENSIONS = new Set([".tex", ".ltx", ".csv", ".tsv", ".txt", ".dat", ".asy", ".gnuplot"]);
const MAX_TEXT_SOURCE_BYTES = 4 * 1024 * 1024;

function relativePath(value) {
  return String(value || "").split(path.sep).join("/").replace(/^\.\//, "");
}

function ignoredRelativePath(filePath) {
  const segments = relativePath(filePath).split("/");
  const name = segments.at(-1) || "";
  return segments.some((segment) => IGNORED_DIRECTORIES.has(segment))
    || /\.lyx~$/i.test(name)
    || /^#.*#$/.test(name);
}

async function collectFiles(rootPath) {
  const files = [];
  async function visit(directory, prefix = "") {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const childRelative = relativePath(prefix ? `${prefix}/${entry.name}` : entry.name);
      if (ignoredRelativePath(childRelative)) continue;
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(absolutePath, childRelative);
      } else if (entry.isFile()) {
        const info = await lstat(absolutePath);
        files.push({ path: childRelative, bytes: info.size, digest: await sha256File(absolutePath) });
      }
    }
  }
  await visit(path.resolve(rootPath));
  return files.sort((left, right) => left.path.localeCompare(right.path, "en"));
}

function stripTexComments(value) {
  return String(value || "").split(/\r?\n/).map((line) => {
    for (let index = 0; index < line.length; index += 1) {
      if (line[index] !== "%") continue;
      let slashes = 0;
      for (let cursor = index - 1; cursor >= 0 && line[cursor] === "\\"; cursor -= 1) slashes += 1;
      if (slashes % 2 === 0) return line.slice(0, index);
    }
    return line;
  }).join("\n");
}

function referenceTokens(filePath) {
  const normalized = relativePath(filePath).toLowerCase();
  const extension = path.posix.extname(normalized);
  const withoutExtension = extension ? normalized.slice(0, -extension.length) : normalized;
  const name = path.posix.basename(normalized);
  const stem = extension ? name.slice(0, -extension.length) : name;
  return [...new Set([normalized, withoutExtension, name, stem].filter((token) => token.length >= 4))];
}

function dynamicReferenceExtensions(sources) {
  const uncertain = new Set();
  let dynamicCount = 0;
  const command = /\\(includegraphics|input|include|subfile|includepdf|bibliography|addbibresource|lstinputlisting|verbatiminput)\*?(?:\s*\[[^\]]*\])?\s*\{([^}]*)\}/gi;
  for (const source of sources) {
    for (const match of source.content.matchAll(command)) {
      if (!/[\\#$]/.test(match[2])) continue;
      dynamicCount += 1;
      const name = match[1].toLowerCase();
      if (["includegraphics", "includepdf"].includes(name)) {
        for (const extension of GRAPHICS_EXTENSIONS) uncertain.add(extension);
      } else if (["bibliography", "addbibresource"].includes(name)) {
        uncertain.add(".bib");
      } else {
        for (const extension of INPUT_EXTENSIONS) uncertain.add(extension);
      }
    }
  }
  return { uncertain, dynamicCount };
}

export async function scanUnusedProjectFiles({ rootPath, rootTexFile, canonicalRelativePath = null }) {
  const resolvedRoot = path.resolve(rootPath);
  const files = await collectFiles(resolvedRoot);
  const sources = [];
  for (const file of files) {
    const extension = path.posix.extname(file.path).toLowerCase();
    if (!TEXT_SOURCE_EXTENSIONS.has(extension) || file.bytes > MAX_TEXT_SOURCE_BYTES) continue;
    const absolutePath = path.join(resolvedRoot, ...file.path.split("/"));
    sources.push({ path: file.path, content: stripTexComments(await readFile(absolutePath, "utf8")).toLowerCase().replaceAll("\\", "/") });
  }

  const protectedPaths = new Set([relativePath(rootTexFile), relativePath(canonicalRelativePath)].filter(Boolean));
  const { uncertain, dynamicCount } = dynamicReferenceExtensions(sources);
  const assessed = files.map((file) => {
    if (protectedPaths.has(file.path)) return { ...file, used: true, reason: "主文档或 canonical LyX，始终保护" };
    const tokens = referenceTokens(file.path);
    const reference = sources.find((source) => source.path !== file.path && tokens.some((token) => source.content.includes(token)));
    if (reference) return { ...file, used: true, reason: `由 ${reference.path} 引用` };
    const extension = path.posix.extname(file.path).toLowerCase();
    if (uncertain.has(extension)) return { ...file, used: true, reason: "存在无法静态解析的动态引用，保守保护" };
    return { ...file, used: false, reason: "未在可解析的 TeX/LyX 项目引用中出现" };
  });

  return {
    rootPath: resolvedRoot,
    files: assessed,
    unused: assessed.filter((file) => !file.used),
    warnings: dynamicCount ? [`发现 ${dynamicCount} 处动态文件引用；相关类型已保守排除。`] : []
  };
}
