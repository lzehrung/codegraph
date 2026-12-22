import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const RUN_ROOT = /^cg-t(\d+)-[A-Za-z0-9]{6}$/;
const TEMP_VARIABLES = ["TEMP", "TMP", "TMPDIR"] as const;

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
 * Set CODEGRAPH_KEEP_TEST_TEMP=1 to keep the directory for debugging.
 */
export default function setupTempRoot(): () => void {
  const tempDirectory = os.tmpdir();
  removeAbandonedRunRoots(tempDirectory);
  const runRoot = fs.mkdtempSync(path.join(tempDirectory, `cg-t${process.pid}-`));
  const previous = TEMP_VARIABLES.map((name) => [name, process.env[name]] as const);
  for (const name of TEMP_VARIABLES) process.env[name] = runRoot;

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
