/**
 * A file watcher can answer a session's freshness check in place of a scan while it vouches that nothing the index
 * depends on changed since the last scan or build that matched the disk. This module holds that decision, the lease
 * that a tool call takes so that an answer the watcher gave is checked again when the call ends, and the hooks through
 * which a session created by `createAgentSession` takes part. The MCP watch controller is the only watcher that
 * attaches; every other session scans as before.
 */

/**
 * How long after the scan or build that it vouches for began a watcher may stand in for the scan. Past it the session
 * scans even when nothing was reported, for what the watcher cannot see: Git's own state (`.git` is ignored), ignore
 * files outside the project (`info/exclude`, `core.excludesFile`, the `.gitignore` of a parent directory),
 * configuration files that link outside the project, and edits through a hard link from outside. A minute bounds how
 * long such a change can go unseen, at a cost of at most one scan a minute while tool calls arrive.
 */
export const WATCHED_FRESHNESS_MAX_AGE_MS = 60_000;

/** What a file watcher reports to the session that it watches. */
export type AgentChangeWatch = {
  /**
   * The current stretch of uninterrupted watching that reports every change to a file that `reportsChangesTo` accepts, or
   * undefined while the watch cannot: paused, closed, failed, or on a platform or volume where an event can go missing.
   * A stretch that ends never resumes under the same value.
   */
  coverage(): number | undefined;
  /**
   * True when a change to `file` reaches the watcher as an event: a path in the project that no ignore rule hides from
   * it. The index can depend on a file for which this is false (a config that a `tsconfig.json` extends from
   * `node_modules`), and a quiet watch says nothing about such a file, so the session checks it itself.
   */
  reportsChangesTo(file: string): boolean;
  /**
   * True while nothing that the watcher reported is still being handled: no burst is open, no refresh is scheduled,
   * running, or owed, and the last refresh did not fail.
   */
  settled(): boolean;
};

/** The scan or build that last matched the disk, as a watcher saw it begin. */
export type WatchedBaseline = {
  /** The session's file signatures that the scan found unchanged, or that the build recorded. */
  signatures: object;
  /** The session's change generation (bumped by every `markChanged`) when the scan or build began. */
  generation: number;
  /** The watch coverage when the scan or build began. */
  coverage: number;
  /** `performance.now()` when the scan or build began: a clock that never moves back. */
  startedAt: number;
};

/** The session's state when it asks whether the watcher vouches for its freshness. */
export type WatchedFreshnessState = {
  signatures: object | undefined;
  generation: number;
  now: number;
};

/** True when `watch` vouches that the disk still matches `baseline`, so that the session can skip its scan. */
export function watchVouchesFreshness(
  baseline: WatchedBaseline | undefined,
  watch: AgentChangeWatch | undefined,
  state: WatchedFreshnessState,
): boolean {
  if (!baseline || !watch) return false;
  // A rebuild or `invalidate` replaced the snapshot that the baseline matched.
  if (baseline.signatures !== state.signatures) return false;
  // The watcher reported a change after the scan or build began.
  if (baseline.generation !== state.generation) return false;
  // Time for the periodic scan of what the watcher cannot see.
  if (state.now - baseline.startedAt >= WATCHED_FRESHNESS_MAX_AGE_MS) return false;
  // The watch stopped, lost its handle, or opened again after the scan or build began.
  if (watch.coverage() !== baseline.coverage) return false;
  return watch.settled();
}

/** What a tool call notes before it runs, to tell when it ends whether an answer without a scan still holds. */
export type FreshnessLease = {
  /** How many freshness answers the session has given without a scan. */
  vouched: number;
  generation: number;
  coverage: number | undefined;
};

/**
 * True when an answer that skipped the scan during the call can predate a change: the watcher reported one, or its
 * coverage changed, after the call began. An answer that came from a scan holds, as it does without a watcher.
 */
export function freshnessLeaseBroken(lease: FreshnessLease, current: FreshnessLease): boolean {
  if (current.vouched === lease.vouched) return false;
  return current.generation !== lease.generation || current.coverage !== lease.coverage;
}

