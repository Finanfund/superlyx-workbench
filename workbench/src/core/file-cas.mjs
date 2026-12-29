import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { sha256File } from "./digest.mjs";

async function installStagedWithoutOverwrite(stagedPath, targetPath) {
  try {
    await link(stagedPath, targetPath);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    try {
      await copyFile(stagedPath, targetPath, constants.COPYFILE_EXCL);
      return true;
    } catch (copyError) {
      if (copyError.code === "EEXIST") return false;
      throw copyError;
    }
  }
}

async function restoreBackupWithoutOverwrite(backupPath, targetPath) {
  const temporary = `${targetPath}.workbench-restore-${randomUUID()}`;
  try {
    await copyFile(backupPath, temporary, constants.COPYFILE_EXCL);
    return await installStagedWithoutOverwrite(temporary, targetPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function moveAside(targetPath, label) {
  const preservedPath = `${targetPath}.workbench-${label}-${randomUUID()}`;
  try {
    await rename(targetPath, preservedPath);
    return preservedPath;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function mismatch(message, details = {}) {
  return Object.assign(new Error(message), { code: "SOURCE_DIGEST_MISMATCH", statusCode: 409, details });
}

export async function installFileWithDigestCas({ targetPath, stagedPath, expectedCurrentDigest, desiredDigest, backupPath = null }) {
  const expected = expectedCurrentDigest === "absent" ? null : String(expectedCurrentDigest || "").toLowerCase();
  if ((expected !== null && !/^[a-f0-9]{64}$/.test(expected)) || !/^[a-f0-9]{64}$/.test(String(desiredDigest || ""))) {
    throw new Error("A valid current and desired digest is required for guarded file installation.");
  }
  const desired = String(desiredDigest || "").toLowerCase();
  if (await sha256File(stagedPath) !== desired) throw new Error("Staged file failed its digest check.");

  let preservedPath = null;
  if (expected !== null) {
    preservedPath = backupPath || `${targetPath}.workbench-backup-${Date.now()}`;
    await mkdir(path.dirname(preservedPath), { recursive: true });
    try {
      await rename(targetPath, preservedPath);
    } catch (error) {
      if (error.code === "ENOENT") throw mismatch("Source file disappeared before guarded installation.", { targetPath, preservedPath });
      throw error;
    }
    const preservedDigest = await sha256File(preservedPath);
    if (preservedDigest !== expected) {
      const restored = await restoreBackupWithoutOverwrite(preservedPath, targetPath);
      throw mismatch("Source file changed immediately before guarded installation.", { targetPath, preservedPath, restored, expectedDigest: expected, currentDigest: preservedDigest });
    }
  }

  try {
    const installed = await installStagedWithoutOverwrite(stagedPath, targetPath);
    if (!installed) throw Object.assign(new Error("Destination already exists."), { code: "EEXIST" });
  } catch (error) {
    const restored = preservedPath ? await restoreBackupWithoutOverwrite(preservedPath, targetPath) : false;
    if (error.code === "EEXIST") {
      throw mismatch("Source path was recreated while guarded installation was in progress.", { targetPath, preservedPath, restored });
    }
    throw Object.assign(error, { details: { ...(error.details || {}), targetPath, preservedPath, restored } });
  }

  const installedDigest = await sha256File(targetPath);
  if (installedDigest !== desired) {
    const rejectedPath = await moveAside(targetPath, "rejected");
    const rejectedDigest = rejectedPath ? await sha256File(rejectedPath) : null;
    if (rejectedPath && rejectedDigest !== desired) {
      const externalRestored = await restoreBackupWithoutOverwrite(rejectedPath, targetPath);
      throw mismatch("Destination changed during guarded installation; the newer content was preserved.", {
        targetPath,
        preservedPath,
        rejectedPath,
        externalRestored,
        desiredDigest: desired,
        currentDigest: rejectedDigest
      });
    }
    const restored = preservedPath ? await restoreBackupWithoutOverwrite(preservedPath, targetPath) : false;
    throw Object.assign(new Error("Installed file failed its post-write digest check."), {
      code: "SOURCE_POST_WRITE_MISMATCH",
      details: { targetPath, preservedPath, rejectedPath, restored, desiredDigest: desired, installedDigest }
    });
  }
  return { backupPath: preservedPath, installedDigest };
}

export async function removeFileWithDigestCas({ targetPath, expectedCurrentDigest, backupPath }) {
  const expected = String(expectedCurrentDigest || "").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expected) || !backupPath) throw new Error("A valid current digest and backup path are required for guarded file removal.");
  await mkdir(path.dirname(backupPath), { recursive: true });
  try {
    await rename(targetPath, backupPath);
  } catch (error) {
    if (error.code === "ENOENT") throw mismatch("Source file disappeared before guarded removal.", { targetPath, backupPath });
    throw error;
  }
  const preservedDigest = await sha256File(backupPath);
  if (preservedDigest !== expected) {
    const restored = await restoreBackupWithoutOverwrite(backupPath, targetPath);
    throw mismatch("Source file changed immediately before guarded removal.", { targetPath, backupPath, restored, expectedDigest: expected, currentDigest: preservedDigest });
  }
  return { backupPath, removedDigest: preservedDigest };
}

export async function restoreFileIfOwned({ targetPath, replacementDigest, backupPath, backupDigest }) {
  if (await sha256File(backupPath) !== backupDigest) throw new Error("Rollback backup failed its digest check.");
  let replacedPath = null;
  if (replacementDigest !== null) {
    replacedPath = await moveAside(targetPath, "rollback-replaced");
    if (replacedPath) {
      const currentDigest = await sha256File(replacedPath);
      if (currentDigest !== replacementDigest) {
        const externalRestored = await restoreBackupWithoutOverwrite(replacedPath, targetPath);
        throw mismatch("Rollback stopped because the destination contains a newer external change.", {
          targetPath,
          backupPath,
          replacedPath,
          externalRestored,
          replacementDigest,
          currentDigest
        });
      }
    }
  }
  const restored = await restoreBackupWithoutOverwrite(backupPath, targetPath);
  if (!restored || await sha256File(targetPath) !== backupDigest) throw new Error("Rollback could not restore the original file without overwriting a newer change.");
  if (replacedPath) await rm(replacedPath, { force: true });
}

export async function removeCreatedFileIfOwned({ targetPath, replacementDigest }) {
  const removedPath = await moveAside(targetPath, "rollback-created");
  if (!removedPath) return;
  const currentDigest = await sha256File(removedPath);
  if (currentDigest !== replacementDigest) {
    const externalRestored = await restoreBackupWithoutOverwrite(removedPath, targetPath);
    throw mismatch("Rollback stopped because a newly created path now contains an external change.", {
      targetPath,
      removedPath,
      externalRestored,
      replacementDigest,
      currentDigest
    });
  }
  await rm(removedPath, { force: true });
}
