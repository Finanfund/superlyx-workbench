import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { digestObject, sha256File } from "../core/digest.mjs";
import { performanceSpan, performanceTrace } from "../core/performance-trace.mjs";
import { texBodyForPlainText } from "../core/tex-roundtrip.mjs";
import { runProcess } from "./process-runner.mjs";

const ENGINE_FLAGS = {
  pdflatex: "-pdf",
  xelatex: "-xelatex",
  lualatex: "-lualatex"
};

const ENGINE_COMMANDS = {
  pdflatex: "-pdflatex=pdflatex %O -synctex=1 %S",
  xelatex: "-xelatex=xelatex %O -synctex=1 %S",
  lualatex: "-lualatex=lualatex %O -synctex=1 %S"
};

const TOOLCHAIN_FINGERPRINT_CACHE = new Map();
const BIBTEX_SEMANTIC_STATE_VERSION = 1;
const DEFAULT_SOURCE_PATH_LIMIT = process.platform === "win32" ? 240 : null;

function stripTexComments(text) {
  return String(text).split(/\r?\n/).map((line) => {
    for (let index = 0; index < line.length; index += 1) {
      if (line[index] !== "%") continue;
      let backslashes = 0;
      for (let cursor = index - 1; cursor >= 0 && line[cursor] === "\\"; cursor -= 1) backslashes += 1;
      if (backslashes % 2 === 0) return line.slice(0, index);
    }
    return line;
  }).join("\n");
}

function collectTexCommands(text, pattern) {
  const commands = [];
  for (const match of stripTexComments(text).matchAll(pattern)) {
    commands.push(match.slice(1).map((value) => String(value || "").replace(/\s+/g, " ").trim()));
  }
  return commands;
}

async function bibliographySemanticState(sourceRoot) {
  const source = path.resolve(sourceRoot);
  const pending = [source];
  const texInputs = [];
  const resourceInputs = [];
  while (pending.length) {
    const directory = pending.pop();
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const relative = path.relative(source, absolute).split(path.sep).join("/");
      const extension = path.extname(entry.name).toLowerCase();
      if (extension === ".tex") {
        const text = await readFile(absolute, "utf8");
        texInputs.push({
          path: relative,
          citations: collectTexCommands(text, /\\(nocite|cite[a-zA-Z*]*)\s*(?:\[[^\]]*\]\s*)*\{([^{}]*)\}/g),
          bibdata: collectTexCommands(text, /\\(bibliography|addbibresource)\s*(?:\[[^\]]*\]\s*)?\{([^{}]*)\}/g),
          bibstyle: collectTexCommands(text, /\\(bibliographystyle)\s*\{([^{}]*)\}/g),
          includes: collectTexCommands(text, /\\(input|include|subfile)\s*\{([^{}]*)\}/g)
        });
      } else if (extension === ".bib" || extension === ".bst") {
        resourceInputs.push({ path: relative, digest: await sha256File(absolute) });
      }
    }
  }
  texInputs.sort((left, right) => left.path.localeCompare(right.path));
  resourceInputs.sort((left, right) => left.path.localeCompare(right.path));
  const value = { version: BIBTEX_SEMANTIC_STATE_VERSION, texInputs, resourceInputs };
  return { value, digest: digestObject(value) };
}

async function planBibtexRun({ sourceRoot, outputDirectory, stem, incremental }) {
  const statePath = path.join(outputDirectory, `${stem}.workbench-bibtex.json`);
  const semantic = await bibliographySemanticState(sourceRoot);
  const previous = await readFile(statePath, "utf8")
    .then((text) => JSON.parse(text))
    .catch(() => null);
  const bbl = await stat(path.join(outputDirectory, `${stem}.bbl`)).catch(() => null);
  const skip = Boolean(incremental && bbl?.isFile() && bbl.size > 0
    && previous?.version === BIBTEX_SEMANTIC_STATE_VERSION
    && previous?.digest === semantic.digest);
  return { statePath, semantic, skip, hasBbl: Boolean(bbl?.isFile() && bbl.size > 0) };
}

