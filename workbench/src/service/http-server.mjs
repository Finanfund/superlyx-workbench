import { randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const publicDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "ui");
const MIME = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".wasm", "application/wasm"],
  [".pdf", "application/pdf"]
]);

function sendJson(response, status, value, headers = {}) {
  if (response.destroyed || response.writableEnded) return;
  const body = Buffer.from(`${JSON.stringify(value)}\n`);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store", ...headers });
  response.end(body);
}

async function readJsonBody(request, limit = 1024 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit) throw Object.assign(new Error("Request body is too large."), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function sendStatic(response, filePath, rootDirectory = publicDirectory) {
  const target = path.resolve(filePath);
  const relative = path.relative(rootDirectory, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Invalid static asset path.");
  const body = await readFile(target);
  response.writeHead(200, {
    "Content-Type": MIME.get(path.extname(target)) || "application/octet-stream",
    "Content-Length": body.length,
    "Cache-Control": "no-store"
  });
  response.end(body);
}

async function sendRangedFile(request, response, filePath, contentType) {
  const info = await stat(filePath);
  const range = request.headers.range;
  if (!range) {
    response.writeHead(200, { "Content-Type": contentType, "Content-Length": info.size, "Cache-Control": "no-store", "Accept-Ranges": "bytes", "Content-Disposition": "inline", "X-Content-Type-Options": "nosniff" });
    if (request.method === "HEAD") response.end();
    else createReadStream(filePath).pipe(response);
    return;
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || (!match[1] && !match[2])) {
    response.writeHead(416, { "Content-Range": `bytes */${info.size}` });
    response.end();
    return;
  }
  const start = match[1] ? Number(match[1]) : Math.max(0, info.size - Number(match[2]));
  const end = Math.min(match[2] ? Number(match[2]) : info.size - 1, info.size - 1);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= info.size) {
    response.writeHead(416, { "Content-Range": `bytes */${info.size}` });
    response.end();
    return;
  }
  response.writeHead(206, {
    "Content-Type": contentType,
    "Content-Length": end - start + 1,
    "Content-Range": `bytes ${start}-${end}/${info.size}`,
    "Cache-Control": "no-store",
    "Accept-Ranges": "bytes"
  });
  if (request.method === "HEAD") response.end();
  else createReadStream(filePath, { start, end }).pipe(response);
}

async function sendPdf(request, response, pdfPath) {
  return sendRangedFile(request, response, pdfPath, "application/pdf");
}

function nativeSyncRoute(method, suffix) {
  if (["GET", "HEAD"].includes(method)) {
    return /^\/(?:status|sync|conflicts|sync\/automatic-check|sync\/conflicts\/[a-zA-Z0-9-]+(?:\/preview)?|conflicts\/[a-f0-9-]{36}\/(?:workshop|preview)|transfer\/local-to-lyx\/candidates\/[a-f0-9-]{36}\/(?:workshop|resource-preview))$/i.test(suffix);
  }
  return method === "POST"
    && /^\/(?:sync\/(?:lyx-to-overleaf|overleaf-to-lyx|bidirectional|conflicts\/[a-zA-Z0-9-]+\/(?:resolve-path|supersede|apply))|conflicts\/[a-f0-9-]{36}\/resolve|transfer\/local-to-lyx\/candidates\/[a-f0-9-]{36}\/(?:review|complete-sync|adopt))$/i.test(suffix);
}

export class WorkbenchHttpServer {
  constructor({ service }) {
    this.service = service;
    this.server = null;
    this.sessions = new Map();
    this.baseUrl = null;
  }

  async start({ host = "127.0.0.1", port = 0 } = {}) {
    if (this.server) return this.status();
    if (host !== "127.0.0.1" && host !== "::1") throw new Error("Workbench HTTP server must bind to an explicit loopback address.");
    this.server = createServer((request, response) => void this.#handle(request, response));
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, resolve);
    });
    const address = this.server.address();
    this.baseUrl = `http://${host}:${address.port}`;
    this.service.setNativeBaseUrl?.(this.baseUrl);
    return this.status();
  }

  status() {
    return {
      running: Boolean(this.server),
      baseUrl: this.baseUrl,
      loopbackOnly: true
    };
  }

  localUrl() {
    if (!this.baseUrl) throw new Error("Workbench HTTP server is not running.");
    return `${this.baseUrl}/`;
  }

  async close() {
    if (!this.server) return { stopped: false };
    const server = this.server;
    this.server = null;
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    this.baseUrl = null;
    this.service.setNativeBaseUrl?.(null);
    this.sessions.clear();
    return { stopped: true };
  }

  #session(request, response, { allowRefresh = false } = {}) {
    const cookies = Object.fromEntries(String(request.headers.cookie || "").split(";").map((entry) => entry.trim().split("=")).filter((entry) => entry.length === 2));
    let capability = cookies.workbench_session;
    const suppliedCapability = Boolean(capability);
    let session = this.sessions.get(capability);
    if (session && Date.now() - Date.parse(session.lastSeenAt) > 12 * 60 * 60 * 1000) {
      this.sessions.delete(capability);
      session = null;
    }
    if (!session && suppliedCapability && !allowRefresh) return null;
    if (!session) {
      capability = randomBytes(32).toString("hex");
      const now = new Date().toISOString();
      session = { sessionId: randomUUID(), createdAt: now, lastSeenAt: now };
      this.sessions.set(capability, session);
      response.setHeader("Set-Cookie", `workbench_session=${capability}; HttpOnly; SameSite=Strict; Path=/`);
    }
    session.lastSeenAt = new Date().toISOString();
    return { capability, ...session };
  }

  async #handle(request, response) {
    const requestUrl = new URL(request.url || "/", "http://127.0.0.1");
    response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; worker-src 'self' blob:; frame-src 'self'; img-src 'self' data:; font-src 'self'");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    try {
      if (this.service.superLyxMode && (request.headers.host !== new URL(this.baseUrl).host
        || (request.headers.origin && request.headers.origin !== this.baseUrl))) {
        sendJson(response, 403, { ok: false, error: { code: "ORIGIN_REJECTED", message: "SuperLyX requests must come from its local service." } });
        return;
      }
      if (request.method === "GET" && requestUrl.pathname === "/health") {
        sendJson(response, 200, { ok: true, service: this.service.status() });
        return;
      }
      if (request.method === "GET" && (requestUrl.pathname === "/" || requestUrl.pathname === "/index.html")) {
        await sendStatic(response, path.join(publicDirectory, "assets", "simple.html"));
        return;
      }
      if (request.method === "GET" && requestUrl.pathname.startsWith("/assets/")) {
        try {
          await sendStatic(response, path.join(publicDirectory, requestUrl.pathname));
        } catch (error) {
          if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
          sendJson(response, 404, { ok: false, error: { code: "NOT_FOUND", message: "Static asset not found." } });
        }
        return;
      }
      const nativeMatch = requestUrl.pathname.match(/^\/api\/native\/launches\/([^/]+)\/(status|build|figure-preview|mode|compiler|live-sync|synctex\/view|synctex\/edit|model-assist\/models|model-assist\/complete)$/);
      if (nativeMatch) {
        const launchId = decodeURIComponent(nativeMatch[1]);
        const capability = String(request.headers["x-lyx-workbench-capability"] || "");
        const operation = nativeMatch[2];
        if (operation === "status" && request.method === "GET") {
          sendJson(response, 200, await this.service.nativeLaunchStatus(launchId, capability));
        } else if (operation === "build" && request.method === "POST") {
          sendJson(response, 200, await this.service.nativeLaunchBuild(launchId, capability, await readJsonBody(request, 16 * 1024 * 1024)));
        } else if (operation === "figure-preview" && request.method === "POST") {
          sendJson(response, 200, await this.service.nativeLaunchFigurePreview(launchId, capability, await readJsonBody(request, 16 * 1024 * 1024)));
        } else if (operation === "mode" && request.method === "GET") {
          sendJson(response, 200, await this.service.nativeLaunchMode(launchId, capability));
        } else if (operation === "mode" && request.method === "PATCH") {
          sendJson(response, 200, await this.service.nativeLaunchMode(launchId, capability, await readJsonBody(request)));
        } else if (operation === "compiler" && request.method === "GET") {
          sendJson(response, 200, await this.service.nativeLaunchCompiler(launchId, capability));
        } else if (operation === "compiler" && request.method === "PATCH") {
          sendJson(response, 200, await this.service.nativeLaunchCompiler(launchId, capability, await readJsonBody(request)));
        } else if (operation === "live-sync" && request.method === "POST") {
          const controller = new AbortController();
          const abortOnClose = () => {
            if (!response.writableEnded) controller.abort();
          };
          response.once("close", abortOnClose);
          try {
            const result = await this.service.nativeLiveSync(
              launchId, capability, await readJsonBody(request, 4096), { signal: controller.signal }
            );
            if (!response.destroyed) sendJson(response, 200, result);
          } finally {
            response.off("close", abortOnClose);
          }
        } else if (operation === "synctex/view" && request.method === "GET") {
          sendJson(response, 200, await this.service.nativeSynctexView(launchId, capability, {
            revisionId: requestUrl.searchParams.get("revisionId"),
            generatedFile: requestUrl.searchParams.get("generatedFile"),
            line: requestUrl.searchParams.get("line"),
            column: requestUrl.searchParams.get("column"),
            sourceBodyLine: requestUrl.searchParams.get("sourceBodyLine"),
            expectedDigest: requestUrl.searchParams.get("expectedDigest") || null
          }));
        } else if (operation === "synctex/edit" && request.method === "POST") {
          sendJson(response, 200, await this.service.nativeSynctexEdit(launchId, capability, await readJsonBody(request)));
        } else if (operation === "model-assist/models" && request.method === "GET") {
          sendJson(response, 200, await this.service.nativeModelAssistModels(launchId, capability));
        } else if (operation === "model-assist/complete" && request.method === "POST") {
          const controller = new AbortController();
          const abortOnClose = () => {
            if (!response.writableEnded) controller.abort();
          };
          response.once("close", abortOnClose);
          try {
            const result = await this.service.nativeModelAssistComplete(
              launchId,
              capability,
              await readJsonBody(request, 16 * 1024 * 1024),
              { signal: controller.signal }
            );
            response.off("close", abortOnClose);
            sendJson(response, 200, result);
          } finally {
            response.off("close", abortOnClose);
          }
        } else {
          sendJson(response, 405, { ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "Native route method is not supported." } });
        }
        return;
      }
      const nativeCloseMatch = requestUrl.pathname.match(/^\/api\/native\/launches\/([^/]+)\/close$/);
      if (nativeCloseMatch && request.method === "DELETE") {
        const launchId = decodeURIComponent(nativeCloseMatch[1]);
        const capability = String(request.headers["x-lyx-workbench-capability"] || "");
        sendJson(response, 200, await this.service.nativeLaunchClose(launchId, capability));
        return;
      }
      if (!requestUrl.pathname.startsWith("/api/")) {
        sendJson(response, 404, { ok: false, error: { code: "NOT_FOUND", message: "Not found." } });
        return;
      }
      const sessionRoute = requestUrl.pathname === "/api/session";
      const match = requestUrl.pathname.match(/^\/api\/projects\/([^/]+)(.*)$/);
      const nativeLaunchId = request.headers["x-lyx-workbench-launch"];
      const nativeCapability = request.headers["x-lyx-workbench-capability"];
      const nativeSyncAuthorized = Boolean(this.service.superLyxMode && (nativeLaunchId !== undefined || nativeCapability !== undefined));
      let session;
      if (nativeSyncAuthorized) {
        if (!match || !nativeSyncRoute(request.method, match[2])) {
          throw Object.assign(new Error("Native sync capability does not cover this route."), { code: "NATIVE_SYNC_SCOPE", statusCode: 403 });
        }
        session = await this.service.authorizeNativeSync(decodeURIComponent(match[1]), String(nativeLaunchId || ""), String(nativeCapability || ""));
      } else {
        session = this.#session(request, response, {
          allowRefresh: sessionRoute && ["GET", "POST"].includes(request.method)
        });
      }
      if (!session) {
        sendJson(response, 401, {
          ok: false,
          error: { code: "UNAUTHORIZED", message: "Workbench session expired; create a new local session." }
        }, { "Set-Cookie": "workbench_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" });
        return;
      }
      if (requestUrl.pathname === "/api/session" && request.method === "POST") {
        response.writeHead(204);
        response.end();
        return;
      }
      if (requestUrl.pathname === "/api/session" && request.method === "GET") {
        sendJson(response, 200, { sessionId: session.sessionId, createdAt: session.createdAt, lastSeenAt: session.lastSeenAt });
        return;
      }
      if (requestUrl.pathname === "/api/session" && request.method === "DELETE") {
        const ended = await this.service.endClientSession(session.sessionId);
        this.sessions.delete(session.capability);
        sendJson(response, 200, ended, { "Set-Cookie": "workbench_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" });
        return;
      }
      if (request.method === "GET" && requestUrl.pathname === "/api/projects") {
        sendJson(response, 200, await this.service.listProjects());
        return;
      }
      if (request.method === "POST" && requestUrl.pathname === "/api/projects") {
        sendJson(response, 201, await this.service.registerProject(await readJsonBody(request)));
        return;
      }
      if (request.method === "POST" && /^\/api\/overleaf\/import-login\/(open|finish)$/.test(requestUrl.pathname)) {
        if (request.headers.origin && request.headers.origin !== this.baseUrl) throw Object.assign(new Error("导入登录只接受当前工作台页面。"), { code: "ORIGIN_REJECTED", statusCode: 403 });
        const input = await readJsonBody(request, 8192);
        sendJson(response, 200, await this.service.recoverOverleafImportLogin(input?.overleafUrl, { finish: requestUrl.pathname.endsWith("/finish") }));
        return;
      }
      if (!match) {
        sendJson(response, 404, { ok: false, error: { code: "NOT_FOUND", message: "Unknown API route." } });
        return;
      }
      const projectId = decodeURIComponent(match[1]);
      const suffix = match[2] || "";
      const syncClient = { sessionId: session.sessionId, ...(this.service.superLyxMode ? { nativeSyncAuthorized } : {}),
        ...(nativeSyncAuthorized && session.leaseId ? { nativeLeaseId: session.leaseId } : {}) };
      if (request.method === "GET" && suffix === "/status") {
        sendJson(response, 200, await this.service.projectStatus(projectId));
      } else if (request.method === "GET" && suffix === "/mode") {
        sendJson(response, 200, await this.service.authoringMode(projectId));
      } else if (request.method === "PATCH" && suffix === "/mode") {
        sendJson(response, 200, await this.service.updateAuthoringMode(projectId, await readJsonBody(request)));
      } else if (request.method === "DELETE" && suffix === "") {
        sendJson(response, 200, await this.service.closeProject(projectId));
      } else if (request.method === "PATCH" && suffix === "") {
        sendJson(response, 200, await this.service.updateProject(projectId, await readJsonBody(request)));
      } else if (request.method === "GET" && suffix === "/unused-files") {
        sendJson(response, 200, await this.service.unusedProjectFiles(projectId));
      } else if (request.method === "POST" && suffix === "/unused-files/delete") {
        sendJson(response, 200, await this.service.deleteUnusedProjectFiles(projectId, await readJsonBody(request)));
      } else if (request.method === "POST" && suffix === "/build/authoring") {
        sendJson(response, 200, await this.service.requestAuthoringBuild(projectId, { ...(await readJsonBody(request)), sessionId: session.sessionId }));
      } else if (request.method === "POST" && suffix === "/authoring/open") {
        sendJson(response, 200, await this.service.openAuthoring(projectId, { ...(await readJsonBody(request)), sessionId: session.sessionId }));
      } else if (request.method === "POST" && suffix === "/folder/open") {
        const body = await readJsonBody(request);
        sendJson(response, 200, await this.service.openProjectFolder(projectId, { layer: body.layer ?? "lyx" }));
      } else if (request.method === "POST" && suffix === "/authoring/finish") {
        sendJson(response, 200, await this.service.finishAuthoring(projectId, { ...(await readJsonBody(request)), sessionId: session.sessionId, rebuild: false }));
      } else if (request.method === "POST" && suffix === "/local/open") {
        sendJson(response, 200, await this.service.openLocalTex(projectId, { sessionId: session.sessionId }));
      } else if (request.method === "POST" && suffix === "/local/finish") {
        sendJson(response, 200, await this.service.finishLocalTex(projectId, { sessionId: session.sessionId, rebuild: false }));
      } else if (request.method === "POST" && suffix === "/build/publish") {
        sendJson(response, 200, await this.service.buildPublish(projectId, { sessionId: session.sessionId }));
      } else if (request.method === "POST" && suffix === "/transfer/lyx-to-local") {
        sendJson(response, 200, await this.service.transferAuthoringToLocal(projectId, { sessionId: session.sessionId }));
      } else if (request.method === "POST" && suffix === "/sync/overleaf-to-lyx") {
        sendJson(response, 200, await this.service.updateLyxFromOverleaf(projectId, { ...(await readJsonBody(request)), ...syncClient }));
      } else if (request.method === "POST" && suffix === "/sync/bidirectional") {
        sendJson(response, 200, await this.service.syncBidirectional(projectId, {
          ...(await readJsonBody(request)), ...syncClient, nativeSyncAuthorized, nativeLeaseId: nativeSyncAuthorized ? session.leaseId : null
        }));
      } else if (request.method === "GET" && suffix === "/sync/automatic-check") {
        sendJson(response, 200, await this.service.checkAutomaticOverleafSync(projectId, syncClient));
      } else if (request.method === "POST" && suffix === "/sync/compatibility-check") {
        sendJson(response, 200, await this.service.checkOverleafWritebackCompatibility(projectId));
      } else if (request.method === "GET" && suffix === "/sync/transport") {
        sendJson(response, 200, await this.service.syncTransportSettings(projectId));
      } else if (request.method === "PUT" && suffix === "/sync/transport") {
        if (request.headers.origin && request.headers.origin !== this.baseUrl) throw Object.assign(new Error("同步凭据设置只接受当前工作台页面。"), { code: "ORIGIN_REJECTED", statusCode: 403 });
        sendJson(response, 200, await this.service.syncTransportSettings(projectId, await readJsonBody(request, 8192)));
      } else if (request.method === "POST" && suffix === "/sync/transport/test") {
        if (request.headers.origin && request.headers.origin !== this.baseUrl) throw Object.assign(new Error("Git 连接测试只接受当前工作台页面。"), { code: "ORIGIN_REJECTED", statusCode: 403 });
        sendJson(response, 200, await this.service.testGitConnection(projectId));
      } else if (request.method === "POST" && ["/sync/login/open", "/sync/login/finish"].includes(suffix)) {
        sendJson(response, 200, await this.service.recoverOverleafLogin(projectId, { finish: suffix.endsWith("/finish") }));
      } else if (request.method === "POST" && suffix === "/sync/lyx-to-overleaf") {
        sendJson(response, 200, await this.service.publishLyxToOverleaf(projectId, { ...(await readJsonBody(request)), ...syncClient }));
      } else if (request.method === "POST" && suffix === "/sync/lyx-to-overleaf/prepare") {
        sendJson(response, 200, await this.service.prepareLyxToOverleaf(projectId, { ...(await readJsonBody(request)), ...syncClient }));
      } else if (request.method === "POST" && suffix === "/sync/lyx-to-overleaf/execute") {
        sendJson(response, 200, await this.service.executeLyxToOverleaf(projectId, { ...(await readJsonBody(request)), ...syncClient }));
      } else if (request.method === "POST" && suffix === "/transfer/local-to-lyx/candidate") {
        const input = await readJsonBody(request);
        sendJson(response, 200, await this.service.createTexToLyxCandidate(projectId, { compilePdf: false, sessionId: session.sessionId }));
      } else if (request.method === "GET" && suffix === "/transfer/local-to-lyx/candidate") {
        sendJson(response, 200, { candidate: await this.service.latestTexToLyxCandidate(projectId) });
      } else if (request.method === "GET" && suffix.match(/^\/transfer\/local-to-lyx\/candidates\/[a-f0-9-]{36}\/workshop$/i)) {
        sendJson(response, 200, await this.service.texToLyxCandidateWorkshop(projectId, suffix.split("/")[4], { allowStaleBlockedEvidence: true }));
      } else if ((request.method === "GET" || request.method === "HEAD") && suffix.match(/^\/transfer\/local-to-lyx\/candidates\/[a-f0-9-]{36}\/resource-preview$/i)) {
        const preview = await this.service.texToLyxCandidateResourcePreview(projectId, suffix.split("/")[4], { side: requestUrl.searchParams.get("side") || "", filePath: requestUrl.searchParams.get("path") || "" });
        await sendRangedFile(request, response, preview.filePath, preview.contentType);
      } else if (request.method === "POST" && suffix.match(/^\/transfer\/local-to-lyx\/candidates\/[a-f0-9-]{36}\/review$/i)) {
        const input = await readJsonBody(request);
        sendJson(response, 200, await this.service.reviewTexToLyxCandidate(projectId, {
          reviewedTex: input.reviewedTex,
          parentCandidateId: suffix.split("/")[4],
          expectedCandidateDigest: input.expectedCandidateDigest,
          reviewDecisions: input.reviewDecisions,
          compilePdf: false,
          sessionId: session.sessionId
        }));
      } else if (request.method === "POST" && suffix.match(/^\/transfer\/local-to-lyx\/candidates\/[a-f0-9-]{36}\/complete-sync$/i)) {
        const input = await readJsonBody(request);
        await this.service.assertSyncClient?.(projectId, nativeSyncAuthorized);
        sendJson(response, 200, await this.service.completeSyncedCandidate(projectId, {
          candidateId: suffix.split("/")[4], confirmed: input.confirmed === true, ...syncClient,
          reviewedTex: input.reviewedTex, expectedCandidateDigest: input.expectedCandidateDigest, reviewDecisions: input.reviewDecisions
        }));
      } else if (request.method === "POST" && suffix.match(/^\/transfer\/local-to-lyx\/candidates\/[a-f0-9-]{36}\/adopt$/i)) {
        const input = await readJsonBody(request);
        await this.service.assertSyncClient?.(projectId, nativeSyncAuthorized);
        sendJson(response, 200, await this.service.adoptTexToLyxCandidate(projectId, {
          ...input,
          candidateId: suffix.split("/")[4],
          sessionId: session.sessionId
        }));
      } else if (request.method === "POST" && suffix === "/transfer/overleaf-to-local" && !this.service.superLyxMode) {
        sendJson(response, 200, await this.service.transferOverleafToLocal(projectId));
      } else if (request.method === "POST" && suffix === "/remote/refresh-metadata") {
        sendJson(response, 200, await this.service.refreshRemoteMetadata(projectId));
      } else if (request.method === "GET" && suffix === "/sync") {
        sendJson(response, 200, await this.service.syncStatus(projectId, syncClient));
      } else if (request.method === "POST" && suffix.match(/^\/sync\/(refresh|pull|prepare-commit|prepare-both|execute)$/)) {
        const operation = suffix.split("/").pop();
        if (this.service.superLyxMode && operation !== "refresh") {
          sendJson(response, 404, { ok: false, error: { code: "NOT_FOUND", message: "Use a directional SuperLyX sync action." } });
          return;
        }
        const input = await readJsonBody(request);
        sendJson(response, 200, await this.service.runSyncOperation(projectId, operation, this.service.superLyxMode ? {} : input));
      } else if (request.method === "GET" && suffix.match(/^\/sync\/conflicts\/[a-zA-Z0-9-]+$/)) {
        sendJson(response, 200, await this.service.authorityConflict(projectId, suffix.split("/").pop()));
      } else if ((request.method === "GET" || request.method === "HEAD") && suffix.match(/^\/sync\/conflicts\/[a-zA-Z0-9-]+\/preview$/)) {
        const preview = await this.service.authorityConflictPreview(projectId, suffix.split("/")[3], { side: requestUrl.searchParams.get("side") || "", filePath: requestUrl.searchParams.get("path") || "" });
        await sendRangedFile(request, response, preview.filePath, preview.contentType);
      } else if (request.method === "POST" && suffix.match(/^\/sync\/conflicts\/[a-zA-Z0-9-]+\/resolve-path$/)) {
        const conflictId = suffix.split("/")[3];
        const input = await readJsonBody(request);
        await this.service.assertSyncClient?.(projectId, nativeSyncAuthorized);
        sendJson(response, 200, await this.service.resolveAuthorityConflictPath(projectId, conflictId, { ...input, sessionId: session.sessionId }));
      } else if (request.method === "POST" && suffix.match(/^\/sync\/conflicts\/[a-zA-Z0-9-]+\/supersede$/)) {
        const conflictId = suffix.split("/")[3];
        sendJson(response, 200, await this.service.supersedeAuthorityConflict(projectId, conflictId, { ...(await readJsonBody(request)), sessionId: session.sessionId }));
      } else if (request.method === "POST" && suffix.match(/^\/sync\/conflicts\/[a-zA-Z0-9-]+\/apply$/)) {
        sendJson(response, 200, await this.service.applyAuthorityConflict(projectId, suffix.split("/")[3], syncClient));
      } else if (request.method === "GET" && suffix === "/conflicts") {
        sendJson(response, 200, { conflicts: await this.service.listConflicts(projectId) });
      } else if (request.method === "GET" && suffix.match(/^\/conflicts\/[a-f0-9-]{36}\/workshop$/i)) {
        sendJson(response, 200, await this.service.conflictWorkshop(projectId, suffix.split("/")[2]));
      } else if ((request.method === "GET" || request.method === "HEAD") && suffix.match(/^\/conflicts\/[a-f0-9-]{36}\/preview$/i)) {
        const preview = await this.service.localConflictPreview(projectId, suffix.split("/")[2], { side: requestUrl.searchParams.get("side") || "", filePath: requestUrl.searchParams.get("path") || "" });
        await sendRangedFile(request, response, preview.filePath, preview.contentType);
      } else if (request.method === "POST" && suffix.match(/^\/conflicts\/[a-f0-9-]{36}\/resolve$/i)) {
        const conflictId = suffix.split("/")[2];
        sendJson(response, 200, await this.service.resolveConflict(projectId, conflictId, { ...(await readJsonBody(request)), sessionId: session.sessionId }));
      } else if (request.method === "GET" && suffix === "/revisions") {
        sendJson(response, 200, { revisions: await this.service.listRevisions(projectId, { layer: requestUrl.searchParams.get("layer") || null, limit: requestUrl.searchParams.get("limit") || 100 }) });
      } else if (request.method === "GET" && suffix.match(/^\/revisions\/[a-f0-9-]{36}\/compare$/i)) {
        const against = requestUrl.searchParams.get("against");
        if (!against) throw new Error("Comparison target revision is required.");
        sendJson(response, 200, await this.service.compareRevisions(projectId, suffix.split("/")[2], against));
      } else if (request.method === "POST" && suffix === "/authoring/restore") {
        sendJson(response, 200, await this.service.restoreAuthoring(projectId, { ...(await readJsonBody(request)), sessionId: session.sessionId }));
      } else if (request.method === "GET" && suffix === "/sources") {
        sendJson(response, 200, await this.service.sourceTree(projectId, { layer: requestUrl.searchParams.get("layer") || "working", revisionId: requestUrl.searchParams.get("revision") || null }));
      } else if (request.method === "GET" && suffix === "/source") {
        const encoding = requestUrl.searchParams.get("encoding");
        sendJson(response, 200, await this.service.sourceFile(projectId, { layer: requestUrl.searchParams.get("layer") || "working", revisionId: requestUrl.searchParams.get("revision") || null, filePath: requestUrl.searchParams.get("path") || "", ...(encoding ? { encoding } : {}) }));
      } else if ((request.method === "GET" || request.method === "HEAD") && suffix === "/source/preview") {
        const preview = await this.service.sourcePreview(projectId, { layer: requestUrl.searchParams.get("layer") || "working", revisionId: requestUrl.searchParams.get("revision") || null, filePath: requestUrl.searchParams.get("path") || "" });
        await sendRangedFile(request, response, preview.filePath, preview.contentType);
      } else if (request.method === "POST" && suffix === "/source/write") {
        sendJson(response, 200, await this.service.sourceWrite(projectId, { ...(await readJsonBody(request, 24 * 1024 * 1024)), sessionId: session.sessionId }));
      } else if (request.method === "GET" && suffix === "/review") {
        sendJson(response, 200, await this.service.reviewSummary(projectId));
      } else if (request.method === "GET" && suffix === "/lease") {
        sendJson(response, 200, await this.service.leaseStatus(projectId));
      } else if (request.method === "POST" && suffix === "/lease") {
        const input = await readJsonBody(request);
        if (!["human", "codex"].includes(input.owner)) throw Object.assign(new Error("HTTP clients may acquire only human or Codex leases."), { code: "INVALID_LEASE_OWNER" });
        sendJson(response, 201, await this.service.beginLease(projectId, { ...input, sessionId: session.sessionId }));
      } else if (request.method === "POST" && suffix === "/lease/heartbeat") {
        const input = await readJsonBody(request);
        sendJson(response, 200, await this.service.heartbeatLease(projectId, { owner: input.owner, sessionId: session.sessionId }));
      } else if (request.method === "PATCH" && suffix === "/lease") {
        const input = await readJsonBody(request);
        sendJson(response, 200, await this.service.updateLease(projectId, { ...input, sessionId: session.sessionId }));
      } else if (request.method === "DELETE" && suffix === "/lease") {
        const input = await readJsonBody(request);
        sendJson(response, 200, await this.service.finishLease(projectId, { ...input, sessionId: session.sessionId }));
      } else if (request.method === "POST" && suffix === "/lease/force-release") {
        const input = await readJsonBody(request);
        sendJson(response, 200, await this.service.forceReleaseLease(projectId, { confirmed: input.confirmed === true, expectedLeaseId: input.expectedLeaseId || null }));
      } else if (request.method === "GET" && suffix === "/debug/lease") {
        sendJson(response, 200, await this.service.debugLeaseStatus(projectId));
      } else if (request.method === "POST" && suffix === "/debug/lease") {
        const input = await readJsonBody(request);
        sendJson(response, 201, await this.service.beginDebugLease(projectId, { ...input, sessionId: session.sessionId }));
      } else if (request.method === "POST" && suffix === "/debug/lease/heartbeat") {
        sendJson(response, 200, await this.service.heartbeatDebugLease(projectId, { sessionId: session.sessionId }));
      } else if (request.method === "DELETE" && suffix === "/debug/lease") {
        sendJson(response, 200, await this.service.finishDebugLease(projectId, { sessionId: session.sessionId }));
      } else if ((request.method === "GET" || request.method === "HEAD") && suffix.match(/^\/pdf\/(authoring|publish|remote)$/)) {
        const source = suffix.split("/").pop();
        const revision = await this.service.pdfRevision(projectId, source, requestUrl.searchParams.get("revision") || null);
        await sendPdf(request, response, revision.pdfPath);
      } else {
        sendJson(response, 404, { ok: false, error: { code: "NOT_FOUND", message: "Unknown project route." } });
      }
    } catch (error) {
      if (response.destroyed || response.writableEnded) return;
      sendJson(response, error.statusCode || 400, {
        ok: false,
        error: {
          code: error.code || "WORKBENCH_ERROR",
          message: error.message,
          details: error.details || (error.execution ? { exitCode: error.execution.exitCode, stderr: error.execution.stderr?.slice(-4000) } : undefined)
        }
      });
    }
  }
}
