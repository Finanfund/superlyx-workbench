import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { executableTexMask, unconditionalTexCommandOffsets } from "./tex-source-preservation.mjs";

const LYX_EXPORT_METADATA_LINE = /^(?:[ \t]*%%[ \t]+LyX\b[^\r\n]*created this file\.[^\r\n]*(?:\r\n|\n|\r|$)|[ \t]*%%[ \t]+Do not edit unless you really know what you are doing\.[^\r\n]*(?:\r\n|\n|\r|$)|[ \t]*%+[ \t]+Textclass specific LaTeX commands\.[ \t]*(?:\r\n|\n|\r|$)|[ \t]*%+[ \t]+User specified LaTeX commands\.[ \t]*(?:\r\n|\n|\r|$))/gim;
const PACKAGE_CALL = /\\usepackage\s*(?:\[([^\]]*)\]\s*)?\{([^{}]*)\}/g;
const LYX_BOILERPLATE_BLOCK = /^(?:[ \t]*%+[ \t]+(?:LyX specific LaTeX commands\.|Because html converters don't know tabularnewline)[ \t]*(?:\r\n|\n|\r|$))(?:[ \t]*(?:\r\n|\n|\r))*/gm;
export const REVTEX_ORCID_HOOK = String.raw`\AddToHook{begindocument/before}{\@ifundefined{orcidlink}{\RequirePackage{orcidlink}}{}}`;

function stripNativeOrcidSeparator(preamble) {
  if (!/^%%[ \t]+LyX\b[^\r\n]*created this file\./.test(preamble)) return preamble;
  const classMarker = /^%+[ \t]+Textclass specific LaTeX commands\.[ \t]*\r?\n/m.exec(preamble);
  if (!classMarker) return preamble;
  const start = classMarker.index + classMarker[0].length;
  const section = preamble.slice(start);
  const [hook, separator, userMarker] = section.split(/\r?\n/, 3);
  if (hook !== REVTEX_ORCID_HOOK || separator !== "" || !/^%+[ \t]+User specified LaTeX commands\.[ \t]*$/.test(userMarker)) return preamble;
  // The line separating these generated sections is imported into the user
  // preamble on the next round when their section headers are removed.
  return `${preamble.slice(0, start)}${section.replace(/^([^\r\n]+\r?\n)\r?\n/, "$1")}`;
}

function removeDeclarationWithoutLeavingEmptyLine(content, start, end) {
  const lineStart = Math.max(content.lastIndexOf("\n", start - 1), content.lastIndexOf("\r", start - 1)) + 1;
  const newline = /\r\n|\n|\r/g;
  newline.lastIndex = end;
  const match = newline.exec(content);
  const lineEnd = match?.index ?? content.length;
  const removalEnd = match ? match.index + match[0].length : lineEnd;
  const before = content.slice(lineStart, start);
  const after = content.slice(end, lineEnd);
  if (!before.trim() && !after.trim()) return `${content.slice(0, lineStart)}${content.slice(removalEnd)}`;
  return `${content.slice(0, start)}${content.slice(end)}`;
}

function ignored(relativePath, ignore) {
  return ignore.some((prefix) => relativePath === prefix.replace(/\/$/, "") || relativePath.startsWith(prefix));
}

async function visitTexFiles(root, visitor, { ignore = [] } = {}) {
  const visit = async (directory) => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      const relativePath = path.relative(root, target).split(path.sep).join("/");
      if (ignored(relativePath, ignore)) continue;
      if (entry.isDirectory()) {
        await visit(target);
        continue;
      }
      if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== ".tex") continue;
      await visitor(target, relativePath);
    }
  };
  await visit(root);
}

/**
 * Remove only comments that LyX adds while exporting a TeX file.
 * Executable commands and user-authored comments are intentionally preserved.
 */
export function stripLyxExportMetadata(source) {
  const content = String(source ?? "");
  const documentStart = executableTexMask(content).search(/\\begin\s*\{document\}/);
  const preambleEnd = documentStart < 0 ? content.length : documentStart;
  const preamble = stripNativeOrcidSeparator(content.slice(0, preambleEnd)).replace(LYX_EXPORT_METADATA_LINE, "").replace(LYX_BOILERPLATE_BLOCK, "")
    // tex2lyx moves this generated declaration into its own fields, leaving
    // empty lines behind on every import. Normalize only its known boundary.
    .replace(/(?:\r\n|\n|\r){3,}(?=\\DeclareTextSymbolDefault\{\\textquotedbl\}\{T1\})/g, "\n\n");
  return preamble + content.slice(preambleEnd);
}

