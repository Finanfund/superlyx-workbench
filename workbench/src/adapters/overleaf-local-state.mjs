import { access, readFile } from "node:fs/promises";
import path from "node:path";

function inside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export class OverleafLocalStateAdapter {
  async inspect({ publishRoot }) {
    const mirror = path.resolve(publishRoot);
    const stateDirectory = path.join(mirror, ".overleaf-sync");
    const statePath = path.join(stateDirectory, "state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    if (path.resolve(state.mirrorPath || "") !== mirror) throw new Error("Overleaf state does not belong to the registered publish mirror.");
    const digest = String(state.baseline?.digest || "");
    if (!/^[a-f0-9]{64}$/i.test(digest)) throw new Error("Overleaf state has no valid baseline digest.");
    const zipPath = path.resolve(String(state.baseline?.zipPath || ""));
    if (!inside(stateDirectory, zipPath)) throw new Error("Overleaf snapshot ZIP escapes the guarded state directory.");
    await access(zipPath);
    const candidatePdf = state.remotePdfPath || state.baseline?.pdfPath || null;
    let pdfPath = null;
    if (candidatePdf) {
      const resolved = path.resolve(String(candidatePdf));
      if (!inside(stateDirectory, resolved)) throw new Error("Remote PDF path escapes the guarded state directory.");
      await access(resolved);
      pdfPath = resolved;
    }
    return {
      digest: digest.toLowerCase(),
      archivePath: zipPath,
      pdfPath,
      metadata: {
        source: "overleaf-codex-sync-local-state",
        archiveName: path.basename(zipPath),
        capturedAt: state.lastManagedSync || state.initializedAt || null,
        projectId: state.projectId || null,
        remotePdfCaptured: Boolean(pdfPath)
      }
    };
  }
}
