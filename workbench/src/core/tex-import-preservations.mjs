function escaped(source, index) {
  let count = 0;
  while (source[--index] === "\\") count += 1;
  return count % 2 === 1;
}

function skipSpace(source, start) {
  let cursor = start;
  while (cursor < source.length) {
    if (/\s/.test(source[cursor])) cursor += 1;
    else if (source[cursor] === "%" && !escaped(source, cursor)) {
      while (cursor < source.length && source[cursor] !== "\n") cursor += 1;
    } else break;
  }
  return cursor;
}

function groupEnd(source, start, open, close) {
  if (source[start] !== open) return null;
  let depth = 0;
  let braces = 0;
  for (let cursor = start; cursor < source.length; cursor += 1) {
    const character = source[cursor];
    if (escaped(source, cursor)) continue;
    if (character === "%") {
      while (cursor < source.length && source[cursor] !== "\n") cursor += 1;
      continue;
    }
    // Braced optional text can contain a literal closing square bracket.
    if (open === "[") {
      if (character === "{") braces += 1;
      if (character === "}") braces -= 1;
      if (braces) continue;
    }
    if (character === open) depth += 1;
    if (character === close && --depth === 0) return cursor + 1;
  }
  return null;
}

// tex2lyx turns the source \cite spelling into \citet for natbib layouts.
// Preserve the exact command, arguments and notes rather than treating
// distinct citation commands as semantically interchangeable in validation.
export function preserveGenericCitations(sourceTex, requested = [], { native = false } = {}) {
  if (native) return requested;
  const source = String(sourceTex).replace(/\r\n?/g, "\n");
  const body = source.indexOf("\\begin{document}");
  if (body < 0) return requested;
  const preservedRanges = requested.map((fragment) => {
    const text = String(fragment.text || "").replace(/\r\n?/g, "\n");
    if (!text) return null;
    let start = Number.isInteger(fragment.startOffset) ? fragment.startOffset : source.indexOf(text);
    if (!Number.isInteger(fragment.startOffset) && Number.isInteger(fragment.startLine)) {
      let expected = 0;
      for (let line = 1; line < fragment.startLine; line += 1) { const next = source.indexOf("\n", expected); if (next < 0) break; expected = next + 1; }
      for (let match = source.indexOf(text); match >= 0; match = source.indexOf(text, match + text.length)) {
        if (Math.abs(match - expected) < Math.abs(start - expected)) start = match;
      }
    }
    return start >= 0 ? { start, end: start + text.length } : null;
  }).filter(Boolean);
  const automatic = [];
  for (let cursor = body; cursor < source.length; cursor += 1) {
    if (source[cursor] === "%" && !escaped(source, cursor)) {
      while (cursor < source.length && source[cursor] !== "\n") cursor += 1;
      continue;
    }
    if (source[cursor] !== "\\" || escaped(source, cursor)) continue;
    const verbatim = source.slice(cursor).match(/^\\begin\s*\{(verbatim\*?|lstlisting|minted)\}/);
    if (verbatim) {
      const end = source.indexOf(`\\end{${verbatim[1]}}`, cursor + verbatim[0].length);
      cursor = end < 0 ? source.length : end + `\\end{${verbatim[1]}}`.length - 1;
      continue;
    }
    const verb = source.slice(cursor).match(/^\\verb\*?([^A-Za-z\s])/);
    if (verb) {
      const end = source.indexOf(verb[1], cursor + verb[0].length);
      cursor = end < 0 ? source.length : end;
      continue;
    }
    const command = source.slice(cursor).match(/^\\cite(?![A-Za-z@])\*?/);
    if (!command) continue;
    let end = skipSpace(source, cursor + command[0].length);
    while (source[end] === "[") {
      const next = groupEnd(source, end, "[", "]");
      if (!next) break;
      end = skipSpace(source, next);
    }
    const final = groupEnd(source, end, "{", "}");
    if (!final) continue;
    const text = source.slice(cursor, final);
    if (!preservedRanges.some((range) => range.start <= cursor && range.end >= final)) {
      automatic.push({ reviewId: `source-citation-${automatic.length + 1}`, text, startOffset: cursor, startLine: source.slice(0, cursor).split("\n").length });
    }
    cursor = final - 1;
  }
  return [...requested, ...automatic];
}
