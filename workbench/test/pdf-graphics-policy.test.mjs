import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  auditProjectGraphics,
  isEpsProjectPath,
  normalizeLyxGraphicsToSupportedFormats,
  normalizeProjectGraphics,
  normalizeTexGraphicsAgainstProject,
  normalizeTexGraphicsToSupportedFormats,
  removeProjectEpsFiles
} from "../src/core/pdf-graphics-policy.mjs";

test("TeX import ignores archived LyX graphics without weakening active TeX or default LyX checks", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "workbench-pdf-policy-archived-lyx-"));
  try {
    const lyx = String.raw`\begin_inset Graphics
filename obsolete-figure.pdf
\end_inset`;
    await writeFile(path.join(root, "main.lyx"), lyx);
    await writeFile(path.join(root, "main.tex"), String.raw`\includegraphics{current-figure.pdf}`);
    await writeFile(path.join(root, "current-figure.pdf"), "pdf");

    await normalizeProjectGraphics(root, { includeLyx: false });
    assert.equal((await auditProjectGraphics(root, { includeLyx: false })).compliant, true);
    assert.equal(await readFile(path.join(root, "main.lyx"), "utf8"), lyx);
    await assert.rejects(normalizeProjectGraphics(root), {
      code: "GRAPHICS_POLICY_VIOLATION"
    });
    assert.equal((await auditProjectGraphics(root)).compliant, false);

    await writeFile(path.join(root, "main.tex"), String.raw`\includegraphics{missing-current.pdf}`);
    await assert.rejects(normalizeProjectGraphics(root, { includeLyx: false }), (error) => {
      assert.equal(error.code, "GRAPHICS_POLICY_VIOLATION");
      assert.match(error.message, /missing-current\.pdf/);
      assert.doesNotMatch(error.message, /obsolete-figure/);
      return true;
    });
    const audit = await auditProjectGraphics(root, { includeLyx: false });
    assert.equal(audit.compliant, false);
    assert.ok(audit.issues.some((issue) => issue.includes("missing-current.pdf")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("project-aware TeX normalization restores an EPS derivative to an existing PDF", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "workbench-pdf-policy-eps-reference-"));
  try {
    const sourceTexPath = path.join(root, "main.tex");
    await writeFile(path.join(root, "vector.pdf"), "pdf", "utf8");
    const result = await normalizeTexGraphicsAgainstProject(
      root,
      sourceTexPath,
      String.raw`\includegraphics{vector.eps}`
    );
    assert.deepEqual(result.blockedReasons, []);
    assert.match(result.tex, /\{vector\.pdf\}/);
    assert.equal(result.normalizations[0]?.code, "resolved-graphics-extension");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("TeX graphics references preserve explicit PDF and PNG paths", () => {
  const result = normalizeTexGraphicsToSupportedFormats(String.raw`
\includegraphics[width=1\textwidth]{figures/raster.png}
\includegraphics{figures/vector.pdf}
\plotone{figures/aastex.png}
\plottwo{figures/left.pdf}{figures/right.png}
\DeclareGraphicsExtensions{.eps,.pdf}
`);
  assert.deepEqual(result.blockedReasons, []);
  assert.match(result.tex, /\{figures\/raster\.png\}/);
  assert.match(result.tex, /\{figures\/vector\.pdf\}/);
  assert.match(result.tex, /\\plotone\{figures\/aastex\.png\}/);
  assert.match(result.tex, /\\plottwo\{figures\/left\.pdf\}\{figures\/right\.png\}/);
  assert.match(result.tex, /\\DeclareGraphicsExtensions\{\.pdf,\.png\}/);
});

test("implicit, unsupported, and dynamic graphics references fail closed", () => {
  assert.deepEqual(normalizeTexGraphicsToSupportedFormats(String.raw`\includegraphics{figure}`).blockedReasons, []);
  assert.equal(normalizeTexGraphicsToSupportedFormats(String.raw`\includegraphics{figure.jpg}`).blockedReasons.length, 1);
  assert.equal(normalizeTexGraphicsToSupportedFormats(String.raw`\includegraphics{figure.eps}`).blockedReasons.length, 1);
  assert.equal(normalizeTexGraphicsToSupportedFormats(String.raw`\includegraphics{\figurePath}`).blockedReasons.length, 1);
  assert.equal(normalizeTexGraphicsToSupportedFormats(String.raw`\epsfig{file=figure.eps}`).blockedReasons.length, 1);
});

test("reviewed TeX restores legacy EPS derivatives only from explicit source references", () => {
  const recovered = normalizeTexGraphicsToSupportedFormats(String.raw`\includegraphics{figures/vector.eps}`, {
    preferredReferences: new Map([["figures/vector", "figures/vector.pdf"]])
  });
  assert.deepEqual(recovered.blockedReasons, []);
  assert.match(recovered.tex, /\{figures\/vector\.pdf\}/);
  assert.doesNotMatch(recovered.tex, /\.eps/);

  const unrelated = normalizeTexGraphicsToSupportedFormats(String.raw`\includegraphics{figures/other.eps}`, {
    preferredReferences: new Map([["figures/vector", "figures/vector.pdf"]])
  });
  assert.equal(unrelated.blockedReasons.length, 1);
});

test("LyX Graphics insets preserve PDF and PNG and reject other formats", () => {
  const result = normalizeLyxGraphicsToSupportedFormats(String.raw`\begin_inset Graphics
filename figures/raster.png
\end_inset
\begin_inset Graphics
filename "figures/vector.pdf"
\end_inset`);
  assert.deepEqual(result.blockedReasons, []);
  assert.match(result.lyx, /filename figures\/raster\.png/);
  assert.match(result.lyx, /filename "figures\/vector\.pdf"/);
  const unsupported = normalizeLyxGraphicsToSupportedFormats(String.raw`\begin_inset Graphics
filename figures/photo.jpg
\end_inset`);
  assert.equal(unsupported.blockedReasons.length, 1);
  const implicit = normalizeLyxGraphicsToSupportedFormats(String.raw`\begin_inset Graphics
filename figures/implicit
\end_inset`);
  assert.equal(implicit.blockedReasons.length, 1);
  const unsupportedEps = normalizeLyxGraphicsToSupportedFormats(String.raw`\begin_inset Graphics
filename figures/vector.eps
\end_inset`);
  assert.equal(unsupportedEps.blockedReasons.length, 1);
});

test("LyX Graphics insets restore tex2lyx EPS derivatives from explicit source references", () => {
  const result = normalizeLyxGraphicsToSupportedFormats(String.raw`\begin_inset Graphics
filename figures/vector.eps
\end_inset
\begin_inset Graphics
filename "figures/raster.eps"
\end_inset`, {
    preferredReferences: new Map([
      ["figures/vector", "figures/vector.pdf"],
      ["figures/raster", "figures/raster.png"]
    ])
  });
  assert.deepEqual(result.blockedReasons, []);
  assert.match(result.lyx, /filename figures\/vector\.pdf/);
  assert.match(result.lyx, /filename "figures\/raster\.png"/);
  assert.doesNotMatch(result.lyx, /\.eps/);
  assert.deepEqual(result.normalizations.map((item) => item.code), [
    "restore-source-graphics-format",
    "restore-source-graphics-format"
  ]);
});

test("EPS and PostScript project files are excluded by policy", () => {
  assert.equal(isEpsProjectPath("figures/a.eps"), true);
  assert.equal(isEpsProjectPath("figures/a.EPSI"), true);
  assert.equal(isEpsProjectPath("figures/a.ps"), true);
  assert.equal(isEpsProjectPath("figures/a.pdf"), false);
});

test("project staging preserves PDF and PNG references and removes derived EPS files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "workbench-pdf-policy-"));
  try {
    await writeFile(path.join(root, "main.tex"), String.raw`\includegraphics{raster}
\includegraphics{vector}
\DeclareGraphicsExtensions{.eps,.pdf}`, "utf8");
    await writeFile(path.join(root, "raster.png"), "png", "utf8");
    await writeFile(path.join(root, "vector.pdf"), "pdf", "utf8");
    await writeFile(path.join(root, "figure.eps"), "eps", "utf8");
    const normalized = await normalizeProjectGraphics(root);
    assert.deepEqual(normalized.normalizations.map((item) => item.code), [
      "resolved-graphics-extension",
      "resolved-graphics-extension",
      "supported-graphics-extensions"
    ]);
    const tex = await readFile(path.join(root, "main.tex"), "utf8");
    assert.match(tex, /\{raster\.png\}/);
    assert.match(tex, /\{vector\.pdf\}/);
    assert.match(tex, /\\DeclareGraphicsExtensions\{\.pdf,\.png\}/);
    assert.deepEqual(await removeProjectEpsFiles(root), ["figure.eps"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
