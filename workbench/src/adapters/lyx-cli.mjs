import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { digestObject, digestTextFile, digestTree, sha256File } from "../core/digest.mjs";
import { markNativeLyxComments, restoreNativeLyxComments } from "../core/lyx-comment-preservation.mjs";
import { applyTexErtPreservations, prepareTexErtPreservations } from "../core/lyx-ert-preservation.mjs";
import { preserveGenericCitations } from "../core/tex-import-preservations.mjs";
import { applyNativeSourceParagraphs, executableTexMask, expandReviewedTexFragments, expandVerifiedEquationAliases, nativeFontProofSource, nativeVerificationDraft, prepareNativeSourceParagraphs, verifyNativeSourceSeals } from "../core/tex-source-preservation.mjs";
import { mergeLyxPackageDeclarations, normalizeListingsPreambleOrder, removeUnusedGeneratedCprotect, restoreAbstractBeforeMaketitle, stripLyxExportMetadata } from "../core/lyx-export-normalizer.mjs";
import { normalizeGeneratedLyxPreamble, normalizeImportedLyxPreamble } from "../core/lyx-import-normalizer.mjs";
import { prepareLyxListingsForParser } from "../core/tex-lyx-serialization.mjs";
import { assessTexRoundTrip } from "../core/tex-roundtrip.mjs";
import { normalizeLyxGraphicsToSupportedFormats, normalizeTexGraphicsAgainstProject, normalizeTexGraphicsToSupportedFormats } from "../core/pdf-graphics-policy.mjs";
import { preserveLyxLocalDisplay } from "../core/lyx-local-display-preservation.mjs";
import {
  auditLatexRoundtripSafety,
  auditLyxRoundtripSafety
} from "../core/latex-roundtrip-safety.mjs";
import { runProcess } from "./process-runner.mjs";
import { activateProcessWindow } from "./windows-foreground-window.mjs";

const WORKBENCH_EXPORT_PREFERENCES = "lyxrc-apply \\plaintext_linelen 0";
const LYX_FINGERPRINT_CACHE = new Map();
const LYX_FINGERPRINT_CACHE_TTL_MS = 30000;

function assertNativeBatchReadable(execution) {
  if (/LYX_BATCH_PARSE_ERROR/.test(`${execution.stdout || ""}\n${execution.stderr || ""}`)) {
    throw Object.assign(new Error("LyX 读取文件时发现未知字段或损坏结构，已停止保存和导出。原始文件保持完整，请检查读取诊断。"), {
      code: "LYX_NATIVE_PARSE_FAILED", execution
    });
  }
}

