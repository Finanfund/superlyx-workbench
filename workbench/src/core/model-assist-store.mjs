import path from "node:path";
import { mutateJson } from "./atomic-json.mjs";

const MAX_ATTEMPTS = 50;
const MAX_STRING_LENGTH = 12000;
const MAX_RECORD_BYTES = 128 * 1024;
const SECRET_KEY = /api[-_]?key|authorization|cookie|password|secret|token/i;

function validId(value) {
  return /^[A-Za-z0-9_-]{8,128}$/.test(String(value || ""));
}

function boundedValue(value, key = "") {
  if (SECRET_KEY.test(key)) return "[REDACTED]";
  if (typeof value === "string") return value.length <= MAX_STRING_LENGTH ? value : `${value.slice(0, MAX_STRING_LENGTH)}...[TRUNCATED]`;
  if (Array.isArray(value)) return value.map((entry) => boundedValue(entry, key));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([entryKey, entryValue]) => [entryKey, boundedValue(entryValue, entryKey)]));
  return value;
}

function boundedAttempt(record) {
  const value = boundedValue(record);
  if (Buffer.byteLength(JSON.stringify(value), "utf8") <= MAX_RECORD_BYTES) return value;
  return {
    requestId: value.requestId || null, projectId: value.projectId || null, launchId: value.launchId || null,
    providerId: value.providerId || null, providerName: value.providerName || null, protocol: value.protocol || null,
    model: value.model || null, promptHash: value.promptHash || null, metadata: value.metadata || {},
    startedAt: value.startedAt || null, completedAt: value.completedAt || null, durationMs: value.durationMs || null, status: value.status || null,
    messages: Array.isArray(value.messages) ? value.messages.map((message) => ({ role: message.role || null, content: typeof message.content === "string" ? message.content.slice(0, 2000) : null })) : [],
    response: value.response && typeof value.response === "object" ? { id: value.response.id || null, model: value.response.model || null, finishReason: value.response.finishReason || null, usage: value.response.usage || null, cacheUsage: value.response.cacheUsage || null } : null,
    error: value.error || null
  };
}

export class ModelAssistStore {
  constructor({ runtimeRoot }) {
    this.root = path.join(path.resolve(runtimeRoot), "model-assist", "conversations");
  }

  conversationPath(conversationId) {
    if (!validId(conversationId)) throw Object.assign(new Error("Invalid Model Assist conversation id."), { code: "MODEL_ASSIST_CONVERSATION_INVALID", statusCode: 400 });
    return path.join(this.root, `${conversationId}.json`);
  }

  async appendAttempt(conversationId, record) {
    const filePath = this.conversationPath(conversationId);
    const now = new Date().toISOString();
    const conversation = await mutateJson(filePath, {
      schemaVersion: 1,
      conversationId,
      createdAt: now,
      updatedAt: now,
      attempts: []
    }, (current) => {
      if (!Array.isArray(current.attempts)) current.attempts = [];
      current.schemaVersion = 1;
      current.conversationId = conversationId;
      current.updatedAt = now;
      current.attempts.push(boundedAttempt(record));
      if (current.attempts.length > MAX_ATTEMPTS) current.attempts = current.attempts.slice(-MAX_ATTEMPTS);
      return current;
    });
    return { conversation, filePath };
  }
}
