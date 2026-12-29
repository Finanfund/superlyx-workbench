import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sha256File } from "../src/core/digest.mjs";
import { installFileWithDigestCas, removeFileWithDigestCas, restoreFileIfOwned } from "../src/core/file-cas.mjs";

test("guarded installation preserves a changed current file instead of overwriting it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "workbench-file-cas-"));
  try {
    const targetPath = path.join(root, "main.lyx");
    const stagedPath = path.join(root, "candidate.lyx");
    const backupPath = path.join(root, "backups", "main.lyx");
    await writeFile(targetPath, "external edit\n", "utf8");
    await writeFile(stagedPath, "candidate\n", "utf8");
    const desiredDigest = await sha256File(stagedPath);
    await assert.rejects(() => installFileWithDigestCas({
      targetPath,
      stagedPath,
      expectedCurrentDigest: "a".repeat(64),
      desiredDigest,
      backupPath
    }), { code: "SOURCE_DIGEST_MISMATCH" });
    assert.equal(await readFile(targetPath, "utf8"), "external edit\n");
    assert.equal(await readFile(backupPath, "utf8"), "external edit\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("guarded removal preserves and restores a changed current file", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "workbench-file-remove-cas-"));
  try {
    const targetPath = path.join(root, "main.lyx.emergency");
    const backupPath = path.join(root, "quarantine", "main.lyx.emergency");
    await writeFile(targetPath, "new recovery content\n", "utf8");
    await assert.rejects(() => removeFileWithDigestCas({
      targetPath,
      expectedCurrentDigest: "b".repeat(64),
      backupPath
    }), { code: "SOURCE_DIGEST_MISMATCH" });
    assert.equal(await readFile(targetPath, "utf8"), "new recovery content\n");
    assert.equal(await readFile(backupPath, "utf8"), "new recovery content\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rollback restoration keeps the retained backup independent from later target edits", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "workbench-file-rollback-copy-"));
  try {
    const targetPath = path.join(root, "main.lyx");
    const backupPath = path.join(root, "backup.lyx");
    await writeFile(targetPath, "candidate\n", "utf8");
    await writeFile(backupPath, "original\n", "utf8");
    await restoreFileIfOwned({
      targetPath,
      replacementDigest: await sha256File(targetPath),
      backupPath,
      backupDigest: await sha256File(backupPath)
    });
    await writeFile(targetPath, "later edit\n", "utf8");
    assert.equal(await readFile(backupPath, "utf8"), "original\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
