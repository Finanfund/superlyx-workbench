import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function resolveExistingAncestor(target) {
  try {
    return realpathSync.native(target);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const parent = path.dirname(target);
    if (parent === target) return target;
    return path.join(resolveExistingAncestor(parent), path.basename(target));
  }
}

export function workbenchRuntimeRoot({ requireExplicit = false } = {}) {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const configured = process.env.WORKBENCH_RUNTIME_ROOT;
  if ((requireExplicit || configured) && (!configured || !path.isAbsolute(configured))) {
    throw new Error("WORKBENCH_RUNTIME_ROOT must be an absolute path for the SuperLyX service.");
  }
  const runtimeRoot = resolveExistingAncestor(path.resolve(configured || path.join(localAppData, "SuperLyXCommunity", "Workbench")));
  for (const name of ["SuperLyX", "LatexMultimodeWorkbench", "OverleafCodexSync"]) {
    const oldRoot = resolveExistingAncestor(path.resolve(localAppData, name));
    const relative = path.relative(oldRoot, runtimeRoot);
    if (!relative || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
      throw new Error("SuperLyX requires a runtime directory outside the legacy Workbench and Overleaf Sync data.");
    }
  }
  return runtimeRoot;
}

export function workbenchControlPipe(runtimeRoot = workbenchRuntimeRoot(), instanceNonce = "") {
  const suffix = createHash("sha256").update(`${path.resolve(runtimeRoot).toLocaleLowerCase()}\0${instanceNonce}`).digest("hex").slice(0, 24);
  return `\\\\.\\pipe\\superlyx-workbench-${suffix}`;
}
