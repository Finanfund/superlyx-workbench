export function assessOverleafToLocalResult(result, project) {
  const transferStatus = result?.transferred?.status;
  const conflicts = Number(project?.conflicts) || 0;
  if (transferStatus !== "applied" || conflicts > 0) {
    const conflict = conflicts > 0 || transferStatus === "conflict";
    const conflictRecord = result?.transferred?.conflict || null;
    return {
      ok: false,
      code: conflict ? "OVERLEAF_TRANSFER_CONFLICT" : "OVERLEAF_TRANSFER_BLOCKED",
      drawer: "sync",
      conflictId: conflictRecord?.id || conflictRecord?.conflictId || null,
      message: conflict
        ? "Overleaf 与本地 TeX 存在冲突，已停止接收并保留当前版本。"
        : "Overleaf 内容未能安全应用到本地 TeX，已保留当前版本。"
    };
  }
  if (result?.status !== "ready") {
    return {
      ok: false,
      code: "OVERLEAF_TRANSFER_INCOMPLETE",
      drawer: "sync",
      message: "Overleaf 内容已合并，但同步事务未完整结束。"
    };
  }
  return { ok: true, code: null, drawer: null, message: null };
}
