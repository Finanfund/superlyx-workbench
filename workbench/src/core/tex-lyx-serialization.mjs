import { documentBody, stripTexComments } from "./tex-syntax.mjs";
import { executableTexMask, unconditionalTexCommandOffsets } from "./tex-source-preservation.mjs";

const STANDARD_CLASS = /^\\documentclass(?:\[[a-zA-Z0-9, ]+\])?\{(?:article|report|book)\}$/;
const STANDARD_EXPORT_LINE = /^\\(?:usepackage\[utf8\]\{inputenc\}|makeat(?:letter|other))$/;
const TABLE_PACKAGE = /^\\usepackage\{(?:booktabs|graphicx)\}$/;
const TABLE_ALIAS = String.raw`\providecommand{\tabularnewline}{\\}`;
const QUOTE_DEFAULT = String.raw`\DeclareTextSymbolDefault{\textquotedbl}{T1}`;
const LISTINGS_PREAMBLE_LINE = /^\\(?:usepackage\{(?:xcolor|listings)\}|lstset\{(?:basicstyle=\\ttfamily(?:,stringstyle=\\color\{[a-zA-Z]+\})?|stringstyle=\\color\{[a-zA-Z]+\})\})$/;
const LISTINGS_NAME = String.raw`\renewcommand{\lstlistingname}{\protect\inputencoding{latin9}Listing}`;
const STANDARD_TABLE_COMMAND = /^\\(?:begin|end|centering|includegraphics|caption|label|ref|cite|bibitem|linewidth|columnwidth|textwidth|toprule|midrule|bottomrule|tabularnewline)$/;
const STANDARD_TABLE_ENVIRONMENT = /^(?:table\*?|figure\*?|tabular|thebibliography)$/;

function supportedDocument(source, allowedLine, generatedLine) {
  const mask = executableTexMask(source);
  const start = /\\begin\{document\}/.exec(mask);
  const end = [...mask.matchAll(/\\end\{document\}/g)].at(-1);
  if (!start || !end || end.index < start.index) return null;
  const preamble = source.slice(0, start.index);
  const lines = stripTexComments(preamble).split("\n").map((line) => line.trim()).filter(Boolean);
  if (!STANDARD_CLASS.test(lines[0])
    || !lines.slice(1).every((line) => STANDARD_EXPORT_LINE.test(line) || allowedLine(line) || generatedLine(line))) return null;
  const bodyStart = start.index + start[0].length;
  const body = source.slice(bodyStart, end.index);
  const bodyMask = mask.slice(bodyStart, end.index);
  if (bodyMask.includes("^^")) return null;
  const settings = lines.filter((line) => !STANDARD_EXPORT_LINE.test(line) && !generatedLine(line)).join("\n");
  return { preamble, lines, settings, bodyStart, body, bodyMask };
}

const isTableAlias = (line) => line === TABLE_ALIAS;
const tablePackage = (line) => TABLE_PACKAGE.test(line);

