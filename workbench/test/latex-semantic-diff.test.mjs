import test from "node:test";
import assert from "node:assert/strict";

import { latexSemanticallyEquivalent, localTransferReviewItems, mergeLatexThreeWay, resolveLatexThreeWayReview } from "../src/core/latex-semantic-diff.mjs";

const documentWith = (body) => `\\begin{document}\n${body}\n\\end{document}\n`;

test("a remote REVTeX title and archived comment do not conflict with local line reflow or a later edit", () => {
  const baseline = documentWith([
    "\\title{Original title}",
    "\\author{A. Author}",
    "\\begin{abstract}The experiment has a stable measurement.\\end{abstract}",
    "\\maketitle",
    "The reported value is 2.1 and is consistent with the model."
  ].join("\n"));
  const remote = baseline.replace("\\title{Original title}", "\\title{Revised title}\n% \\title{Original title}\n");
  const local = baseline.replace("2.1 and is", "2.2 and is\n");
  const result = mergeLatexThreeWay({ filePath: "main.tex", baseline, local, remote });
  assert.equal(result.clean, true);
  assert.deepEqual(result.reviewItems, []);
  assert.match(result.text, /\\title\{Revised title\}\n% \\title\{Original title\}/);
  assert.match(result.text, /The reported value is 2\.2 and is\s+consistent with the model\./);
  const competingTitle = baseline.replace("Original title", "Other title");
  assert.equal(mergeLatexThreeWay({ filePath: "main.tex", baseline, local: competingTitle, remote }).clean, false);
});

test("a moved paragraph edited on the other side requires a whole-file choice without duplication", () => {
  const baseline = documentWith("Alpha.\n\nBeta.\n\nGamma.");
  const moved = documentWith("Beta.\n\nAlpha.\n\nGamma.");
  const edited = documentWith("Alpha changed.\n\nBeta.\n\nGamma.");
  for (const [local, remote] of [[moved, edited], [edited, moved]]) {
    const result = mergeLatexThreeWay({ filePath: "main.tex", baseline, local, remote });
    assert.equal(result.clean, false);
    assert.equal(result.reviewItems.length, 1);
    assert.equal(result.reviewItems[0].riskCode, "ambiguous-move-edit");
    for (const [choice, expected] of [["keep-local", local], ["keep-candidate", remote]]) {
      assert.equal(resolveLatexThreeWayReview(result, [{ reviewId: result.reviewItems[0].reviewId, choice }]), expected);
    }
  }
});

test("a paragraph move and a change to an unrelated paragraph still merge", () => {
  const baseline = documentWith("Alpha.\n\nBeta.\n\nGamma.");
  const moved = documentWith("Beta.\n\nAlpha.\n\nGamma.");
  const edited = documentWith("Alpha.\n\nBeta.\n\nGamma changed.");
  for (const [local, remote] of [[moved, edited], [edited, moved]]) {
    const result = mergeLatexThreeWay({ baseline, local, remote });
    assert.equal(result.clean, true);
    assert.equal(result.text, documentWith("Beta.\n\nAlpha.\n\nGamma changed."));
  }
});

test("a trailing comment moved inline does not conflict with independent prose corrections", () => {
  const baseline = documentWith("Both fits favor low-eccentricity orbits, with 95\\% confidence. The mass is not well constrained.\n% Existing note.\n");
  const local = baseline.replace("\n% Existing note.", " % Existing note.");
  const remote = baseline.replace("favor low-eccentricity orbits", "favor a low-eccentricity orbit").replace("not well constrained", "not tightly constrained");
  for (const [left, right] of [[local, remote], [remote, local]]) {
    const result = mergeLatexThreeWay({ baseline, local: left, remote: right });
    assert.equal(result.clean, true);
    assert.match(result.text, /favor a low-eccentricity orbit/);
    assert.match(result.text, /not tightly constrained/);
    assert.match(result.text, /% Existing note\.\n/);
  }
});

