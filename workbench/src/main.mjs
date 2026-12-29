import { randomBytes } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJson, writeJsonAtomic } from "./core/atomic-json.mjs";
import { workbenchControlPipe, workbenchRuntimeRoot } from "./core/runtime-paths.mjs";
import { acquireFileLock } from "./core/file-lock.mjs";
import { createSingletonHeartbeat } from "./core/singleton-heartbeat.mjs";
import { WorkbenchControlServer } from "./service/control-server.mjs";
import { WorkbenchHttpServer } from "./service/http-server.mjs";
import { WorkbenchService } from "./service/workbench-service.mjs";
import { serviceIsDesired } from "./core/service-intent.mjs";

// Public edition: never switch to a legacy runtime/profile by implicit fallback.
const superLyxMode = true;
function absoluteEnv(name, fallback = null) {
  const value = process.env[name] || fallback;
  if (!value || !path.isAbsolute(value)) throw new Error(`${name} must be an absolute path in SuperLyX mode.`);
  return path.resolve(value);
}

const runtimeRoot = workbenchRuntimeRoot({ requireExplicit: superLyxMode });
const defaultLyxExecutable = absoluteEnv("WORKBENCH_LYX_EXE");
const lyxUserDirectory = absoluteEnv("WORKBENCH_LYX_USER_ROOT", path.join(runtimeRoot, "LyXProfile"));
const managedProjectsRoot = absoluteEnv("WORKBENCH_MANAGED_PROJECTS_ROOT", path.join(runtimeRoot, "managed-projects"));
const configuredPort = process.env.WORKBENCH_PORT === undefined ? 0 : Number(process.env.WORKBENCH_PORT);
if (!Number.isInteger(configuredPort) || configuredPort < 0 || configuredPort > 65535) throw new Error("WORKBENCH_PORT must be an integer between 0 and 65535.");
if (configuredPort === 32180) throw new Error("Use a different port for SuperLyX; 32180 is the legacy Workbench port.");
if (superLyxMode && !(await stat(defaultLyxExecutable)).isFile()) throw new Error("WORKBENCH_LYX_EXE must name the SuperLyX executable.");
const statePath = path.join(runtimeRoot, "service.json");
const instanceId = randomBytes(16).toString("hex");
await mkdir(runtimeRoot, { recursive: true });
if (lyxUserDirectory) await mkdir(lyxUserDirectory, { recursive: true });
const singletonLock = await acquireFileLock(path.join(runtimeRoot, "service"), {
  timeoutMs: 1500,
  staleAfterMs: 30000,
  persistent: true,
  metadata: { instanceId }
});
const service = new WorkbenchService({ runtimeRoot, defaultLyxExecutable, lyxUserDirectory, managedProjectsRoot, superLyxMode });
let shuttingDown = false;
let server;
let control;
let singletonHeartbeat;

function logLifecycle(event, details = {}) {
  process.stderr.write(`${JSON.stringify({
    timestamp: new Date().toISOString(),
    component: "workbench-service",
    event,
    pid: process.pid,
    instanceId,
    ...details
  })}\n`);
}

function errorDetails(error) {
  return {
    errorCode: error?.code || null,
    errorMessage: error?.message || String(error)
  };
}

async function removeOwnedState() {
  try {
    const state = await readJson(statePath);
    if (state.pid === process.pid) await rm(statePath, { force: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function shutdown(exitCode = 0, reason = "unspecified") {
  if (shuttingDown) return;
  shuttingDown = true;
  singletonHeartbeat?.stop();
  logLifecycle("shutdown-started", { exitCode, reason });
  await control?.close().catch((error) => logLifecycle("shutdown-cleanup-failed", { step: "control", ...errorDetails(error) }));
  await server?.close().catch((error) => logLifecycle("shutdown-cleanup-failed", { step: "http", ...errorDetails(error) }));
  await service.close().catch((error) => logLifecycle("shutdown-cleanup-failed", { step: "service", ...errorDetails(error) }));
  await removeOwnedState().catch((error) => logLifecycle("shutdown-cleanup-failed", { step: "state", ...errorDetails(error) }));
  await singletonLock.release().catch((error) => logLifecycle("shutdown-cleanup-failed", { step: "lock", ...errorDetails(error) }));
  logLifecycle("shutdown-completed", { exitCode, reason });
  process.exit(exitCode);
}

try {
  await service.start();
  server = new WorkbenchHttpServer({ service });
  const port = configuredPort || (superLyxMode ? await service.nativeLaunches.preferredLoopbackPort() : 0);
  const http = await server.start({ port }).catch(async error => {
    if (configuredPort || !port || error.code !== "EADDRINUSE") throw error;
    logLifecycle("native-port-occupied");
    server = new WorkbenchHttpServer({ service });
    return server.start({ port: 0 });
  });
  const controlPipe = workbenchControlPipe(runtimeRoot, randomBytes(16).toString("hex"));
  control = new WorkbenchControlServer({ openUrl: () => server.localUrl(), stop: () => void shutdown(0, "control-stop") });
  await control.start(controlPipe);
  await writeJsonAtomic(statePath, {
    schemaVersion: 1,
    instanceId,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    baseUrl: http.baseUrl,
    controlPipe,
    loopbackOnly: true,
    ...(superLyxMode ? { superLyxMode: true } : {}),
    projectRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    supervised: process.env.WORKBENCH_SUPERVISED === "1"
  });
  singletonHeartbeat = createSingletonHeartbeat({
    heartbeat: () => singletonLock.verifyOwnership(),
    onTransientError: (error) => logLifecycle("singleton-heartbeat-transient-error", errorDetails(error)),
    onOwnershipLost: (error) => {
      logLifecycle("singleton-lock-ownership-lost", errorDetails(error));
      return shutdown(1, "singleton-lock-ownership-lost");
    }
  });
  logLifecycle("started", { baseUrl: http.baseUrl, controlPipe });
  if (process.env.WORKBENCH_SUPERVISED === "1"
    && !await serviceIsDesired(runtimeRoot, path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."))) {
    await shutdown(0, "stop-during-startup");
  }
} catch (error) {
  await control?.close().catch(() => {});
  await server?.close().catch(() => {});
  await service.close().catch(() => {});
  await removeOwnedState().catch(() => {});
  await singletonLock.release().catch(() => {});
  logLifecycle("startup-failed", errorDetails(error));
  throw error;
}

process.once("SIGINT", () => void shutdown(0, "SIGINT"));
process.once("SIGTERM", () => void shutdown(0, "SIGTERM"));
process.once("uncaughtException", (error) => {
  process.stderr.write(`${error.stack || error}\n`);
  void shutdown(1, "uncaught-exception");
});
process.once("unhandledRejection", (error) => {
  process.stderr.write(`${error?.stack || error}\n`);
  void shutdown(1, "unhandled-rejection");
});
