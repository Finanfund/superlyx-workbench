import path from "node:path";

const SYNCHRONIZED_EXTENSIONS = new Set([
  ".bbl",
  ".bib",
  ".bmp",
  ".bst",
  ".cfg",
  ".clo",
  ".cls",
  ".def",
  ".gif",
  ".jpeg",
  ".jpg",
  ".ltx",
  ".pdf",
  ".png",
  ".svg",
  ".sty",
  ".tex",
  ".tif",
  ".tiff",
  ".webp"
]);

export function isSynchronizedProjectPath(relativePath) {
  const normalized = String(relativePath || "").replaceAll("\\", "/").replace(/^\.\//, "");
  return Boolean(normalized) && (SYNCHRONIZED_EXTENSIONS.has(path.posix.extname(normalized).toLowerCase())
    || /(^|\/)readme(?:\.(?:txt|md))?$/i.test(normalized));
}

export function filterSynchronizedManifest(manifest = {}) {
  return Object.fromEntries(
    Object.entries(manifest)
      .filter(([filePath]) => isSynchronizedProjectPath(filePath))
      .sort(([left], [right]) => left.localeCompare(right))
  );
}

export const synchronizedProjectExtensions = Object.freeze([...SYNCHRONIZED_EXTENSIONS].sort());