test("comment reflow retains genuine competing prose edits for review", () => {
  const baseline = documentWith("The mass is weakly constrained.\n% Existing note.\n");
  const local = baseline.replace("weakly", "tightly").replace("\n% Existing note.", " % Existing note.");
  const remote = baseline.replace("weakly", "not");
  assert.equal(mergeLatexThreeWay({ baseline, local, remote }).clean, false);
});

const atomicChanges = [
  ["new numeric object at an insertion boundary", ".", "1.", ".2"],
  ["new numeric object beside an existing equal value", "Existing value is 1.2; new value is .", "Existing value is 1.2; new value is 1.", "Existing value is 1.2; new value is .2"],
  ["decimal", "0.5", "0.711", "1.5"],
  ["signed decimal", "+0.5", "-0.5", "+0.711"],
  ["decimal without integer part", ".5", "-.5", ".711"],
  ["scientific notation", "1e-3", "2e-3", "1e-4"],
  ["signed scientific notation", "+1.0E+3", "-1.0E+3", "+1.7E-4"],
  ["Fortran exponent", "1.0D-3", "2.0D-3", "1.0D-4"],
  ["thousands separator", "1,000.5", "2,000.5", "1,000.7"],
  ["attached physical unit", "1.5cm", "1.7cm", "1.5mm"],
  ["TeX dimension", String.raw`0.5\textwidth`, String.raw`0.711\textwidth`, String.raw`0.5\linewidth`],
  ["attached formatted unit", String.raw`0.5\mathrm{cm}`, String.raw`0.711\mathrm{cm}`, String.raw`0.5\mathrm{mm}`],
  ["inline formula", "$x+y$", "$z+y$", "$x-y$"],
  ["inline numeric formula", "$t=1.0$", "$t=2.0$", "$t=1.5$"],
  ["display formula", "$$x+y$$", "$$z+y$$", "$$x-y$$"],
  ["parenthesized formula", String.raw`\(x+y\)`, String.raw`\(z+y\)`, String.raw`\(x-y\)`],
  ["bracketed formula", String.raw`\[x+y\]`, String.raw`\[z+y\]`, String.raw`\[x-y\]`],
  ["citation key", String.raw`\cite{smith:2024}`, String.raw`\cite{jones:2024}`, String.raw`\cite{smith:2025}`],
  ["citation options and keys", String.raw`\citep[p.~2]{smith:2024}`, String.raw`\citep[p.~3]{smith:2024}`, String.raw`\citep[p.~2]{jones:2024}`],
  ["input path", String.raw`\input{sections/introduction.tex}`, String.raw`\input{appendices/introduction.tex}`, String.raw`\input{sections/methods.tex}`],
  ["unbraced input path", String.raw`\input sections/introduction.tex`, String.raw`\input appendices/introduction.tex`, String.raw`\input sections/methods.tex`],
  ["quoted input path", String.raw`\input "my sections/introduction.tex"`, String.raw`\input "my appendices/introduction.tex"`, String.raw`\input "my sections/methods.tex"`],
  ["figure path and options", String.raw`\includegraphics[width=.5\textwidth]{plots/old.pdf}`, String.raw`\includegraphics[width=.8\textwidth]{plots/old.pdf}`, String.raw`\includegraphics[width=.5\textwidth]{plots/new.pdf}`],
  ["label", String.raw`\label{eq:old}`, String.raw`\label{fig:old}`, String.raw`\label{eq:new}`],
  ["number and unit", String.raw`\SI{0.5}{\metre}`, String.raw`\SI{0.711}{\metre}`, String.raw`\SI{0.5}{\second}`],
  ["unknown macro arguments", String.raw`\projectvalue{0.5}{old}`, String.raw`\projectvalue{0.711}{old}`, String.raw`\projectvalue{0.5}{new}`],
  ["escaped option bracket", String.raw`\projectvalue[{a]b}]{old}`, String.raw`\projectvalue[{a]c}]{old}`, String.raw`\projectvalue[{a]b}]{new}`],
  ["cross-line formula", "$x+\ny$", "$z+\ny$", "$x-\ny$"],
  ["comment inside formula", "$x+\n% stable note\ny$", "$z+\n% stable note\ny$", "$x+\n% stable note\nw$"],
  ["cross-line command argument", "\\cite{smith:\n2024}", "\\cite{jones:\n2024}", "\\cite{smith:\n2025}"],
  ["comment inside command argument", "\\cite{smith:\n% stable note\n2024}", "\\cite{jones:\n% stable note\n2024}", "\\cite{smith:\n% stable note\n2025}"],
  ["blank line inside macro argument", "\\projectvalue{Alpha\n\nBeta}", "\\projectvalue{Local\n\nBeta}", "\\projectvalue{Alpha\n\nRemote}"],
  ["equation environment", "\\begin{equation}\nx+y\n\\end{equation}", "\\begin{equation}\nz+y\n\\end{equation}", "\\begin{equation}\nx-y\n\\end{equation}"],
  ["multi-line aligned environment", "\\begin{align*}\nx&=1\\\\\ny&=2\n\\end{align*}", "\\begin{align*}\nx&=3\\\\\ny&=2\n\\end{align*}", "\\begin{align*}\nx&=1\\\\\ny&=4\n\\end{align*}"]
];

