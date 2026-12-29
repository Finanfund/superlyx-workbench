import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LyxCliAdapter } from "../src/adapters/lyx-cli.mjs";

const EXPORTED_TEX = [
  "%% LyX 2.5.2~dev created this file.  For more info, see https://www.lyx.org/.",
  "%% Do not edit unless you really know what you are doing.",
  "\\documentclass{article}",
  "%%%%%%%%%%%%%%%%%%%%%%%%%%%%%% Textclass specific LaTeX commands.",
  "% user preamble comment",
  "%%%%%%%%%%%%%%%%%%%%%%%%%%%%%% User specified LaTeX commands.",
  "\\begin{document}",
  "%% Do not edit unless you really know what you are doing.",
  "Body",
  "\\end{document}",
  ""
].join("\n");

function metadataExportRunner() {
  return async (_executable, args) => {
    if (args[0] === "-copyfiles") {
      await writeFile(args.at(-1), "#LyX 2.5 created this file\n\\begin_preamble\n\\end_preamble\n\\begin_body\nBody\n\\end_body\n", "utf8");
    } else {
      await writeFile(args.at(-2), EXPORTED_TEX, "utf8");
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
}

function assertMetadataClean(exported) {
  assert.doesNotMatch(exported, /LyX 2\.5\.2~dev created this file/);
  assert.doesNotMatch(exported, /Textclass specific LaTeX commands/);
  assert.doesNotMatch(exported, /User specified LaTeX commands/);
  assert.match(exported, /% user preamble comment/);
  assert.ok(exported.includes("\\begin{document}\n%% Do not edit unless you really know what you are doing."));
}

test("regular LyX export removes generated preamble markers only", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "workbench-lyx-export-metadata-"));
  try {
    const sourceLyxPath = path.join(root, "main.lyx");
    const destinationTexPath = path.join(root, "main.tex");
    await writeFile(sourceLyxPath, "#LyX 2.5 created this file\n", "utf8");
    const adapter = new LyxCliAdapter({ executablePath: path.join(root, "LyX.exe"), runner: metadataExportRunner() });
    await adapter.exportDocument({ sourceLyxPath, destinationTexPath });
    assertMetadataClean(await readFile(destinationTexPath, "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("TeX-to-LyX round-trip review removes the same generated markers", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "workbench-lyx-roundtrip-metadata-"));
  try {
    const sourceTexPath = path.join(root, "main.tex");
    const destinationLyxPath = path.join(root, "candidate.lyx");
    await writeFile(sourceTexPath, "\\documentclass{article}\n\\begin{document}Body\\end{document}\n", "utf8");
    const adapter = new LyxCliAdapter({ executablePath: path.join(root, "LyX.exe"), runner: metadataExportRunner() });
    const result = await adapter.importRoundTrip({ sourceTexPath, destinationLyxPath, textClass: "article" });
    assertMetadataClean(await readFile(result.roundTripTexPath, "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
