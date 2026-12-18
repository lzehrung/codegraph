import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describeHolder, lockHolder } from "./merge-pr-lib.mjs";

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

// A lock file without a holder record belongs to another tool (flock leaves an empty file).
function parseHolder(source, file) {
  let holder;
  try {
    holder = JSON.parse(source);
  } catch {
    holder = undefined;
  }
  if (holder && typeof holder === "object" && !Array.isArray(holder)) return holder;
  throw new Error(
    `${file} exists without a Codegraph holder record (another lock tool, such as flock, may use it); use a different --lock path or remove it after checking that nothing holds it.`,
  );
}

export function inspectLock(lock) {
  for (const file of [`${lock}.holder.json`, lock]) {
    let source;
    try {
      source = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    const holder = parseHolder(source, file);
    return { state: describeHolder(holder, os.hostname(), isAlive), holder };
  }
  return { state: "free" };
}

// Prints the holder as JSON and returns the exit code for --who-holds (1 for a stale holder).
export function reportLock(lock, write = console.log) {
  const holder = inspectLock(lock);
  write(JSON.stringify({ lock, ...holder }, null, 2));
  return holder.state === "stale" ? 1 : 0;
}

function tryLock(lock) {
  const sidecar = `${lock}.holder.json`;
  const pending = `${lock}.${randomUUID()}.tmp`;
  const holder = lockHolder(
    process.pid,
    process.argv.map((arg) => JSON.stringify(arg)).join(" "),
    os.hostname(),
    new Date(),
  );
  fs.writeFileSync(pending, `${JSON.stringify(holder, null, 2)}\n`, { flag: "wx" });
  try {
    // Publish a complete record atomically, with no interval in which an existing lock has no PID.
    // The same record is available next to the lock for inspection by other tools.
    try {
      fs.linkSync(pending, lock);
    } catch (error) {
      if (error.code === "EEXIST") return false;
      throw error;
    }
    try {
      fs.linkSync(pending, sidecar);
    } catch (error) {
      fs.unlinkSync(lock);
      throw error;
    }
    return true;
  } finally {
    fs.unlinkSync(pending);
  }
}

export async function withHeavyLock({ lock, lockWait, poll }, action, signal, notify) {
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + lockWait;
  let previous;
  for (;;) {
    signal.throwIfAborted();
    const { state, holder } = inspectLock(lock);
    if (state === "stale") {
      throw new Error(
        `Stale lock holder at ${lock}: ${JSON.stringify(holder)}. Verify and remove the stale lock and its holder record manually.`,
      );
    }
    if (state === "free" && tryLock(lock)) break;
    if (state === "free") continue;
    const description = JSON.stringify(holder);
    if (description !== previous) notify(`Waiting for heavy lock ${lock}: ${description}`);
    previous = description;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out waiting for heavy lock ${lock}.`);
    await delay(Math.min(poll, remaining), undefined, { signal });
  }
  try {
    return await action();
  } finally {
    fs.unlinkSync(`${lock}.holder.json`);
    fs.unlinkSync(lock);
  }
}

function invocation(command, args, env) {
  if (command === "node") return [process.execPath, args];
  if (command !== "npm" || process.platform !== "win32") return [command, args];
  // Windows npm is a .cmd shim. Run its JavaScript entry point without a shell.
  const npm = [
    env.npm_execpath,
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
  ].find((candidate) => candidate && path.basename(candidate) === "npm-cli.js" && fs.existsSync(candidate));
  if (!npm) throw new Error("Could not locate npm-cli.js; invoke this script with npm run merge:pr.");
  return [process.execPath, [npm, ...args]];
}

function stopChild(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    const result = spawnSync("taskkill.exe", ["/T", "/F", "/PID", String(child.pid)], {
      windowsHide: true,
      stdio: "ignore",
    });
    if (result.status !== 0) child.kill();
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") child.kill("SIGKILL");
  }
}

// Runs a command with the caller's stdio and resolves with its exit status or terminating signal.
// An abort forwards the abort reason's `signal` (default SIGTERM) and waits for the child to exit.
export function runPassthrough(command, args, { signal, env }) {
  signal.throwIfAborted();
  const [executable, argv] = invocation(command, args, env);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, argv, { env, windowsHide: true, stdio: "inherit" });
    const abort = () => {
      if (process.platform === "win32") stopChild(child);
      else child.kill(signal.reason?.signal ?? "SIGTERM");
    };
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", (error) => {
      signal.removeEventListener("abort", abort);
      reject(error);
    });
    child.once("close", (status, terminatedBy) => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) reject(signal.reason);
      else resolve({ status, signal: terminatedBy });
    });
  });
}

export async function runCommand(command, args, { cwd, signal, env, log }) {
  signal.throwIfAborted();
  const [executable, argv] = invocation(command, args, env);
  const output = log ? fs.openSync(log, "w") : undefined;
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(executable, argv, {
        cwd,
        env,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", output ?? "pipe", output ?? "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
      child.stderr?.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
      const abort = () => stopChild(child);
      signal.addEventListener("abort", abort, { once: true });
      child.once("error", reject);
      child.once("close", (status) => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) reject(signal.reason);
        else resolve({ status, stdout, stderr });
      });
    });
  } finally {
    if (output !== undefined) fs.closeSync(output);
  }
}
