export function unverifiedWritebackOutcome(result, transactionId) {
  const recovery = result?.recovery || null;
  const remoteMutationAttempted = typeof result?.remoteMutationAttempted === "boolean" ? result.remoteMutationAttempted : null;
  const state = remoteMutationAttempted === false ? "not-attempted"
    : recovery?.status === "executed" ? "applied-unverified"
      : recovery?.status === "aborted-no-change" ? "observed-no-change"
        : recovery?.status === "interrupted-partial" ? "partially-applied"
          : recovery?.status === "recovery-conflicted" ? "recovery-conflicted" : "unknown";
  const message = state === "not-attempted" ? "远端写回未完成；未发生远端变更尝试。"
    : remoteMutationAttempted === null ? "写回过程异常，无法确认远端是否已发生变更。"
    : state === "applied-unverified" ? "远端内容已与目标快照一致，但写后验证未完成，不能标记为成功。"
      : state === "observed-no-change" ? "写回已尝试；恢复快照未发现内容变化，事务已停止。"
        : "远端写回已尝试，可能已有部分变更；写后验证未完成。";
  return { transactionId, state, remoteMutationAttempted, recovery, retryAllowed: false,
    message: `${message} 请先刷新核对远端；再次发布必须重新准备计划并确认。` };
}
