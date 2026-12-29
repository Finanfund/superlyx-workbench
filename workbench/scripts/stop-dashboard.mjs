import path from "node:path";
import { workbenchRuntimeRoot } from "../src/core/runtime-paths.mjs";
import { requestControl } from "./control-client.mjs";
import { fileURLToPath } from "node:url";
import { setServiceIntent } from "../src/core/service-intent.mjs";
import { runningService } from "./running-service.mjs";

const runtimeRoot = workbenchRuntimeRoot();
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const state = await runningService(runtimeRoot);
if (state && state.projectRoot !== projectRoot) throw new Error("This service was started from a different installation.");
// Persist before requesting shutdown, including when the service is already
// absent or waiting for a restart. Otherwise the scheduler would revive it.
await setServiceIntent(runtimeRoot, projectRoot, false);
if (state) await requestControl(state.controlPipe, "stop").catch((error) => {
  if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
});
