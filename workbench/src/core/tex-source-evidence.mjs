import { canonicalFigureAlignment, canonicalGraphicsOptions, LEGACY_GROUPED_TEXT_DECLARATIONS, texCommandRequiredArity } from "./tex-syntax.mjs";
import { comparisonDocumentBody } from "./tex-lyx-serialization.mjs";

export function synchronizedTextEvidence(tex, referenceTex = null) {
  // A source-only guard for the normalization confirmation. Mathematical
  // content is checked separately by assessTexRoundTrip. Known LyX export
  // forms and text formatting can normalize; unknown macros remain visible.
  const formattingCommand = /^\\(?:emph|textbf|textit|textrm|textsf|texttt|textnormal|textsl|textsc|underline|normalfont|bfseries|itshape|upshape|rmfamily|sffamily|ttfamily|bf)$/;
  const textStyle = (word, offset, source) => formattingCommand.test(word)
    || (source[offset - 1] === "{" && LEGACY_GROUPED_TEXT_DECLARATIONS.has(word));
  const proseCommand = /^\\(?:part|chapter|section|subsection|subsubsection|paragraph|subparagraph|caption|footnote|title)\*?$/;
  const proseEvidence = (argument, command) => {
    if (/\n\s*\n/.test(argument)) return argument;
    // Preserve the explicit break in a plain title while ignoring source
    // wrapping around it. Grouping, macros and break options stay exact.
    if (command === "\\title" && argument.includes("\\\\") && /^\{(?:[^\\{}\[\]&%$#_^~]|\\\\)+\}$/.test(argument)) {
      return argument.replace(/[ \t\r\n]+/g, " ");
    }
    const withoutStyles = (value) => value.replace(/\\[A-Za-z@]+\*?/g, (word, offset) => textStyle(word, offset, value) ? "" : word);
    const unformatted = withoutStyles(argument);
    if (!unformatted.includes("\\")) return unformatted.replace(/[{}]/g, "").replace(/\s+/g, " ").trim();
    // Inside a caption, heading or footnote keep the exact reference, key,
    // notes and surrounding text. Only translate the formatting opener.
    // Unknown or complex macros still require byte-for-byte agreement.
    const plainReferences = /\\(?:cite|citep|citet|citealp|citeauthor|citeyear|nocite|ref|eqref|pageref|autoref|cref|Cref)\*?(?:\[[^\\{}\[\]]*\])*\{[^\\{}]*\}/g;
    if (withoutStyles(argument.replace(plainReferences, " ")).includes("\\")) return argument;
    return argument.replace(/\{(\\[A-Za-z@]+)\s+/g, (raw, word) =>
      LEGACY_GROUPED_TEXT_DECLARATIONS.has(word) ? LEGACY_GROUPED_TEXT_DECLARATIONS.get(word) + "{" : raw);
  };
  const literals = [];
  const sourceBody = comparisonDocumentBody(tex, referenceTex).replace(/\\begin\s*\{(verbatim\*?|lstlisting|minted)\}[\s\S]*?\\end\s*\{\1\}|\\verb\*?([^A-Za-z\s])[\s\S]*?\2/g, (literal) => {
    literals.push(literal);
    return " ";
  });
  const body = canonicalFigureAlignment(sourceBody)
    .replace(/\\begin\s*\{(math|displaymath|equation\*?|align\*?|alignat\*?|gather\*?|multline\*?|split|cases|matrix|pmatrix|bmatrix)\}[\s\S]*?\\end\s*\{\1\}/g, " ")
    .replace(/\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g, " ")
    .replace(/(?<!\\)\$\$[\s\S]*?(?<!\\)\$\$|(?<!\\)\$[^$]*(?<!\\)\$/g, " ");
  const opaqueCommands = [];
  const commandRanges = [];
  const commandPattern = /\\[A-Za-z@]+\*?|\\./g;
  for (let match = commandPattern.exec(body); match; match = commandPattern.exec(body)) {
    if (textStyle(match[0], match.index, body)) continue;
    const evidence = [match[0]];
    let cursor = commandPattern.lastIndex;
    let requiredCount = 0;
    const requiredLimit = texCommandRequiredArity(match[0]);
    while (cursor < body.length) {
      while (/\s/.test(body[cursor] || "")) cursor++;
      const open = body[cursor];
      if (open !== "{" && open !== "[") break;
      // A following standalone group is not an extra label/ref/etc. argument.
      // Unknown commands remain conservative because their arity is unknown.
      if (requiredLimit !== null && requiredCount >= requiredLimit) break;
      if (open === "{") requiredCount++;
      const close = open === "{" ? "}" : "]";
      const start = cursor++;
      let depth = 1;
      while (cursor < body.length && depth) {
        const character = body[cursor++];
        if (character === "\\") { cursor++; continue; }
        if (character === open) depth++;
        else if (character === close) depth--;
      }
      const argument = body.slice(start, cursor);
      // TeX treats ordinary line wrapping in prose arguments as spaces.
      // Unknown/nested macros and literal commands remain byte-sensitive;
      // mathematical and semantic-command checks are independent guards.
      evidence.push(open === "{" && /^\\(?:cite|citep|citet|citealp|citeauthor|citeyear|nocite)\*?$/.test(match[0])
        ? `{${argument.slice(1, -1).split(",").map((key) => key.trim()).join(",")}}`
        : proseCommand.test(match[0]) ? proseEvidence(argument, match[0]) : argument);
    }
    if (/^\\includegraphics\*?$/.test(match[0]) && requiredCount === 1) {
      const options = canonicalGraphicsOptions(match[0], evidence.slice(1, -1).map((option) => option.slice(1, -1)));
      if (options !== null) evidence.splice(0, evidence.length - 1, "\\includegraphics", ...(options ? [`[${options}]`] : []));
    }
    opaqueCommands.push(evidence);
    commandRanges.push({ start: match.index, end: cursor });
    commandPattern.lastIndex = cursor;
  }
  const textEvidence = (value) => value
    .replace(/\\[A-Za-z@]+\*?\s*/g, (command, offset) => {
      const word = command.trim();
      return textStyle(word, offset, value) ? "" : ` ${word} `;
    })
    .replace(/[{}]/g, "");
  const proseWords = (value) => textEvidence(value).match(/\\[A-Za-z@]+\*?|\\.|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) || [];
  const words = (value) => {
    const tokens = []; let cursor = 0;
    for (const [index, range] of commandRanges.entries()) {
      if (range.end > value.length) break;
      // Command arguments are checked above. Keep their relative position,
      // without gluing a nonprinting environment name/label to the next word
      // when LyX changes the line wrapping at that command boundary.
      tokens.push(...proseWords(value.slice(cursor, range.start)), ["command", index]);
      cursor = range.end;
    }
    tokens.push(...proseWords(value.slice(cursor)));
    return tokens;
  };
  // A blank line between prose paragraphs is meaningful. Blank lines next
  // to block commands are export layout; their structure is checked separately.
  const paragraphBreaks = [];
  const blockStart = /^\\(?:begin|end|part|chapter|section|subsection|subsubsection|paragraph|subparagraph|item|label|caption|includegraphics|appendix|bibliography|clearpage|newpage|tableofcontents)(?![A-Za-z@])/;
  const blockEnd = /\\(?:begin|end|part|chapter|section|subsection|subsubsection|paragraph|subparagraph|caption|label|includegraphics)\*?(?:\[[^\]]*\])?\s*\{[^\n]*\}\s*$|\\(?:appendix|clearpage|newpage|tableofcontents)\s*$/;
  for (const match of body.matchAll(/\n[\t ]*\n[\t \n]*/g)) {
    const before = body.slice(0, match.index).trimEnd();
    const after = body.slice(match.index + match[0].length).trimStart();
    if (commandRanges.some((range) => range.start <= match.index && range.end > match.index)) continue;
    if (!before || !after || blockStart.test(after) || blockEnd.test(before.slice(before.lastIndexOf("\n") + 1))) continue;
    paragraphBreaks.push(words(before).length);
  }
  return { opaqueCommands, tokens: words(body), literals, paragraphBreaks };
}