function normalizeSimpleTableRows(source, reference) {
  if (!source.includes(TABLE_ALIAS)) return source;
  const document = supportedDocument(source, tablePackage, isTableAlias);
  const other = supportedDocument(reference, tablePackage, isTableAlias);
  if (!document || document.lines.filter(isTableAlias).length !== 1 || document.settings !== other?.settings) return source;
  // Limit equivalence to standard table/figure markup. Other commands or
  // environments can locally change the meaning of row breaks.
  for (const mask of [document.bodyMask, other.bodyMask]) {
    const commands = [...mask.matchAll(/\\(?:[A-Za-z@]+|[^\r\n])/g)];
    const environments = [...mask.matchAll(/\\(?:begin|end)(?![A-Za-z@])(?:\s*\{([^{}]+)\})?/g)];
    if (commands.some(([command]) => !STANDARD_TABLE_COMMAND.test(command))
      || environments.some(([, environment]) => !STANDARD_TABLE_ENVIRONMENT.test(environment))) return source;
  }
  const { body, bodyMask, bodyStart } = document;
  const tables = [...bodyMask.matchAll(/\\begin\{tabular\}\{([lcr]+)\}([\s\S]*?)\\end\{tabular\}/g)];
  const offsets = unconditionalTexCommandOffsets(bodyMask, tables.map((table) => table.index));
  for (const table of tables.reverse()) {
    const [raw, columns, contents] = table;
    const end = table.index + raw.length;
    if (!offsets.has(table.index) || body.slice(table.index, end) !== raw) continue;
    // In an ordinary l/c/r tabular, both commands end a row. Scope this
    // to complete simple rows, keeping custom columns, cells and options exact.
    const withoutRules = contents.replace(/\\(?:toprule|midrule|bottomrule)(?![A-Za-z@])/g, "");
    const rows = withoutRules.split(/\\tabularnewline(?![A-Za-z@])/);
    if (rows.length < 2 || rows.at(-1).trim() || rows.slice(0, -1).some((row) =>
      /[\\{}$%#^~]/.test(row) || /^\s*[\[*]/.test(row) || row.split("&").length !== columns.length)) continue;
    const normalized = raw.replace(/\\tabularnewline(?![A-Za-z@])/g, "\\\\");
    source = source.slice(0, bodyStart + table.index) + normalized + source.slice(bodyStart + end);
  }
  return source;
}

const listingSettings = (line) => LISTINGS_PREAMBLE_LINE.test(line);
const listingGeneratedLine = (line) => line === QUOTE_DEFAULT || line === LISTINGS_NAME;

function asciiListingWrapper(source, reference = null) {
  if (!source.includes(LISTINGS_NAME)) return null;
  const document = supportedDocument(source, listingSettings, listingGeneratedLine);
  if (!document || document.lines.filter((line) => line === LISTINGS_NAME).length !== 1
    || !document.lines.includes("\\usepackage[utf8]{inputenc}") || !document.lines.includes("\\usepackage{listings}")
    || (reference !== null && document.settings !== supportedDocument(reference, listingSettings, listingGeneratedLine)?.settings)) return null;
  const { body, bodyMask } = document;
  const wrapper = /(\\bgroup\\inputencoding\{latin9\}(\r?\n))(\\begin\{lstlisting\}(?:\[language=[A-Za-z][A-Za-z0-9]*\])?\r?\n[\s\S]*?^\\end\{lstlisting\})(\r?\n\\leavevmode\\egroup)/m.exec(body);
  if (!wrapper) return null;
  const [raw, opening, newline, literal, closing] = wrapper;
  const end = wrapper.index + raw.length;
  const before = body.slice(0, wrapper.index);
  // The closing command changes TeX's current mode. Require the proven
  // layout: a final block listing immediately after ordinary prose.
  if (/[\\{}%$#^~]/.test(before) || !/\S[ \t]+$/.test(before) || /\S/.test(body.slice(end))
    || /[^\x09\x0A\x0D\x20-\x7E]|\^\^/.test(literal)) return null;
  const wrapperMask = bodyMask.slice(wrapper.index, end);
  if (!wrapperMask.startsWith(opening) || !wrapperMask.endsWith(closing)
    || wrapperMask.slice(opening.length, -closing.length).trim()) return null;
  const start = document.bodyStart + wrapper.index;
  return { preamble: document.preamble, lines: document.lines, literal, unwrapped: source.slice(0, start) + newline + literal + source.slice(document.bodyStart + end) };
}

export function comparisonDocumentBody(source, reference = null) {
  source = String(source ?? "");
  if (reference === null) return documentBody(source);
  const listing = asciiListingWrapper(source, reference);
  return documentBody(normalizeSimpleTableRows(listing?.unwrapped ?? source, reference));
}

export function prepareLyxListingsForParser(source) {
  const listing = asciiListingWrapper(source);
  if (!listing?.literal.includes('"')) return source;
  const quoteIndex = listing.lines.indexOf(QUOTE_DEFAULT);
  if (quoteIndex < 1 || listing.lines[quoteIndex - 1] !== "\\makeatletter"
    || listing.lines.at(-2) !== "\\makeatother" || listing.lines.at(-1) !== LISTINGS_NAME) return source;
  const quote = /^[ \t]*\\DeclareTextSymbolDefault\{\\textquotedbl\}\{T1\}[ \t]*\r?\n(?:[ \t]*\r?\n)?/gm;
  const name = /^[ \t]*\\renewcommand\{\\lstlistingname\}\{\\protect\\inputencoding\{latin9\}Listing\}[ \t]*\r?\n(?:[ \t]*\r?\n)?/gm;
  if ([...listing.preamble.matchAll(quote)].length !== 1 || [...listing.preamble.matchAll(name)].length !== 1) return source;
  // tex2lyx otherwise preserves the wrapper as ERT and changes the user
  // preamble when importing the generated declarations. LyX regenerates them.
  return listing.preamble.replace(quote, "").replace(name, "") + listing.unwrapped.slice(listing.preamble.length);
}
