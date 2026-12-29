import path from "node:path";
import { lstat } from "node:fs/promises";
import { sha256File } from "./digest.mjs";

const LOCAL_GRAPHICS_FIELDS = ["lyxscale", "display", "darkModeSensitive"];
const STATEFUL_INSETS = new Set(["Note", "ERT"]);

function normalizeText(value) {
  return String(value || "").replace(/\r\n?/g, "\n");
}

function restoreLineEndings(value, template) {
  const newline = String(template).includes("\r\n") ? "\r\n" : String(template).includes("\r") ? "\r" : "\n";
  return newline === "\n" ? value : value.replace(/\n/g, newline);
}

function insetBlocks(source) {
  const text = normalizeText(source);
  const token = /\\begin_inset\s+([^\s]+)|\\end_inset\b/g;
  const stack = [];
  const blocks = [];
  for (const match of text.matchAll(token)) {
    if (match[1]) {
      stack.push({ start: match.index, type: match[1] });
    } else if (stack.length) {
      const open = stack.pop();
      if (!stack.length) blocks.push({ ...open, end: match.index + match[0].length, text: text.slice(open.start, match.index + match[0].length) });
    }
  }
  return blocks.sort((left, right) => left.start - right.start);
}

function fieldValue(block, field) {
  const text = typeof block === "string" ? block : block.text;
  const value = text.match(new RegExp(`^[ \\t]*${field}[ \\t]+([^\\r\\n]*?)\\s*$`, "m"));
  if (value) return value[1].trim();
  return new RegExp(`^[ \\t]*${field}[ \\t]*$`, "m").test(text) ? "" : null;
}

function filenameValue(block) {
  const value = fieldValue(block, "filename");
  if (!value) return null;
  if (value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1);
  return value;
}

function localGraphicsState(block) {
  return JSON.stringify(LOCAL_GRAPHICS_FIELDS.map((field) => fieldValue(block, field)));
}

function statusValue(block) {
  const value = fieldValue(block, "status");
  return value === "open" || value === "collapsed" ? value : null;
}

function contentKey(block) {
  return normalizeText(block.text)
    .replace(/^\\begin_inset\s+[^\s]+\s*\nstatus\s+(?:open|collapsed)\s*\n/m, "")
    .replace(/\\end_inset\s*$/, "");
}

function replaceField(block, field, value) {
  const line = new RegExp(`^[ \\t]*${field}(?:[ \\t]+[^\\r\\n]*)?[ \\t]*$`, "m");
  if (value === null) {
    const match = block.match(line);
    return match ? block.replace(`${match[0]}\n`, "").replace(match[0], "") : block;
  }
  if (line.test(block)) return block.replace(line, value === "" ? `\t${field}` : `\t${field} ${value}`);
  const newline = block.indexOf("\n");
  return `${block.slice(0, newline + 1)}\t${field}${value === "" ? "" : ` ${value}`}\n${block.slice(newline + 1)}`;
}

function replaceStatus(block, status) {
  const line = /^[ \t]*status[ \t]+(?:open|collapsed)[ \t]*$/m;
  if (line.test(block)) return block.replace(line, `status ${status}`);
  const newline = block.indexOf("\n");
  return `${block.slice(0, newline + 1)}status ${status}\n${block.slice(newline + 1)}`;
}

function safeAssetPath(root, filename) {
  if (!filename || /^(?:[A-Za-z]:[\\/]|[\\/])/.test(filename)) return null;
  const normalized = filename.replaceAll("\\", "/");
  const target = path.resolve(root, ...normalized.split("/"));
  const base = path.resolve(root);
  return target === base || target.startsWith(`${base}${path.sep}`) ? target : null;
}

