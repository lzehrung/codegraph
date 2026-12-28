import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_HEAVY_SLOTS, describeHolder } from "./merge-pr-lib.mjs";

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

// Leave unrecognized legacy files in place (for example, flock leaves an empty file).
function readLegacyRecord(file) {
  let source;
  try {
    source = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  try {
    const holder = JSON.parse(source);
    if (holder && typeof holder === "object" && !Array.isArray(holder)) return holder;
  } catch {
    // Diagnose the record by path rather than exposing JSON parser errors.
  }
  throw new Error(
    `${file} exists without a Codegraph holder record (another lock tool, such as flock, may use it); use a different --lock path or remove it after checking that nothing holds it.`,
  );
}

const databaseFile = (lock) => `${lock}.v2.sqlite`;
let DatabaseSync;

function connect(file) {
  if (!DatabaseSync) {
    // Node 22 warns when loading SQLite. Forward every other warning.
    const emitWarning = process.emitWarning;
    const sqliteWarning = "SQLite is an experimental feature and might change at any time";
    process.emitWarning = (message, ...args) => {
      if (message !== sqliteWarning || args[0] !== "ExperimentalWarning") emitWarning.call(process, message, ...args);
    };
    try {
      ({ DatabaseSync } = process.getBuiltinModule("node:sqlite"));
    } finally {
      process.emitWarning = emitWarning;
    }
  }
  return new DatabaseSync(file, { timeout: 5000 });
}

export function openLockDatabase(lock) {
  const file = databaseFile(lock);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = connect(file);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mode TEXT NOT NULL CHECK (mode IN ('shared', 'exclusive')),
      slots INTEGER NOT NULL CHECK (slots > 0),
      state TEXT NOT NULL CHECK (state IN ('waiting', 'running')),
      pid INTEGER NOT NULL CHECK (pid > 0),
      host TEXT NOT NULL,
      command TEXT NOT NULL,
      start_time TEXT NOT NULL,
      child_pid INTEGER,
      child_start_time TEXT
    ) STRICT`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function withExistingLock(lock, action) {
  if (!fs.statSync(databaseFile(lock), { throwIfNoEntry: false })) return;
  const db = openLockDatabase(lock);
  try {
    return action(db);
  } finally {
    db.close();
  }
}

function transaction(db, action) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function rows(db) {
  return db
    .prepare(
      `SELECT id, mode, slots, state, pid, host, command,
    start_time AS startTime, child_pid AS childPid, child_start_time AS childStartTime
    FROM jobs ORDER BY id`,
    )
    .all();
}

// A zero PID is idle (safe to reap if the runner died). Two SQL NULLs mean a launch may not have
// been recorded. A partially populated child record stays invalid, not idle.
function jobRecord({ id, state, mode, slots, pid, host, command, startTime, childPid, childStartTime }) {
  const record = { mode, slots, pid, host, command, startTime };
  if (state === "waiting") return record;
  record.id = String(id);
  if (childPid === 0 && childStartTime === null) record.child = null;
  else if (childPid !== null || childStartTime !== null) record.child = { pid: childPid, startTime: childStartTime };
  return record;
}

// Read old tickets before the single-holder record: an old runner publishes that record before
// removing its ticket. This is a read-only drain check during cutover, not mixed-version locking.
function legacyBlocker(lock, alive = isAlive) {
  const host = os.hostname();
  const read = (file, kind) => {
    const holder = readLegacyRecord(file);
    if (holder) return { file, holder, kind, mode: "exclusive", state: describeHolder(holder, host, alive) };
  };
  const dir = `${lock}.queue`;
  let names;
  try {
    names = fs.readdirSync(dir).sort();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  let first;
  for (const name of names ?? []) {
    if (!name.endsWith(".json")) continue;
    const ticket = read(path.join(dir, name), "queue ticket");
    if (ticket?.state === "stale") return ticket;
    first ??= ticket;
  }
  return read(`${lock}.holder.json`, "holder") ?? read(lock, "holder") ?? first;
}

function legacyMessage(lock, { file, holder, kind, state }) {
  const description = `Legacy heavy lock ${kind} at ${file} (PID ${holder.pid})`;
  if (state !== "stale") return `${description} must finish before the current runner can acquire a slot.`;
  const remedy =
    kind === "holder"
      ? `use the old runner's --clear-stale --lock ${JSON.stringify(lock)} after verifying its job is gone`
      : "remove that old queue ticket only after verifying its waiter is gone";
  return `${description} is stale; ${remedy}. The current runner will not change old records.`;
}

