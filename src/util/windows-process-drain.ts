/**
 * Node on Windows can abort during process teardown with `UV_HANDLE_CLOSING` in libuv `src/win/async.c`: a V8 worker
 * thread wakes a handle that the main thread is closing. Stdout is already written, then the process exits
 * `3221226505`. Two things can wake it:
 *
 * - a delayed task that V8 posts after any real work (https://github.com/nodejs/node/issues/56645), in the releases
 *   that `wakesClosedTaskHandle` names;
 * - memory of an addon that V8 frees (https://github.com/nodejs/node/pull/67417), in every release. Worker threads hold
 *   syntax trees in such memory. So does a main thread, except in a one-shot command, which moves a bounded number of
 *   bytes out of it (`takeSyntaxTree`).
 *
 * Keeping the event loop alive briefly lets those tasks end before Node closes the handle. Off Windows this is a no-op.
 * The hook is registered from sqlite/native/worker use, so `--version` and `--help` do not load this module.
 */

export const WINDOWS_LIBUV_EXIT_DRAIN_MS = 100;

let drainRequired = false;
let beforeExitListener: (() => void) | undefined;

/** Whether V8's delayed tasks can abort the exit of this Node release: from 23 until the fix in 24.20.0 and 26.7.0. */
export function wakesClosedTaskHandle(nodeVersion: string): boolean {
  const [major = 0, minor = 0] = nodeVersion.split(".").map(Number);
  if (major === 24) return minor < 20;
  if (major === 26) return minor < 7;
  return major === 23 || major === 25;
}

export function markWindowsProcessDrainRequired(): void {
  drainRequired = true;
  ensureWindowsProcessDrainHook();
}

/** For work that leaves no addon memory behind, such as SQLite and loading the native addon. */
export function markMainThreadWorkForDrain(nodeVersion = process.versions.node): void {
  if (wakesClosedTaskHandle(nodeVersion)) markWindowsProcessDrainRequired();
}

export function windowsProcessDrainIsRequired(): boolean {
  return drainRequired;
}

export function resetWindowsProcessDrainForTests(): void {
  drainRequired = false;
  if (beforeExitListener) {
    process.removeListener("beforeExit", beforeExitListener);
    beforeExitListener = undefined;
  }
}
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function ensureWindowsProcessDrainHook(): void {
  if (process.platform !== "win32" || beforeExitListener) return;
  beforeExitListener = () => {
    void drainWindowsProcessHandles();
  };
  process.once("beforeExit", beforeExitListener);
}

export async function drainWindowsProcessHandles(options?: {
  platform?: NodeJS.Platform;
  required?: boolean;
  wait?: (ms: number) => Promise<void>;
}): Promise<void> {
  const platform = options?.platform ?? process.platform;
  const required = options?.required ?? drainRequired;
  if (platform !== "win32" || !required) return;
  await (options?.wait ?? delay)(WINDOWS_LIBUV_EXIT_DRAIN_MS);
}
