import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

export const FIXTURE_DOCS = ["docs/benchmarks/fixture-snapshot.example.json", "docs/benchmarks/fixture-snapshot.md"];
export const COVERAGE_DOC = "docs/coverage/js.md";
export const CALL_FORM_DOC = "docs/coverage/call-forms.md";
export const GRAPH_SNAPSHOTS = "tests/snapshots/graph-edges";

// Outputs the merge gate regenerates after a rebase, so a conflict in them can take main's copy. Answer snapshots
// are only checked, never regenerated, so their conflicts stay manual.
function regenerated(file) {
  return FIXTURE_DOCS.includes(file) || file === CALL_FORM_DOC || file.startsWith(`${GRAPH_SNAPSHOTS}/`);
}
export const FIXTURE_CHECKS = [
  "fixtures:check-clean",
  "bench:fixtures:check",
  "graph:snapshot:check",
  "answers:snapshot:check",
];

export const USAGE = `Usage: npm run merge:pr -- <branch> <title> <pr-body-file> [options]
       node scripts/maintainer/merge-pr.mjs --who-holds [--lock <path>]
       node scripts/maintainer/merge-pr.mjs --clear-stale [--lock <path>]

  --worktree <path>           Checkout root (CODEGRAPH_MERGE_WORKTREE, default: current directory)
  --lock <path>               Heavy lock base path (CODEGRAPH_MERGE_LOCK, default: OS temp/codegraph-merge-pr.lock)
  --slots <n>                 Shared job limit (CODEGRAPH_HEAVY_SLOTS, default: 3)
  --log-dir <path>            Log parent (CODEGRAPH_MERGE_LOG_DIR, default: OS temp/codegraph-merge-pr-logs)
  --ci-wait-seconds <n>       CI deadline (default: 9000)
  --release-wait-seconds <n>  Release deadline (default: 14400)
  --lock-wait-seconds <n>     Heavy lock deadline (default: 14400)
  --poll-seconds <n>          Poll interval (default: 30; must be positive)
  --accept-env-failure <file::test::error text>
                             Allow this exact test title and matching error text; repeatable, none by default
  --finish                   Resume the existing head; assert it already passed check:pr
  --dry-run                  Validate local inputs and print the plan without fetching or changing anything
  --who-holds                List the heavy lock's holders and FIFO queue, with their modes
  --clear-stale              Remove current holders whose runner and command are provably gone
  --help, -h                 Show this help`;

export const HEAVY_USAGE = `Usage: npm run heavy -- [options] <command> [args...]
       node scripts/maintainer/heavy-lock.mjs [options] -- <command> [args...]
       node scripts/maintainer/heavy-lock.mjs --who-holds [--lock <path>]
       node scripts/maintainer/heavy-lock.mjs --clear-stale [--lock <path>]

Runs one command under the heavy lock that npm run merge:pr uses. Do not use flock on the same lock path.

  --lock <path>               Heavy lock base path (CODEGRAPH_MERGE_LOCK, default: OS temp/codegraph-merge-pr.lock)
  --exclusive                 Run alone (use for timing)
  --slots <n>                 Shared job limit (CODEGRAPH_HEAVY_SLOTS, default: 3)
  --wait-seconds <n>          Heavy lock deadline (default: 14400)
  --poll-seconds <n>          Poll interval (default: 2; must be positive)
  --who-holds                 List the heavy lock's holders and FIFO queue, with their modes
  --clear-stale               Remove current holders whose runner and command are provably gone
  --help, -h                  Show this help`;

const TEST_PATH = /^tests\/(?:[\w.-]+\/)*[\w.-]+\.test\.ts$/;

function milliseconds(values, flag, fallback, minimum = 0) {
  const value = values[flag] ?? String(fallback);
  const seconds = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(seconds * 1000) || seconds < minimum) {
    throw new Error(`--${flag} requires integer seconds (at least ${minimum}).`);
  }
  return seconds * 1000;
}

function lockPath(values, env, cwd, temp) {
  return path.resolve(cwd, values.lock ?? env.CODEGRAPH_MERGE_LOCK ?? path.join(temp, "codegraph-merge-pr.lock"));
}

// --who-holds and --clear-stale act on the lock alone.
function requireLockOnly(values, mode, extraArguments) {
  if (extraArguments || Object.keys(values).some((key) => key !== mode && key !== "lock")) {
    throw new Error(`--${mode} accepts only --lock.`);
  }
}

export const DEFAULT_HEAVY_SLOTS = 3;

