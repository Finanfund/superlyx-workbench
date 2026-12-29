const TERMINAL = new Set(["applied", "closed", "superseded", "resolved", "discarded"]);

export function conflictIsEditable(record, kind = "authority") {
  const status = String(record?.status || "").toLowerCase();
  return kind === "authority" ? ["open", "resolved"].includes(status) : status === "open";
}

export function terminalConflictError(record, kind = "authority") {
  if (conflictIsEditable(record, kind)) return null;
  const applied = record?.status === "applied" || (kind === "local" && record?.status === "resolved");
  return Object.assign(new Error(applied
    ? "这项冲突已处理完成，无需再次确认。请刷新状态后继续。"
    : "这项冲突已结束或失效，请使用最新状态。"), {
    code: applied ? "CONFLICT_ALREADY_APPLIED" : "CONFLICT_NOT_ACTIONABLE",
    details: { conflictId: record?.id || record?.conflictId || null, status: record?.status || null }
  });
}

export function conflictErrorRecovery(error) {
  if (["OVERLEAF_PUBLISH_CONTINUATION_INVALID", "OVERLEAF_PUBLISH_CONTINUATION_NOT_ADOPTED"].includes(error?.code)) return "restart-publish";
  if (error?.code === "OVERLEAF_UPDATE_CONTINUATION_INVALID") return "restart-update";
  if (["CONFLICT_ALREADY_APPLIED", "CONFLICT_NOT_ACTIONABLE"].includes(error?.code)) return "refresh-state";
  const status = String(error?.details?.status || "").toLowerCase();
  if (TERMINAL.has(status) && status !== "resolved") return "refresh-state";
  return null;
}
