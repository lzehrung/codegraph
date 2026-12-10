import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { vi } from "vitest";

const PROMISE_PROBES = ["access", "lstat", "open", "readFile", "readdir", "realpath", "stat"] as const;
const SYNC_PROBES = [
  "existsSync",
  "lstatSync",
  "openSync",
  "readFileSync",
  "readdirSync",
  "realpathSync",
  "statSync",
] as const;

export type FileProbes = {
  /** The absolute path of every probe recorded so far, once for each call; what `stop` kept after it. */
  paths(): string[];
  /** Stops recording and removes the spies. `paths` keeps answering with what was recorded. */
  stop(): void;
};

/**
 * Records every path that `node:fs` and `node:fs/promises` calls look at until `stop`: a read, a stat, an existence
 * check, a listing, a path resolution. The calls still run. Code that imports a function from either module by name
 * is not seen; this repository's source uses `fs.` and `fsp.` calls.
 */
export function recordFileProbes(): FileProbes {
  const spies: Array<{ mock: { calls: readonly (readonly unknown[])[] }; mockRestore(): void }> = [];
  for (const name of PROMISE_PROBES) spies.push(vi.spyOn(fsp, name));
  for (const name of SYNC_PROBES) spies.push(vi.spyOn(fs, name));
  // Restoring a spy clears its calls, so `stop` keeps the list first.
  let kept: string[] | undefined;
  const recorded = (): string[] =>
    spies
      .flatMap((spy) => spy.mock.calls.map(([target]) => target))
      .filter((target): target is string => typeof target === "string")
      .map((target) => path.resolve(target));
  return {
    paths: () => kept ?? recorded(),
    stop: () => {
      kept = recorded();
      for (const spy of spies) spy.mockRestore();
    },
  };
}
