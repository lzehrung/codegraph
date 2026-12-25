import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const CASES_PER_PROCESS = 60;
const script = path.join(import.meta.dirname, "worker.mjs");

/** Resolves with the message that a worker sent before it ended. */
export function node(args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: "inherit", ...options, windowsHide: true });
    let message;
    child.once("message", (value) => (message = value));
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve(message);
      else reject(new Error(`Conformance child failed (${signal ?? code}): ${args[0]}`));
    });
  });
}

/**
 * Run a worker action over the cases of some suites, in a fresh process for each group of cases, so that one large
 * suite cannot hold up the rest. Results come back in suite order, whatever order they ran in.
 */
export async function eachGroup(suites, { jobs, base, reverse, ...job }) {
  fs.mkdirSync(base, { recursive: true });
  // A scratch folder may itself sit inside a checkout. Its Git index, ignore rules and
  // shared cache are not inputs to the replayed project.
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: fs.realpathSync(base) };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "CODEGRAPH_CACHE_DIR"]) delete env[key];
  const groups = suites.flatMap(({ file, cases }) => {
    const parts = Math.ceil(cases / CASES_PER_PROCESS);
    return Array.from({ length: parts }, (_, part) => ({ ...job, base, reverse, file, part, parts }));
  });
  const results = new Array(groups.length);
  const failures = [];
  const pending = [...groups.keys()];
  if (reverse) pending.reverse();
  const stdio = ["inherit", "inherit", "inherit", "ipc"];
  const run = async () => {
    while (pending.length) {
      const at = pending.shift();
      const group = groups[at];
      try {
        results[at] = { file: group.file, ...(await node([script, JSON.stringify(group)], { cwd: base, env, stdio })) };
      } catch (error) {
        failures.push(`${group.file}: ${error.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, pending.length) }, run));
  if (failures.length) throw new Error(failures.join("\n"));
  return results;
}