for (const [name, baseObject, localObject, remoteObject] of atomicChanges) {
  test(`concurrent changes to one ${name} require a whole-object decision in either direction`, () => {
    const baseline = documentWith(baseObject);
    for (const [left, right] of [[localObject, remoteObject], [remoteObject, localObject]]) {
      const local = documentWith(left);
      const remote = documentWith(right);
      const analysis = mergeLatexThreeWay({ filePath: "main.tex", baseline, local, remote });
      assert.equal(analysis.clean, false, name);
      assert.equal(analysis.reviewItems.length, 1, name);
      assert.equal(analysis.draftText, local, name);
      const reviewId = analysis.reviewItems[0].reviewId;
      assert.equal(resolveLatexThreeWayReview(analysis, [{ reviewId, choice: "keep-local" }]), local);
      assert.equal(resolveLatexThreeWayReview(analysis, [{ reviewId, choice: "keep-candidate" }]), remote);
    }
  });
}

test("independent scientific objects and independent prose still merge automatically", () => {
  const body = String.raw`The first value is 0.5 and the second is 1e-3. First formula $x+y$; second formula \(a+b\). See \cite{smith:2024} and \cite{lee:2020}. Alpha beta gamma delta.`;
  const baseline = documentWith(body);
  const local = documentWith(body.replace("0.5", "0.711").replace("$x+y$", "$z+y$").replace("smith:2024", "jones:2024").replace("Alpha beta", "Alpha revised beta"));
  const remote = documentWith(body.replace("1e-3", "2e-4").replace("a+b", "a-b").replace("lee:2020", "lee:2021").replace("gamma delta", "gamma corrected delta"));
  const expected = local.replace("1e-3", "2e-4").replace("a+b", "a-b").replace("lee:2020", "lee:2021").replace("gamma delta", "gamma corrected delta");
  for (const [left, right] of [[local, remote], [remote, local]]) {
    const analysis = mergeLatexThreeWay({ filePath: "main.tex", baseline, local: left, remote: right });
    assert.equal(analysis.clean, true);
    assert.equal(analysis.text, expected);
  }
});

test("literal math characters in verbatim text cannot swallow later paragraph boundaries", () => {
  const body = String.raw`\begin{verbatim}
$ is literal and { is not a brace group.
\end{verbatim}

First paragraph ten.

Second paragraph twenty.`;
  const baseline = documentWith(body);
  const local = baseline.replace("ten.", "eleven.");
  const remote = baseline.replace("twenty.", "twenty-one.");
  const merged = mergeLatexThreeWay({ filePath: "main.tex", baseline, local, remote });
  assert.equal(merged.clean, true);
  assert.equal(merged.text, local.replace("twenty.", "twenty-one."));
});