function inspectHolders(entries, isGone) {
  const host = os.hostname();
  const holders = entries
    .filter((row) => row.state === "running")
    .map((row) => ({ ...jobRecord(row), state: describeHolder(row, host, () => !isGone(row)) }));
  const state = holders.some((holder) => holder.state === "stale") ? "stale" : "held";
  return { state: holders.length ? state : "free", holders };
}

export function inspectLock(lock, alive = isAlive) {
  return inspectHolders(withExistingLock(lock, rows) ?? [], (row) => !alive(row.pid));
}

// Prints all holders and the queue (first in line first). A stale holder gives --who-holds exit code 1.
export function reportLock(lock, write = console.log, probes = {}) {
  const entries = withExistingLock(lock, rows) ?? [];
  const host = os.hostname();
  const isGone = (row) => runnerGone(row, host, new Set(), probes);
  const active = inspectHolders(entries, isGone);
  const legacy = legacyBlocker(lock);
  const queue = entries
    .filter((row) => row.state === "waiting")
    .map((row) => ({
      ...jobRecord(row),
      state: isGone(row) ? "stale" : "waiting",
    }));
  let state = active.state;
  if (legacy?.state === "stale") state = "stale";
  else if (legacy && state === "free") state = "held";
  write(JSON.stringify({ lock, ...active, state, queue, legacy }, null, 2));
  return state === "stale" ? 1 : 0;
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

// null means no surviving child; a reason leaves the stale holder in place.
function childProblem({ childPid, childStartTime }, { alive = isAlive, startTime = processStartTime } = {}) {
  if (childPid === 0 && childStartTime === null) return null;
  if (childPid === null && childStartTime === null) {
    return "its child launch was not recorded, so a surviving child cannot be ruled out";
  }
  const recorded = Date.parse(childStartTime);
  if (!Number.isSafeInteger(childPid) || childPid <= 0 || !Number.isFinite(recorded))
    return "its child record is invalid";
  try {
    if (!alive(childPid) || Math.abs(startTime(childPid) - recorded) > CHILD_START_TOLERANCE_MS) return null;
  } catch (error) {
    return `its child PID ${childPid} could not be checked (${error.message})`;
  }
  return `its child PID ${childPid} is still running`;
}

function probeHolder(row, host, verified, probes) {
  if (row.state !== "running") return;
  if (describeHolder(row, host, () => !runnerGone(row, host, verified, probes)) !== "stale") return;
  return childProblem(row, probes);
}

// A PID alone proves nothing after a restart: another process may have it now. The process that wrote the row started
// before the row did.
function runnerGone(row, host, verified, { alive = isAlive, startTime = processStartTime } = {}) {
  if (row.host !== host) return false;
  try {
    if (!alive(row.pid)) return true;
    if (!verified.has(row.id)) {
      if (startTime(row.pid) - Date.parse(row.startTime) > CHILD_START_TOLERANCE_MS) return true;
      verified.add(row.id);
    }
  } catch {
    // A runner whose process cannot be verified keeps its row.
  }
  return false;
}

// Probe outside BEGIN IMMEDIATE. IDs are never reused, but a waiter can be admitted or a
// holder can record a new child before we obtain the writer lock. Recheck both fields.
function pruneJobs(db, probe, action) {
  const checked = new Map();
  for (const row of rows(db)) {
    const reason = probe(row);
    if (reason !== undefined) checked.set(row.id, { row, reason });
  }
  return transaction(db, () => {
    const current = rows(db);
    if (!checked.size) return action(current, []);
    const removed = [];
    const remove = db.prepare("DELETE FROM jobs WHERE id = ?");
    const remaining = current.filter((row) => {
      const check = checked.get(row.id);
      if (!check || check.row.state !== row.state) return true;
      const sameChild = check.row.childPid === row.childPid && check.row.childStartTime === row.childStartTime;
      if (!sameChild) return true;
      if (check.reason !== null) {
        row.staleReason = check.reason;
        return true;
      }
      remove.run(row.id);
      if (row.state === "running") removed.push(row);
      return false;
    });
    return action(remaining, removed);
  });
}

export function clearStaleLock(lock, probes = {}) {
  const host = os.hostname();
  const verified = new Set();
  const current = withExistingLock(lock, (db) =>
    pruneJobs(
      db,
      (row) => probeHolder(row, host, verified, probes),
      (remaining, removed) => ({ remaining, removed }),
    ),
  );
  const lines = [];
  for (const row of current?.remaining ?? []) {
    if (row.state !== "running") continue;
    if (row.staleReason) lines.push(`Refusing to clear ${lock}: PID ${row.pid} is dead but ${row.staleReason}.`);
    else {
      const where = row.host === host ? "a live process" : `host ${row.host}`;
      lines.push(`Refusing to clear ${lock}: held by ${where}: ${JSON.stringify(jobRecord(row))}.`);
    }
  }
  for (const row of current?.removed ?? [])
    lines.push(`Cleared stale heavy lock ${lock}: ${JSON.stringify(jobRecord(row))}.`);
  const legacy = legacyBlocker(lock, probes.alive);
  if (legacy) lines.push(legacyMessage(lock, legacy));
  if (!lines.length) lines.push(`Heavy lock ${lock} is not held; nothing to clear.`);
  return { cleared: Boolean(current?.removed.length), reason: lines.join("\n") };
}

// Exit 0 if any stale holder was removed. Still report every holder left in place.
export function reportClearStale(lock, write = console.log, deps) {
  const { cleared, reason } = clearStaleLock(lock, deps);
  write(reason);
  return cleared ? 0 : 1;
}

function enqueue(db, mode, slots, host) {
  const command = process.argv.map((arg) => JSON.stringify(arg)).join(" ");
  const insert = db.prepare(
    "INSERT INTO jobs (mode, slots, state, pid, host, command, start_time) VALUES (?, ?, 'waiting', ?, ?, ?, ?)",
  );
  return transaction(
    db,
    () => insert.run(mode, slots, process.pid, host, command, new Date().toISOString()).lastInsertRowid,
  );
}

function hasSlot(running, mode, slots) {
  const used = running.length;
  if (!used) return true;
  if (mode === "exclusive" || used >= slots) return false;
  return running.every((row) => row.mode === "shared" && used < row.slots);
}

// How long an exclusive waiter lets shared jobs pass before it holds them back.
const EXCLUSIVE_PATIENCE_MS = 20 * 60_000;

// Every exclusive job has to wait until all holders are done, while slots stand empty. So exclusive waiters go one after
// the other once nothing runs, and hold back later shared jobs only after they have waited for long.
function goesFirst(row, id, mode, isIdle, patience) {
  if (row.state !== "waiting" || row.id === id) return false;
  if (row.mode === "shared") return mode === "shared" && row.id < id;
  if (mode === "exclusive") return row.id < id;
  return isIdle || (row.id < id && Date.now() - Date.parse(row.startTime) >= patience);
}

function tryAdmit(db, id, mode, slots, { host, verified, probes, patience }) {
  const probe = (row) => {
    if (row.state === "running") return probeHolder(row, host, verified, probes);
    const canBlock = row.id < id || row.mode === "exclusive";
    if (canBlock && row.id !== id && runnerGone(row, host, verified, probes)) return null;
  };
  return pruneJobs(db, probe, (remaining, removed) => {
    const running = remaining.filter((row) => row.state === "running");
    const refusal = running.find((row) => row.staleReason);
    const ahead = remaining.filter((row) => goesFirst(row, id, mode, !running.length, patience));
    // Admit the first of the queue, even if a later shared ticket would fit first.
    const entered = !refusal && !ahead.length && hasSlot(running, mode, slots);
    if (entered) {
      const update = db.prepare("UPDATE jobs SET state = 'running', child_pid = 0 WHERE id = ? AND state = 'waiting'");
      if (!update.run(id).changes) throw new Error(`Heavy lock ticket ${id} disappeared before admission.`);
    }
    return { entered, ahead, running, removed, refusal };
  });
}

export async function withHeavyLock(
  { lock, lockWait, poll, lockMode = "shared", slots = DEFAULT_HEAVY_SLOTS, patience = EXCLUSIVE_PATIENCE_MS },
  action,
  signal,
  notify,
  probes,
) {
  signal.throwIfAborted();
  const deadline = Date.now() + lockWait;
  const db = openLockDatabase(lock);
  try {
    const owner = { host: os.hostname(), verified: new Set(), probes, patience };
    const id = enqueue(db, lockMode, slots, owner.host);
    let checkingLegacy = true;
    let previous;
    try {
      for (;;) {
        signal.throwIfAborted();
        const legacy = checkingLegacy ? legacyBlocker(lock, probes?.alive) : undefined;
        checkingLegacy = Boolean(legacy);
        let description;
        if (legacy) {
          description = legacyMessage(lock, legacy);
          if (legacy.state === "stale") throw new Error(description);
        } else {
          const { entered, ahead, running, removed, refusal } = tryAdmit(db, id, lockMode, slots, owner);
          for (const row of removed) {
            notify(
              `Took over heavy lock ${lock} from a dead holder (runner and command gone): ${JSON.stringify(jobRecord(row))}`,
            );
          }
          if (refusal) {
            const { staleReason } = refusal;
            throw new Error(
              `Stale lock holder at ${databaseFile(lock)}: ${JSON.stringify(jobRecord(refusal))}; ${staleReason}. Run --clear-stale after verifying the command is gone.`,
            );
          }
          if (entered) break;
          description = running.length ? JSON.stringify(running.map(jobRecord)) : "";
          if (ahead.length) {
            if (description) description += "; ";
            description += `queued behind ${ahead.length} waiter(s), first in line: ${JSON.stringify(jobRecord(ahead[0]))}`;
          }
        }
        if (description !== previous) notify(`Waiting for heavy lock ${lock}: ${description}`);
        previous = description;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`Timed out waiting for heavy lock ${lock}.`);
        await delay(Math.min(poll, remaining), undefined, { signal });
      }
      const updateChild = db.prepare(
        "UPDATE jobs SET child_pid = ?, child_start_time = ? WHERE id = ? AND state = 'running'",
      );
      return await action({
        recordChild: (child) =>
          transaction(db, () => {
            const result = updateChild.run(child?.pid ?? null, child?.startTime.toISOString() ?? null, id);
            if (!result.changes) throw new Error(`Heavy lock holder ${id} disappeared from ${lock}.`);
          }),
      });
    } finally {
      transaction(db, () => db.prepare("DELETE FROM jobs WHERE id = ?").run(id));
    }
  } finally {
    db.close();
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

function trackChild(child, startTime, onSpawn) {
  if (child.pid === undefined || !onSpawn) return;
  try {
    onSpawn({ pid: child.pid, startTime });
  } catch (error) {
    stopChild(child);
    return error;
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
    const recordError = trackChild(child, startTime, onSpawn);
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
      if (recordError) reject(recordError);
      else if (signal.aborted) reject(signal.reason);
      else resolve({ status, signal: terminatedBy });
    });
  });
}

export async function runCommand(command, args, { cwd, signal, env, log, onSpawning, onSpawn }) {
  signal.throwIfAborted();
  const [executable, argv] = invocation(command, args, env);
  const output = log ? fs.openSync(log, "w") : undefined;
  try {
    return await new Promise((resolve, reject) => {
      onSpawning?.();
      const startTime = onSpawn && new Date();
      const child = spawn(executable, argv, {
        cwd,
        env,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", output ?? "pipe", output ?? "pipe"],
      });
      const recordError = trackChild(child, startTime, onSpawn);
      let stdout = "";
      let stderr = "";
      child.stdout?.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
      child.stderr?.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
      const abort = () => stopChild(child);
      signal.addEventListener("abort", abort, { once: true });
      child.once("error", reject);
      child.once("close", (status) => {
        signal.removeEventListener("abort", abort);
        if (recordError) reject(recordError);
        else if (signal.aborted) reject(signal.reason);
        else resolve({ status, stdout, stderr });
      });
    });
  } finally {
    if (output !== undefined) fs.closeSync(output);
  }
}
