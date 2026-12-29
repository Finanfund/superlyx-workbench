import test from "node:test";
import assert from "node:assert/strict";
import { nextSimpleConflictContinuation } from "../src/ui/assets/simple-conflict-continuation.js";

test("only an applied first-pass authority conflict resumes Overleaf-to-LyX", () => {
  assert.deepEqual(nextSimpleConflictContinuation({
    resume: "overleaf-to-lyx",
    appliedKind: "authority",
    conflictId: "first-pass-conflict"
  }), {
    operation: "overleaf-to-lyx",
    resumeConflictId: "first-pass-conflict"
  });

  assert.equal(nextSimpleConflictContinuation({
    resume: "overleaf-to-lyx",
    appliedKind: "tex",
    conflictId: "round-trip-candidate"
  }), null);
  assert.deepEqual(nextSimpleConflictContinuation({
    resume: "overleaf-to-lyx",
    appliedKind: "local",
    conflictId: "local-conflict"
  }), { operation: "overleaf-to-lyx" });
  assert.equal(nextSimpleConflictContinuation({
    resume: "overleaf-to-lyx",
    appliedKind: "authority",
    conflictId: null
  }), null);
});

test("a stale authority conflict stops instead of silently starting another review round", () => {
  const decisionCarryover = { schemaVersion: 1, units: [{ fingerprint: "stable", decision: { choice: "incoming" } }] };
  assert.equal(nextSimpleConflictContinuation({
    resume: "overleaf-to-lyx",
    appliedKind: "stale-authority-conflict",
    conflictId: "stale-conflict",
    decisionCarryover
  }), null);
});

test("publish authority merges resume the confirmed TeX plan without a second LyX review", () => {
  assert.deepEqual(nextSimpleConflictContinuation({ resume: "lyx-to-overleaf-prepare", appliedKind: "local", requiresCanonicalReview: true }),
    { operation: "lyx-to-overleaf-prepare", resumeConflictId: null, decisionCarryover: null });
  const decisionCarryover = { schemaVersion: 1, units: [{ fingerprint: "stable", decision: { choice: "incoming" } }] };
  const resumeConflictId = "a".repeat(24);
  assert.deepEqual(nextSimpleConflictContinuation({
    resume: "lyx-to-overleaf-prepare",
    appliedKind: "authority",
    conflictId: resumeConflictId,
    decisionCarryover
  }), {
    operation: "lyx-to-overleaf-prepare",
    resumeConflictId
  });
  assert.deepEqual(nextSimpleConflictContinuation({
    resume: "lyx-to-overleaf-prepare",
    appliedKind: "tex",
    resumeConflictId,
    decisionCarryover
  }), { operation: "lyx-to-overleaf-prepare", resumeConflictId, decisionCarryover });
  assert.deepEqual(nextSimpleConflictContinuation({
    resume: "lyx-to-overleaf-prepare",
    appliedKind: "stale-authority-conflict",
    decisionCarryover
  }), null);
  assert.equal(nextSimpleConflictContinuation(null), null);
});