test("paragraph insertions, replacements and deletions do not conflict over separator placement", () => {
  const paragraphs = ["Alpha.", "Beta.", "Gamma.", "Delta.", "Epsilon.", "Zeta."];
  const document = (items) => documentWith(items.join("\n\n"));
  const apply = (items, op) => {
    const result = [...items];
    if (op.kind === "insert") result.splice(op.index, 0, op.text);
    else if (op.kind === "replace") result[op.index] = op.text;
    else result.splice(op.index, 1);
    return result;
  };
  const operations = [
    ...Array.from({ length: 7 }, (_, index) => ({ kind: "insert", index, text: "Local insertion." })),
    ...Array.from({ length: 6 }, (_, index) => ({ kind: "replace", index, text: "Local replacement." })),
    ...Array.from({ length: 6 }, (_, index) => ({ kind: "delete", index }))
  ];
  for (const left of operations) for (const originalRight of operations) {
    const right = { ...originalRight, text: originalRight.text?.replace("Local", "Remote") };
    const name = `${left.kind}@${left.index} / ${right.kind}@${right.index}`;
    const local = document(apply(paragraphs, left));
    const remote = document(apply(paragraphs, right));
    const analysis = mergeLatexThreeWay({ filePath: "main.tex", baseline: document(paragraphs), local, remote });
    const sameTarget = left.index === right.index && (left.kind === "insert") === (right.kind === "insert");
    if (sameTarget && !(left.kind === "delete" && right.kind === "delete")) {
      assert.equal(analysis.clean, false, name);
      for (const choice of ["keep-local", "keep-candidate"]) {
        assert.equal(resolveLatexThreeWayReview(analysis, analysis.reviewItems.map(({ reviewId }) => ({ reviewId, choice }))), choice === "keep-local" ? local : remote, name);
      }
    } else {
      const edits = left.kind === "delete" && right.kind === "delete" && sameTarget ? [left]
        : [left, right].sort((a, b) => b.index - a.index || (a.kind === "insert") - (b.kind === "insert"));
      const expected = document(edits.reduce(apply, paragraphs));
      assert.equal(analysis.clean, true, name);
      assert.equal(analysis.text, expected, name);
    }
  }
});

test("resolving a real overlap retains independent author and remote edits", () => {
  const baseline = "\\begin{document}\nLocal measurement is 0.5.\n\nShared result is ten.\n\nRemote annotation is old.\n\\end{document}\n";
  const local = baseline.replace("0.5", "0.711").replace("ten", "eleven");
  const remote = baseline.replace("ten", "twelve").replace("old", "new");
  const analysis = mergeLatexThreeWay({ filePath: "main.tex", baseline, local, remote });
  assert.equal(analysis.clean, false);
  assert.equal(analysis.reviewItems.length, 1);
  for (const choice of ["keep-local", "keep-candidate"]) {
    const resolved = resolveLatexThreeWayReview(analysis, [{ reviewId: analysis.reviewItems[0].reviewId, choice }]);
    assert.match(resolved, /0\.711/);
    assert.match(resolved, /annotation is new/);
    assert.match(resolved, choice === "keep-local" ? /result is eleven/ : /result is twelve/);
    assert.equal(resolved, analysis.draftText.replace("eleven", choice === "keep-local" ? "eleven" : "twelve"));
  }
  assert.throws(() => resolveLatexThreeWayReview(analysis, []), { code: "CONFLICT_REVIEW_DECISION_REQUIRED" });
});

test("overlapping deletion and insertion form one decision without duplicate ranges", () => {
  const baseline = "\\begin{document}\nA.\n\nB.\n\nC.\n\nD.\n\\end{document}\n";
  const local = baseline.replace("A.\n\nB.\n\nC.", "Local replacement.");
  const remote = baseline.replace("B.", "Remote replacement.").replace("D.", "Independent remote change.");
  const analysis = mergeLatexThreeWay({ filePath: "main.tex", baseline, local, remote });
  assert.equal(analysis.clean, false);
  assert.equal(analysis.reviewItems.length, 1);
  const resolved = resolveLatexThreeWayReview(analysis, [{ reviewId: analysis.reviewItems[0].reviewId, choice: "keep-candidate" }]);
  assert.equal(resolved, remote.replace("A.", "Local replacement."));
});

