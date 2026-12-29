import test from "node:test";
import assert from "node:assert/strict";
import {
  captureAuthorityDecisionCarryover,
  restoreAuthorityDecisionCarryover
} from "../src/ui/assets/simple-conflict-carryover.js";

function entry({ remote = "remote", startLine = 10 } = {}) {
  return {
    path: "main.tex",
    baseline: { text: "whole baseline" },
    current: { text: "whole local" },
    incoming: { text: "whole remote" },
    reviewItems: [{
      reviewId: `review-${startLine}`,
      semanticType: "paragraph",
      baseline: { text: "baseline hunk", startLine },
      local: { text: "local hunk", startLine },
      remote: { text: remote, startLine }
    }]
  };
}

test("authority decisions survive line movement when all three evidence texts are identical", () => {
  const oldEntries = [entry({ startLine: 10 })];
  const carryover = captureAuthorityDecisionCarryover(oldEntries, new Map([
    ["review-10", { choice: "manual", resolvedText: "reviewed merge" }]
  ]));
  const restored = restoreAuthorityDecisionCarryover([entry({ startLine: 40 })], carryover);
  assert.deepEqual(restored.decisions.get("review-40"), { choice: "manual", resolvedText: "reviewed merge" });
  assert.equal(restored.restored, 1);
  assert.equal(restored.dropped, 0);
});

test("authority decisions are discarded when a collaborator changes the reviewed evidence", () => {
  const carryover = captureAuthorityDecisionCarryover([entry()], new Map([
    ["review-10", { choice: "incoming" }]
  ]));
  const restored = restoreAuthorityDecisionCarryover([entry({ remote: "new collaborator edit" })], carryover);
  assert.equal(restored.decisions.size, 0);
  assert.equal(restored.restored, 0);
  assert.equal(restored.dropped, 1);
});

test("duplicate evidence units consume carried decisions at most once", () => {
  const duplicate = entry().reviewItems[0];
  const oldEntries = [{ ...entry(), reviewItems: [{ ...duplicate, reviewId: "old-a" }] }];
  const newEntries = [{ ...entry(), reviewItems: [
    { ...duplicate, reviewId: "new-a" },
    { ...duplicate, reviewId: "new-b" }
  ] }];
  const carryover = captureAuthorityDecisionCarryover(oldEntries, new Map([["old-a", { choice: "current" }]]));
  const restored = restoreAuthorityDecisionCarryover(newEntries, carryover);
  assert.equal(restored.decisions.size, 1);
  assert.deepEqual(restored.decisions.get("new-a"), { choice: "current" });
  assert.equal(restored.decisions.has("new-b"), false);
});
