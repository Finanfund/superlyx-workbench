import { lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { sha256File } from "../core/digest.mjs";
import { installFileWithDigestCas } from "../core/file-cas.mjs";

const PREVIEW_TEXT_EXTENSIONS = new Set([
  ".tex", ".lyx", ".bib", ".bibtex", ".sty", ".cls", ".bst", ".ltx", ".cfg", ".def", ".clo",
  ".csv", ".tsv", ".json", ".md", ".txt", ".yaml", ".yml", ".xml", ".svg", ".eps", ".asy", ".gnuplot"
]);
const PREVIEW_MEDIA = new Map([
  [".pdf", { previewKind: "pdf", contentType: "application/pdf" }],
  [".png", { previewKind: "image", contentType: "image/png" }],
  [".jpg", { previewKind: "image", contentType: "image/jpeg" }],
  [".jpeg", { previewKind: "image", contentType: "image/jpeg" }],
  [".gif", { previewKind: "image", contentType: "image/gif" }],
  [".webp", { previewKind: "image", contentType: "image/webp" }],
  [".bmp", { previewKind: "image", contentType: "image/bmp" }]
]);
const IGNORED_DIRECTORIES = new Set([".git", ".overleaf-sync", ".overleaf-preview"]);

function safeRelativePath(value) {
  const normalized = String(value || "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/") || path.posix.isAbsolute(normalized)) throw new Error("Source path must be project-relative.");
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) throw new Error("Source path contains an unsafe segment.");
  return segments.join("/");
}

async function resolveInside(rootPath, relativePath) {
  const root = path.resolve(rootPath);
  const target = path.resolve(root, ...safeRelativePath(relativePath).split("/"));
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Source path escapes the selected revision.");
  const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target)]);
  const realRelative = path.relative(realRoot, realTarget);
  if (!realRelative || realRelative.startsWith("..") || path.isAbsolute(realRelative)) throw new Error("Source path escapes the selected revision through a symbolic link.");
  return realTarget;
}

async function ensureWritableParent(rootPath, target, realRoot) {
  const relativeParent = path.relative(path.resolve(rootPath), path.dirname(target));
  let current = path.resolve(rootPath);
  for (const segment of relativeParent.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let info = null;
    try { info = await lstat(current); } catch (error) { if (error?.code !== "ENOENT") throw error; }
    if (info) {
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Source path parent must be a regular directory.");
    } else {
      await mkdir(current);
    }
    const realCurrent = await realpath(current);
    const realRelative = path.relative(realRoot, realCurrent);
    if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) throw new Error("Source path escapes the selected revision through a symbolic link.");
  }
}

async function resolveWritableTarget(rootPath, relativePath) {
  const root = path.resolve(rootPath);
  const normalized = safeRelativePath(relativePath);
  const target = path.resolve(root, ...normalized.split("/"));
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Source path escapes the selected revision.");
  const realRoot = await realpath(root);
  let info = null;
  try {
    info = await lstat(target);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (info) {
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Source path must reference a regular file.");
    const realTarget = await realpath(target);
    const realRelative = path.relative(realRoot, realTarget);
    if (!realRelative || realRelative.startsWith("..") || path.isAbsolute(realRelative)) throw new Error("Source path escapes the selected revision through a symbolic link.");
    return { target: realTarget, normalized, info };
  }
  await ensureWritableParent(root, target, realRoot);
  return { target, normalized, info: null };
}

function decodeBase64(content) {
  if (typeof content !== "string") throw new Error("Binary source content must be Base64 text.");
  const compact = content.replace(/\s+/g, "");
  if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw Object.assign(new Error("Binary source content is not valid Base64."), { code: "SOURCE_ENCODING_INVALID", statusCode: 400 });
  }
  const value = Buffer.from(compact, "base64");
  if (value.toString("base64") !== compact) {
    throw Object.assign(new Error("Binary source content is not canonical Base64."), { code: "SOURCE_ENCODING_INVALID", statusCode: 400 });
  }
  return value;
}

export class SourceBrowserAdapter {
  constructor({ maxFiles = 50000, maxBytes = 2 * 1024 * 1024, maxBinaryBytes = 16 * 1024 * 1024 } = {}) {
    this.maxFiles = maxFiles;
    this.maxBytes = maxBytes;
    this.maxBinaryBytes = maxBinaryBytes;
  }

