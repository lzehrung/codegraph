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

const TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const sleeper = new Int32Array(new SharedArrayBuffer(4));

// On Windows, another process that reads or replaces a lock record at the same moment makes open and rename fail
// with a sharing violation (EPERM, EBUSY, or EACCES). Retry briefly before treating the error as real.
function withTransientRetry(action) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return action();
    } catch (error) {
      if (!TRANSIENT_FS_CODES.has(error.code) || attempt >= 10) throw error;
      Atomics.wait(sleeper, 0, 0, 20 * attempt);
    }
  }
}

// The text of a lock record, or undefined when it does not exist.
function readRecord(file) {
  try {
    return withTransientRetry(() => fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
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

export function inspectLock(lock, alive = isAlive) {
  for (const file of [`${lock}.holder.json`, lock]) {
    const source = readRecord(file);
    if (source === undefined) continue;
    const holder = parseHolder(source, file);
    return { state: describeHolder(holder, os.hostname(), alive), holder };
  }
  return { state: "free" };
}

// Prints the holder and the queue of waiters (first in line first) as JSON and returns the exit code for
// --who-holds (1 for a stale holder).
export function reportLock(lock, write = console.log) {
  const holder = inspectLock(lock);
  const host = os.hostname();
  const queue = readQueue(lock).map(({ holder: ticket }) => ({
    ...ticket,
    state: describeHolder(ticket, host, isAlive) === "stale" ? "stale" : "waiting",
  }));
  write(JSON.stringify({ lock, ...holder, queue }, null, 2));
  return holder.state === "stale" ? 1 : 0;
}

// Command lines of every live process, one string per process. A failure to list them propagates:
// without the list the absence of a surviving process cannot be shown.
export function liveCommandLines() {
  const windows = process.platform === "win32";
  const [command, args] = windows
    ? [
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "[Console]::OutputEncoding = [Text.Encoding]::UTF8; ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine })",
        ],
      ]
    : ["ps", ["-eo", "args="]];
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.status}): ${result.stderr.trim()}`);
  const lines = windows ? JSON.parse(result.stdout) : result.stdout.split("\n");
  return lines.filter((line) => typeof line === "string" && line.trim());
}

// A holder's child counts as the same process only when its start time is this close to the recorded spawn time.
// The record is taken just before the spawn, and ps reports whole seconds.
const CHILD_START_TOLERANCE_MS = 3000;

// Start time (epoch milliseconds) of a live process. A failure propagates: the caller must treat it as unverifiable.
export function processStartTime(pid) {
  const windows = process.platform === "win32";
  const [command, args] = windows
    ? [
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
        ],
      ]
    : ["ps", ["-o", "lstart=", "-p", String(pid)]];
  const result = spawnSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, LC_ALL: "C" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.status}): ${result.stderr.trim()}`);
  const time = Date.parse(result.stdout.trim());
  if (!Number.isFinite(time)) throw new Error(`Could not read the start time of PID ${pid}.`);
  return time;
}

// Decides from a stale holder (same host, runner PID dead) whether the command it started is provably gone too.
// Anything unverifiable answers no: a record without a child (older runner), an invalid child record, a failed
// liveness or start time lookup.
function childGone(holder, { alive = isAlive, startTime = processStartTime } = {}) {
  const { child } = holder;
  if (child === undefined) {
    return {
      gone: false,
      why: "its record names no child command (older runner), so a surviving child cannot be ruled out",
    };
  }
  const recorded = Date.parse(child?.startTime);
  if (!child || !Number.isSafeInteger(child.pid) || child.pid <= 0 || !Number.isFinite(recorded)) {
    return { gone: false, why: "its child record is invalid" };
  }
  try {
    if (!alive(child.pid)) return { gone: true };
    // The PID may have been reused by an unrelated process: compare start times.
    if (Math.abs(startTime(child.pid) - recorded) > CHILD_START_TOLERANCE_MS) return { gone: true };
  } catch (error) {
    return { gone: false, why: `its child PID ${child.pid} could not be checked (${error.message})` };
  }
  return { gone: false, why: `its child PID ${child.pid} is still running` };
}

const holderId = (holder) => `${holder.host}|${holder.pid}|${holder.startTime}`;

