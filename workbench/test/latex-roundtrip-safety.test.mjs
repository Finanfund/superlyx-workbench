import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  auditLatexFixedPointStability,
  auditLatexRoundtripSafety,
  auditLyxRoundtripSafety,
  auditProjectLatexRoundtripSafety
} from "../src/core/latex-roundtrip-safety.mjs";

test("fixed-point audit blocks recursive comments, blank lines, and graphics rewrites", () => {
  const stable = String.raw`Text
% comment
\includegraphics{figure.pdf}
`;
  assert.equal(auditLatexFixedPointStability(stable, stable.replace("Text", "Text ")).compliant, true);

  const commentDrift = auditLatexFixedPointStability(stable, stable.replace("% comment", "% comment\n%dummy"));
  assert.equal(commentDrift.compliant, false);
  assert.equal(commentDrift.issues.some((item) => item.code === "LATEX_COMMENT_FIXED_POINT_DRIFT"), true);

  const blankDrift = auditLatexFixedPointStability(stable, stable.replace("Text\n", "Text\n\n"));
  assert.equal(blankDrift.issues.some((item) => item.code === "LATEX_SERIALIZATION_FIXED_POINT_DRIFT"), true);

  const graphicsDrift = auditLatexFixedPointStability(stable, stable.replace("figure.pdf", "figure"));
  assert.equal(graphicsDrift.issues.some((item) => item.code === "LATEX_GRAPHICS_FIXED_POINT_DRIFT"), true);
});

test("fixed-point audit accepts known LyX boilerplate and aligned serialization noise", () => {
  const first = String.raw`\begin{aligned}
a &= b \\
%
c &= d
\end{aligned}
`;
  const second = String.raw`%%%%%%%%%%%%%%%%%%%%%%%%%%%%%% LyX specific LaTeX commands.
\DeclareTextSymbolDefault{\textquotedbl}{T1}
\begin{aligned} a &= b \\ c &= d \end{aligned}
`;
  assert.equal(auditLatexFixedPointStability(first, second).compliant, true);
  assert.equal(auditLatexFixedPointStability(first, second.replace("c &= d", "c &= e")).compliant, false);
});

test("fixed-point audit detects literal whitespace changes even inside aligned examples", () => {
  const source = String.raw`\begin{verbatim}
\begin{aligned}a  b\end{aligned}
\end{verbatim}
Inline \verb|fixed  spaces|.
`;
  assert.equal(auditLatexFixedPointStability(source, source.replace(/\n/g, "\r\n")).compliant, true);
  for (const changed of [source.replace("a  b", "a b"), source.replace("fixed  spaces", "fixed spaces")]) {
    const audit = auditLatexFixedPointStability(source, changed);
    assert.equal(audit.compliant, false);
    assert.ok(audit.issues.some((issue) => issue.code === "LATEX_LITERAL_FIXED_POINT_DRIFT"));
  }
});

test("fixed-point audit keeps paragraph breaks and attributes graphics drift only to executable references", () => {
  const paragraphs = "First paragraph.\n%\n\nSecond paragraph.\n";
  assert.equal(auditLatexFixedPointStability(paragraphs, paragraphs.replace("%\n\n", "\n")).compliant, true);
  assert.equal(auditLatexFixedPointStability(paragraphs, paragraphs.replace("%\n\n", "")).compliant, false);

  const source = String.raw`% commented \includegraphics{example.pdf}
Inline \verb|% literal \includegraphics{sample.pdf}|.
\includegraphics*{figure.pdf}`;
  const issueCodes = (changed) => auditLatexFixedPointStability(source, changed).issues.map((issue) => issue.code);
  const commentCodes = issueCodes(source.replace("example.pdf", "example.png"));
  assert.ok(commentCodes.includes("LATEX_COMMENT_FIXED_POINT_DRIFT"));
  assert.ok(!commentCodes.includes("LATEX_GRAPHICS_FIXED_POINT_DRIFT"));
  const literalCodes = issueCodes(source.replace("sample.pdf", "sample.png"));
  assert.ok(literalCodes.includes("LATEX_LITERAL_FIXED_POINT_DRIFT"));
  assert.ok(!literalCodes.includes("LATEX_COMMENT_FIXED_POINT_DRIFT"));
  assert.ok(!literalCodes.includes("LATEX_GRAPHICS_FIXED_POINT_DRIFT"));
  assert.ok(issueCodes(source.replace("figure.pdf", "figure.png")).includes("LATEX_GRAPHICS_FIXED_POINT_DRIFT"));
});

test("TeX comment commands remain evidence and are never destructively sanitized", () => {
  const source = String.raw`\section{Active} % \citep{Key} and $\theta_{\rm obs}$
100\% active
\begin{verbatim}
% \theta stays literal
\end{verbatim}
`;
  const result = auditLatexRoundtripSafety(source, { referenceTex: source });
  assert.equal(result.compliant, true);
  assert.match(source, /% \\citep\{Key\} and \$\\theta_\{\\rm obs\}\$/);
});

test("LyX Note comments retain raw backslash controls but reject textbackslash cascades", () => {
  const source = String.raw`#LyX 2.5 created this file
\begin_layout Standard
outside textbackslash remains evidence
\begin_inset Note Comment
status open
\begin_layout Plain Layout
value
\backslash
theta
\end_layout
\end_inset
\end_layout
`;
  assert.equal(auditLyxRoundtripSafety(source).compliant, true);
  assert.equal(auditLyxRoundtripSafety(source.replace("theta", "textbackslash theta")).compliant, false);
});

test("round-trip audit allows one intentional command but blocks cascades and amplification", () => {
  assert.equal(auditLatexRoundtripSafety(String.raw`One \textbackslash glyph.`).compliant, true);
  const cascade = auditLatexRoundtripSafety(String.raw`% bad \textbackslash textbackslash \textbackslash\$`);
  assert.equal(cascade.compliant, false);
  assert.equal(cascade.issues.some((item) => item.code === "LATEX_BACKSLASH_ESCAPE_CASCADE"), true);
  const amplified = auditLatexRoundtripSafety(String.raw`One \textbackslash glyph. Two \textbackslash glyphs.`, {
    referenceTex: String.raw`One \textbackslash glyph.`
  });
  assert.equal(amplified.issues.some((item) => item.code === "LATEX_BACKSLASH_ESCAPE_AMPLIFIED"), true);
});

test("project audit scans all authoring TeX sources and ignores sync history", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "latex-roundtrip-safety-"));
  try {
    await mkdir(path.join(root, ".overleaf-sync"), { recursive: true });
    await writeFile(path.join(root, "main.tex"), String.raw`% bad \textbackslash textbackslash`, "utf8");
    await writeFile(path.join(root, ".overleaf-sync", "old.tex"), String.raw`% ignored \textbackslash textbackslash`, "utf8");
    const audit = await auditProjectLatexRoundtripSafety(root);
    assert.equal(audit.compliant, false);
    assert.deepEqual(audit.files, ["main.tex"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