test("clean three-way merge does not discard later author text when remote is old", () => {
  const baseline = "\\begin{document}\nValue is 0.5.\n\nRemote note is old.\n\\end{document}\n";
  const local = baseline.replace("0.5", "0.711").replace("\\end{document}", "\\section{Appendix}\nNew derivation.\n\\end{document}");
  const remote = baseline.replace("note is old", "note is new");
  const result = mergeLatexThreeWay({ filePath: "main.tex", baseline, local, remote });
  assert.equal(result.clean, true);
  assert.equal(resolveLatexThreeWayReview(result), local.replace("note is old", "note is new"));
});

test("line reflow alone does not create a semantic TeX conflict", () => {
  const current = "A paragraph whose physical line\nbreaks were inserted by an exporter.\n";
  const incoming = "A paragraph whose physical line breaks were inserted by an exporter.\n";
  assert.deepEqual(localTransferReviewItems("main.tex", current, incoming), []);
});

test("safe LyX script grouping and physical line reflow are semantic noise", () => {
  const baseline = String.raw`\begin{document}
The count is $N_{\rm cyc}$ and this sentence is physically wrapped.
\end{document}
`;
  const lyx = String.raw`\begin{document}
The count is $N_{{\rm cyc}}$ and this sentence is
physically wrapped.
\end{document}
`;
  assert.equal(latexSemanticallyEquivalent(baseline, lyx), true);
});

test("semantic three-way merge takes a real Overleaf edit over LyX serialization noise", () => {
  const baseline = String.raw`\begin{document}
The count is $N_{\rm cyc}$. Remove red text one. Remove red text two.
\end{document}
`;
  const local = String.raw`\begin{document}
The count is $N_{{\rm cyc}}$. Remove red text one. Remove red
text two.
\end{document}
`;
  const remote = String.raw`\begin{document}
The count is $N_{\rm cyc}$.
\end{document}
`;
  const merged = mergeLatexThreeWay({ filePath: "main.tex", baseline, local, remote });
  assert.equal(merged.clean, true);
  assert.equal(merged.strategy, "semantic-remote-only");
  assert.doesNotMatch(merged.text, /red text/);
});

test("semantic three-way merge combines independent edits inside one paragraph", () => {
  const baseline = String.raw`\begin{document}
Alpha beta gamma delta.
\end{document}
`;
  const local = String.raw`\begin{document}
Alpha revised beta gamma delta.
\end{document}
`;
  const remote = String.raw`\begin{document}
Alpha beta gamma corrected delta.
\end{document}
`;
  const merged = mergeLatexThreeWay({ filePath: "main.tex", baseline, local, remote });
  assert.equal(merged.clean, true);
  assert.match(merged.text, /Alpha revised beta gamma corrected delta\./);
});

test("semantic three-way merge keeps overlapping meaning changes reviewable", () => {
  const baseline = String.raw`\begin{document}
The measured value is ten.
\end{document}
`;
  const local = String.raw`\begin{document}
The measured value is eleven.
\end{document}
`;
  const remote = String.raw`\begin{document}
The measured value is twelve.
\end{document}
`;
  const merged = mergeLatexThreeWay({ filePath: "main.tex", baseline, local, remote });
  assert.equal(merged.clean, false);
  assert.equal(merged.reviewItems.length, 1);
  assert.equal(merged.reviewItems[0].semanticType, "paragraph");
  assert.match(merged.reviewItems[0].current.text, /eleven/);
  assert.match(merged.reviewItems[0].incoming.text, /twelve/);
});

