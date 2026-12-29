import { readdir } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

const roots = ["src", "scripts", "test"];

async function collect(directory, output = []) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return output;
    throw error;
  }
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) await collect(target, output);
    else if (entry.isFile() && (target.endsWith(".mjs") || target.endsWith(".js"))) output.push(target);
  }
  return output;
}

function check(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--check", file], { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`Syntax check failed: ${file}`)));
  });
}

for (const file of await collectRoots()) await check(file);

async function collectRoots() {
  const files = [];
  for (const root of roots) await collect(root, files);
  return files.sort();
}
