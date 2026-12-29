import test from "node:test";
import assert from "node:assert/strict";
import { conflictIsEditable, terminalConflictError, conflictErrorRecovery } from "../src/ui/assets/conflict-state.js";

test("continuation errors never reopen their historical conflict ID", () => {
  for (const code of ["OVERLEAF_PUBLISH_CONTINUATION_INVALID", "OVERLEAF_PUBLISH_CONTINUATION_NOT_ADOPTED"]) {
    assert.equal(conflictErrorRecovery({ code, details: { conflictId: "historical", status: "applied" } }), "restart-publish");
  }
  assert.equal(conflictErrorRecovery({ code: "OVERLEAF_UPDATE_CONTINUATION_INVALID", details: { conflictId: "historical" } }), "restart-update");
  assert.equal(conflictErrorRecovery({ code: "OVERLEAF_PREPARE_CONFLICT", details: { conflictId: "fresh" } }), null);
});

test("direct studio entry rejects terminal and unknown statuses but allows unresolved authority review", () => {
  for (const status of ["applied", "closed", "superseded", "discarded", "unknown", null]) {
    assert.equal(conflictIsEditable({ status }), false);
    assert.ok(terminalConflictError({ status }));
  }
  for (const status of ["open", "resolved"]) assert.equal(terminalConflictError({ status }), null);
  assert.equal(terminalConflictError({ status: "resolved" }, "local").code, "CONFLICT_ALREADY_APPLIED");
  for (const code of ["CONFLICT_ALREADY_APPLIED", "CONFLICT_NOT_ACTIONABLE"]) assert.equal(conflictErrorRecovery({ code }), "refresh-state");
});
