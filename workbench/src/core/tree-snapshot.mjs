import { cp, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

export async function withDirectorySnapshot(sourceRoot, operation, { ignore = [".git/", ".overleaf-sync/", ".overleaf-preview/", "node_modules/"] } = {}) {
  const resolvedSource = path.resolve(sourceRoot);
  const parent = path.dirname(resolvedSource);
  const snapshotRoot = await mkdtemp(path.join(parent, `.${path.basename(resolvedSource)}-snapshot-`));
  try {
    await cp(resolvedSource, snapshotRoot, {
      recursive: true,
      dereference: false,
      errorOnExist: false,
      force: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
      filter(source) {
        const relative = path.relative(resolvedSource, source).split(path.sep).join("/");
        return !ignore.some((item) => relative === item.replace(/\/$/, "") || (item.endsWith("/") && relative.startsWith(item)));
      }
    });
    return await operation(snapshotRoot);
  } finally {
    await rm(snapshotRoot, { recursive: true, force: true }).catch(() => {});
  }
}
