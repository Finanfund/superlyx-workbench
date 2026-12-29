import { executableTexMask, expandVerifiedEquationAliases, unconditionalTexCommandOffsets } from "./tex-source-preservation.mjs";

// The token and source checks must recognize exactly the same local text
// declarations. A bare font switch outside a group is not a wrapper.
export const LEGACY_GROUPED_TEXT_DECLARATIONS = new Map([
  ["\\bf", "\\textbf"], ["\\it", "\\textit"], ["\\rm", "\\textrm"], ["\\sf", "\\textsf"], ["\\tt", "\\texttt"]
]);

export const TEX_SEMANTIC_COMMANDS = new Set([
  "part", "chapter", "section", "subsection", "subsubsection", "paragraph", "subparagraph",
  "label", "ref", "eqref", "pageref", "autoref", "cref", "Cref",
  "cite", "citep", "citet", "citealp", "citeauthor", "citeyear", "nocite",
  "footnote", "caption", "includegraphics", "item", "bibliography", "addbibresource", "bibitem",
  "appendix", "frontmatter", "mainmatter", "backmatter", "maketitle", "tableofcontents",
  "listoffigures", "listoftables", "input", "include", "includeonly", "printbibliography",
  "clearpage", "cleardoublepage", "newpage", "pagebreak", "linebreak", "newline"
]);
const NO_REQUIRED_ARGUMENT = new Set([
  "item", "appendix", "frontmatter", "mainmatter", "backmatter", "maketitle", "tableofcontents",
  "listoffigures", "listoftables", "printbibliography", "clearpage", "cleardoublepage", "newpage", "pagebreak", "linebreak", "newline"
]);
const ARITY = new Map([
  ...["begin", "end"].map((name) => [name, 1]),
  ...[...TEX_SEMANTIC_COMMANDS].map((name) => [name, NO_REQUIRED_ARGUMENT.has(name) ? 0 : 1])
]);
const VERBATIM_ENVIRONMENTS = new Set(["verbatim", "verbatim*", "lstlisting", "minted"]);

export function texCommandRequiredArity(name) {
  return ARITY.get(name.replace(/^\\|\*$/g, "")) ?? null;
}

const GRAPHICS_DIMENSION = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:bp|cc|cm|dd|em|ex|in|mm|pc|pt|sp)$/;
const GRAPHICS_RELATIVE_DIMENSION = /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+))?\\(?:columnwidth|linewidth|textwidth|textheight|paperwidth|paperheight)$/;
const GRAPHICS_TRIM_LENGTH = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:bp|cc|cm|dd|em|ex|in|mm|pc|pt|sp)?$/;

function graphicsLeadingZero(value) {
  return value.replace(/^([+-]?)\./, (_match, sign) => `${sign}0.`);
}

// These graphicx settings assign independent, literal values once. Keep the
// original form for other keys, repeated assignments and legacy two-option
// syntax, which may be order-dependent (e.g. angle with width or scale).
export function canonicalGraphicsOptions(name, options) {
  if (options.length > 1) return null;
  const values = new Map();
  if (options[0]?.trim()) {
    for (const item of options[0].split(",")) {
      const [key, rawValue, extra] = item.split("=").map((part) => part.trim());
      if (values.has(key) || extra !== undefined) return null;
      const value = rawValue?.replace(/^\{([^{}]*)\}$/, "$1");
      if (key === "clip" || key === "keepaspectratio") {
        if (value !== undefined && !/^(?:true|false)$/i.test(value)) return null;
        values.set(key, value?.toLowerCase() || "true");
      } else if ((key === "width" || key === "height") && value
        && (GRAPHICS_DIMENSION.test(value) || GRAPHICS_RELATIVE_DIMENSION.test(value))) {
        values.set(key, graphicsLeadingZero(value));
      } else if (key === "trim" && value) {
        const lengths = value.split(/\s+/);
        if (lengths.length !== 4 || !lengths.every((length) => GRAPHICS_TRIM_LENGTH.test(length))) return null;
        values.set(key, lengths.map(graphicsLeadingZero).join(" "));
      } else if (key === "page" && /^[1-9]\d*$/.test(value || "")) {
        values.set(key, value);
      } else {
        return null;
      }
    }
  }
  if (name.endsWith("*") && !values.has("clip")) values.set("clip", "true");
  return [...values.keys()].sort().map((key) => `${key}=${values.get(key)}`).join(",");
}