/**
 * Lets the watch events that the system has already queued reach the session. An immediate queued during the check
 * phase runs in the next turn of the event loop, so the second one runs after a poll phase that delivers them.
 */
export async function yieldToWatchEvents(): Promise<void> {
  for (let turn = 0; turn < 2; turn += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

type SessionWatchHooks = {
  attach: (watch: AgentChangeWatch | undefined) => void;
  lease: () => FreshnessLease;
  /** Makes every freshness check scan until the returned function runs. */
  suspend: () => () => void;
  /**
   * Lets the watch events that the system has already queued reach the session, then waits for the stats of the change
   * events that `verifyFileEvent` took over by then.
   */
  settleEvents: () => Promise<void>;
  /** See {@link verifyWatchedFileEvent}. */
  verifyFileEvent: (file: string, onChanged: () => void) => boolean;
};

const SESSION_WATCH_HOOKS = new WeakMap<object, SessionWatchHooks>();

export function registerSessionWatchHooks(session: object, hooks: SessionWatchHooks): void {
  SESSION_WATCH_HOOKS.set(session, hooks);
}

/** Attaches the watcher that may answer the session's freshness checks, or detaches it. Other sessions ignore it. */
export function attachSessionChangeWatch(session: object, watch: AgentChangeWatch | undefined): void {
  SESSION_WATCH_HOOKS.get(session)?.attach(watch);
}

/**
 * Offers the session a change event that names `file`. While the watcher vouches for the session's snapshot and `file`
 * is an indexed file that the freshness scan compares by size and mtime alone, the session takes the event over and
 * stats the file: `onChanged` runs only when the file no longer has the signature that the snapshot recorded, as the
 * scan would find. A read that updated the last-access time thus leaves the watcher's answers in place. False when
 * the caller must handle the event as a change at once.
 */
export function verifyWatchedFileEvent(session: object, file: string, onChanged: () => void): boolean {
  return SESSION_WATCH_HOOKS.get(session)?.verifyFileEvent(file, onChanged) ?? false;
}

export type WatchedFreshnessRunOptions = {
  /** A call that was aborted is not run again. */
  signal?: AbortSignal | undefined;
  /** Whether a call that threw this error runs again when its answer may be stale. Defaults to every error. */
  rerunAfterError?: ((error: unknown) => boolean) | undefined;
};

/**
 * Runs a tool call whose freshness checks may skip the scan. A change that the watcher reports during the call may
 * predate the check that it skipped, so when one arrives the call runs once more with every check scanning, as it would
 * without a watcher.
 */
export async function runWithWatchedFreshness<T>(
  session: object,
  run: () => Promise<T>,
  options: WatchedFreshnessRunOptions = {},
): Promise<T> {
  const hooks = SESSION_WATCH_HOOKS.get(session);
  if (!hooks) return await run();
  const lease = hooks.lease();
  let result: T;
  try {
    result = await run();
  } catch (error) {
    const rerunnable = !options.rerunAfterError || options.rerunAfterError(error);
    if (!rerunnable) throw error;
    if (!(await leaseBrokenAfterCall(hooks, lease, options.signal))) throw error;
    return await runScanned(hooks, run);
  }
  if (!(await leaseBrokenAfterCall(hooks, lease, options.signal))) return result;
  return await runScanned(hooks, run);
}

/** Runs a call that is never run again, such as a write, with every freshness check of the session scanning. */
export async function runWithScannedFreshness<T>(session: object, run: () => Promise<T>): Promise<T> {
  const hooks = SESSION_WATCH_HOOKS.get(session);
  if (!hooks) return await run();
  return await runScanned(hooks, run);
}

async function leaseBrokenAfterCall(
  hooks: SessionWatchHooks,
  lease: FreshnessLease,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const answeredWithoutScan = hooks.lease().vouched !== lease.vouched;
  if (!answeredWithoutScan || signal?.aborted) return false;
  await hooks.settleEvents();
  return freshnessLeaseBroken(lease, hooks.lease());
}

async function runScanned<T>(hooks: SessionWatchHooks, run: () => Promise<T>): Promise<T> {
  const release = hooks.suspend();
  try {
    return await run();
  } finally {
    release();
  }
}