export function hasLyxExportMetadata(source) {
  const content = String(source ?? "");
  return stripLyxExportMetadata(content) !== content;
}

export function removeUnusedGeneratedCprotect(source, explicitSource) {
  // LyX can require cprotect during inset validation even when the selected
  // layout emits no protected command. An unused automatic load otherwise
  // becomes a user-preamble package in the next tex2lyx round.
  if (!/^%%[ \t]+LyX\b[^\r\n]*created this file\./.test(source)
    || /\bcprotect\b/.test(executableTexMask(explicitSource))) return source;
  const mask = executableTexMask(source);
  if (/\\(?:cprotect|icprotect|cprotEnv|cMakeRobust|ReadVerbatimUntil|makeallother|CPT[A-Za-z@]*)(?![A-Za-z@])/.test(mask)) return source;
  const declaration = /^[ \t]*\\usepackage\{cprotect\}[ \t]*(?=\r?$)/gm;
  const matches = [...mask.matchAll(declaration)];
  if (matches.length !== 1) return source;
  const [call] = matches;
  if (call.index > mask.search(/\\begin\s*\{document\}/)
    || source.slice(call.index, call.index + call[0].length) !== call[0]) return source;
  return removeDeclarationWithoutLeavingEmptyLine(source, call.index, call.index + call[0].length);
}

export function mergeLyxPackageDeclarations(source) {
  const content = String(source ?? "");
  const mask = executableTexMask(content);
  const documentStart = mask.search(/\\begin\s*\{document\}/);
  const preambleEnd = documentStart < 0 ? mask.length : documentStart;
  const preamble = mask.slice(0, preambleEnd);
  const calls = [...preamble.matchAll(PACKAGE_CALL)]
    .filter((match) => content.slice(match.index, match.index + match[0].length) === match[0])
    .map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
      options: String(match[1] || "").split(",").map((item) => item.trim()).filter(Boolean),
      packages: String(match[2] || "").split(",").map((item) => item.trim()).filter(Boolean)
    }));
  const hasXcolor = calls.some((call) => call.packages.includes("xcolor"));
  const canonicalName = (name) => hasXcolor && name === "color" ? "xcolor" : name;
  const occurrences = new Map();
  for (const call of calls) {
    for (const name of call.packages) {
      const canonical = canonicalName(name);
      const list = occurrences.get(canonical) || [];
      list.push({ call, name });
      occurrences.set(canonical, list);
    }
  }
  if (![...occurrences.values()].some((items) => items.length > 1)) return content;
  if (unconditionalTexCommandOffsets(preamble, calls.map((call) => call.start)).size !== calls.length) return content;

  const preferredCall = new Map([...occurrences].map(([name, items]) => [name, items.at(-1).call]));
  const mergedOptions = new Map([...occurrences].map(([name, items]) => [
    name,
    [...new Set(items.flatMap((item) => item.call.options))]
  ]));
  const replacements = calls.map((call) => {
    const declarations = [];
    for (const name of call.packages) {
      const canonical = canonicalName(name);
      if (preferredCall.get(canonical) !== call) continue;
      const options = mergedOptions.get(canonical) || [];
      declarations.push(`\\usepackage${options.length ? `[${options.join(",")}]` : ""}{${canonical}}`);
    }
    return { ...call, text: declarations.join("\n") };
  });
  let normalized = content;
  for (const replacement of replacements.sort((left, right) => right.start - left.start)) {
    normalized = replacement.text
      ? `${normalized.slice(0, replacement.start)}${replacement.text}${normalized.slice(replacement.end)}`
      : removeDeclarationWithoutLeavingEmptyLine(normalized, replacement.start, replacement.end);
  }
  return normalized;
}

