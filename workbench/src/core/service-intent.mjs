import path from "node:path";
import { readJson, writeJsonAtomic } from "./atomic-json.mjs";

export async function setServiceIntent(runtimeRoot, projectRoot, running) {
  await writeJsonAtomic(path.join(runtimeRoot, "service-intent.json"), {
    schemaVersion: 1, projectRoot: path.resolve(projectRoot), running,
    updatedAt: new Date().toISOString()
  });
}

export async function serviceIsDesired(runtimeRoot, projectRoot) {
  const intent = await readJson(path.join(runtimeRoot, "service-intent.json"), null);
  return intent?.schemaVersion === 1 && intent.running === true
    && typeof intent.projectRoot === "string"
    && path.resolve(intent.projectRoot).toLowerCase() === path.resolve(projectRoot).toLowerCase();
}
