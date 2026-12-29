import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";

const traceDirectory = process.env.LYX_WORKBENCH_PERF_TRACE_DIR
  ? path.resolve(process.env.LYX_WORKBENCH_PERF_TRACE_DIR)
  : null;
const tracePath = traceDirectory
  ? path.join(traceDirectory, `workbench-${process.pid}.jsonl`)
  : null;
let traceQueue = Promise.resolve();
let traceSequence = 0;
let traceWarningReported = false;

export function performanceTraceEnabled() {
  return Boolean(tracePath);
}

export function performanceTrace(event, fields = {}) {
  if (!tracePath) return;
  const record = {
    schema: "lyx-workbench/save-latency-trace/v1",
    process: "workbench",
    pid: process.pid,
    sequence: ++traceSequence,
    ts: new Date().toISOString(),
    epochMs: Date.now(),
    monotonicMs: Number(process.hrtime.bigint()) / 1e6,
    event,
    ...fields
  };
  const line = `${JSON.stringify(record)}\n`;
  traceQueue = traceQueue
    .then(async () => {
      await mkdir(traceDirectory, { recursive: true });
      await appendFile(tracePath, line, "utf8");
    })
    .catch((error) => {
      if (!traceWarningReported) {
        traceWarningReported = true;
        process.stderr.write(`Performance trace write failed: ${error.message}\n`);
      }
    });
}

export async function performanceSpan(event, fields, action) {
  const started = performance.now();
  performanceTrace(`${event}.start`, fields);
  try {
    const result = await action();
    performanceTrace(`${event}.end`, {
      ...fields,
      durationMs: Number((performance.now() - started).toFixed(3))
    });
    return result;
  } catch (error) {
    performanceTrace(`${event}.error`, {
      ...fields,
      durationMs: Number((performance.now() - started).toFixed(3)),
      errorCode: error?.code || null,
      errorMessage: error?.message || String(error)
    });
    throw error;
  }
}