const LEADING_FIGURE_ALIGNMENT = /(\\begin\s*\{figure\*?\}(?:\s*\[[!htbpH]+\])?\s*)(\\(?:centering|raggedleft|raggedright))(?![A-Za-z@])(?:\{\})?(?:\s*\2(?![A-Za-z@])(?:\{\})?)*/g;

export function canonicalFigureAlignment(source) {
  if (!/\\(?:centering|raggedleft|raggedright)\b/.test(source)) return source;
  const mask = executableTexMask(source);
  const edits = [...mask.matchAll(LEADING_FIGURE_ALIGNMENT)].filter(([text, prefix, command]) => text !== prefix + command);
  const offsets = unconditionalTexCommandOffsets(mask, edits.map((edit) => edit.index));
  for (const edit of edits.reverse()) {
    const [text, prefix, command] = edit;
    const { index } = edit;
    const end = index + text.length;
    if (offsets.has(index) && source.slice(index, end) === text) {
      // An empty terminator and identical declarations before any figure
      // contents do not change the alignment or its scope.
      source = `${source.slice(0, index)}${prefix}${command} ${source.slice(end)}`;
    }
  }
  return source;
}

export function commandIsEscaped(source, index) {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && source[cursor] === "\\"; cursor -= 1) slashes += 1;
  return slashes % 2 === 1;
}

export function stripTexComments(value) {
  const source = String(value || "").replace(/\r\n?/g, "\n");
  let output = "";
  for (let index = 0; index < source.length;) {
    const begin = source.slice(index).match(/^\\begin\s*\{([^{}]+)\}/);
    if (begin && VERBATIM_ENVIRONMENTS.has(begin[1])) {
      const endPattern = new RegExp(`\\\\end\\s*\\{${begin[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\}`);
      const tail = source.slice(index + begin[0].length);
      const end = tail.match(endPattern);
      const length = begin[0].length + (end ? end.index + end[0].length : tail.length);
      output += source.slice(index, index + length);
      index += length;
      continue;
    }
    // Inline literal percent signs do not start TeX comments either.
    const verb = source.slice(index).match(/^\\verb\*?([^A-Za-z\s])/);
    if (verb) {
      const end = source.indexOf(verb[1], index + verb[0].length);
      const stop = end < 0 ? source.length : end + 1;
      output += source.slice(index, stop);
      index = stop;
      continue;
    }
    if (source[index] === "%" && !commandIsEscaped(source, index)) {
      while (index < source.length && source[index] !== "\n") index += 1;
      if (source[index] === "\n") index += 1;
      // A real blank line after a comment still ends the paragraph in TeX.
      // Removing the comment's endline must not turn that blank line into
      // ordinary wrapping (notably when LyX moves a comment to the line end).
      if (/^[\t ]*\n/.test(source.slice(index)) && !output.endsWith("\n")) output += "\n";
      continue;
    }
    output += source[index++];
  }
  return output;
}

export function documentBody(value) {
  const source = stripTexComments(expandVerifiedEquationAliases(value).tex);
  const begin = /\\begin\s*\{document\}/.exec(source);
  if (!begin) return source;
  const start = begin.index + begin[0].length;
  const end = [...source.matchAll(/\\end\s*\{document\}/g)].findLast((match) => match.index >= start);
  return source.slice(start, end ? end.index : source.length);
}
