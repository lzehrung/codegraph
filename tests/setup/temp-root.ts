import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const RUN_ROOT = /^cg-t(\d+)-[A-Za-z0-9]{6}$/;
const TEMP_VARIABLES = ["TEMP", "TMP", "TMPDIR"] as const;
/** The user state and cache folders: Windows reads `LOCALAPPDATA`; Linux reads the two XDG variables. */
const USER_FOLDER_VARIABLES = ["LOCALAPPDATA", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

function removeTree(directory: string): boolean {
  try {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return true;
  } catch {
    return false;
  }
}

/** Removes the run directories of processes that ended without their teardown, such as a killed or crashed run. */
export function removeAbandonedRunRoots(tempDirectory: string, isAlive = processIsAlive): void {
  for (const entry of fs.readdirSync(tempDirectory)) {
    const pid = RUN_ROOT.exec(entry)?.[1];
    if (pid && !isAlive(Number(pid))) removeTree(path.join(tempDirectory, entry));
  }
}

/**
 * Gives one Vitest run its own temporary directory and deletes it at the end. Workers and the processes that tests
 * start inherit the variables, so a test cannot leave files in the machine's temporary directory.
 *
 * The user's state and cache folders (`LOCALAPPDATA`, `XDG_STATE_HOME` and `XDG_CACHE_HOME`) point at folders below
 * the run directory too, so installer locks, server locks, the native addon copy and the compile cache are deleted with
 * it instead of accumulating in the real user folders. npm keeps its download cache on Windows in the real
 * `%LOCALAPPDATA%/npm-cache`, so `npm_config_cache` keeps that cache and its network-free reuse, unless it is set.
 * The variables are restored when the run ends.
 *
 * Set CODEGRAPH_KEEP_TEST_TEMP=1 to keep the directory for debugging.
 */
export default function setupTempRoot(): () => void {
  const tempDirectory = os.tmpdir();
  removeAbandonedRunRoots(tempDirectory);
  const runRoot = fs.mkdtempSync(path.join(tempDirectory, `cg-t${process.pid}-`));
  const assignments = new Map<string, string>();
  for (const name of TEMP_VARIABLES) assignments.set(name, runRoot);
  for (const name of USER_FOLDER_VARIABLES) {
    const folder = path.join(runRoot, name.toLowerCase());
    fs.mkdirSync(folder);
    assignments.set(name, folder);
  }
  if (process.platform === "win32" && process.env.npm_config_cache === undefined && process.env.LOCALAPPDATA) {
    assignments.set("npm_config_cache", path.join(process.env.LOCALAPPDATA, "npm-cache"));
  }
  const previous = [...assignments.keys()].map((name) => [name, process.env[name]] as const);
  for (const [name, value] of assignments) process.env[name] = value;

  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (process.env.CODEGRAPH_KEEP_TEST_TEMP === "1") {
      console.log(`[codegraph] Kept test files in ${runRoot}`);
    } else if (!removeTree(runRoot)) {
      console.warn(`[codegraph] Could not delete every test file in ${runRoot}; the next test run retries.`);
    }
  };
}
