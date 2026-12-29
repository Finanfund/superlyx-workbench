import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspectPreviewSource, withPreviewCjk } from "../src/core/preview-language.mjs";

const english = { hasChinese: false, engine: "pdflatex", needsCjk: false };
const mixed = { hasChinese: true, engine: "lualatex", needsCjk: true };

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "preview-language-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return async (text, children = {}) => {
    for (const [file, content] of Object.entries({ "main.tex": text, ...children }))
      await writeFile(path.join(root, file), content);
    return inspectPreviewSource(root, "main.tex");
  };
}

test("preview and sync ignore comments and text outside the document but keep printed literals", async t => {
  const scan = await fixture(t);
  assert.deepEqual(await scan(String.raw`% 注释
\begin{document}
Body.% 行尾
Line\\% 中文
\begin{comment}中文\end{comment}
\iffalse 草稿\iftrue 隐藏\fi\else English\fi
\end{document}中文`), english);
  for (const text of ["50\\%中文", "\\verb|%中文|", "\\begin{verbatim}%中文\\end{verbatim}",
    "\\caption{图注}", "\\footnote{𠮷}", "English，", "\\iffalse hidden\\else 中文\\fi"]) {
    assert.deepEqual(await scan(text), mixed, text);
  }
  assert.deepEqual(await scan("Café"), { ...english, engine: "lualatex" });
});

test("only referenced TeX sources affect the result, with cycle protection", async t => {
  const scan = await fixture(t);
  const children = { "draft.tex": "中文", "intro.tex": "English\\input{main}" };
  assert.deepEqual(await scan("\\input{intro}\n%\\input{draft}\n\\verb|\\input{draft}|", children), english);
  assert.deepEqual(await scan("\\include{intro}", { "intro.tex": "\\input{draft}" }), mixed);
  assert.deepEqual(await scan("\\usepackage{xeCJK}\\subfile{draft}"), { ...mixed, engine: "xelatex", needsCjk: false });
});

test("adaptive CJK preview keeps default T1 and math metrics without overriding custom fonts", async t => {
  const scan = await fixture(t);
  const root = "\\documentclass[aps,reprint]{revtex4-2}\n\\usepackage[T1]{fontenc}\n\\begin{document}中文";
  const language = await scan(root);
  assert.equal(language.engine, "lualatex");
  assert.equal((await scan(root.replace("revtex4-2", "aastex631"))).engine, "xelatex");
  const preview = withPreviewCjk(root, language, { adaptive: true });
  assert.match(preview, /no-math/);
  assert.match(preview, /\\rmdefault\}\{cmr\}/);
  assert.doesNotMatch(withPreviewCjk("\\usepackage{newtxtext}\n" + root, language, { adaptive: true }), /\\rmdefault/);
  assert.doesNotMatch(withPreviewCjk(root, language), /\\rmdefault/);
});

test("CJK compatibility is preview-only and keeps document lines and comments intact", async t => {
  const scan = await fixture(t);
  const prefix = "%\\begin{document}\r\n\\iffalse\\begin{document}\\fi\r\n";
  const source = prefix + "\\begin{document}\r\n中文\r\n\\end{document}";
  const output = withPreviewCjk(source, await scan(source));
  assert.ok(output.startsWith(prefix + "\\usepackage[UTF8,scheme=plain,fontset=fandol]{ctex}\\begin{document}"));
  assert.equal(output.split("\n").length, source.split("\n").length);
  assert.equal(withPreviewCjk(output, await scan(output)), output);
  const legacy = "\\usepackage{CJKutf8}\n\\begin{document}\n\\begin{CJK}{UTF8}{}% 批注\n中文\n\\end{CJK}\n\\end{document}";
  const converted = withPreviewCjk(legacy, await scan(legacy));
  assert.doesNotMatch(converted, /CJKutf8/);
  assert.match(converted, /\\begingroup% 批注\n中文\n\\endgroup/);
  assert.match(converted, /\{ctex\}/);
  const explicit = legacy.replace("{UTF8}{}", "{UTF8}{custom}");
  assert.equal(withPreviewCjk(explicit, await scan(explicit)), explicit);
});