test("semantic block alignment does not drag later paragraphs into a figure insertion", () => {
  const baseline = String.raw`\begin{document}
First paragraph.

Later paragraph remains stable.
\end{document}
`;
  const local = String.raw`\begin{document}
First paragraph.

\begin{figure}
\includegraphics{new-figure}
\end{figure}

Later paragraph remains stable.
\end{document}
`;
  const remote = String.raw`\begin{document}
First paragraph edited remotely.

Later paragraph remains stable.
\end{document}
`;
  const merged = mergeLatexThreeWay({ filePath: "main.tex", baseline, local, remote });
  assert.equal(merged.clean, true);
  assert.match(merged.text, /First paragraph edited remotely\./);
  assert.match(merged.text, /\\includegraphics\{new-figure\}/);
  assert.equal(merged.text.match(/Later paragraph remains stable\./g)?.length, 1);
});

test("an inserted figure is isolated from the following paragraph", () => {
  const current = "First paragraph.\n\nFollowing paragraph stays unchanged.\n";
  const incoming = [
    "First paragraph.",
    "",
    "\\begin{figure}",
    "\\includegraphics{figures/new.png}",
    "\\end{figure}",
    "",
    "Following paragraph stays unchanged.",
    ""
  ].join("\n");
  const items = localTransferReviewItems("main.tex", current, incoming);
  assert.equal(items.length, 1);
  assert.match(items[0].candidate.text, /includegraphics/);
  assert.doesNotMatch(items[0].candidate.text, /Following paragraph/);
});

test("local review uses semantic units inside the document container", () => {
  const current = String.raw`\begin{document}
\section{First}
Stable opening paragraph.

The measured value is ten.

\begin{equation}
E = mc^2
\end{equation}

Stable trailing paragraph.
\end{document}
`;
  const candidate = current.replace("value is ten", "value is twelve");
  const items = localTransferReviewItems("main.tex", current, candidate);
  assert.equal(items.length, 1);
  assert.match(items[0].current.text, /value is ten/);
  assert.match(items[0].candidate.text, /value is twelve/);
  assert.doesNotMatch(items[0].current.text, /Stable trailing/);
  assert.ok(items[0].current.endLine < current.split("\n").findIndex((line) => line.includes("Stable trailing")) + 1);
});

test("local review suppresses safe LyX grouping and line-reflow noise", () => {
  const current = String.raw`\begin{document}
The count is $N_{\rm cyc}$ and this sentence is physically wrapped.
\end{document}
`;
  const candidate = String.raw`\begin{document}
The count is $N_{{\rm cyc}}$ and this sentence is
physically wrapped.
\end{document}
`;
  assert.deepEqual(localTransferReviewItems("main.tex", current, candidate), []);
});

test("local review classifies standalone comments and token-equivalent layout as safe", () => {
  const comments = localTransferReviewItems("main.tex", "% old note\n", "% revised note\n");
  assert.equal(comments[0].riskLevel, "safe");
  assert.equal(comments[0].riskCode, "standalone-comments");
  assert.equal(comments[0].choicePolicy, "either");
  const figure = localTransferReviewItems("main.tex", "\\begin{figure}\n% layout note\n\\centering\n\\caption{A}\n\\end{figure}\n", "\\begin{figure}\n% layout note\n\n\\centering \\caption{A}\n\\end{figure}\n");
  assert.equal(figure[0].riskLevel, "safe");
  assert.equal(figure[0].riskCode, "token-equivalent");
});

test("local review keeps preamble ordering cautious and body changes conflicting", () => {
  const preamble = localTransferReviewItems("main.tex", "\\usepackage{natbib}\n\\usepackage{graphicx}\n", "\\usepackage{graphicx}\n\\usepackage{natbib}\n");
  assert.ok(preamble.length > 0);
  assert.equal(preamble.every((item) => item.riskLevel === "caution"), true);
  const body = localTransferReviewItems("main.tex", "\\begin{document}\nValue is ten.\n\\end{document}\n", "\\begin{document}\nValue is twelve.\n\\end{document}\n");
  assert.equal(body[0].riskLevel, "conflict");
});
