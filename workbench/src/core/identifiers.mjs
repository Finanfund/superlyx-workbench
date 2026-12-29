import path from "node:path";

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function validateProjectId(value) {
  const projectId = String(value || "");
  if (!PROJECT_ID.test(projectId)) {
    const error = new Error("Project ID must be one safe path component using letters, numbers, underscores, or hyphens.");
    error.code = "INVALID_PROJECT_ID";
    throw error;
  }
  return projectId;
}
export function normalizeRelativeProjectPath(value) {
  const input = String(value || "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (!input || input.startsWith("/") || path.posix.isAbsolute(input)) throw new Error("Project file must be project-relative.");
  const segments = input.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) throw new Error("Project file contains an unsafe path segment.");
  return segments.join("/");
}
export function normalizeRelativeTexPath(value) {
  const input = normalizeRelativeProjectPath(value);
  if (path.posix.extname(input).toLowerCase() !== ".tex") throw new Error("Root TeX file must end in .tex.");
  return input;
}
