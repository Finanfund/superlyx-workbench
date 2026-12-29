import assert from "node:assert/strict";
import test from "node:test";
import { preserveGenericCitations } from "../src/core/tex-import-preservations.mjs";
import { prepareTexErtPreservations } from "../src/core/lyx-ert-preservation.mjs";

test("generic citations retain exact command spelling, optional notes and repeated occurrences", () => {
  const source = String.raw`\documentclass{article}
\begin{document}
First \cite{Wevers2026} and again \cite{Wevers2026}.
Then \cite*[see {chapter ] two}][p.~5]{KeyA, KeyB}; \citet{native} remains native.
\end{document}`;
  const fragments = preserveGenericCitations(source);
  assert.deepEqual(fragments.map((fragment) => fragment.text), [String.raw`\cite{Wevers2026}`, String.raw`\cite{Wevers2026}`, String.raw`\cite*[see {chapter ] two}][p.~5]{KeyA, KeyB}`]);
  const prepared = prepareTexErtPreservations(source, fragments);
  assert.equal(prepared.fragments.length, 3);
  assert.equal((prepared.markedTex.match(/WBReviewStart/g) || []).length, 3);
});

test("commented and literal citations are not turned into preservation markers", () => {
  const source = String.raw`\begin{document}
% \cite{comment}
\verb|\cite{inline-literal}|
\begin{verbatim}
\cite{literal}
\end{verbatim}
\cite % retain this comment
[p.~2]{real}
\end{document}`;
  assert.deepEqual(preserveGenericCitations(source).map((fragment) => fragment.text), ["\\cite % retain this comment\n[p.~2]{real}"]);
});

test("a citation inside an already preserved complete formula is not nested", () => {
  const text = String.raw`\be x_1 = \cite{key} \ee`;
  const requested = [{ text, startLine: 2 }];
  assert.deepEqual(preserveGenericCitations(`\\begin{document}\n${text}\n\\end{document}`, requested), requested);
  const repeated = preserveGenericCitations(`\\begin{document}\n${text}\n\\cite{key}\n\\end{document}`, requested);
  assert.equal(repeated.length, 2);
  assert.equal(repeated[1].text, String.raw`\cite{key}`);
});