async function graphicsIdentity(root, block, digestCache) {
  const filename = filenameValue(block);
  const asset = safeAssetPath(root, filename);
  if (!asset) return null;
  if (digestCache.has(asset)) return digestCache.get(asset);
  try {
    if (!(await lstat(asset)).isFile()) return null;
    const identity = { digest: await sha256File(asset), filename: filename.replaceAll("\\", "/") };
    digestCache.set(asset, identity);
    return identity;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function applyReplacements(source, replacements) {
  let result = source;
  for (const item of replacements.sort((left, right) => right.start - left.start)) {
    result = `${result.slice(0, item.start)}${item.value}${result.slice(item.end)}`;
  }
  return result;
}

/**
 * Carry only editor-local LyX display state into a freshly imported candidate.
 * TeX dimensions and image transforms are intentionally outside this function.
 */
export async function preserveLyxLocalDisplay({ originalLyx, candidateLyx, originalRoot, candidateRoot }) {
  const original = normalizeText(originalLyx);
  const candidateTemplate = String(candidateLyx || "");
  const candidate = normalizeText(candidateLyx);
  const originalBlocks = insetBlocks(original);
  const candidateBlocks = insetBlocks(candidate);
  const replacements = [];
  const diagnostics = [];
  const digestCache = new Map();

  const originalsByDigest = new Map();
  for (const block of originalBlocks.filter((item) => item.type === "Graphics")) {
    const identity = await graphicsIdentity(originalRoot, block, digestCache);
    if (!identity) continue;
    const entry = originalsByDigest.get(identity.digest) || [];
    entry.push({ block, identity });
    originalsByDigest.set(identity.digest, entry);
  }
  const candidatesByDigest = new Map();
  for (const block of candidateBlocks.filter((item) => item.type === "Graphics")) {
    const identity = await graphicsIdentity(candidateRoot, block, digestCache);
    if (!identity) continue;
    const entry = candidatesByDigest.get(identity.digest) || [];
    entry.push({ block, identity });
    candidatesByDigest.set(identity.digest, entry);
  }
  for (const [digest, oldEntries] of originalsByDigest) {
    const newEntries = candidatesByDigest.get(digest) || [];
    // If references were added/removed, occurrence order is no longer a safe
    // identity. Leave every display field at the candidate default instead.
    if (oldEntries.length !== newEntries.length) {
      diagnostics.push({ kind: "graphics", digest, status: "skipped-reference-count" });
      continue;
    }
    if (oldEntries.length > 1) {
      const oldNames = oldEntries.map(({ identity }) => identity.filename);
      const newNames = newEntries.map(({ identity }) => identity.filename);
      const distinctOldNames = new Set(oldNames).size === oldNames.length;
      const sameFilenameOrder = oldNames.length === newNames.length
        && oldNames.every((name, index) => name.toLowerCase() === newNames[index].toLowerCase());
      const distinctStates = new Set(oldEntries.map(({ block }) => localGraphicsState(block))).size > 1;
      if (distinctStates && (!distinctOldNames || !sameFilenameOrder)) {
        diagnostics.push({ kind: "graphics", digest, status: "skipped-ambiguous-references" });
        continue;
      }
    }
    oldEntries.forEach(({ block: oldBlock }, index) => {
      const newBlock = newEntries[index].block;
      let value = newBlock.text;
      for (const field of LOCAL_GRAPHICS_FIELDS) {
        value = replaceField(value, field, fieldValue(oldBlock, field));
      }
      if (value !== newBlock.text) replacements.push({ start: newBlock.start, end: newBlock.end, value });
      diagnostics.push({ kind: "graphics", digest, status: "preserved", occurrence: index });
    });
  }

  const oldState = new Map();
  const newState = new Map();
  for (const block of originalBlocks.filter((item) => STATEFUL_INSETS.has(item.type))) {
    const key = `${block.type}\u0000${contentKey(block)}`;
    const list = oldState.get(key) || [];
    list.push(block);
    oldState.set(key, list);
  }
  for (const block of candidateBlocks.filter((item) => STATEFUL_INSETS.has(item.type))) {
    const key = `${block.type}\u0000${contentKey(block)}`;
    const list = newState.get(key) || [];
    list.push(block);
    newState.set(key, list);
  }
  for (const [key, oldBlocks] of oldState) {
    const newBlocks = newState.get(key) || [];
    if (oldBlocks.length !== newBlocks.length) {
      diagnostics.push({ kind: "inset-status", status: "skipped-ambiguous", count: oldBlocks.length });
      continue;
    }
    oldBlocks.forEach((oldBlock, index) => {
      const status = statusValue(oldBlock);
      if (!status) return;
      const newBlock = newBlocks[index];
      const value = replaceStatus(newBlock.text, status);
      if (value !== newBlock.text) replacements.push({ start: newBlock.start, end: newBlock.end, value });
      diagnostics.push({ kind: "inset-status", type: oldBlock.type, status: "preserved", occurrence: index });
    });
  }
  return { lyx: restoreLineEndings(applyReplacements(candidate, replacements), candidateTemplate), diagnostics };
}
