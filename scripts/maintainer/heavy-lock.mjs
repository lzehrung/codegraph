#!/usr/bin/env node
import os from "node:os";
import { pathToFileURL } from "node:url";
import { HEAVY_USAGE, parseHeavyArgs } from "./merge-pr-lib.mjs";
import { reportClearStale, reportLock, runPassthrough, withHeavyLock } from "./merge-pr-runtime.mjs";

// Runs one command under the lock protocol of npm run merge:pr and resolves with its exit code.
// Rejects, after releasing the lock, when the lock cannot be taken or the run is interrupted.
export async function runHeavy(options, { signal, notify = console.error, run = runPassthrough, env = process.env }) {
  const { status, signal: terminatedBy } = await withHeavyLock(
    options,
    ({ recordChild }) => {
      recordChild(undefined);
      return run(options.command, options.args, { signal, env, onSpawn: recordChild });
    },
    signal,
    notify,
  );
  return status ?? 128 + (os.constants.signals[terminatedBy] ?? 0);
}

async function main() {
  const options = parseHeavyArgs(process.argv.slice(2));
  if (options.mode === "help") {
    console.log(HEAVY_USAGE);
    return;
  }
  if (options.mode === "who-holds") {
    process.exitCode = reportLock(options.lock);
    return;
  }
  if (options.mode === "clear-stale") {
    process.exitCode = reportClearStale(options.lock);
    return;
  }
  const interrupt = new AbortController();
  const interrupted = (name, code) => () => {
    process.exitCode = code;
    interrupt.abort(Object.assign(new Error(`Interrupted (${name}).`), { signal: name }));
  };
  const sigint = interrupted("SIGINT", 130);
  const sigterm = interrupted("SIGTERM", 143);
  process.on("SIGINT", sigint);
  process.on("SIGTERM", sigterm);
  try {
    process.exitCode = await runHeavy(options, { signal: interrupt.signal });
  } finally {
    process.off("SIGINT", sigint);
    process.off("SIGTERM", sigterm);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode ||= 1;
  });
}
