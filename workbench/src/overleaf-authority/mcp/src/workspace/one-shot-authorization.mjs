import crypto from "node:crypto";

export class OneShotAuthorizationStore {
  constructor() {
    this.authorizations = new Map();
  }

  grant({ projectId, taskId, operation = "commit", transactionId = null, ttlMs = 30 * 60 * 1000 }) {
    if (!projectId || !taskId) throw new Error("projectId and taskId are required");
    const id = crypto.randomUUID();
    const authorization = {
      id,
      projectId,
      taskId,
      operation,
      transactionId,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + Math.max(60_000, Math.min(ttlMs, 3_600_000))).toISOString(),
      consumedAt: null,
    };
    this.authorizations.set(id, authorization);
    return { ...authorization };
  }

  consume(id, { projectId, taskId, operation, transactionId, remoteUnchanged, conflictFree }) {
    const authorization = this.authorizations.get(id);
    if (!authorization) throw new Error("One-shot authorization was not found");
    if (authorization.consumedAt) throw new Error("One-shot authorization was already consumed");
    if (Date.parse(authorization.expiresAt) <= Date.now()) throw new Error("One-shot authorization expired");
    if (authorization.projectId !== projectId || authorization.taskId !== taskId) throw new Error("Authorization scope mismatch");
    if (authorization.operation !== operation) throw new Error("Authorization operation mismatch");
    if (authorization.transactionId && authorization.transactionId !== transactionId) throw new Error("Authorization transaction mismatch");
    if (!remoteUnchanged || !conflictFree) throw new Error("Authorization cannot bypass remote drift or conflicts");
    authorization.consumedAt = new Date().toISOString();
    return { ...authorization };
  }

  revoke(id) {
    return this.authorizations.delete(id);
  }
}