function heavySlots(values, env) {
  const value = values.slots ?? env.CODEGRAPH_HEAVY_SLOTS ?? String(DEFAULT_HEAVY_SLOTS);
  const slots = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(slots) || slots < 1) {
    throw new Error("--slots (or CODEGRAPH_HEAVY_SLOTS) requires a positive integer.");
  }
  return slots;
}

const HEAVY_VALUE_OPTIONS = new Set(["--lock", "--slots", "--wait-seconds", "--poll-seconds"]);

// Options end at "--" or at the first argument that is neither an option nor an option value, so
// both "npm run heavy -- --lock x -- cmd" and "npm run heavy -- cmd" (npm drops the first "--") work.
function splitHeavyArgs(args) {
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === "--") return [args.slice(0, index), args.slice(index + 1)];
    if (!arg.startsWith("-")) break;
    index += HEAVY_VALUE_OPTIONS.has(arg) ? 2 : 1;
  }
  return [args.slice(0, index), args.slice(index)];
}

export function parseHeavyArgs(args, env = process.env, cwd = process.cwd(), temp = os.tmpdir()) {
  const [optionArgs, [command, ...commandArgs]] = splitHeavyArgs(args);
  const { values } = parseArgs({
    args: optionArgs,
    options: {
      help: { type: "boolean", short: "h" },
      "who-holds": { type: "boolean" },
      "clear-stale": { type: "boolean" },
      lock: { type: "string" },
      exclusive: { type: "boolean" },
      slots: { type: "string" },
      "wait-seconds": { type: "string" },
      "poll-seconds": { type: "string" },
    },
  });
  if (values.help) return { mode: "help" };
  const lock = lockPath(values, env, cwd, temp);
  if (values["who-holds"]) {
    requireLockOnly(values, "who-holds", command !== undefined);
    return { mode: "who-holds", lock };
  }
  if (values["clear-stale"]) {
    requireLockOnly(values, "clear-stale", command !== undefined);
    return { mode: "clear-stale", lock };
  }
  if (!command?.trim()) throw new Error("Provide a command to run, for example: npm run heavy -- npm run build.");
  return {
    mode: "run",
    lock,
    lockMode: values.exclusive ? "exclusive" : "shared",
    slots: heavySlots(values, env),
    lockWait: milliseconds(values, "wait-seconds", 14400),
    poll: milliseconds(values, "poll-seconds", 2, 1),
    command,
    args: commandArgs,
  };
}

function testFile(file) {
  return TEST_PATH.test(file) && !file.split("/").includes("..");
}

export function parseMergeArgs(args, env = process.env, cwd = process.cwd(), temp = os.tmpdir()) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      "who-holds": { type: "boolean" },
      "clear-stale": { type: "boolean" },
      "dry-run": { type: "boolean" },
      finish: { type: "boolean" },
      worktree: { type: "string" },
      lock: { type: "string" },
      slots: { type: "string" },
      "log-dir": { type: "string" },
      "ci-wait-seconds": { type: "string" },
      "release-wait-seconds": { type: "string" },
      "lock-wait-seconds": { type: "string" },
      "poll-seconds": { type: "string" },
      "accept-env-failure": { type: "string", multiple: true },
    },
  });
  if (values.help) return { mode: "help" };
  const lock = lockPath(values, env, cwd, temp);
  if (values["who-holds"]) {
    requireLockOnly(values, "who-holds", positionals.length > 0);
    return { mode: "who-holds", lock };
  }
  if (values["clear-stale"]) {
    requireLockOnly(values, "clear-stale", positionals.length > 0);
    return { mode: "clear-stale", lock };
  }
  const [branch, title, body] = positionals;
  if (positionals.length !== 3 || !branch.trim() || !title.trim() || !body.trim()) {
    throw new Error("Provide a branch, title, and PR body file.");
  }
  if (branch === "main" || branch.startsWith("-")) throw new Error(`Refusing to publish branch ${branch}.`);

  const accepted = (values["accept-env-failure"] ?? []).map((value) => {
    const [file, test, ...message] = value.split("::");
    const error = message.join("::").trim();
    if (!testFile(file) || !test?.trim() || !error)
      throw new Error("Expected --accept-env-failure file::test::error text.");
    return { file, test: test.trim(), error };
  });

  return {
    mode: "merge",
    branch,
    title,
    body: path.resolve(cwd, body),
    worktree: path.resolve(cwd, values.worktree ?? env.CODEGRAPH_MERGE_WORKTREE ?? cwd),
    lock,
    slots: heavySlots(values, env),
    logDir: path.resolve(
      cwd,
      values["log-dir"] ?? env.CODEGRAPH_MERGE_LOG_DIR ?? path.join(temp, "codegraph-merge-pr-logs"),
    ),
    cargoDir: path.resolve(cwd, env.CODEGRAPH_MERGE_CARGO_DIR ?? path.join(temp, "codegraph-merge-pr-cargo")),
    ciWait: milliseconds(values, "ci-wait-seconds", 9000),
    releaseWait: milliseconds(values, "release-wait-seconds", 14400),
    lockWait: milliseconds(values, "lock-wait-seconds", 14400),
    poll: milliseconds(values, "poll-seconds", 30, 1),
    accepted,
    dryRun: values["dry-run"] ?? false,
    finish: values.finish ?? false,
  };
}

