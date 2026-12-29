import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { executableTexMask } from "./tex-source-preservation.mjs";

// Scan the TeX that LyX actually exports, not the editor's serialized document.
// Ordinary LyX comments become % lines. Printed verbatim examples still count.
const chinese = /[\p{Script=Han}\u3000-\u303f\ufe30-\ufe4f\uff01-\uff60\uffe0-\uffe6]/u;
const cjk = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const cjkPackage = /\\(?:documentclass|usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{(?:ctex[^},]*|[^}]*(?:\bctex\b|\bxeCJK\b|\bluatexja\b)[^}]*)\}/i;
const legacyCjk = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{[^}]*\bCJK(?:utf8)?\b[^}]*\}|\\begin\s*\{CJK\*?\}/;

export function activePreviewTex(source) {
  const text = source.replace(/\r/g, "\n");
  const tokens = /%[^\n]*|\\(?:begin\s*\{(?:comment|verbatim\*?|lstlisting|minted)\}|end\s*\{document\}|verb\*?(?=[^a-zA-Z\s])|[a-zA-Z@]+|[^\n])/g;
  const parts = [];
  // Retain source offsets for preview-only preamble changes.
  const hide = (end) => {
    parts.push(text.slice(start, end).replace(/[^\n]/g, " "));
    start = end;
  };
  let start = 0;
  let skipped = 0;
  let match;
  while ((match = tokens.exec(text))) {
    const command = match[0];
    if (skipped) {
      if (command.startsWith("\\if")) skipped++;
      if (command === "\\fi" || (command === "\\else" && skipped === 1)) skipped--;
      if (!skipped) hide(tokens.lastIndex);
      continue;
    }
    if ((command.startsWith("\\end") && command.endsWith("}")) || command === "\\endinput") {
      parts.push(text.slice(start, match.index));
      return parts.join("");
    }
    if (command.startsWith("\\begin")) {
      const env = command.match(/\{([^}]+)\}/)?.[1];
      if (!env) continue;
      const end = "\\end{" + env + "}";
      const at = text.indexOf(end, tokens.lastIndex);
      if (at < 0) continue;
      tokens.lastIndex = at + end.length;
      if (env !== "comment") continue;
    } else if (command === "\\verb" || command === "\\verb*") {
      const delimiter = text[tokens.lastIndex];
      const end = text.indexOf(delimiter, tokens.lastIndex + 1);
      if (end >= 0) tokens.lastIndex = end + 1;
      continue;
    } else if (command === "\\iffalse") {
      skipped = 1;
    } else if (!command.startsWith("%")) {
      continue;
    }
    parts.push(text.slice(start, match.index));
    start = match.index;
    if (!skipped) hide(tokens.lastIndex);
  }
  if (!skipped) parts.push(text.slice(start));
  return parts.join("");
}