// Removes one record file only when it still belongs to the stale holder: a competing waiter may already have
// replaced it with its own. The file is moved aside first so that only one remover can win, then put back when
// it turns out to be someone else's. Returns whether the stale record was removed.
function removeIfHolder(file, holder) {
  const moved = `${file}.${randomUUID()}.stale`;
  try {
    withTransientRetry(() => fs.renameSync(file, moved));
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
  try {
    let current;
    try {
      current = JSON.parse(fs.readFileSync(moved, "utf8"));
    } catch {
      current = undefined;
    }
    if (current && holderId(current) === holderId(holder)) return true;
    fs.linkSync(moved, file);
    return false;
  } finally {
    fs.unlinkSync(moved);
  }
}

// The sidecar goes first: a new holder cannot publish its own before the lock itself is gone.
function removeHolderRecords(lock, holder) {
  return removeIfHolder(`${lock}.holder.json`, holder) && removeIfHolder(lock, holder);
}

// The holder records its argv as space-joined JSON strings, while the process list shows the
// operating system's own quoting. Compare the plain arguments with whitespace and quotes removed.
function holderArguments(command) {
  return (command.match(/"(?:[^"\\]|\\.)*"/g) ?? []).map((token) => JSON.parse(token));
}

function plainCommandLine(text) {
  return text.replaceAll('"', "").replace(/\s+/g, " ").trim();
}

// Removes the lock and its holder record only when the holder is provably gone: it ran on this host, its PID is
// dead, and either its child command (recorded by the runner) is dead too or, for an older record without a child,
// no live process still has its command line (a surviving process may be the job it started).
export function clearStaleLock(
  lock,
  { alive = isAlive, commandLines = liveCommandLines, startTime = processStartTime } = {},
) {
  const { state, holder } = inspectLock(lock, alive);
  if (state === "free") return { cleared: false, reason: `Heavy lock ${lock} is not held; nothing to clear.` };
  if (state === "held") {
    const where = holder.host === os.hostname() ? "a live process" : `host ${holder.host}`;
    return { cleared: false, reason: `Refusing to clear ${lock}: held by ${where}: ${JSON.stringify(holder)}.` };
  }
  if (holder.child !== undefined) {
    const { gone, why } = childGone(holder, { alive, startTime });
    if (!gone) return { cleared: false, reason: `Refusing to clear ${lock}: PID ${holder.pid} is dead but ${why}.` };
  } else {
    const expected = plainCommandLine(holderArguments(holder.command).join(" "));
    if (commandLines().some((line) => plainCommandLine(line) === expected)) {
      return {
        cleared: false,
        reason: `Refusing to clear ${lock}: PID ${holder.pid} is dead but a live process still has its command line: ${holder.command}.`,
      };
    }
  }
  if (!removeHolderRecords(lock, holder)) {
    return { cleared: false, reason: `Refusing to clear ${lock}: it changed hands while it was being cleared.` };
  }
  return { cleared: true, reason: `Cleared stale heavy lock ${lock}: ${JSON.stringify(holder)}.` };
}

// Prints the outcome for --clear-stale and returns the exit code (1 when the lock was left in place).
export function reportClearStale(lock, write = console.log, deps) {
  const { cleared, reason } = clearStaleLock(lock, deps);
  write(reason);
  return cleared ? 0 : 1;
}

function currentRecord() {
  return lockHolder(process.pid, process.argv.map((arg) => JSON.stringify(arg)).join(" "), os.hostname(), new Date());
}

function tryLock(lock) {
  const sidecar = `${lock}.holder.json`;
  const pending = `${lock}.${randomUUID()}.tmp`;
  const holder = currentRecord();
  fs.writeFileSync(pending, `${JSON.stringify(holder, null, 2)}\n`, { flag: "wx" });
  try {
    // Publish a complete record atomically, with no interval in which an existing lock has no PID.
    // The same record is available next to the lock for inspection by other tools.
    try {
      fs.linkSync(pending, lock);
    } catch (error) {
      if (error.code === "EEXIST") return undefined;
      throw error;
    }
    try {
      fs.linkSync(pending, sidecar);
    } catch (error) {
      fs.unlinkSync(lock);
      throw error;
    }
    return holder;
  } finally {
    fs.unlinkSync(pending);
  }
}

// Waiters take the lock in arrival order. Each writes a ticket (a holder record) to `<lock>.queue/` and may take
// the lock only while no live ticket sorts before its own. Names are zero-padded epoch milliseconds (never going
// backwards within a process), the PID and a random suffix, so plain string order is arrival order.
const queueDir = (lock) => `${lock}.queue`;
let lastStamp = 0;

function ticketName() {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return `${String(lastStamp).padStart(16, "0")}-${String(process.pid).padStart(10, "0")}-${randomUUID().slice(0, 8)}.json`;
}

function removeTicket(file) {
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function enqueue(lock) {
  const dir = queueDir(lock);
  fs.mkdirSync(dir, { recursive: true });
  const name = ticketName();
  const file = path.join(dir, name);
  // Written aside and renamed in, so that a reader never sees a partial ticket.
  const pending = `${lock}.${randomUUID()}.tmp`;
  fs.writeFileSync(pending, `${JSON.stringify(currentRecord(), null, 2)}\n`, { flag: "wx" });
  try {
    fs.renameSync(pending, file);
  } catch (error) {
    fs.unlinkSync(pending);
    throw error;
  }
  return { name, file };
}

function parseTicket(source, file) {
  try {
    const ticket = JSON.parse(source);
    describeHolder(ticket, os.hostname(), () => true);
    return ticket;
  } catch {
    throw new Error(`${file} is not a valid queue ticket; remove it after checking that its waiter is gone.`);
  }
}

// The tickets of `lock` in queue order.
export function readQueue(lock) {
  const dir = queueDir(lock);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const entries = [];
  for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
    const file = path.join(dir, name);
    const source = readRecord(file);
    if (source === undefined) continue;
    entries.push({ name, file, holder: parseTicket(source, file) });
  }
  return entries;
}

// A ticket is dropped only when its waiter is provably gone: it ran on this host and its PID is dead, or the PID
// belongs to a process that started after the ticket was written (a reused PID). Another host, or a failed
// lookup, keeps the ticket. `verified` remembers tickets whose live PID already matched, so the start time of a
// waiting process is read once.
function ticketGone({ name, holder }, { alive = isAlive, startTime = processStartTime } = {}, verified) {
  if (holder.host !== os.hostname()) return false;
  try {
    if (!alive(holder.pid)) return true;
    if (verified.has(name)) return false;
    if (startTime(holder.pid) - Date.parse(holder.startTime) > CHILD_START_TOLERANCE_MS) return true;
    verified.add(name);
    return false;
  } catch {
    return false;
  }
}

// The live tickets that sort before `mine`; dead ones are removed on the way.
function ticketsAhead(lock, mine, probes, verified) {
  const ahead = [];
  for (const entry of readQueue(lock)) {
    if (entry.name >= mine) break;
    if (ticketGone(entry, probes, verified)) removeTicket(entry.file);
    else ahead.push(entry);
  }
  return ahead;
}

// Adds the started command to the holder record, replacing the lock and its sidecar atomically (never removing
// the lock itself), so that a waiter can tell a dead runner whose command is gone from one whose command lives.
function recordChild(lock, holder, child) {
  const sidecar = `${lock}.holder.json`;
  const text = `${JSON.stringify({ ...holder, child: { pid: child.pid, startTime: child.startTime.toISOString() } }, null, 2)}\n`;
  const forLock = `${lock}.${randomUUID()}.tmp`;
  const forSidecar = `${lock}.${randomUUID()}.tmp`;
  fs.writeFileSync(forLock, text, { flag: "wx" });
  fs.writeFileSync(forSidecar, text, { flag: "wx" });
  // Waiters read the sidecar first, so it is replaced first.
  fs.renameSync(forSidecar, sidecar);
  fs.renameSync(forLock, lock);
}

// Runs `action` while holding the lock. Waiters take it in arrival order (see the queue above). A holder that ran
// on this host whose runner and recorded child command are both gone is taken over (announced through `notify`);
// every other stale holder is refused. `action` receives `{ recordChild }` to record the command it starts as
// { pid, startTime }.
export async function withHeavyLock({ lock, lockWait, poll }, action, signal, notify, probes) {
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + lockWait;
  const ticket = enqueue(lock);
  const verified = new Set();
  let previous;
  let held;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { state, holder } = inspectLock(lock, probes?.alive);
      if (state === "stale") {
        const { gone, why } = childGone(holder, probes);
        if (!gone) {
          throw new Error(
            `Stale lock holder at ${lock}: ${JSON.stringify(holder)}; ${why}. Verify it, then run --clear-stale or remove the stale lock and its holder record manually.`,
          );
        }
        if (removeHolderRecords(lock, holder)) {
          notify(
            `Took over heavy lock ${lock} from a dead holder (runner and command gone): ${JSON.stringify(holder)}`,
          );
        }
        continue;
      }
      const ahead = ticketsAhead(lock, ticket.name, probes, verified);
      if (state === "free" && ahead.length === 0) {
        held = tryLock(lock);
        if (held) break;
        continue;
      }
      const parts = [];
      if (state === "held") parts.push(JSON.stringify(holder));
      if (ahead.length > 0) {
        parts.push(`queued behind ${ahead.length} waiter(s), first in line: ${JSON.stringify(ahead[0].holder)}`);
      }
      const description = parts.join("; ");
      if (description !== previous) notify(`Waiting for heavy lock ${lock}: ${description}`);
      previous = description;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for heavy lock ${lock}.`);
      await delay(Math.min(poll, remaining), undefined, { signal });
    }
  } finally {
    removeTicket(ticket.file);
  }
  try {
    return await action({ recordChild: (child) => recordChild(lock, held, child) });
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
// `onSpawn({ pid, startTime })` runs once the child has started; if it throws, the child is stopped.
export function runPassthrough(command, args, { signal, env, onSpawn }) {
  signal.throwIfAborted();
  const [executable, argv] = invocation(command, args, env);
  return new Promise((resolve, reject) => {
    const startTime = new Date();
    const child = spawn(executable, argv, { env, windowsHide: true, stdio: "inherit" });
    if (child.pid !== undefined && onSpawn) {
      try {
        onSpawn({ pid: child.pid, startTime });
      } catch (error) {
        stopChild(child);
        reject(error);
        return;
      }
    }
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