async function resourceCopyFailure(execution, sourceRoot, destinationRoot) {
  const warnings = `${execution.stdout || ""}\n${execution.stderr || ""}`.split(/\r?\n/)
    .filter((line) => /Could not (?:copy file|create directory for file)|Not overwriting existing file/i.test(line));
  for (const warning of warnings) {
    // tex2lyx copies a resource once per reference. Repeated references emit
    // this warning even in a fresh destination; accept only proven identical
    // bytes at the same confined project path, never a blanket warning bypass.
    const match = warning.match(/Not overwriting existing file [`'"](.+)[´'"]\.?\s*$/i);
    if (match) {
      const destination = path.resolve(destinationRoot, match[1]);
      const relative = path.relative(destinationRoot, destination);
      if (relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)) {
        const source = path.resolve(sourceRoot, relative);
        const identical = await (async () => {
          const [actualSource, actualDestination, actualSourceRoot, actualDestinationRoot] = await Promise.all([
            realpath(source), realpath(destination), realpath(sourceRoot), realpath(destinationRoot)
          ]);
          if (!actualSource.startsWith(`${actualSourceRoot}${path.sep}`)
            || !actualDestination.startsWith(`${actualDestinationRoot}${path.sep}`)) return false;
          const [sourceInfo, destinationInfo] = await Promise.all([stat(source), stat(destination)]);
          return sourceInfo.isFile() && destinationInfo.isFile() && sourceInfo.size === destinationInfo.size
            && await sha256File(source) === await sha256File(destination);
        })().catch(() => false);
        if (identical) continue;
      }
    }
    return warning;
  }
  return null;
}

function legacyEquationPreservations(source, requested) {
  if (expandVerifiedEquationAliases(source).supported) return requested;
  const bodyStart = source.search(/\\begin\s*\{document\}/);
  if (bodyStart < 0) return requested;
  const automatic = [];
  for (const match of source.slice(bodyStart).matchAll(/(?<!\\)\\be(?![A-Za-z@])[\s\S]*?(?<!\\)\\ee(?![A-Za-z@])/g)) {
    const start = bodyStart + match.index;
    const prefix = source.slice(source.lastIndexOf("\n", start) + 1, start);
    if (/(?<!\\)%/.test(prefix)) continue;
    const text = match[0];
    // Reviewed fragments already contain the author's chosen source. Preserve
    // a complete alias equation rather than asking tex2lyx to parse part of it
    // in text mode, where it discards ^ and _ while still returning exit zero.
    if (requested.some((item) => item.text?.includes(text))) continue;
    if (requested.some((item) => text.includes(item.text))) throw Object.assign(new Error("旧式公式与局部审阅片段重叠；请保留完整公式后再转换。"), { code: "ERT_FRAGMENT_OVERLAP" });
    automatic.push({ reviewId: `legacy-equation-${automatic.length + 1}`, text, startLine: source.slice(0, start).split("\n").length });
  }
  return [...requested, ...automatic];
}

function exportArguments(destination, source) {
  return [
    "-batch",
    "-n",
    "-f",
    "none",
    "-x",
    WORKBENCH_EXPORT_PREFERENCES,
    "-E",
    "latex",
    destination,
    source
  ];
}

async function optionalTree(directory) {
  try {
    const tree = await digestTree(directory);
    return { path: directory, digest: tree.digest, files: tree.manifest.length };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function firstVersionLine(output) {
  return String(output || "").split(/\r?\n/).map((line) => line.trim()).find(Boolean) || null;
}

function preserveRevtexTitleComment(source) {
  const mask = executableTexMask(source);
  const body = /\\begin\s*\{document\}/.exec(mask);
  if (!body) return source;
  const bodyStart = body.index + body[0].length;
  const title = /^[ \t]*\\maketitle[ \t]*\r?\n/m.exec(mask.slice(bodyStart));
  if (!title) return source;
  const start = bodyStart + title.index;
  const afterTitle = start + title[0].length;
  const original = /^([ \t]*\\maketitle)[ \t]*(%[^\r\n]*)?(\r?\n)$/.exec(source.slice(start, afterTitle));
  if (!original) return source;
  const [, command, inlineComment, newline] = original;
  const after = source.slice(afterTitle);
  if (!inlineComment && !/^[ \t]*%/.test(after)) return source;
  // tex2lyx consumes comments after REVTeX's implicit title command until
  // a paragraph boundary. Put same-line and subsequent comments after it.
  return `${source.slice(0, start)}${command}${newline}${newline}${inlineComment ? `${inlineComment}${newline}` : ""}${after}`;
}

const SIMPLE_REVTEX_EMAIL = /\\email(?![A-Za-z@])\s*(?:\[[^\]\r\n]*\]\s*)?\{(?<address>(?:[A-Za-z0-9.+_-]|\\_)+@[A-Za-z0-9.-]+)\}/g;

function protectRevtexEmailAddresses(source) {
  const mask = executableTexMask(source);
  const body = /\\begin\s*\{document\}/.exec(mask);
  if (!body) return source;
  const start = body.index + body[0].length;
  const titleOffset = mask.slice(start).search(/\\maketitle(?![A-Za-z@])/);
  if (titleOffset < 0) return source;
  const frontMatter = mask.slice(start, start + titleOffset);
  const edits = [];
  let cursor = 0;
  let depth = 0;
  for (const match of frontMatter.matchAll(SIMPLE_REVTEX_EMAIL)) {
    for (; cursor < match.index; cursor += 1) {
      if (frontMatter[cursor] === "\\" && /[{}]/.test(frontMatter[cursor + 1] || "")) {
        cursor += 1;
      } else if (frontMatter[cursor] === "{") depth += 1;
      else if (frontMatter[cursor] === "}") depth -= 1;
    }
    if (depth === 0) edits.push(match);
  }
  // tex2lyx parses Author Email as text but LyX exports it verbatim. Escape
  // underscores only in the parser input so the address stays a title layout.
  let result = source;
  for (const match of edits.reverse()) {
    const offset = start + match.index;
    if (source.slice(offset, offset + match[0].length) !== match[0]) continue;
    const escaped = match[0].slice(0, -match.groups.address.length - 1)
      + match.groups.address.replace(/(?<!\\)_/g, "\\_") + "}";
    result = result.slice(0, offset) + escaped + result.slice(offset + match[0].length);
  }
  return result;
}

function provideRevtexNumericNatbibToParser(source) {
  const mask = executableTexMask(source);
  const body = /\\begin\s*\{document\}/.exec(mask);
  if (!body) return source;
  const preamble = mask.slice(0, body.index);
  const options = preamble.match(/\\documentclass\s*\[([^\]]*)\]\s*\{revtex4-2\}/)?.[1]
    ?.split(",").map((option) => option.trim()) ?? [];
  if (!options.some((option) => /^(?:aps|pr[albcdeqx]|prresearch|numerical)$/.test(option))
    || options.some((option) => /^(?:rmp|author-year|aip|aap|sor)$/.test(option))
    || /\\(?:citestyle|setcitestyle|bibpunct|PassOptionsToPackage)\b/.test(preamble)) return source;
  const citationPackages = [...preamble.matchAll(/\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{([^{}]*)\}/g)]
    .filter((call) => call[1].split(",").some((name) => ["natbib", "biblatex"].includes(name.trim())));
  const declaration = "\\usepackage[numbers]{natbib}";
  if (citationPackages.length) {
    const [existing] = citationPackages;
    // An optionless Natbib declaration leaves REVTeX's numerical defaults in
    // effect, but tex2lyx interprets it as a request for author-year mode.
    if (citationPackages.length !== 1 || !/^\\usepackage\s*\{\s*natbib\s*\}$/.test(existing[0])
      || source.slice(existing.index, existing.index + existing[0].length) !== existing[0]) return source;
    return source.slice(0, existing.index) + declaration + source.slice(existing.index + existing[0].length);
  }
  // REVTeX loads natbib internally. tex2lyx needs this parser-only declaration
  // before reading the body or it turns \citep and \citet into raw TeX insets.
  // The LyX REVTeX layout provides natbib-internal, so export adds no package.
  return source.slice(0, body.index) + `${declaration}\n` + source.slice(body.index);
}

function normalizeHyperrefSwitchesForParser(source) {
  const mask = executableTexMask(source);
  const start = mask.search(/\\begin\s*\{document\}/);
  if (start < 0) return source;
  const preamble = source.slice(0, start);
  const calls = [...mask.slice(0, start).matchAll(/\\usepackage\s*\[([^\]{}%]*)\]\s*\{hyperref\}/g)];
  let prepared = preamble;
  for (const call of calls.reverse()) {
    if (preamble.slice(call.index, call.index + call[0].length) !== call[0]) continue;
    // The package accepts the bare switches as true, whereas tex2lyx only
    // imports the explicit boolean values into its native PDF settings.
    const options = call[1].replace(/(^|,)(\s*)(breaklinks|colorlinks)(\s*)(?=,|$)/g, "$1$2$3=true$4");
    const normalized = call[0].replace(`[${call[1]}]`, `[${options}]`);
    prepared = prepared.slice(0, call.index) + normalized + prepared.slice(call.index + call[0].length);
  }
  return prepared + source.slice(start);
}

async function normalizeRoundTripTex(targetPath, referenceSource, original) {
  const withoutUnusedCprotect = removeUnusedGeneratedCprotect(original, referenceSource);
  const metadataStripped = stripLyxExportMetadata(withoutUnusedCprotect);
  const packagesMerged = mergeLyxPackageDeclarations(metadataStripped);
  const listingsOrdered = normalizeListingsPreambleOrder(packagesMerged);
  const structureNormalized = restoreAbstractBeforeMaketitle(listingsOrdered, referenceSource);
  const graphicsNormalized = normalizeTexGraphicsToSupportedFormats(structureNormalized);
  if (graphicsNormalized.blockedReasons.length) {
    throw Object.assign(new Error(graphicsNormalized.blockedReasons.join(" ")), {
      code: "GRAPHICS_POLICY_VIOLATION",
      details: graphicsNormalized.blockedReasons
    });
  }
  // Windows LyX and preamble normalization may produce mixed line endings.
  // Retain the input bytes only if every non-EOL character already matches.
  const normalized = graphicsNormalized.tex.replaceAll("\r\n", "\n") === referenceSource.replaceAll("\r\n", "\n")
    ? referenceSource : graphicsNormalized.tex;
  const safety = auditLatexRoundtripSafety(normalized, { referenceTex: referenceSource, filePath: path.basename(targetPath) });
  if (!safety.compliant) {
    throw Object.assign(new Error("LyX 往返导出产生了重复 textbackslash 转义，已停止转换。"), {
      code: "LATEX_ROUNDTRIP_ESCAPE_CORRUPTION",
      details: safety
    });
  }
  if (normalized !== original) await writeFile(targetPath, normalized, "utf8");
  return [
    ...(withoutUnusedCprotect !== original ? [{
      code: "remove-unused-generated-cprotect",
      message: "已移除 LyX 自动生成但未使用的 cprotect 加载声明。"
    }] : []),
    ...(packagesMerged !== metadataStripped ? [{
      code: "merge-roundtrip-package-declarations",
      message: "已合并 LyX 往返导出产生的重复宏包声明与选项。"
    }] : []),
      ...(structureNormalized !== listingsOrdered ? [{
        code: "restore-abstract-before-maketitle",
        message: "已恢复往返前 TeX 中摘要位于 maketitle 之前的前置结构。"
      }] : []),
      ...(listingsOrdered !== packagesMerged ? [{
        code: "restore-listings-package-order",
        message: "已将 listings 宏包声明恢复到 lstset 配置之前。"
      }] : []),
    ...graphicsNormalized.normalizations
  ];
}

async function matchingTextClass(layoutRoots, documentClass) {
  for (const root of layoutRoots) {
    let names = [];
    try {
      names = (await readdir(root)).filter((name) => name.toLowerCase().endsWith(".layout"));
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    const exact = names.find((name) => path.basename(name, ".layout") === documentClass);
    if (exact) return path.basename(exact, ".layout");
  }
  for (const root of layoutRoots) {
    let names = [];
    try {
      names = (await readdir(root)).filter((name) => name.toLowerCase().endsWith(".layout"));
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const name of names) {
      const contents = await readFile(path.join(root, name), "utf8");
      const declaration = contents.slice(0, 16384).match(/\\DeclareLaTeXClass(?:\[([^\]]+)\])?\{/);
      const aliases = (declaration?.[1] || "").split(",").map((item) => item.trim());
      if (aliases.includes(documentClass)) return path.basename(name, ".layout");
    }
  }
  return null;
}

export class LyxCliAdapter {
  constructor({ executablePath, runner = runProcess, spawnProcess = spawn, foregroundActivator = activateProcessWindow, userDirectory = null }) {
    this.executablePath = path.resolve(executablePath);
    this.userDirectory = userDirectory ? path.resolve(userDirectory) : null;
    this.runner = runner;
    this.spawnProcess = spawnProcess;
    this.foregroundActivator = foregroundActivator;
  }

  #commandArguments(args) {
    return this.userDirectory ? ["-userdir", this.userDirectory, ...args] : args;
  }

  async fingerprint() {
    const info = await stat(this.executablePath);
    const tex2lyxPath = path.join(path.dirname(this.executablePath), "tex2lyx.exe");
    const tex2lyxInfo = await stat(tex2lyxPath);
    const cacheKey = `${this.executablePath}\u0000${tex2lyxPath}\u0000${this.userDirectory || ""}`;
    const cacheSignature = `${info.size}:${info.mtimeMs}|${tex2lyxInfo.size}:${tex2lyxInfo.mtimeMs}`;
    const cached = LYX_FINGERPRINT_CACHE.get(cacheKey);
    if (cached?.signature === cacheSignature
      && Date.now() - cached.cachedAt < LYX_FINGERPRINT_CACHE_TTL_MS) {
      return cached.fingerprint;
    }
    const version = await this.runner(tex2lyxPath, ["-version"], { timeoutMs: 30000 });
    if (version.exitCode !== 0) throw new Error("Unable to fingerprint the pinned LyX toolchain.");
    const systemRoot = path.resolve(path.dirname(this.executablePath), "..", "Resources");
    const userRoot = this.userDirectory || path.join(process.env.LOCALAPPDATA || "", "SuperLyXCommunity", "LyXProfile");
    const resources = {
      systemLayouts: await optionalTree(path.join(systemRoot, "layouts")),
      systemModules: await optionalTree(path.join(systemRoot, "modules")),
      userLayouts: userRoot ? await optionalTree(path.join(userRoot, "layouts")) : null,
      userModules: userRoot ? await optionalTree(path.join(userRoot, "modules")) : null
    };
    const fingerprint = {
      executablePath: this.executablePath,
      bytes: info.size,
      modifiedAt: info.mtime.toISOString(),
      sha256: await sha256File(this.executablePath),
      version: firstVersionLine(`${version.stdout}\n${version.stderr}`),
      tex2lyxPath,
      tex2lyxBytes: tex2lyxInfo.size,
      tex2lyxSha256: await sha256File(tex2lyxPath),
      resources
    };
    const result = { ...fingerprint, digest: digestObject(fingerprint) };
    LYX_FINGERPRINT_CACHE.set(cacheKey, { signature: cacheSignature, cachedAt: Date.now(), fingerprint: result });
    return result;
  }

  async openDocument({ sourceLyxPath, contextFilePath = null, capability = null }) {
    const source = path.resolve(sourceLyxPath);
    await Promise.all([access(this.executablePath), access(source)]);
    const child = this.spawnProcess(this.executablePath, this.#commandArguments(["--no-remote", source]), {
      cwd: path.dirname(source),
      detached: true,
      stdio: "ignore",
      windowsHide: false,
      env: contextFilePath || capability
        ? {
          ...process.env,
          ...(contextFilePath ? { LYX_WORKBENCH_CONTEXT_FILE: path.resolve(contextFilePath) } : {}),
          ...(capability ? { LYX_WORKBENCH_CAPABILITY: String(capability) } : {})
        }
        : process.env
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
    const foreground = typeof this.foregroundActivator === "function"
      ? await this.foregroundActivator(child.pid, { timeoutMs: 8000 }).catch(() => ({ activated: false, reason: "foreground-activation-failed" }))
      : { activated: false, reason: "foreground-activation-disabled" };
    if (child.exitCode != null || child.signalCode != null) {
      const reason = child.exitCode != null ? `exit code ${child.exitCode}` : `signal ${child.signalCode}`;
      throw Object.assign(new Error(`LyX exited before the editor launch completed (${reason}).`), {
        code: "NATIVE_EDITOR_EXITED",
        statusCode: 502
      });
    }
    return { opened: true, sourceLyxPath: source, processId: Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null, foreground };
  }

  async exportDocument({ sourceLyxPath, destinationTexPath, timeoutMs = 120000 }) {
    const source = path.resolve(sourceLyxPath);
    const destination = path.resolve(destinationTexPath);
    await access(source);
    try {
      await access(destination);
      throw new Error("LyX export destination already exists; staging must be unique.");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await mkdir(path.dirname(destination), { recursive: true });
    const sourceDigestBefore = await digestTextFile(source);
    const execution = await this.runner(
      this.executablePath,
      this.#commandArguments(exportArguments(destination, source)),
      { cwd: path.dirname(source), timeoutMs }
    );
    const sourceDigestAfter = await digestTextFile(source);
    assertNativeBatchReadable(execution);
    if (execution.exitCode !== 0) {
      const error = new Error("LyX batch export failed.");
      error.code = "LYX_EXPORT_FAILED";
      error.execution = execution;
      throw error;
    }
    try {
      const output = await stat(destination);
      if (!output.isFile() || output.size === 0) throw new Error("LyX export did not create a usable TeX file.");
    } catch (error) {
      if (!error.code) error.code = "LYX_EXPORT_MISSING";
      throw error;
    }
    const rawOutput = await readFile(destination, "utf8");
    const sourceLyx = await readFile(source, "utf8");
    const cleanOutput = normalizeListingsPreambleOrder(stripLyxExportMetadata(removeUnusedGeneratedCprotect(rawOutput, sourceLyx)));
    const graphicsNormalized = normalizeTexGraphicsToSupportedFormats(cleanOutput);
    if (graphicsNormalized.blockedReasons.length) {
      throw Object.assign(new Error(graphicsNormalized.blockedReasons.join(" ")), {
        code: "GRAPHICS_POLICY_VIOLATION",
        details: graphicsNormalized.blockedReasons
      });
    }
    const roundtripSafety = auditLatexRoundtripSafety(graphicsNormalized.tex, { filePath: path.basename(destination) });
    if (!roundtripSafety.compliant) {
      throw Object.assign(new Error("LyX 导出包含重复 textbackslash 转义，已停止生成发布候选。"), {
        code: "LATEX_ROUNDTRIP_ESCAPE_CORRUPTION",
        details: roundtripSafety
      });
    }
    if (graphicsNormalized.tex !== rawOutput) await writeFile(destination, graphicsNormalized.tex, "utf8");
    return {
      sourceDigestBefore,
      sourceDigestAfter,
      destinationTexPath: destination,
      exitCode: execution.exitCode,
      stdout: execution.stdout.slice(-100000),
      stderr: execution.stderr.slice(-100000)
    };
  }

  async #preserveNativeComments({ originalLyx, candidateLyx, sourceTex, source, destination, timeoutMs }) {
    if (!/^\\begin_inset Note Comment$/m.test(candidateLyx)) return { lyx: candidateLyx, count: 0 };
    const nonce = randomUUID().replaceAll("-", "");
    const marked = markNativeLyxComments(originalLyx, nonce);
    if (!marked.comments.length) return { lyx: candidateLyx, count: 0 };

    // Keep paths in the staged TeX tree resolvable when LyX exports the probe.
    // The extra LaTeX and any exported resources live in a disposable folder.
    const probeRoot = await mkdtemp(path.join(path.dirname(destination), ".workbench-comments-"));
    const probeLyx = path.join(path.dirname(source), `.workbench-comments-${nonce}.lyx`);
    const probeTex = path.join(probeRoot, "comments.tex");
    let probeWritten = false;
    try {
      await writeFile(probeLyx, marked.lyx, { encoding: "utf8", flag: "wx" });
      probeWritten = true;
      const execution = await this.runner(this.executablePath, this.#commandArguments(exportArguments(probeTex, probeLyx)), {
        cwd: path.dirname(source), timeoutMs
      });
      assertNativeBatchReadable(execution);
      if (execution.exitCode !== 0) return { lyx: candidateLyx, count: 0, probeFailed: true };
      return restoreNativeLyxComments({ candidateLyx, sourceTex, markedExport: await readFile(probeTex, "utf8"), comments: marked.comments });
    } catch {
      return { lyx: candidateLyx, count: 0, probeFailed: true };
    } finally {
      await Promise.all([
        ...(probeWritten ? [rm(probeLyx, { force: true })] : []),
        rm(probeRoot, { recursive: true, force: true })
      ]);
    }
  }

  async importRoundTrip({ sourceTexPath, destinationLyxPath, textClass = null, preserveFragments = [], preserveLocalDisplay = null, timeoutMs = 180000 }) {
    const source = path.resolve(sourceTexPath);
    const destination = path.resolve(destinationLyxPath);
    await access(source);
    try {
      await access(destination);
      throw new Error("TeX-to-LyX destination already exists; staging must be unique.");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await mkdir(path.dirname(destination), { recursive: true });
    const tex2lyxPath = path.join(path.dirname(this.executablePath), "tex2lyx.exe");
    const sourceText = await readFile(source, "utf8");
    // Resolve legacy extensionless references against the staged project
    // before tex2lyx runs; otherwise a same-stem EPS can be selected.
    const sourceGraphics = await normalizeTexGraphicsAgainstProject(
      path.dirname(source),
      source,
      sourceText
    );
    if (sourceGraphics.blockedReasons.length) {
      throw Object.assign(new Error(sourceGraphics.blockedReasons.join(" ")), {
        code: "GRAPHICS_POLICY_VIOLATION",
        details: sourceGraphics.blockedReasons
      });
    }
    const normalizedSourceText = sourceGraphics.tex;
    const documentClass = executableTexMask(normalizedSourceText).match(/\\documentclass\s*(?:\[[^\]]*\]\s*)?\{([^{}]+)\}/)?.[1]?.trim() || null;
    const systemLayouts = path.resolve(path.dirname(this.executablePath), "..", "Resources", "layouts");
    const userLayouts = path.join(this.userDirectory || path.join(process.env.LOCALAPPDATA || "", "SuperLyXCommunity", "LyXProfile"), "layouts");
    const selectedTextClass = textClass || (documentClass ? await matchingTextClass([userLayouts, systemLayouts], documentClass) : null);
    const nativeSourceSupport = (await readFile(path.resolve(systemLayouts, "..", "citeengines", "natbib.citeengine"), "utf8").catch(() => "")).includes("# Workbench native source paragraphs v1");
    const explicitPreservations = expandReviewedTexFragments(normalizedSourceText, preserveFragments);
    const requestedPreservations = preserveGenericCitations(normalizedSourceText, legacyEquationPreservations(normalizedSourceText, explicitPreservations), { native: nativeSourceSupport });
    const prepared = requestedPreservations.length
      ? prepareTexErtPreservations(normalizedSourceText, requestedPreservations)
      : { markedTex: normalizedSourceText, fragments: [] };
    const classSource = documentClass === "revtex4-2"
      ? provideRevtexNumericNatbibToParser(preserveRevtexTitleComment(protectRevtexEmailAddresses(prepared.markedTex))) : prepared.markedTex;
    const parserSource = normalizeHyperrefSwitchesForParser(classSource);
    const listingsSource = prepareLyxListingsForParser(parserSource);
    const nativeSource = nativeSourceSupport ? prepareNativeSourceParagraphs(listingsSource) : { markedTex: listingsSource, fragments: [] };
    const equationAliases = expandVerifiedEquationAliases(nativeSource.markedTex);
    const importSourcePath = prepared.fragments.length || nativeSource.fragments.length || equationAliases.tex !== sourceText
      ? path.join(path.dirname(source), `.workbench-review-${randomUUID()}.tex`)
      : source;
    if (importSourcePath !== source) await writeFile(importSourcePath, equationAliases.tex, { encoding: "utf8", flag: "wx" });
    const args = ["-copyfiles"];
    if (selectedTextClass) args.push("-c", selectedTextClass);
    args.push(importSourcePath, destination);
    let imported;
    try {
      imported = await this.runner(tex2lyxPath, this.#commandArguments(args), { cwd: path.dirname(source), timeoutMs });
    } finally {
      if (importSourcePath !== source) await rm(importSourcePath, { force: true });
    }
    const roundTripTexPath = destination.replace(/\.lyx$/i, ".tex");
    if (imported.exitCode !== 0) {
      const error = new Error("TeX-to-LyX conversion failed.");
      error.code = "TEX_TO_LYX_FAILED";
      error.execution = imported;
      throw error;
    }
    const copyFailure = await resourceCopyFailure(imported, path.dirname(source), path.dirname(destination));
    if (copyFailure) {
      const error = new Error("TeX-to-LyX could not copy a referenced project resource; the candidate was blocked to avoid a dangling file reference.");
      error.code = "TEX_TO_LYX_RESOURCE_COPY_FAILED";
      error.execution = imported;
      error.details = { warning: copyFailure };
      throw error;
    }
    const candidateInfo = await stat(destination).catch(() => null);
    if (!candidateInfo?.isFile() || candidateInfo.size === 0) {
      throw Object.assign(new Error("LyX candidate was not created."), { code: "TEX_TO_LYX_OUTPUT_MISSING" });
    }
    let lyxText = await readFile(destination, "utf8");
    const preserved = prepared.fragments.length
      ? applyTexErtPreservations(lyxText, prepared.fragments)
      : { lyx: lyxText, preservations: [] };
    if (preserved.lyx !== lyxText) {
      lyxText = preserved.lyx;
      await writeFile(destination, lyxText, "utf8");
    }
    const sourcePreserved = applyNativeSourceParagraphs(lyxText, nativeSource.fragments);
    if (sourcePreserved.lyx !== lyxText) {
      lyxText = sourcePreserved.lyx;
      await writeFile(destination, lyxText, "utf8");
    }
    const originalLyx = preserveLocalDisplay?.lyxPath ? await readFile(path.resolve(preserveLocalDisplay.lyxPath), "utf8") : null;
    const nativeComments = originalLyx === null ? { lyx: lyxText, count: 0 } : await this.#preserveNativeComments({
      originalLyx, candidateLyx: lyxText, sourceTex: normalizedSourceText, source, destination, timeoutMs
    });
    if (nativeComments.lyx !== lyxText) {
      lyxText = nativeComments.lyx;
      await writeFile(destination, lyxText, "utf8");
    }
    const preferredLyxGraphics = new Map();
    const ambiguousGraphicsStems = new Set();
    for (const reference of sourceGraphics.references) {
      const normalizedReference = String(reference.normalized || "").split("\\").join("/");
      const extension = path.posix.extname(normalizedReference).toLowerCase();
      if (extension !== ".pdf" && extension !== ".png") continue;
      const stem = normalizedReference.slice(0, -extension.length).toLowerCase();
      if (ambiguousGraphicsStems.has(stem)) continue;
      const existing = preferredLyxGraphics.get(stem);
      if (existing && existing.toLowerCase() !== normalizedReference.toLowerCase()) {
        preferredLyxGraphics.delete(stem);
        ambiguousGraphicsStems.add(stem);
      } else {
        preferredLyxGraphics.set(stem, normalizedReference);
      }
    }
    const normalizedGraphics = normalizeLyxGraphicsToSupportedFormats(lyxText, {
      preferredReferences: preferredLyxGraphics
    });
    if (normalizedGraphics.blockedReasons.length) {
      throw Object.assign(new Error(normalizedGraphics.blockedReasons.join(" ")), {
        code: "GRAPHICS_POLICY_VIOLATION",
        details: normalizedGraphics.blockedReasons
      });
    }
    if (normalizedGraphics.lyx !== lyxText) {
      lyxText = normalizedGraphics.lyx;
      await writeFile(destination, lyxText, "utf8");
    }
    let localDisplay = { lyx: lyxText, diagnostics: [] };
    if (originalLyx !== null) {
      localDisplay = await preserveLyxLocalDisplay({
        originalLyx,
        candidateLyx: lyxText,
        originalRoot: path.resolve(preserveLocalDisplay.rootPath || path.dirname(preserveLocalDisplay.lyxPath)),
        candidateRoot: path.dirname(source)
      });
      if (localDisplay.lyx !== lyxText) {
        lyxText = localDisplay.lyx;
        await writeFile(destination, lyxText, "utf8");
      }
    }
    const normalized = normalizeImportedLyxPreamble({ sourceTex: normalizedSourceText, candidateLyx: lyxText });
    if (normalized.blockedReasons.length) {
      const error = new Error(normalized.blockedReasons.join(" "));
      error.code = "TEX_TO_LYX_NORMALIZATION_BLOCKED";
      error.details = normalized.blockedReasons;
      throw error;
    }
    if (normalized.lyx !== lyxText) {
      lyxText = normalized.lyx;
      await writeFile(destination, lyxText, "utf8");
    }
    const candidateSafety = auditLyxRoundtripSafety(lyxText, { filePath: path.basename(destination) });
    if (!candidateSafety.compliant) {
      throw Object.assign(new Error("TeX 到 LyX 候选的注释仍包含重复 textbackslash 转义。"), {
        code: "LATEX_ROUNDTRIP_ESCAPE_CORRUPTION",
        details: candidateSafety
      });
    }
    // Verify boundary paragraphs and nested font changes using their actual
    // native export first. Replaying original TeX must never hide a lost
    // citation or a changed formula in the imported editable paragraph.
    const verificationDraft = nativeVerificationDraft(lyxText, sourcePreserved.preserved);
    if (verificationDraft !== null) await writeFile(destination, verificationDraft, "utf8");
    let exported = await this.runner(
      this.executablePath,
      this.#commandArguments(exportArguments(roundTripTexPath, destination)),
      { cwd: path.dirname(destination), timeoutMs }
    );
    assertNativeBatchReadable(exported);
    if (exported.exitCode !== 0) {
      const error = new Error("LyX round-trip export failed.");
      error.code = "TEX_TO_LYX_ROUNDTRIP_EXPORT_FAILED";
      error.execution = exported;
      throw error;
    }
    let roundTripInfo = await stat(roundTripTexPath).catch(() => null);
    if (!roundTripInfo?.isFile() || roundTripInfo.size === 0) {
      throw Object.assign(new Error("Round-trip TeX was not created."), { code: "TEX_TO_LYX_OUTPUT_MISSING" });
    }
    const rawRoundTripTex = await readFile(roundTripTexPath, "utf8");
    let exportNormalizations = await normalizeRoundTripTex(roundTripTexPath, normalizedSourceText, rawRoundTripTex);
    const normalizedRoundTrip = await readFile(roundTripTexPath, "utf8");
    if (verificationDraft !== null) {
      const proof = assessTexRoundTrip({ originalTex: nativeFontProofSource(normalizedSourceText), roundTripTex: normalizedRoundTrip });
      if (proof.status !== "ready") {
        lyxText = verificationDraft;
        sourcePreserved.preserved = sourcePreserved.preserved.filter((item) => !item.verifyNative);
      }
    }
    const generatedNormalization = normalizeGeneratedLyxPreamble({
      sourceTex: normalizedSourceText,
      candidateLyx: lyxText,
      roundTripTex: normalizedRoundTrip,
      rawRoundTripTex
    });
    if (generatedNormalization.blockedReasons.length) {
      const error = new Error(generatedNormalization.blockedReasons.join(" "));
      error.code = "TEX_TO_LYX_NORMALIZATION_BLOCKED";
      error.details = generatedNormalization.blockedReasons;
      throw error;
    }
    const exportExecutions = [exported];
    if (generatedNormalization.lyx !== lyxText || sourcePreserved.preserved.length) {
      lyxText = generatedNormalization.lyx;
      await writeFile(destination, lyxText, "utf8");
      // The generated-preamble pass can remove duplicate class macros. Seal
      // only after that last change, since provenance includes macro context.
      // This is fresh staging output with explicit pending-v1 markers; never
      // reinitialize provenance on an existing authoring document.
      if (sourcePreserved.preserved.length) {
        const sealedPath = path.join(path.dirname(destination), `.workbench-sealed-${randomUUID()}.lyx`);
        try {
          const sealed = await this.runner(this.executablePath, this.#commandArguments(["-batch", "-n", "-f", "none", "-E", "lyx", sealedPath, destination]), { cwd: path.dirname(destination), timeoutMs });
          assertNativeBatchReadable(sealed);
          if (sealed.exitCode !== 0) throw Object.assign(new Error("Native source provenance could not be sealed."), { code: "TEX_SOURCE_PROVENANCE_SEAL_FAILED", execution: sealed });
          const sealedText = await readFile(sealedPath, "utf8");
          verifyNativeSourceSeals(lyxText, sealedText, sourcePreserved.preserved.length);
          lyxText = sealedText;
        } finally { await rm(sealedPath, { force: true }); }
        await writeFile(destination, lyxText, "utf8");
      }
      await rm(roundTripTexPath, { force: true });
      exported = await this.runner(
        this.executablePath,
        this.#commandArguments(exportArguments(roundTripTexPath, destination)),
        { cwd: path.dirname(destination), timeoutMs }
      );
      exportExecutions.push(exported);
      assertNativeBatchReadable(exported);
      if (exported.exitCode !== 0) {
        const error = new Error("LyX round-trip export failed after preamble normalization.");
        error.code = "TEX_TO_LYX_ROUNDTRIP_EXPORT_FAILED";
        error.execution = exported;
        throw error;
      }
      roundTripInfo = await stat(roundTripTexPath).catch(() => null);
      if (!roundTripInfo?.isFile() || roundTripInfo.size === 0) {
        throw Object.assign(new Error("Normalized LyX round trip did not create TeX output."), { code: "TEX_TO_LYX_OUTPUT_MISSING" });
      }
      exportNormalizations = await normalizeRoundTripTex(roundTripTexPath, normalizedSourceText, await readFile(roundTripTexPath, "utf8"));
    }
    return {
      sourceTexPath: source,
      destinationLyxPath: destination,
      roundTripTexPath,
      documentClass,
      textClass: selectedTextClass,
      ertCount: (lyxText.match(/\\begin_inset ERT\b/g) || []).length,
      preservations: preserved.preservations,
      localDisplayPreservation: localDisplay.diagnostics,
      normalizations: [
        ...(nativeComments.count ? [{
          code: "preserve-native-comment-insets",
          message: `已在 ${nativeComments.count} 个内容未变的 LyX 注释中保留原生结构。`,
          comments: nativeComments.count
        }] : []),
        ...(nativeComments.probeFailed ? [{
          code: "native-comment-probe-failed",
          message: "无法验证原生 LyX 注释与本次导入中的注释是否一致，已保留转换后的注释。"
        }] : []),
        ...(listingsSource !== parserSource ? [{
          code: "import-native-listings-encoding-wrapper",
          message: "已在 tex2lyx 的临时输入中移除 LyX 会重新生成的 listings 编码分组和声明。"
        }] : []),
        ...(sourcePreserved.preserved.length ? [{
          code: "preserve-native-source-spelling",
          message: `已为 ${sourcePreserved.preserved.length} 个原生段落保留原始 TeX 写法；编辑后使用当前原生内容重新导出。`,
          paragraphs: sourcePreserved.preserved.length
        }] : []),
        ...(equationAliases.count ? [{ code: "import-native-equation-aliases", message: `已识别 ${equationAliases.count} 个明确定义的 equation 别名公式，导入为原生公式。` }] : []),
        ...(preserved.preservations.length ? [{
          code: "preserve-reviewed-fragments-as-ert",
          message: `将 ${preserved.preservations.length} 个需保留原始 TeX 的片段保存为 LyX ERT。`,
          reviewIds: preserved.preservations.map((item) => item.reviewId)
        }] : []),
        ...sourceGraphics.normalizations,
        ...normalizedGraphics.normalizations,
        ...normalized.normalizations,
        ...generatedNormalization.normalizations,
        ...exportNormalizations
      ],
      exitCode: exported.exitCode,
      stdout: `${imported.stdout}\n${exportExecutions.map((execution) => execution.stdout).join("\n")}`.slice(-100000),
      stderr: `${imported.stderr}\n${exportExecutions.map((execution) => execution.stderr).join("\n")}`.slice(-100000)
    };
  }
}
