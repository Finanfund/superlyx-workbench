export function nextSimpleConflictContinuation(context) {
  if (["stale-authority-conflict", "stale-local-conflict"].includes(context?.appliedKind)) return null;
  if (context?.resume === "overleaf-to-lyx") {
    if (context.appliedKind === "authority" && context.conflictId) {
      return { operation: "overleaf-to-lyx", resumeConflictId: context.conflictId };
    }
    if (context.appliedKind === "local") {
      return { operation: "overleaf-to-lyx" };
    }
    return null;
  }
  if (context?.resume === "lyx-to-overleaf-prepare") {
    if (context.appliedKind === "authority" && context.conflictId) {
      return { operation: "lyx-to-overleaf-prepare", resumeConflictId: context.conflictId };
    }
    if (new Set(["tex", "local"]).has(context.appliedKind)) {
      return { operation: "lyx-to-overleaf-prepare", resumeConflictId: context.resumeConflictId || null, decisionCarryover: context.decisionCarryover || null };
    }
  }
  return null;
}