  async list(rootPath) {
    const root = path.resolve(rootPath);
    const rootInfo = await stat(root);
    if (!rootInfo.isDirectory()) throw new Error("Selected source revision has no readable tree.");
    const files = [];
    const visit = async (directory) => {
      const entries = await readdir(directory, { withFileTypes: true });
      entries.sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
      for (const entry of entries) {
        if (entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name)) continue;
        const target = path.join(directory, entry.name);
        const info = await lstat(target);
        if (info.isSymbolicLink()) continue;
        if (info.isDirectory()) {
          await visit(target);
          continue;
        }
        if (!info.isFile()) continue;
        const extension = path.extname(entry.name).toLowerCase();
        const media = PREVIEW_MEDIA.get(extension) || null;
        files.push({
          path: path.relative(root, target).split(path.sep).join("/"),
          size: info.size,
          previewable: PREVIEW_TEXT_EXTENSIONS.has(extension) || Boolean(media),
          previewKind: PREVIEW_TEXT_EXTENSIONS.has(extension) ? "text" : media?.previewKind || null,
          contentType: PREVIEW_TEXT_EXTENSIONS.has(extension) ? "text/plain; charset=utf-8" : media?.contentType || null,
          editable: PREVIEW_TEXT_EXTENSIONS.has(extension),
          codexEditable: true,
          encoding: PREVIEW_TEXT_EXTENSIONS.has(extension) ? "utf8" : "base64"
        });
        if (files.length > this.maxFiles) {
          const error = new Error(`Project contains more than ${this.maxFiles} files; refusing to return a truncated tree.`);
          error.code = "SOURCE_FILE_LIMIT";
          error.statusCode = 413;
          throw error;
        }
      }
    };
    await visit(root);
    return files;
  }

  async read(rootPath, relativePath, { encoding = "auto" } = {}) {
    const target = await resolveInside(rootPath, relativePath);
    const extension = path.extname(target).toLowerCase();
    const media = PREVIEW_MEDIA.get(extension) || null;
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Source path must reference a regular file.");
    if (!new Set(["auto", "utf8", "base64"]).has(encoding)) {
      throw Object.assign(new Error("Source encoding must be auto, utf8, or base64."), { code: "SOURCE_ENCODING_INVALID", statusCode: 400 });
    }
    const selectedEncoding = encoding === "auto" ? (PREVIEW_TEXT_EXTENSIONS.has(extension) ? "utf8" : null) : encoding;
    if (!selectedEncoding) {
      return {
        path: safeRelativePath(relativePath),
        size: info.size,
        content: null,
        digest: await sha256File(target),
        previewable: Boolean(media),
        previewKind: media?.previewKind || null,
        contentType: media?.contentType || null,
        editable: false,
        codexEditable: true,
        encoding: "base64"
      };
    }
    const limit = selectedEncoding === "base64" ? this.maxBinaryBytes : this.maxBytes;
    if (info.size > limit) {
      const error = new Error("Source file is too large to preview.");
      error.code = "SOURCE_TOO_LARGE";
      error.statusCode = 413;
      throw error;
    }
    const bytes = await readFile(target);
    const content = selectedEncoding === "base64" ? bytes.toString("base64") : bytes.toString("utf8");
    const digest = createHash("sha256").update(bytes).digest("hex");
    return {
      path: safeRelativePath(relativePath),
      size: info.size,
      content,
      digest,
      previewable: PREVIEW_TEXT_EXTENSIONS.has(extension),
      previewKind: PREVIEW_TEXT_EXTENSIONS.has(extension) ? "text" : media?.previewKind || null,
      contentType: PREVIEW_TEXT_EXTENSIONS.has(extension) ? "text/plain; charset=utf-8" : media?.contentType || null,
      editable: selectedEncoding === "utf8",
      codexEditable: true,
      encoding: selectedEncoding
    };
  }

  async preview(rootPath, relativePath) {
    const target = await resolveInside(rootPath, relativePath);
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Source path must reference a regular file.");
    const media = PREVIEW_MEDIA.get(path.extname(target).toLowerCase());
    if (!media) throw Object.assign(new Error("This source file type has no inline preview."), { code: "SOURCE_PREVIEW_UNSUPPORTED", statusCode: 415 });
    return { filePath: target, path: safeRelativePath(relativePath), size: info.size, ...media };
  }

  async write(rootPath, relativePath, content, { expectedDigest = null, encoding = "utf8", backupRoot = null } = {}) {
    const { target, normalized, info } = await resolveWritableTarget(rootPath, relativePath);
    if (!new Set(["utf8", "base64"]).has(encoding)) {
      throw Object.assign(new Error("Source encoding must be utf8 or base64."), { code: "SOURCE_ENCODING_INVALID", statusCode: 400 });
    }
    if (typeof content !== "string") throw new Error("Source content must be text or Base64 text.");
    const payload = encoding === "base64" ? decodeBase64(content) : Buffer.from(content, "utf8");
    const limit = encoding === "base64" ? this.maxBinaryBytes : this.maxBytes;
    if (payload.length > limit) {
      const error = new Error("Source file is too large to edit.");
      error.code = "SOURCE_TOO_LARGE";
      error.statusCode = 413;
      throw error;
    }
    const beforeDigest = info ? await sha256File(target) : null;
    const normalizedExpected = String(expectedDigest || "").toLowerCase();
    if ((normalizedExpected === "absent" && info) || (normalizedExpected !== "absent" && beforeDigest !== normalizedExpected)) {
      throw Object.assign(new Error("Source file changed after it was read; refusing to overwrite it."), { code: "SOURCE_DIGEST_MISMATCH", statusCode: 409 });
    }
    let backupPath = null;
    if (info) {
      const backupDirectory = path.join(backupRoot || path.join(path.dirname(target), ".workbench-backups"), `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`);
      backupPath = path.join(backupDirectory, ...normalized.split("/"));
    }
    const temporary = path.join(path.dirname(target), `.workbench-write-${randomUUID()}${path.extname(target)}`);
    try {
      await writeFile(temporary, payload);
      const afterDigest = await sha256File(temporary);
      const installed = await installFileWithDigestCas({
        targetPath: target,
        stagedPath: temporary,
        expectedCurrentDigest: normalizedExpected,
        desiredDigest: afterDigest,
        backupPath
      });
      return {
        path: normalized,
        size: payload.length,
        beforeDigest,
        afterDigest,
        encoding,
        created: !info,
        backupPath: installed.backupPath
      };
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
