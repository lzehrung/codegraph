import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Piscina } from "piscina";
import { piscinaWorkerExecArgv, resolveWorkerThreadCount } from "../util/worker-threads.js";
import { markWindowsProcessDrainRequired } from "../util/windows-process-drain.js";
import { DestroyTrackingPiscina, listenForPoolErrors, type PoolErrorOptions } from "./piscina-pool-errors.js";

import type { NativeExtractTask, NativeExtractResult } from "./native-extract-worker.js";

export type { NativeExtractTask, NativeExtractResult };

export type NativeWorkerPoolOptions = PoolErrorOptions & {
  threads?: number | undefined;
  /** Upper bound applied after the usual sizing policy, e.g. the number of files to parse. */
  maxThreads?: number | undefined;
  /** Passed through to each worker as node's `workerData`. */
  workerData?: unknown;
};

const HARD_MAX_THREADS = 64;
/** Each worker loads its own copy of the library. More than four save little time and cost much memory. */
const DEFAULT_NATIVE_THREAD_CAP = 4;

export function defaultNativeWorkerThreadCount(availableParallelism = os.availableParallelism()): number {
  return Math.min(DEFAULT_NATIVE_THREAD_CAP, Math.max(1, Math.floor(availableParallelism * 0.75)));
}

export function resolveNativeWorkerThreadCount(
  requested?: number,
  availableParallelism = os.availableParallelism(),
): number {
  return resolveWorkerThreadCount({
    requested,
    defaultCount: defaultNativeWorkerThreadCount(availableParallelism),
    max: HARD_MAX_THREADS,
  });
}

function resolveThreadCount(requested?: number): number {
  return resolveNativeWorkerThreadCount(requested);
}

export function resolveNativeWorkerPath(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  // When running from dist/, the sibling .js file exists directly
  const sibling = path.resolve(selfDir, "native-extract-worker.js");
  if (fs.existsSync(sibling)) return sibling;
  // When running from src/ (e.g. vitest), resolve to the compiled dist/ worker
  const projectRoot = path.resolve(selfDir, "../..");
  const distWorker = path.resolve(projectRoot, "dist", "worker", "native-extract-worker.js");
  if (fs.existsSync(distWorker)) return distWorker;
  throw new Error(
    `Native worker file not found. Expected at "${sibling}" or "${distWorker}". ` +
      `Ensure the project has been built (dist/worker/native-extract-worker.js).`,
  );
}

export function createNativeWorkerPool(opts?: NativeWorkerPoolOptions): Piscina {
  const requestedMax = opts?.maxThreads;
  const bounded =
    typeof requestedMax === "number" && Number.isFinite(requestedMax) && requestedMax > 0
      ? Math.max(1, Math.floor(requestedMax))
      : HARD_MAX_THREADS;
  const threads = Math.min(resolveThreadCount(opts?.threads), bounded);
  const workerPath = resolveNativeWorkerPath();
  markWindowsProcessDrainRequired();
  const pool = new DestroyTrackingPiscina({
    filename: workerPath,
    execArgv: piscinaWorkerExecArgv(),
    minThreads: 1,
    maxThreads: threads,
    // Piscina refuses a task once its queue is full, and the build parses a refused file itself, on the main thread this
    // pool exists to relieve. A task waits for a worker instead: the files being built bound how many are submitted.
    maxQueue: Number.POSITIVE_INFINITY,
    idleTimeout: 30_000,
    ...(opts?.workerData === undefined ? {} : { workerData: opts.workerData }),
  });
  listenForPoolErrors(pool, "native", opts);
  return pool;
}
