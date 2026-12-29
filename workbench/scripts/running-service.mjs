import path from "node:path";
import { readJson } from "../src/core/atomic-json.mjs";
import { requestControl } from "./control-client.mjs";

export async function runningService(runtimeRoot) {
  try {
    const state = await readJson(path.join(runtimeRoot, "service.json"));
    if (!Number.isInteger(state.pid) || state.pid <= 0 || !state.controlPipe) return null;
    process.kill(state.pid, 0);
    const url = new URL(state.baseUrl);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") return null;
    const response = await fetch(new URL("/health", url), { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return null;
    const control = await requestControl(state.controlPipe, "open", { timeoutMs: 1500 });
    return new URL(control.url).href === url.href ? state : null;
  } catch {
    return null;
  }
}
