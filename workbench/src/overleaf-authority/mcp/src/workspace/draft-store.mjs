import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { statePaths } from "../core/tree-state.mjs";

function draftDirectory(mirrorPath) {
  return path.join(statePaths(mirrorPath).stateDirectory, "drafts");
}

function keyForPath(filePath) {
  return createHash("sha256").update(filePath.replace(/\\/g, "/")).digest("hex");
}

export class DraftStore {
  async save(mirrorPath, { sessionId, filePath, content, baseSha256 = null }) {
    const directory = draftDirectory(mirrorPath);
    await mkdir(directory, { recursive: true });
    const target = path.join(directory, `${keyForPath(filePath)}.json`);
    const temporary = `${target}.${randomUUID()}.tmp`;
    const draft = {
      version: 1,
      sessionId,
      path: filePath.replace(/\\/g, "/"),
      content: String(content),
      baseSha256,
      updatedAt: new Date().toISOString()
    };
    await writeFile(temporary, `${JSON.stringify(draft)}\n`, "utf8");
    await rename(temporary, target);
    return { ...draft, content: undefined, bytes: Buffer.byteLength(draft.content, "utf8") };
  }

  async list(mirrorPath) {
    const directory = draftDirectory(mirrorPath);
    try {
      const entries = await readdir(directory, { withFileTypes: true });
      const drafts = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        const draft = JSON.parse(await readFile(path.join(directory, entry.name), "utf8"));
        drafts.push({ ...draft, content: undefined, bytes: Buffer.byteLength(draft.content || "", "utf8") });
      }
      return drafts.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
  }

  async remove(mirrorPath, filePath) {
    await rm(path.join(draftDirectory(mirrorPath), `${keyForPath(filePath)}.json`), { force: true });
  }
}