async function resolveExecutable(command) {
  if (path.isAbsolute(command)) return path.resolve(command);
  const pathEntries = String(process.env.Path || process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const names = path.extname(command) ? [command] : [command, `${command}.exe`, `${command}.cmd`, `${command}.bat`];
  for (const directory of pathEntries) {
    for (const name of names) {
      const candidate = path.join(directory, name);
      try {
        if ((await stat(candidate)).isFile()) return candidate;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
  throw new Error(`Unable to resolve TeX executable: ${command}`);
}

function withTexBin(env, binDirectory) {
  if (!binDirectory) return { ...env };
  const separator = path.delimiter;
  const current = env.Path || env.PATH || "";
  return { ...env, Path: `${binDirectory}${separator}${current}`, PATH: `${binDirectory}${separator}${current}` };
}

function latexFailureSummary(log) {
  const lines = String(log || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.find((line) => /(?:^|\.tex:\d+:\s)(?:LaTeX|Package\s+\S+)\s+Error:/i.test(line))
    || lines.find((line) => /(?:File .* not found|Undefined control sequence|Emergency stop)/i.test(line))
    || null;
}

const SYNCTEX_NUMERIC_KEYS = new Set(["Page", "x", "y", "h", "v", "W", "H", "before", "offset", "Line", "Column"]);
const SYNCTEX_NAVIGABLE_EXTENSIONS = new Set([".tex", ".ltx", ".lyx", ".bib", ".sty", ".cls", ".bst", ".cfg", ".def", ".clo"]);

export function parseSynctexOutput(output) {
  const records = [];
  let current = {};
  for (const line of String(output || "").split(/\r?\n/)) {
    const match = /^([A-Za-z]+):(.*)$/.exec(line.trim());
    if (!match) continue;
    const [, key, rawValue] = match;
    if (key === "Page" && Object.keys(current).length) {
      records.push(current);
      current = {};
    }
    const value = rawValue.trim();
    // Lowercase h is a coordinate; uppercase H is the box height.
    const field = key === "h" ? "boxX" : key === "v" ? "boxBottom" : key.toLowerCase();
    if (SYNCTEX_NUMERIC_KEYS.has(key) && value !== "" && Number.isFinite(Number(value))) current[field] = Number(value);
    else current[field] = value;
  }
  if (Object.keys(current).length) records.push(current);
  return { records, raw: String(output || "").slice(-20000) };
}

async function assertRealpathInside(sourceRoot, candidatePath, label) {
  const [realRoot, realCandidate] = await Promise.all([realpath(sourceRoot), realpath(candidatePath)]);
  const relative = path.relative(realRoot, realCandidate);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw Object.assign(new Error(`${label} escapes the source tree.`), { code: "SOURCE_PATH_ESCAPE" });
  }
  return realCandidate;
}

function lexicalInside(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function readSynctexInputs(synctexPath) {
  const bytes = await readFile(synctexPath);
  let text;
  try {
    text = gunzipSync(bytes).toString("utf8");
  } catch {
    text = bytes.toString("utf8");
  }
  return [...text.matchAll(/^Input:\d+:(.*)$/gm)].map((match) => match[1].trim()).filter(Boolean);
}

async function assertStableSynctexInputs({ sourceRoot, outputDirectory, synctexPath, texBinDirectory }) {
  const inputs = await readSynctexInputs(synctexPath);
  if (!inputs.length) {
    throw Object.assign(new Error("SyncTeX did not contain any source input records."), { code: "SYNCTEX_INPUT_INVALID", statusCode: 502 });
  }
  const realSourceRoot = await realpath(sourceRoot);
  const realOutputDirectory = await realpath(outputDirectory);
  const toolchainRoot = texBinDirectory ? path.resolve(texBinDirectory, "..", "..") : null;
  const realToolchainRoot = toolchainRoot ? await realpath(toolchainRoot).catch(() => null) : null;
  let trustedInputCount = 0;
  for (const input of inputs) {
    const candidate = path.isAbsolute(input) ? input : path.resolve(sourceRoot, input);
    const extension = path.extname(input).toLowerCase();
    const isProjectPath = lexicalInside(sourceRoot, candidate);
    const isOutputPath = lexicalInside(outputDirectory, candidate);
    const isToolchainPath = toolchainRoot ? lexicalInside(toolchainRoot, candidate) : false;
    if (!isProjectPath && !isOutputPath && !isToolchainPath) continue;
    trustedInputCount += 1;
    try {
      const resolved = await realpath(candidate);
      if (isProjectPath) {
        const relative = path.relative(realSourceRoot, resolved);
        if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("project source escapes generated root");
      } else if (isOutputPath) {
        const relative = path.relative(realOutputDirectory, resolved);
        if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("build intermediate escapes output directory");
      } else if (isToolchainPath && realToolchainRoot) {
        const relative = path.relative(realToolchainRoot, resolved);
        if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("toolchain dependency escapes toolchain root");
      }
    } catch (error) {
      throw Object.assign(new Error(`SyncTeX input is not a stable source-tree path: ${input}`), { code: "SYNCTEX_INPUT_INVALID", statusCode: 502, cause: error });
    }
  }
  if (!trustedInputCount) throw Object.assign(new Error("SyncTeX contained no trusted authoring or output inputs."), { code: "SYNCTEX_INPUT_INVALID", statusCode: 502 });
}

export async function validatePdf(pdfPath) {
  const bytes = await readFile(pdfPath);
  if (bytes.length < 64 || !bytes.subarray(0, 5).equals(Buffer.from("%PDF-")) || !bytes.includes(Buffer.from("%%EOF"))) {
    throw new Error("LaTeX did not produce a complete PDF.");
  }
  return { bytes: bytes.length };
}

async function sameFileContents(source, destination) {
  let destinationStat;
  try {
    destinationStat = await stat(destination);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  const sourceStat = await stat(source);
  if (!sourceStat.isFile() || !destinationStat.isFile() || sourceStat.size !== destinationStat.size)
    return false;
  const [sourceBytes, destinationBytes] = await Promise.all([
    readFile(source),
    readFile(destination)
  ]);
  return sourceBytes.equals(destinationBytes);
}

async function synchronizeSourceTree(sourceRoot, destinationRoot) {
  await mkdir(destinationRoot, { recursive: true });
  const sourceEntries = await readdir(sourceRoot, { withFileTypes: true });
  const destinationEntries = new Map(
    (await readdir(destinationRoot, { withFileTypes: true })).map(entry => [entry.name, entry])
  );

  for (const entry of sourceEntries) {
    if (entry.isSymbolicLink())
      throw new Error(`Incremental TeX source contains a symbolic link: ${entry.name}`);
    const sourcePath = path.join(sourceRoot, entry.name);
    const destinationPath = path.join(destinationRoot, entry.name);
    const existing = destinationEntries.get(entry.name);
    destinationEntries.delete(entry.name);

    if (entry.isDirectory()) {
      if (existing && !existing.isDirectory())
        await rm(destinationPath, { recursive: true, force: true });
      await synchronizeSourceTree(sourcePath, destinationPath);
      continue;
    }
    if (!entry.isFile())
      throw new Error(`Unsupported incremental TeX source entry: ${entry.name}`);
    if (existing && !existing.isFile())
      await rm(destinationPath, { recursive: true, force: true });
    if (!(await sameFileContents(sourcePath, destinationPath)))
      await copyFile(sourcePath, destinationPath);
  }

  await Promise.all([...destinationEntries.keys()].map(name =>
    rm(path.join(destinationRoot, name), { recursive: true, force: true })
  ));
}

async function sourceTreePathInfo(sourceRoot) {
  const root = path.resolve(sourceRoot);
  const pending = [root];
  let longestPath = root;
  while (pending.length) {
    const directory = pending.pop();
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (absolute.length > longestPath.length) longestPath = absolute;
      if (entry.isDirectory()) pending.push(absolute);
    }
  }
  return { longestPath, longestLength: longestPath.length };
}

function isInsideIncrementalRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

async function rewriteSynctexSourceInputs(synctexPath, compiledSourceRoot, publishedSourceRoot) {
  const compressed = await readFile(synctexPath);
  const text = gunzipSync(compressed).toString("utf8");
  let changed = false;
  const rewritten = text.replace(/^Input:(\d+):(.*)$/gm, (line, tag, inputPath) => {
    const absoluteInput = path.isAbsolute(inputPath)
      ? path.resolve(inputPath)
      : path.resolve(compiledSourceRoot, inputPath);
    if (!isInsideIncrementalRoot(compiledSourceRoot, absoluteInput))
      return line;
    const relative = path.relative(compiledSourceRoot, absoluteInput);
    const publishedPath = path.resolve(publishedSourceRoot, relative).replaceAll("\\", "/");
    changed = true;
    return `Input:${tag}:${publishedPath}`;
  });
  if (changed)
    await writeFile(synctexPath, gzipSync(Buffer.from(rewritten, "utf8")));
}

export class TexLiveAdapter {
  constructor({
    latexmkPath = "latexmk",
    detexPath = "detex",
    texBinDirectory = null,
    runner = runProcess,
    temporaryRoot = os.tmpdir(),
    sourcePathLimit = DEFAULT_SOURCE_PATH_LIMIT
  }) {
    this.latexmkPath = latexmkPath;
    this.detexPath = detexPath;
    this.texBinDirectory = texBinDirectory;
    this.runner = runner;
    this.temporaryRoot = path.resolve(temporaryRoot);
    this.sourcePathLimit = Number.isInteger(sourcePathLimit) && sourcePathLimit > 0 ? sourcePathLimit : null;
  }

  async forPreview(engine) {
    if (!ENGINE_FLAGS[engine]) throw new Error("Unsupported LaTeX engine.");
    if (!this.texBinDirectory) return this;
    const requiredFiles = ["latexmk.exe", `${engine}.exe`, "kpsewhich.exe", "synctex.exe"];
    const available = async (directory) => {
      const files = await Promise.all(requiredFiles.map((name) => stat(path.join(directory, name)).catch((error) => {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        return null;
      })));
      return files.every((file) => file?.isFile());
    };
    if (await available(this.texBinDirectory)) return this;

    const texLiveRoot = path.resolve(this.texBinDirectory, "..", "..", "..");
    const entries = await readdir(texLiveRoot, { withFileTypes: true }).catch((error) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      return [];
    });
    const versions = entries.filter((entry) => entry.isDirectory() && /^\d{4}$/.test(entry.name))
      .map((entry) => entry.name).sort().reverse();
    for (const version of versions) {
      const directory = path.join(texLiveRoot, version, "bin", "windows");
      if (await available(directory)) {
        return new TexLiveAdapter({
          latexmkPath: path.join(directory, "latexmk.exe"),
          texBinDirectory: directory,
          detexPath: this.detexPath,
          runner: this.runner,
          temporaryRoot: this.temporaryRoot,
          sourcePathLimit: this.sourcePathLimit
        });
      }
    }
    return new TexLiveAdapter({
      detexPath: this.detexPath,
      runner: this.runner,
      temporaryRoot: this.temporaryRoot,
      sourcePathLimit: this.sourcePathLimit
    });
  }

  async fingerprint(engine) {
    if (!ENGINE_FLAGS[engine]) throw new Error("Unsupported LaTeX engine.");
    const latexmkPath = await resolveExecutable(this.latexmkPath);
    const binDirectory = this.texBinDirectory || path.dirname(latexmkPath);
    const enginePath = await resolveExecutable(this.texBinDirectory ? path.join(binDirectory, `${engine}.exe`) : engine);
    const kpsewhichPath = await resolveExecutable(this.texBinDirectory ? path.join(binDirectory, "kpsewhich.exe") : "kpsewhich");
    const [latexmkInfo, engineInfo, kpsewhichInfo] = await Promise.all([
      stat(latexmkPath),
      stat(enginePath),
      stat(kpsewhichPath)
    ]);
    const cacheKey = [latexmkPath, enginePath, kpsewhichPath].map((value) => path.resolve(value)).join("\u0000");
    const cacheSignature = [latexmkInfo, engineInfo, kpsewhichInfo]
      .map((info) => `${info.size}:${info.mtimeMs}`)
      .join("|");
    const cached = TOOLCHAIN_FINGERPRINT_CACHE.get(cacheKey);
    if (cached?.signature === cacheSignature) return cached.fingerprint;
    const [latexmkVersion, engineVersion, texmfRoot] = await Promise.all([
      this.runner(latexmkPath, ["-v"], { env: withTexBin(process.env, this.texBinDirectory), timeoutMs: 30000 }),
      this.runner(enginePath, ["--version"], { env: withTexBin(process.env, this.texBinDirectory), timeoutMs: 30000 }),
      this.runner(kpsewhichPath, ["-var-value=TEXMFROOT"], { env: withTexBin(process.env, this.texBinDirectory), timeoutMs: 30000 })
    ]);
    if ([latexmkVersion, engineVersion, texmfRoot].some((result) => result.exitCode !== 0)) {
      throw new Error("Unable to fingerprint the pinned TeX Live toolchain.");
    }
    const engineOutput = `${engineVersion.stdout}\n${engineVersion.stderr}`.trim();
    const fingerprint = {
      engine,
      binDirectory,
      latexmkPath,
      latexmkBytes: latexmkInfo.size,
      latexmkSha256: await sha256File(latexmkPath),
      enginePath: path.resolve(enginePath),
      engineBytes: engineInfo.size,
      engineSha256: await sha256File(enginePath),
      kpsewhichPath: path.resolve(kpsewhichPath),
      kpsewhichBytes: kpsewhichInfo.size,
      kpsewhichSha256: await sha256File(kpsewhichPath),
      texmfRoot: texmfRoot.stdout.trim(),
      texLiveVersion: engineOutput.match(/TeX Live\s+(\d{4})/i)?.[1] || null,
      engineVersion: engineOutput.split(/\r?\n/).find(Boolean) || null,
      latexmkVersion: `${latexmkVersion.stdout}\n${latexmkVersion.stderr}`.split(/\r?\n/).map((line) => line.trim()).find((line) => /Latexmk/i.test(line)) || null
    };
    const result = { ...fingerprint, digest: digestObject(fingerprint) };
    TOOLCHAIN_FINGERPRINT_CACHE.set(cacheKey, { signature: cacheSignature, fingerprint: result });
    return result;
  }

  async compile({
    sourceRoot,
    rootTexFile,
    engine,
    outputDirectory,
    timeoutMs = null,
    incremental = false,
    incrementalSourceDirectory = null,
    publishedSourceRoot = null
  }) {
    if (incremental && incrementalSourceDirectory) {
      await performanceSpan(
        "texlive.source_sync",
        { engine, rootTexFile, incremental: true },
        () => synchronizeSourceTree(sourceRoot, incrementalSourceDirectory)
      );
      sourceRoot = incrementalSourceDirectory;
    }
    if (!ENGINE_FLAGS[engine]) throw new Error("Unsupported LaTeX engine.");
    const requestedSource = path.resolve(sourceRoot);
    const requestedRoot = path.resolve(requestedSource, rootTexFile);
    const relativeRoot = path.relative(requestedSource, requestedRoot);
    if (relativeRoot.startsWith("..") || path.isAbsolute(relativeRoot)) throw new Error("rootTexFile escapes the source tree.");
    await assertRealpathInside(requestedSource, requestedRoot, "rootTexFile");
    await stat(requestedRoot);
    const stableSource = path.resolve(publishedSourceRoot || requestedSource);
    let source = requestedSource;
    let shortSourceRoot = null;
    if (this.sourcePathLimit) {
      const sourcePathInfo = await sourceTreePathInfo(requestedSource);
      if (sourcePathInfo.longestLength >= this.sourcePathLimit) {
        await mkdir(this.temporaryRoot, { recursive: true });
        shortSourceRoot = await mkdtemp(path.join(this.temporaryRoot, "lwb-tex-"));
        try {
          await performanceSpan(
            "texlive.short_source_sync",
            { engine, rootTexFile, longestLength: sourcePathInfo.longestLength },
            () => synchronizeSourceTree(requestedSource, shortSourceRoot)
          );
          const shortPathInfo = await sourceTreePathInfo(shortSourceRoot);
          if (shortPathInfo.longestLength >= this.sourcePathLimit) {
            throw Object.assign(new Error("TeX source paths remain too long after creating a short compilation mirror."), {
              code: "TEX_SOURCE_PATH_TOO_LONG",
              statusCode: 409,
              details: {
                sourcePath: sourcePathInfo.longestPath,
                sourcePathLength: sourcePathInfo.longestLength,
                mirroredPath: shortPathInfo.longestPath,
                mirroredPathLength: shortPathInfo.longestLength,
                limit: this.sourcePathLimit
              }
            });
          }
          source = shortSourceRoot;
        } catch (error) {
          await rm(shortSourceRoot, { recursive: true, force: true }).catch(() => {});
          shortSourceRoot = null;
          throw error;
        }
      }
    }
    const root = path.resolve(source, relativeRoot);
    try {
    const output = path.resolve(outputDirectory);
    await mkdir(output, { recursive: true });
    const stem = path.basename(root, path.extname(root));
    const pdfPath = path.join(output, `${stem}.pdf`);
    const synctexPath = path.join(output, `${stem}.synctex.gz`);
    const bibtexPlan = await performanceSpan(
      "texlive.bibtex_plan",
      { engine, rootTexFile, incremental },
      () => planBibtexRun({ sourceRoot: source, outputDirectory: output, stem, incremental })
    );
    performanceTrace("texlive.bibtex_decision", {
      engine,
      rootTexFile,
      incremental,
      skipBibtex: bibtexPlan.skip,
      hasBbl: bibtexPlan.hasBbl,
      semanticDigest: bibtexPlan.semantic.digest
    });
    // Keep the last successful final artifacts as well as latexmk's dependency
    // database. A non-zero exit code is checked before any artifact is promoted,
    // so removing them up front only forces an otherwise unnecessary TeX pass.
    const execution = await performanceSpan(
      "texlive.latexmk",
      { engine, rootTexFile, incremental },
      () => this.runner(this.latexmkPath, [
        ENGINE_FLAGS[engine],
        ENGINE_COMMANDS[engine],
        bibtexPlan.skip ? "-bibtex-" : "-bibtex",
        "-synctex=1",
        "-interaction=nonstopmode",
        "-halt-on-error",
        "-file-line-error",
        `-outdir=${output}`,
        relativeRoot
      ], {
        cwd: source,
        env: withTexBin(process.env, this.texBinDirectory),
        timeoutMs
      })
    );
    const log = `${execution.stdout}\n${execution.stderr}`.trim().slice(-200000);
    if (execution.exitCode !== 0) {
      if (incremental) {
        await Promise.all([
          rm(pdfPath, { force: true }),
          rm(synctexPath, { force: true })
        ]);
      }
      const summary = latexFailureSummary(log);
      const error = new Error(summary ? `LaTeX 编译失败：${summary}` : "LaTeX compilation failed.");
      error.code = "LATEX_COMPILE_FAILED";
      error.exitCode = execution.exitCode;
      error.log = log;
      error.summary = summary;
      throw error;
    }
    await writeFile(bibtexPlan.statePath, `${JSON.stringify({
      version: BIBTEX_SEMANTIC_STATE_VERSION,
      digest: bibtexPlan.semantic.digest,
      updatedAt: new Date().toISOString()
    }, null, 2)}\n`, "utf8");
    const validation = await performanceSpan(
      "texlive.pdf_validate",
      { engine, rootTexFile },
      () => validatePdf(pdfPath)
    );
    const synctexInfo = await stat(synctexPath).catch(() => null);
    if (!synctexInfo?.isFile() || synctexInfo.size === 0) {
      throw Object.assign(new Error("LaTeX did not produce a usable SyncTeX file."), { code: "SYNCTEX_MISSING", statusCode: 502 });
    }
    let publicationSynctexPath = synctexPath;
    if (path.resolve(source) !== stableSource) {
      publicationSynctexPath = path.join(output, `${stem}.published.synctex.gz`);
      await performanceSpan("texlive.synctex_rewrite", { engine, rootTexFile }, async () => {
        await copyFile(synctexPath, publicationSynctexPath);
        await rewriteSynctexSourceInputs(publicationSynctexPath, source, stableSource);
      });
    }
    await performanceSpan(
      "texlive.synctex_validate",
      { engine, rootTexFile },
      () => assertStableSynctexInputs({
        sourceRoot: stableSource,
        outputDirectory: output,
        synctexPath: publicationSynctexPath,
        texBinDirectory: this.texBinDirectory
      })
    );
    const finalLog = await readFile(path.join(output, `${path.basename(root, path.extname(root))}.log`), "utf8").catch(() => log);
    const [pdfDigest, synctexDigest] = await performanceSpan(
      "texlive.artifact_digest",
      { engine, rootTexFile },
      () => Promise.all([sha256File(pdfPath), sha256File(publicationSynctexPath)])
    );
    return {
      pdfPath,
      synctexPath: publicationSynctexPath,
      pdfDigest,
      synctexDigest,
      exitCode: execution.exitCode,
      log,
      finalLog: finalLog.slice(-200000),
      validation
    };
    } finally {
      if (shortSourceRoot) await rm(shortSourceRoot, { recursive: true, force: true }).catch(() => {});
    }
  }

  async publishArtifacts({ sourcePdfPath, sourceSynctexPath, destinationDirectory, pdfName, synctexName }) {
    const traceStartedAt = Date.now();
    performanceTrace("texlive.artifacts_publish.start", { pdfName, synctexName });
    await mkdir(destinationDirectory, { recursive: true });
    const pdfPath = path.join(destinationDirectory, pdfName);
    const synctexPath = path.join(destinationDirectory, synctexName);
    const pdfTemporary = `${pdfPath}.${randomUUID()}.tmp`;
    const synctexTemporary = `${synctexPath}.${randomUUID()}.tmp`;
    let published = false;
    try {
      await copyFile(sourcePdfPath, pdfTemporary);
      await copyFile(sourceSynctexPath, synctexTemporary);
      await validatePdf(pdfTemporary);
      const synctexInfo = await stat(synctexTemporary);
      if (!synctexInfo.isFile() || synctexInfo.size === 0) throw new Error("SyncTeX artifact is empty.");
      await rename(pdfTemporary, pdfPath);
      await rename(synctexTemporary, synctexPath);
      published = true;
      const [pdfDigest, synctexDigest] = await Promise.all([sha256File(pdfPath), sha256File(synctexPath)]);
      performanceTrace("texlive.artifacts_publish.end", {
        pdfName,
        synctexName,
        durationMs: Date.now() - traceStartedAt
      });
      return { pdfPath, synctexPath, pdfDigest, synctexDigest };
    } catch (error) {
      performanceTrace("texlive.artifacts_publish.error", {
        pdfName,
        synctexName,
        durationMs: Date.now() - traceStartedAt,
        errorCode: error?.code || null,
        errorMessage: error?.message || String(error)
      });
      if (!published) {
        await rm(pdfPath, { force: true }).catch(() => {});
        await rm(synctexPath, { force: true }).catch(() => {});
      }
      throw error;
    } finally {
      await rm(pdfTemporary, { force: true });
      await rm(synctexTemporary, { force: true });
    }
  }

  async #runSynctex(args, timeoutMs = 30000) {
    const executable = this.texBinDirectory ? path.join(this.texBinDirectory, "synctex.exe") : "synctex";
    const execution = await this.runner(executable, args, {
      cwd: this.texBinDirectory || process.cwd(),
      env: withTexBin(process.env, this.texBinDirectory),
      timeoutMs
    });
    const parsed = parseSynctexOutput(`${execution.stdout}\n${execution.stderr}`);
    if (execution.exitCode !== 0) throw Object.assign(new Error("SyncTeX navigation failed."), { code: "SYNCTEX_FAILED", statusCode: 422, execution, parsed });
    return { ...parsed, exitCode: execution.exitCode };
  }

  async synctexInput({ synctexPath, generatedRoot, generatedFile }) {
    const target = await realpath(path.resolve(generatedRoot, generatedFile));
    const name = path.basename(target).toLowerCase();
    for (const input of await readSynctexInputs(synctexPath)) {
      if (path.basename(input).toLowerCase() !== name) continue;
      const recorded = await realpath(path.resolve(generatedRoot, input)).catch(() => null);
      if (recorded !== target) continue;
      // The CLI needs the spelling in the sidecar, including Windows 8.3 aliases.
      return input;
    }
    return generatedFile;
  }

  async synctexView({ pdfPath, synctexPath, generatedFile, inputFile = generatedFile, line, column }) {
    await stat(pdfPath);
    await stat(synctexPath);
    const result = await this.#runSynctex(["view", "-i", `${line}:${column}:${inputFile}`, "-o", path.resolve(pdfPath)]);
    for (const record of result.records) {
      if (record.page && (!record.input || record.input === inputFile)) record.input = generatedFile;
    }
    return result;
  }

  async synctexEdit({ pdfPath, synctexPath, page, x, y }) {
    await stat(pdfPath);
    await stat(synctexPath);
    return this.#runSynctex(["edit", "-o", `${page}:${x}:${y}:${path.resolve(pdfPath)}`]);
  }

  async extractPlainText({ sourceRoot, rootTexFile, timeoutMs = 60000 }) {
    const source = path.resolve(sourceRoot);
    const root = path.resolve(source, rootTexFile);
    const relativeRoot = path.relative(source, root);
    if (relativeRoot.startsWith("..") || path.isAbsolute(relativeRoot)) throw new Error("rootTexFile escapes the source tree.");
    await assertRealpathInside(source, root, "rootTexFile");
    await stat(root);
    await mkdir(this.temporaryRoot, { recursive: true });
    const temporaryRoot = await mkdtemp(path.join(this.temporaryRoot, "workbench-detex-"));
    try {
      const temporary = path.join(temporaryRoot, "body.tex");
      const body = texBodyForPlainText(await readFile(root, "utf8"));
      await writeFile(temporary, `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`, "utf8");
      const command = this.texBinDirectory ? path.join(this.texBinDirectory, "detex.exe") : this.detexPath;
      const execution = await this.runner(command, ["-l", "-c", "-r", temporary], {
        cwd: source,
        env: withTexBin(process.env, this.texBinDirectory),
        timeoutMs
      });
      if (execution.exitCode !== 0) {
        const error = new Error("Unable to extract TeX body text for round-trip validation.");
        error.code = "DETEX_FAILED";
        error.execution = execution;
        throw error;
      }
      return { text: execution.stdout, stderr: execution.stderr.slice(-50000), exitCode: execution.exitCode };
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  }

  async publishPdf({ sourcePdfPath, destinationDirectory, name }) {
    await mkdir(destinationDirectory, { recursive: true });
    const destination = path.join(destinationDirectory, name);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      await copyFile(sourcePdfPath, temporary);
      await validatePdf(temporary);
      await rename(temporary, destination);
      return destination;
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
}