export function classifyConflict({ status, stdout, stderr }, unmerged = [], rebasing = false) {
  const diagnostic = /^(?:CONFLICT\b|error:|fatal:)/m.test(`${stdout}\n${stderr}`);
  if (status === 0 && !diagnostic) return "ok";
  if (diagnostic && rebasing && unmerged.length && unmerged.every(regenerated)) {
    return "generated";
  }
  return "manual";
}

export function evaluateCi({ headRefOid, statusCheckRollup }, expectedHead) {
  if (headRefOid !== expectedHead) return "different head";
  if (!statusCheckRollup?.length) return "no checks";
  if (statusCheckRollup.some((check) => check.status !== "COMPLETED")) return "running checks";
  if (statusCheckRollup.some((check) => check.conclusion !== "SUCCESS" && check.conclusion !== "SKIPPED")) {
    return "failed checks";
  }
  return "ready";
}

export function releaseWindowClear(statuses) {
  return statuses.every((status) => status === "completed");
}

export function describeHolder(holder, host, isAlive) {
  const { pid, command, host: ownerHost, startTime } = holder;
  if (!Number.isSafeInteger(pid) || pid <= 0 || !command || !ownerHost || !Number.isFinite(Date.parse(startTime))) {
    throw new Error("Invalid lock holder record; inspect it before removing the lock.");
  }
  return ownerHost === host && !isAlive(pid) ? "stale" : "held";
}

// Only retry identifiable failures from the affected Vitest run.
export function gateFailures(log, worktree) {
  const stage = [...log.matchAll(/^> \S+@\S+ ([\w:-]+)[ \t]*\r?$/gm)].at(-1);
  if (stage?.[1] !== "test:affected") return null;
  const run = /^[ \t]*RUN[ \t]+v\d+\./m.exec(log.slice(stage.index));
  if (!run) return null;
  const last = log.slice(stage.index + run.index);
  const summary = last.search(/^[ \t]*Test Files\b/m);
  if (summary < 0) return null;
  const failures = last.slice(0, summary);
  const matches = [...failures.matchAll(/^[ \t]*FAIL[ \t]+([^\r\n]+?)(?: > ([^\r\n]+))?[ \t]*\r?$/gm)];
  const files = new Map();
  for (const [index, match] of matches.entries()) {
    const [, file, test] = match;
    if (!testFile(file)) return null;
    const end = matches[index + 1]?.index ?? failures.length;
    const entry = {
      test,
      output: failures.slice(match.index + match[0].length, end).split(/\r?\n[^\r\n]*Unhandled Errors?\b/)[0],
    };
    if (!files.has(file)) files.set(file, []);
    files.get(file).push(entry);
  }

  const unhandled = /Unhandled Errors?\b/.test(failures);
  const workers = [
    ...failures.matchAll(/^[ \t]*Error: \[vitest-pool\]: Failed to start [\w-]+ worker for test files (.+)\.\r?$/gm),
  ];
  const errorCount = Number(last.slice(summary).match(/^[ \t]*Errors[ \t]+(\d+) errors?\b/m)?.[1] ?? 0);
  if (errorCount !== workers.length || (unhandled && !workers.length)) return null;
  for (const [, names] of workers) {
    for (const name of names.split(", ")) {
      const file = (path.isAbsolute(name) ? path.relative(worktree, name) : name).replaceAll("\\", "/");
      if (!testFile(file)) return null;
      if (!files.has(file)) files.set(file, []);
      files.get(file).push({ test: undefined, output: "" });
    }
  }
  return files.size ? files : null;
}

export function acceptedFailure(file, failures, accepted) {
  return failures.every(({ test, output }) =>
    accepted.some((rule) => file === rule.file && test === rule.test && output.includes(rule.error)),
  );
}
