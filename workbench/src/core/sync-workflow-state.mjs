import path from "node:path";
import { mutateJson, readJson } from "./atomic-json.mjs";

// This is continuity evidence, never permission to write remotely. Every
// publish still creates a fresh plan and requires its own confirmation.
function statePath(project) {
  return path.join(project.dataRoot, "sync-workflow.json");
}

function empty(project) {
  return { schemaVersion: 1, projectId: project.projectId, pending: null, publishedBaseline: null };
}

function validate(project, state) {
  if (state?.schemaVersion !== 1 || state.projectId !== project.projectId) {
    throw new Error("Unsupported synchronization workflow state.");
  }
  return state;
}

export async function readSyncWorkflow(project) {
  return validate(project, await readJson(statePath(project), () => empty(project)));
}

export async function updateSyncWorkflow(project, patch) {
  return mutateJson(statePath(project), () => empty(project), (state) => {
    const current = validate(project, state);
    return { ...current, ...(typeof patch === "function" ? patch(current) : patch), updatedAt: new Date().toISOString() };
  });
}

export function sameFrozenSource(workflow, canonicalDigest, sourceTreeDigest) {
  return Boolean(workflow?.frozenCanonicalDigest
    && workflow.frozenCanonicalDigest === canonicalDigest
    && workflow.frozenSourceTreeDigest
    && workflow.frozenSourceTreeDigest === sourceTreeDigest);
}