export function normalizeListingsPreambleOrder(source) {
  const content = String(source ?? "");
  const mask = executableTexMask(content);
  const documentStart = mask.search(/\\begin\s*\{document\}/);
  const preamble = mask.slice(0, documentStart < 0 ? mask.length : documentStart);
  const settings = [...preamble.matchAll(/\\lstset(?![A-Za-z@])/g)];
  if (!settings.length) return content;
  const [{ index: lstsetIndex }] = settings;
  const listingsCall = [...preamble.matchAll(PACKAGE_CALL)]
    .filter((match) => content.slice(match.index, match.index + match[0].length) === match[0])
    .map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
      options: match[1] || "",
      packages: String(match[2] || "").split(",").map((item) => item.trim()).filter(Boolean)
    }))
    .find((call) => call.packages.includes("listings"));
  if (!listingsCall || listingsCall.start < lstsetIndex) return content;
  const relatedOffsets = [listingsCall.start, ...settings.map((call) => call.index)];
  if (unconditionalTexCommandOffsets(preamble, relatedOffsets).size !== relatedOffsets.length) return content;

  const remainingPackages = listingsCall.packages.filter((name) => name !== "listings");
  const remainingDeclaration = remainingPackages.length
    ? `\\usepackage${listingsCall.options ? `[${listingsCall.options}]` : ""}{${remainingPackages.join(",")}}`
    : "";
  const withoutLateDeclaration = remainingDeclaration
    ? `${content.slice(0, listingsCall.start)}${remainingDeclaration}${content.slice(listingsCall.end)}`
    : removeDeclarationWithoutLeavingEmptyLine(content, listingsCall.start, listingsCall.end);
  const lineStart = Math.max(content.lastIndexOf("\n", lstsetIndex - 1), content.lastIndexOf("\r", lstsetIndex - 1)) + 1;
  const insertion = content.slice(lineStart, lstsetIndex).trim() ? lstsetIndex : lineStart;
  const declaration = `\\usepackage${listingsCall.options ? `[${listingsCall.options}]` : ""}{listings}\n`;
  return `${withoutLateDeclaration.slice(0, insertion)}${declaration}${withoutLateDeclaration.slice(insertion)}`;
}

export function restoreAbstractBeforeMaketitle(source, referenceSource) {
  const content = String(source ?? "");
  const reference = String(referenceSource ?? "");
  const abstractPattern = /\\begin\s*\{abstract\}[\s\S]*?\\end\s*\{abstract\}/;
  const titlePattern = /\\maketitle(?![A-Za-z@])/;
  const referenceMask = executableTexMask(reference);
  const generatedMask = executableTexMask(content);
  const referenceAbstract = abstractPattern.exec(referenceMask);
  const referenceTitle = titlePattern.exec(referenceMask);
  const generatedAbstract = abstractPattern.exec(generatedMask);
  const generatedTitle = titlePattern.exec(generatedMask);
  if (!referenceAbstract || !referenceTitle || !generatedAbstract || !generatedTitle) return content;
  if (referenceAbstract.index > referenceTitle.index || generatedAbstract.index < generatedTitle.index) return content;

  const abstractEnd = generatedAbstract.index + generatedAbstract[0].length;
  return `${content.slice(0, generatedTitle.index)}${content.slice(generatedAbstract.index, abstractEnd)}\n${content.slice(generatedTitle.index, generatedAbstract.index)}${content.slice(abstractEnd)}`;
}

export const mergeLyxColorPackageDeclarations = mergeLyxPackageDeclarations;

export async function inspectLyxExportMetadataTree(rootPath, options = {}) {
  const root = path.resolve(rootPath);
  const files = [];
  await visitTexFiles(root, async (target, relativePath) => {
    if (hasLyxExportMetadata(await readFile(target, "utf8"))) files.push(relativePath);
  }, options);
  return { files, count: files.length };
}

export async function stripLyxExportMetadataTree(rootPath, options = {}) {
  const root = path.resolve(rootPath);
  let changedFiles = 0;
  let removedLines = 0;
  await visitTexFiles(root, async (target) => {
    const original = await readFile(target, "utf8");
    const normalized = normalizeListingsPreambleOrder(mergeLyxPackageDeclarations(stripLyxExportMetadata(original)));
    if (normalized === original) return;
    await writeFile(target, normalized, "utf8");
    changedFiles += 1;
    removedLines += original.split(/\r\n|\n|\r/).length - normalized.split(/\r\n|\n|\r/).length;
  }, options);
  return { changedFiles, removedLines };
}
