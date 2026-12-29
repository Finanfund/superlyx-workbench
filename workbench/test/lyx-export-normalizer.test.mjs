import assert from "node:assert/strict";
import test from "node:test";
import { mergeLyxPackageDeclarations, normalizeListingsPreambleOrder, removeUnusedGeneratedCprotect, restoreAbstractBeforeMaketitle, stripLyxExportMetadata } from "../src/core/lyx-export-normalizer.mjs";

test("generated LyX preamble comments do not accumulate when duplicate declarations are removed", () => {
  const first = "\\documentclass{article}\n\n%%%%%%%%%%%%%%%%%%%%%%%%%%%%%% LyX specific LaTeX commands.\n%% Because html converters don't know tabularnewline\n\n\n\\providecommand{\\tabularnewline}{\\\\}\n\\begin{document}\n% user comment\nText\n\\end{document}\n";
  const second = first.replace("\\providecommand", "%%%%%%%%%%%%%%%%%%%%%%%%%%%%%% LyX specific LaTeX commands.\n%% Because html converters don't know tabularnewline\n\n\\providecommand");
  assert.equal(stripLyxExportMetadata(first), stripLyxExportMetadata(second));
  assert.match(stripLyxExportMetadata(first), /\\providecommand\{\\tabularnewline\}/);
  assert.match(stripLyxExportMetadata(first), /% user comment/);
  const bodyComment = first.replace("% user comment", "%% Because html converters don't know tabularnewline");
  assert.match(stripLyxExportMetadata(bodyComment), /%% Because html converters don't know tabularnewline/);
  const quoteDeclaration = "\\documentclass{article}\n\n\\DeclareTextSymbolDefault{\\textquotedbl}{T1}\n\\begin{document}Text.\\end{document}";
  assert.equal(stripLyxExportMetadata(quoteDeclaration), stripLyxExportMetadata(quoteDeclaration.replace("\n\n\\Declare", "\n\n\n\n\\Declare")));
});

test("LyX export merges automatic xcolor with preserved color package options", () => {
  const exported = String.raw`\documentclass{article}
\usepackage{xcolor}
\usepackage{graphicx}
\usepackage{amsfonts}\usepackage[usenames]{color}
\usepackage[pdftex]{graphicx}
\usepackage{amsmath,amssymb}
\usepackage{amsmath}
\usepackage{enumitem}
\usepackage{enumerate}
\usepackage{enumitem}
\begin{document}Text.\end{document}`;
  const normalized = mergeLyxPackageDeclarations(exported);
  assert.match(normalized, /\\usepackage\[usenames\]\{xcolor\}/);
  assert.doesNotMatch(normalized, /\\usepackage(?:\[[^\]]*\])?\{color\}/);
  assert.match(normalized, /\\usepackage\{amsfonts\}/);
  assert.equal((normalized.match(/\\usepackage\[pdftex\]\{graphicx\}/g) || []).length, 1);
  assert.equal((normalized.match(/\\usepackage\{amsmath\}/g) || []).length, 1);
  assert.equal((normalized.match(/\\usepackage\{amssymb\}/g) || []).length, 1);
  assert.equal((normalized.match(/\\usepackage\{enumitem\}/g) || []).length, 1);
  assert.ok(normalized.indexOf("\\usepackage{enumerate}") < normalized.indexOf("\\usepackage{enumitem}"));
});

test("LyX export leaves a single color package declaration unchanged", () => {
  const exported = String.raw`\documentclass{article}
\usepackage[dvipsnames]{xcolor}
\begin{document}Text.\end{document}`;
  assert.equal(mergeLyxPackageDeclarations(exported), exported);
});

test("commented package examples cannot absorb an active package declaration", () => {
  const exported = String.raw`\documentclass{article}
\usepackage[breaklinks=true,colorlinks=true]{hyperref}
\hypersetup{linkcolor=blue}
%\usepackage[hidelinks]{hyperref}
\begin{document}Text.\end{document}`;
  assert.equal(mergeLyxPackageDeclarations(exported), exported);
});

test("package declarations stay in their branches, arguments and groups", () => {
  const wrap = (preamble) => `\\documentclass{article}\n${preamble}\n\\begin{document}Text.\\end{document}`;
  const conditional = wrap(String.raw`\iftrue
\usepackage[demo]{graphicx}
\else
\usepackage{graphicx}
\fi`);
  assert.equal(mergeLyxPackageDeclarations(conditional), conditional);
  const scoped = wrap(String.raw`\IfFileExists{example.sty}{\usepackage{graphicx}}{}
\begingroup
\usepackage[demo]{graphicx}
\endgroup
\usepackage{graphicx}`);
  assert.equal(mergeLyxPackageDeclarations(scoped), scoped);
  const unconditional = wrap(String.raw`\newif\ifdraft
\usepackage{graphicx}
\usepackage{graphicx}`);
  assert.equal(mergeLyxPackageDeclarations(unconditional), unconditional.replace("\\usepackage{graphicx}\n", ""));
});

