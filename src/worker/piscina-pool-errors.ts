import { Piscina } from "piscina";
import { logWithLevel, type LogLevel } from "../logging.js";

export type PoolErrorOptions = {
  /**
   * Receives an error the pool raises while it is live and no task was waiting on, such as a worker that died while
   * idle. Piscina rejects the tasks of a failing worker with its error, so those never come here. Without a callback
   * the error is thrown, as Node does for an `error` event that has no listener.
   */
  onError?: ((error: Error) => void) | undefined;
  /** Where the errors of a destroyed pool are logged, at `debug` level. */
  logLevel?: LogLevel | undefined;
};

/**
 * Piscina forgets the tasks of a destroyed pool, but a result a worker had already posted can still arrive, and Piscina
 * raises that as an `error` event. The pool remembers `destroy()` so that its error handler can tell such a late result
 * from a failure of a live pool.
 */
export class DestroyTrackingPiscina<T = unknown, R = unknown> extends Piscina<T, R> {
  destroyed = false;

  override destroy(): Promise<void> {
    this.destroyed = true;
    return super.destroy();
  }
}

/**
 * A build or a query that stops early destroys its pool with tasks in flight. Piscina has rejected those tasks, so the
 * late result of a worker it terminated belongs to no task and is only logged: thrown, it would end the process. An
 * error of a live pool is a worker failure that no task was waiting on, which is the caller's to handle.
 */
export function listenForPoolErrors<T, R>(
  pool: DestroyTrackingPiscina<T, R>,
  poolName: string,
  opts?: PoolErrorOptions,
): void {
  pool.on("error", (error: Error) => {
    if (pool.destroyed) {
      logWithLevel(opts?.logLevel, "debug", `Ignored an error from a destroyed ${poolName} worker pool:`, error);
      return;
    }
    if (!opts?.onError) throw error;
    opts.onError(error);
  });
}
