import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Piscina } from "piscina";
import { logWithLevel, type LogLevel } from "../logging.js";
import { piscinaWorkerExecArgv, resolveWorkerThreadCount } from "../util/worker-threads.js";
import { markWindowsProcessDrainRequired } from "../util/windows-process-drain.js";

import type { NativeExtractTask, NativeExtractResult } from "./native-extract-worker.js";

export type { NativeExtractTask, NativeExtractResult };

export type NativeWorkerPoolOptions = {
  threads?: number | undefined;
  /** Upper bound applied after the usual sizing policy, e.g. the number of files to parse. */
  maxThreads?: number | undefined;
  /** Passed through to each worker as node's `workerData`. */
  workerData?: unknown;
  /**
   * Receives an error the pool raises while it is live and no task was waiting on, such as a worker that died while
   * idle. Piscina rejects the tasks of a failing worker with its error, so those never come here. Without a callback
   * the error is thrown, as Node does for an `error` event that has no listener.
   */
  onError?: ((error: Error) => void) | undefined;
  /** Where the errors of a destroyed pool are logged, at `debug` level. */
  logLevel?: LogLevel | undefined;
};

const HARD_MAX_THREADS = 64;
const DEFAULT_NATIVE_THREAD_CAP = 8;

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

/**
 * Piscina forgets the tasks of a destroyed pool, but a result a worker had already posted can still arrive, and Piscina
 * raises that as an `error` event. The pool remembers `destroy()` so that its error handler can tell such a late result
 * from a failure of a live pool.
 */
class NativeWorkerPiscina extends Piscina {
  destroyed = false;

  override destroy(): Promise<void> {
    this.destroyed = true;
    return super.destroy();
  }
}

/**
 * A build that stops early destroys its pools with tasks in flight. Piscina has rejected those tasks, so the late
 * result of a worker it terminated belongs to no task and is only logged: thrown, it would end the process. An error of
 * a live pool is a worker failure that no task was waiting on, which is the caller's to handle.
 */
function handlePoolError(pool: NativeWorkerPiscina, error: Error, opts: NativeWorkerPoolOptions | undefined): void {
  if (pool.destroyed) {
    logWithLevel(opts?.logLevel, "debug", "Ignored an error from a destroyed native worker pool:", error);
    return;
  }
  if (!opts?.onError) throw error;
  opts.onError(error);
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
  const pool = new NativeWorkerPiscina({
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
  pool.on("error", (error: Error) => handlePoolError(pool, error, opts));
  return pool;
}
