import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import { readContentArchive } from "../workspace/content-store.mjs";

const MAX_FILES = 50000;
const MAX_FILE_BYTES = 512 * 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const RESERVED_ROOTS = new Set([".git", ".overleaf-sync"]);

function validateEntryName(entryName) {
  if (entryName.includes("\0")) {
    throw new Error("ZIP entry contains a null byte.");
  }
  const normalized = entryName.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error("ZIP entry uses an absolute path.");
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "..")) {
    throw new Error("ZIP entry attempts path traversal.");
  }
  if (segments.length > 0 && RESERVED_ROOTS.has(segments[0])) {
    throw new Error("ZIP entry targets a reserved local directory.");
  }
  return segments.join("/");
}

function isSymbolicLink(entry) {
  const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
  return (mode & 0o170000) === 0o120000;
}

function openZip(zipPath) {
  return new Promise((resolve, reject) => {
    const open = Buffer.isBuffer(zipPath) ? yauzl.fromBuffer : yauzl.open;
    open(zipPath, {
      lazyEntries: true,
      validateEntrySizes: true,
      autoClose: false
    }, (error, zipFile) => {
      if (error) {
        reject(error);
      } else {
        resolve(zipFile);
      }
    });
  });
}

function openEntryStream(zipFile, entry) {
  return new Promise((resolve, reject) => {
    zipFile.openReadStream(entry, (error, stream) => {
      if (error) {
        reject(error);
      } else {
        resolve(stream);
      }
    });
  });
}

export async function extractZipSafely(zipPath, destination, { onFile = null } = {}) {
  if (!Buffer.isBuffer(zipPath)) {
    const archive = await readContentArchive(zipPath);
    if (archive) {
      await archive.store.materialize(archive.manifest, destination);
      return { fileCount: Object.keys(archive.manifest).length, totalBytes: Object.values(archive.manifest).reduce((sum, item) => sum + item.bytes, 0) };
    }
  }
  const root = path.resolve(destination);
  if (!onFile) await mkdir(root, { recursive: true });
  const zipFile = await openZip(zipPath);
  let fileCount = 0;
  let totalBytes = 0;
  const seen = new Set();

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      zipFile.close();
      reject(error);
    };

    zipFile.once("error", fail);
    zipFile.once("end", () => {
      if (!settled) {
        settled = true;
        zipFile.close();
        resolve({ fileCount, totalBytes });
      }
    });

    zipFile.on("entry", (entry) => {
      (async () => {
        const relativePath = validateEntryName(entry.fileName);
        if (!relativePath) {
          zipFile.readEntry();
          return;
        }
        if (isSymbolicLink(entry)) {
          throw new Error("Symbolic links are not accepted in project ZIP files.");
        }
        if (seen.has(relativePath)) throw new Error("Project ZIP contains a duplicate entry.");
        seen.add(relativePath);

        const outputPath = path.resolve(root, ...relativePath.split("/"));
        if (outputPath !== root && !outputPath.startsWith(root + path.sep)) {
          throw new Error("ZIP entry escaped the extraction directory.");
        }

        const isDirectory = entry.fileName.endsWith("/");
        if (isDirectory) {
          if (!onFile) await mkdir(outputPath, { recursive: true });
          zipFile.readEntry();
          return;
        }

        fileCount += 1;
        totalBytes += entry.uncompressedSize;
        if (fileCount > MAX_FILES) {
          throw new Error("Project ZIP contains too many files.");
        }
        if (entry.uncompressedSize > MAX_FILE_BYTES || totalBytes > MAX_TOTAL_BYTES) {
          throw new Error("Project ZIP exceeds extraction size limits.");
        }

        const source = await openEntryStream(zipFile, entry);
        if (onFile) {
          const chunks = [];
          let actualBytes = 0;
          for await (const chunk of source) {
            actualBytes += chunk.length;
            if (actualBytes > entry.uncompressedSize || actualBytes > MAX_FILE_BYTES) throw new Error("ZIP entry exceeds declared size.");
            chunks.push(chunk);
          }
          if (actualBytes !== entry.uncompressedSize) throw new Error("ZIP entry size mismatch.");
          await onFile(relativePath, Buffer.concat(chunks, actualBytes));
        } else {
          await mkdir(path.dirname(outputPath), { recursive: true });
          await pipeline(source, createWriteStream(outputPath, { flags: "wx" }));
        }
        zipFile.readEntry();
      })().catch(fail);
    });

    zipFile.readEntry();
  });
}
