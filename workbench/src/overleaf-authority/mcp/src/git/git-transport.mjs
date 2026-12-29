import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { gitCommand } from "./git-command.mjs";
import { ContentStore, contentPath, objectRootFor } from "../workspace/content-store.mjs";
import { manifestDigest } from "../core/tree-state.mjs";

const OID = /^[a-f0-9]{40,64}$/;
const textFile = (name) => /\.(tex|ltx|bbl|bib|bst|cfg|clo|cls|csv|def|json|md|sty|txt|yaml|yml)$/i.test(name);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export class GitTransport {
  #headProbes = new Map();

  constructor({ runtimeRoot, settings, allowLocalRemotes = false, tracePackPath = null }) {
    this.root = path.join(path.resolve(runtimeRoot), "git-projects");
    this.settings = settings;
    this.allowLocalRemotes = allowLocalRemotes;
    this.tracePackPath = tracePackPath;
    this.locks = new Map();
  }

  async serial(projectId, operation) {
    const previous = this.locks.get(projectId) || Promise.resolve();
    const pending = previous.catch(() => {}).then(operation);
    this.locks.set(projectId, pending);
    try { return await pending; } finally { if (this.locks.get(projectId) === pending) this.locks.delete(projectId); }
  }

  async #authenticatedGit(projectId, cwd) {
    if (!/^[a-f0-9]{24}$/i.test(projectId)) throw new Error("Invalid Git project identity.");
    const config = await this.settings.connection(projectId);
    if (!config.token && !this.allowLocalRemotes) throw Object.assign(new Error("Git 令牌尚未配置。"), { code: "OVERLEAF_GIT_UNAVAILABLE" });
    if (!this.allowLocalRemotes && config.remote !== `https://git@git.overleaf.com/${projectId}`) throw new Error("Git remote does not match the bound Overleaf project.");
    const askpass = path.join(this.root, process.platform === "win32" ? "askpass.cmd" : "askpass.sh");
    const helper = fileURLToPath(new URL("./git-askpass.mjs", import.meta.url));
    const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
    const script = process.platform === "win32" ? `@"${process.execPath}" "${helper}" %*\r\n` : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(helper)} "$@"\n`;
    await mkdir(this.root, { recursive: true });
    const currentAskpass = () => readFile(askpass, "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (await currentAskpass() !== script) {
      const temporary = `${askpass}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, script, { mode: 0o700 });
        await rename(temporary, askpass).catch(async (error) => { if (await currentAskpass() !== script) throw error; });
      } finally {
        await rm(temporary, { force: true });
      }
    }
    const env = { GIT_ASKPASS: askpass, WORKBENCH_OVERLEAF_GIT_TOKEN: config.token || "", GIT_AUTHOR_NAME: "LaTeX Workbench", GIT_AUTHOR_EMAIL: "workbench@localhost", GIT_COMMITTER_NAME: "LaTeX Workbench", GIT_COMMITTER_EMAIL: "workbench@localhost" };
    if (cwd && this.tracePackPath) env.GIT_TRACE_PACKFILE = path.resolve(this.tracePackPath);
    const git = (args, options = {}) => gitCommand(["-c", "credential.helper=", ...args], { cwd: cwd || this.root, ...options, env: { ...env, ...options.env } });
    return { config, git };
  }

  async probeHead(projectId) {
    let pending = this.#headProbes.get(projectId);
    if (!pending) {
      pending = this.#readRemoteHead(projectId);
      this.#headProbes.set(projectId, pending);
    }
    try { return await pending; } finally { if (this.#headProbes.get(projectId) === pending) this.#headProbes.delete(projectId); }
  }

  async #readRemoteHead(projectId) {
    const { config, git } = await this.#authenticatedGit(projectId);
    const advertised = (await git(["ls-remote", "--symref", config.remote, "HEAD"], {
      signal: AbortSignal.timeout(15_000),
      maxBytes: 4096,
      env: { GIT_HTTP_LOW_SPEED_LIMIT: "1", GIT_HTTP_LOW_SPEED_TIME: "12" }
    })).toString("utf8");
    const branch = advertised.match(/^ref: refs\/heads\/(main|master)\s+HEAD$/m)?.[1];
    const commit = advertised.match(/^([a-f0-9]{40}|[a-f0-9]{64})\s+HEAD$/m)?.[1];
    if (!branch || !commit) throw Object.assign(new Error("Overleaf Git 没有可用的 main/master 分支。"), { code: "OVERLEAF_GIT_UNAVAILABLE" });
    return { branch, commit };
  }

  async repository(projectId) {
    const cwd = path.join(this.root, `${projectId}.git`);
    const { config, git } = await this.#authenticatedGit(projectId, cwd);
    await mkdir(cwd, { recursive: true });
    if (!await access(path.join(cwd, "HEAD")).then(() => true, () => false)) await git(["init", "--bare", "--quiet"]);
    const remoteHash = sha256(Buffer.from(config.remote));
    const remoteFile = path.join(cwd, "workbench-remote.json");
    const cachedRemote = await readFile(remoteFile, "utf8").then(JSON.parse).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    let branch = cachedRemote?.remoteHash === remoteHash && ["main", "master"].includes(cachedRemote.branch) ? cachedRemote.branch : null;
    if (!branch) {
      const advertised = (await git(["ls-remote", "--symref", config.remote, "HEAD"])).toString("utf8");
      branch = advertised.match(/^ref: refs\/heads\/(main|master)\s+HEAD$/m)?.[1];
    }
    if (!branch) throw Object.assign(new Error("Overleaf Git 没有可用的 main/master 分支。"), { code: "OVERLEAF_GIT_UNAVAILABLE" });
    if (cachedRemote?.branch !== branch || cachedRemote?.remoteHash !== remoteHash) await writeFile(remoteFile, JSON.stringify({ branch, remoteHash }));
    await git(["fetch", "--quiet", "--no-tags", config.remote, `+refs/heads/${branch}:refs/remotes/overleaf/${branch}`]);
    const commit = (await git(["rev-parse", `refs/remotes/overleaf/${branch}`])).toString("utf8").trim();
    if (!OID.test(commit)) throw new Error("Git did not return a valid commit identity.");
    return { cwd, git, config, branch, commit, remoteHash };
  }

  async captureProject(input) {
    return this.serial(input.projectId, async () => {
      if (input.purpose === "post-write") {
        input.onProgress?.({ phase: "git-fetch", nativePhase: "writeback-verify", message: "正在重新获取 Overleaf Git 版本并核对发布结果" });
      } else if (input.purpose === "reconcile") {
        input.onProgress?.({ phase: "git-fetch", nativePhase: "writeback-recovery", message: "正在检查异常后的 Overleaf Git 状态" });
      } else {
        input.onProgress?.({ phase: "git-fetch", message: "正在通过 Git 增量获取 Overleaf 项目" });
      }
      const repo = await this.repository(input.projectId);
      const id = `git-${Date.now()}-${randomUUID()}`;
      const snapshotRoot = input.snapshotRoot || path.join(this.root, "captures", input.projectId, ".overleaf-sync", "remote-snapshots");
      const directory = path.join(snapshotRoot, id);
      const temporary = `${directory}.staging`;
      const contents = new ContentStore(objectRootFor(path.dirname(path.dirname(snapshotRoot))));
      const objectIndexFile = path.join(repo.cwd, "workbench-blob-index.json");
      const objectIndex = await readFile(objectIndexFile, "utf8").then(JSON.parse).catch((error) => { if (error.code === "ENOENT") return {}; throw error; });
      const manifest = {}; const entities = []; const folders = new Set();
      try {
        const entries = (await repo.git(["ls-tree", "-r", "-z", "--long", repo.commit])).toString("utf8").split("\0").filter(Boolean);
        let total = 0;
        if (entries.length > 50_000) throw new Error("Git project exceeds file count limits.");
        for (const item of entries) {
          const match = item.match(/^(\d+) (\w+) ([a-f0-9]+)\s+(\d+|-)\t([\s\S]+)$/);
          if (!match || !["100644", "100755"].includes(match[1]) || match[2] !== "blob") throw new Error("Git symlinks and submodules are unsupported.");
          const [, , , oid, size, name] = match;
          contentPath(temporary, name);
          if (Number(size) > 512 * 1024 * 1024 || (total += Number(size)) > 2 * 1024 * 1024 * 1024) throw new Error("Git project exceeds size limits.");
          let cached = objectIndex[oid];
          if (cached) {
            try {
              const bytes = await contents.read(cached);
              const gitHash = createHash(oid.length === 40 ? "sha1" : "sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
              if (gitHash !== oid) throw new Error("Git object index content mismatch.");
            } catch (error) { if (error.code !== "ENOENT") throw error; cached = null; }
          }
          manifest[name] = cached || await contents.put(await repo.git(["cat-file", "blob", oid]));
          objectIndex[oid] = manifest[name];
          entities.push({ path: name, id: oid, kind: textFile(name) ? "doc" : "file" });
          let parent = path.posix.dirname(name);
          while (parent !== ".") { folders.add(parent); parent = path.posix.dirname(parent); }
        }
        for (const folder of folders) entities.push({ path: folder, id: `git-folder:${folder}`, kind: "folder" });
        await contents.materialize(manifest, path.join(temporary, "project"), { immutable: true });
        await contents.archive(path.join(temporary, "project.archive.json"), manifest);
        await writeFile(path.join(temporary, "entity-map.json"), JSON.stringify({ fullTree: true, entities }));
        await rename(temporary, directory);
        const indexTemporary = `${objectIndexFile}.${randomUUID()}.tmp`;
        try { await writeFile(indexTemporary, JSON.stringify(objectIndex)); await rename(indexTemporary, objectIndexFile); }
        finally { await rm(indexTemporary, { force: true }); }
        const snapshot = { projectId: input.projectId, origin: input.origin, snapshotId: id, purpose: input.purpose,
          capturedAt: new Date().toISOString(), transport: "git", remoteProof: { transport: "git", commit: repo.commit, branch: repo.branch, remoteHash: repo.remoteHash },
          zipPath: path.join(directory, "project.archive.json"), extractedRoot: path.join(directory, "project"),
          entityMapPath: path.join(directory, "entity-map.json"), compileSettings: { available: false }, entityCount: entities.length, manifest, digest: manifestDigest(manifest) };
        await writeFile(path.join(directory, "snapshot.json"), `${JSON.stringify(snapshot, null, 2)}\n`);
        return snapshot;
      } finally { await rm(temporary, { recursive: true, force: true }); }
    });
  }

  async assertRemoteCurrent({ projectId, proof }) {
    return this.serial(projectId, async () => {
      try {
        const repo = await this.repository(projectId);
        if (!proof || repo.commit !== proof.commit || repo.branch !== proof.branch || repo.remoteHash !== proof.remoteHash) {
          throw Object.assign(new Error("Overleaf Git 在比较后发生变化，请重新开始同步。"), { code: "REMOTE_CHANGED_AFTER_APPROVAL" });
        }
      } catch (error) {
        error.remoteMutationAttempted = false;
        throw error;
      }
      return { current: true };
    });
  }

  async executeTransaction({ transaction, getTextPayload, onProgress }) {
    return this.serial(transaction.projectId, async () => {
      const repo = await this.repository(transaction.projectId);
      const proof = transaction.remoteProof;
      if (!proof || proof.commit !== repo.commit || proof.branch !== repo.branch || proof.remoteHash !== repo.remoteHash) {
        throw Object.assign(new Error("Git 远端已变化，未发布本次计划。"), { code: "REMOTE_CHANGED_AFTER_APPROVAL", remoteMutationAttempted: false });
      }
      const index = path.join(repo.cwd, `workbench-${randomUUID()}.index`);
      const run = (args, input = null) => repo.git(args, { env: { GIT_INDEX_FILE: index }, input });
      let mutationAttempted = false;
      try {
        onProgress?.({ nativePhase: "git-stage", message: "正在准备已确认的 Git 提交" });
        await run(["read-tree", proof.commit]);
        for (const operation of transaction.operations) {
          contentPath(repo.cwd, operation.path);
          if (operation.action === "create-folder") continue;
          if (!operation.after) {
            // --force-remove still consults a work tree. This transport uses a
            // bare repository and a private index, so remove the entry directly.
            await run(["update-index", "-z", "--index-info"], Buffer.from(`0 ${"0".repeat(proof.commit.length)}\t${operation.path}\0`, "utf8"));
            continue;
          }
          const bytes = operation.mode === "text" ? Buffer.from((await getTextPayload(operation, operation.index)).nextText, "utf8") : await readFile(operation.localFilePath);
          if (sha256(bytes) !== operation.after.sha256 || bytes.length !== operation.after.bytes) throw new Error("Git payload no longer matches the confirmed content.");
          const oid = (await run(["hash-object", "-w", "--stdin"], bytes)).toString("utf8").trim();
          await run(["update-index", "--add", "--cacheinfo", `100644,${oid},${operation.path}`]);
        }
        const tree = (await run(["write-tree"])).toString("utf8").trim();
        const commit = (await run(["commit-tree", tree, "-p", proof.commit], Buffer.from(`Workbench sync ${transaction.id}\n`))).toString("utf8").trim();
        // The exact previously reviewed remote commit is the lease. A concurrent
        // edit rejects the push; never use an unconditional force push.
        onProgress?.({ nativePhase: "git-push", message: "正在将已确认的 Git 提交推送到 Overleaf" });
        mutationAttempted = true;
        await repo.git(["push", "--porcelain", `--force-with-lease=refs/heads/${proof.branch}:${proof.commit}`, repo.config.remote, `${commit}:refs/heads/${proof.branch}`]);
        return { transactionId: transaction.id, commit, transport: "git", saved: true,
          results: transaction.operations.map((operation, index) => ({ index, id: operation.id, path: operation.path, ok: true, status: "executed" })) };
      } catch (error) { error.remoteMutationAttempted = mutationAttempted; throw error; }
      finally { await rm(index, { force: true }); }
    });
  }
}