test("listings normalization ignores samples and keeps executable declarations in order", () => {
  const source = String.raw`\documentclass{article}
% \begin{document}
% \lstset{language=Java}
\usepackage{xcolor}
\lstset{language=Python}
% \usepackage{listings}
\begin{document}Text.\end{document}`;
  assert.equal(normalizeListingsPreambleOrder(source), source);
  const active = source.replace("% \\usepackage{listings}", "\\usepackage{listings}");
  const normalized = normalizeListingsPreambleOrder(active);
  assert.equal(normalized, active.replace("\\lstset{language=Python}\n\\usepackage{listings}", "\\usepackage{listings}\n\\lstset{language=Python}"));
});

test("listings normalization leaves conditional and nested package loads in place", () => {
  const source = String.raw`\documentclass{article}
\lstset{language=Python}
\iftrue
\usepackage{listings}
\fi
\begin{document}Text.\end{document}`;
  assert.equal(normalizeListingsPreambleOrder(source), source);
  const nested = source.replace("\\iftrue\n\\usepackage{listings}\n\\fi", "\\AtBeginDocument{\\usepackage{listings}}");
  assert.equal(normalizeListingsPreambleOrder(nested), nested);
  const inline = source.replace("\\lstset{language=Python}\n\\iftrue\n\\usepackage{listings}\n\\fi", "\\iftrue\\fi\\lstset{language=Python}\n\\usepackage{listings}");
  assert.ok(normalizeListingsPreambleOrder(inline).includes("\\iftrue\\fi\\usepackage{listings}\n\\lstset"));
});

test("abstract ordering consults and moves executable commands only", () => {
  const wrapped = (body) => `\\begin{document}\n${body}\n\\end{document}`;
  const abstract = "\\begin{abstract}\nSummary.\n% retain this note\n\\end{abstract}";
  const generated = wrapped(`% example: \\maketitle\n\\maketitle\n${abstract}`);
  assert.equal(restoreAbstractBeforeMaketitle(generated, wrapped("% \\begin{abstract}sample\\end{abstract}\n\\maketitle")), generated);
  assert.match(restoreAbstractBeforeMaketitle(generated, wrapped(`${abstract}\n\\maketitle`)), /^% example: \\maketitle\n\\begin\{abstract\}\nSummary\.\n% retain this note\n\\end\{abstract\}\n\\maketitle$/m);
});

test("metadata normalization removes the native ORCID section separator but keeps user spacing", () => {
  const hook = String.raw`\AddToHook{begindocument/before}{\@ifundefined{orcidlink}{\RequirePackage{orcidlink}}{}}`;
  const sections = [
    "\\documentclass{revtex4-2}", "\\makeatletter", "%%%% Textclass specific LaTeX commands.", hook,
    "", "%%%% User specified LaTeX commands.", "", "% user note", "\\makeatother", "\\begin{document}Text.\\end{document}"
  ].join("\r\n");
  const exported = `%% LyX 2.5.2~dev created this file.\r\n${sections}`;
  assert.ok(stripLyxExportMetadata(exported).includes(`${hook}\r\n\r\n% user note`));
  assert.ok(stripLyxExportMetadata(sections).includes(`${hook}\r\n\r\n\r\n% user note`));
});

test("only an unused automatically generated cprotect declaration is removed", () => {
  const exported = String.raw`%% LyX 2.5.2~dev created this file.
\documentclass{article}
\usepackage{cprotect}
\usepackage{hyperref}
\begin{document}
% \cprotect is unnecessary for ordinary captions.
\section{Text.}
\end{document}`;
  const explicit = exported.replace("\\usepackage{cprotect}\n", "");
  assert.equal(removeUnusedGeneratedCprotect(exported, explicit), explicit);
  assert.equal(removeUnusedGeneratedCprotect(exported, exported), exported);
  for (const command of ["cprotect", "cMakeRobust", "cprotEnv", "ReadVerbatimUntil"]) {
    const used = exported.replace("\\section", `\\${command}\\section`);
    assert.equal(removeUnusedGeneratedCprotect(used, explicit), used);
  }
});

test("LyX export removes superseded package-only lines without leaving a blank block", () => {
  const exported = String.raw`\documentclass{article}
\usepackage{amsmath}
\usepackage{amssymb}
\usepackage{graphicx}
\usepackage{amsmath}
\usepackage{amssymb}
\usepackage{graphicx}
\begin{document}Text.\end{document}`;
  const normalized = mergeLyxPackageDeclarations(exported);
  assert.equal(normalized, String.raw`\documentclass{article}
\usepackage{amsmath}
\usepackage{amssymb}
\usepackage{graphicx}
\begin{document}Text.\end{document}`);
  assert.doesNotMatch(normalized, /\n\s*\n/);
});

test("LyX export removes only an inline superseded declaration", () => {
  const exported = String.raw`\documentclass{article}
\usepackage{amsfonts}\usepackage{amsmath}
\usepackage{amsmath}
\begin{document}Text.\end{document}`;
  const normalized = mergeLyxPackageDeclarations(exported);
  assert.match(normalized, /\\usepackage\{amsfonts\}\r?\n/);
  assert.equal((normalized.match(/\\usepackage\{amsmath\}/g) || []).length, 1);
});