// Keep the LyX export and the published source intact. Only the temporary
// preview uses these substitutions. Preserve line numbering for SyncTeX.
export function withPreviewCjk(source, language, { adaptive = false } = {}) {
  const mask = executableTexMask(activePreviewTex(source));
  const edits = [];
  const legacy = /\\usepackage\s*\{CJKutf8\}/.exec(mask);
  if (legacy) {
    const wrappers = [...mask.matchAll(/\\begin\s*\{CJK\*?\}\s*\{UTF8\}\s*\{\s*\}|\\end\s*\{CJK\*?\}/g)];
    const opens = [...mask.matchAll(/\\begin\s*\{CJK\*?\}/g)].length;
    if (opens && wrappers.length === 2 * opens && wrappers.filter(m => m[0].startsWith("\\begin")).length === opens) {
      edits.push({ at: legacy.index, length: legacy[0].length, value: "" });
      for (const wrapper of wrappers) {
        edits.push({ at: wrapper.index, length: wrapper[0].length,
          value: wrapper[0].startsWith("\\begin") ? "\\begingroup" : "\\endgroup" });
      }
    }
  }
  if (language.needsCjk || (edits.length && !cjkPackage.test(mask))) {
    const at = mask.search(/\\begin\s*\{document\}/);
    if (at < 0) throw new Error("Generated TeX has no document body marker for preview CJK support.");
    // Keep the class's text and math metrics when adding CJK support.
    // fontspec normally changes both. Never replace a custom Latin family.
    const preamble = mask.slice(0, at);
    const standardClass = /\\documentclass\s*(?:\[[^\]]*\]\s*)?\{(?:article|report|book|revtex4(?:-[12])?|aastex[\d.]*)\}/.test(preamble);
    const t1 = /\\(?:usepackage|RequirePackage)\s*\[T1\]\s*\{fontenc\}/.test(preamble);
    const customFonts = /\\(?:setmainfont|setsansfont|setmathfont|fontfamily|rmdefault|familydefault)\b|\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{[^}]*(?:fontspec|unicode-math|lmodern|newtx|newpx|mathptmx|times|libertin|palatino|mathpazo|utopia|fourier|tgtermes|kpfonts|stix|ebgaramond|pxfonts|txfonts)/i.test(preamble);
    const preserve = adaptive && standardClass && t1 && !customFonts;
    const compatibility = (adaptive ? "\\PassOptionsToPackage{no-math}{fontspec}" : "")
      + "\\usepackage[UTF8,scheme=plain,fontset=fandol]{ctex}"
      + (preserve ? "\\renewcommand{\\encodingdefault}{T1}\\renewcommand{\\rmdefault}{cmr}\\normalfont" : "");
    edits.push({ at, length: 0, value: compatibility });
  }
  for (const { at, length, value } of edits.sort((a, b) => b.at - a.at)) {
    const lines = source.slice(at, at + length).replace(/[^\r\n]/g, "");
    source = source.slice(0, at) + value + lines + source.slice(at + length);
  }
  return source;
}

// Follow only literal, project-local TeX inputs. Unreferenced drafts and any
// stale rendered TeX in another cache must not influence engine selection.
export async function inspectPreviewSource(root, rootTexFile) {
  const base = await realpath(root);
  const pending = [rootTexFile];
  const inside = (p) => {
    const relative = path.relative(base, p);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };
  const visited = new Set();
  let hasChinese = false, needsUnicode = false, hasCjk = false, supportsCjk = false, requiresXe = false;
  while (pending.length) {
    const name = pending.pop();
    const file = path.resolve(base, name);
    if (!inside(file)) throw new Error("TeX input outside project");
    let resolved;
    try {
      resolved = await realpath(file);
    } catch (error) {
      if (error.code === "ENOENT" && name !== rootTexFile) continue;
      throw error;
    }
    if (!inside(resolved)) throw new Error("TeX input outside project");
    if (visited.has(resolved)) continue;
    visited.add(resolved);
    const active = activePreviewTex(await readFile(resolved, "utf8"));
    hasChinese ||= chinese.test(active);
    hasCjk ||= hasChinese || cjk.test(active);
    needsUnicode ||= /[^\x00-\x7f]/.test(active);
    const mask = executableTexMask(active);
    // AASTeX's active punctuation breaks luatexja. Respect explicit XeTeX
    // dependencies too. Otherwise LuaTeX best retains pdfTeX's math metrics.
    requiresXe ||= /\\documentclass\s*(?:\[[^\]]*\]\s*)?\{aastex[^}]*\}|\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{[^}]*\b(?:xeCJK|xltxtra|xunicode)\b[^}]*\}/i.test(mask);
    supportsCjk ||= cjkPackage.test(mask) || legacyCjk.test(mask);
    for (const part of mask.matchAll(/\\(?:input|include|subfile)(?![a-zA-Z@])\s*(?:\{([^{}\\\n]+)\}|([^\s{}\\%]+))/g)) {
      const input = (part[1] || part[2]).trim();
      if (!input || path.isAbsolute(input) || input.includes(":")) continue;
      const relative = path.join(path.dirname(rootTexFile), path.extname(input) ? input : input + ".tex");
      if (!inside(path.resolve(base, relative))) continue;
      pending.push(relative);
    }
  }
  const engine = needsUnicode ? (requiresXe ? "xelatex" : "lualatex") : "pdflatex";
  return { hasChinese, engine, needsCjk: hasCjk && !supportsCjk };
}
