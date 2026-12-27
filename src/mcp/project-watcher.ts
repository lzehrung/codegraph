import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import picomatch from "picomatch";
import {
  AGENT_FRESHNESS_CHECK_INTERVAL_MS,
  withRefreshListing,
  type AgentFreshnessResult,
  type AgentSession,
} from "../agent/session.js";
import { attachSessionChangeWatch, verifyWatchedFileEvent } from "../agent/watched-freshness.js";
import { PROJECT_CACHE_DIRECTORY } from "../indexer/build-cache/location.js";
import { isRelativePathInside } from "../util/discovery-path.js";
import { errorMessage, isFileSystemErrorCode, isMissingPathError } from "../util/errors.js";
import { directoryListingPath, fileIdentityKey, normalizePath } from "../util/paths.js";
import { DEFAULT_PROJECT_FILE_IGNORES } from "../util/project-files.js";
import { DEFAULT_MCP_STDIO_IDLE_TIMEOUT_MS } from "./stdio-lifecycle.js";

/** Quiet time after the last file event before the burst counts as settled. */
export const DEFAULT_MCP_WATCH_DEBOUNCE_MS = 500;
/** Idle time without a tool call before the watcher pauses. */
export const DEFAULT_MCP_WATCH_IDLE_MS = DEFAULT_MCP_STDIO_IDLE_TIMEOUT_MS;
/**
 * Minimum time from the end of one background refresh to the start of the next. Defaults to the session's own
 * freshness-check interval.
 */
export const DEFAULT_MCP_WATCH_MIN_REFRESH_INTERVAL_MS = AGENT_FRESHNESS_CHECK_INTERVAL_MS;

const MAX_WATCH_TIMER_MS = 2_147_483_647;

// The number of the latest stretch of complete watching, counted across every watcher of the process, so that no two
// stretches share a number.
let lastCoverageStretch = 0;

// What `checkFreshness` reports when it cannot verify the configuration (src/agent/session.ts). The session
// retains its snapshot then, so the background refresh must not replace it.
const CONFIGURATION_UNCHECKED_REASON = "session configuration could not be checked";

// Directories whose contents never reach the index: what default discovery ignores (dependencies, build output,
// virtual environments, and Codegraph's own state). Discovery and the watcher share one list, so a write that no
// query can see never clears the session's freshness result. The cache directory is named on top of that list
// because the server itself writes there.
const isDiscoveryIgnored = picomatch([...DEFAULT_PROJECT_FILE_IGNORES, `**/${PROJECT_CACHE_DIRECTORY}/**`], {
  dot: true,
});

// Per-directory mode keeps a watch for as long as its directory exists, although no file list names the directory: for
// one that an event reported, and for one that a list named until its last source file was deleted. The watches above
// such a directory stay too. This many watches that no file list names stay open at once, those above included, so
// that a build that creates or empties thousands of directories cannot use up the inotify watches that every process
// of the user shares. Past the limit an event opens no watch, and the next refresh closes the watches that were opened
// longest ago until the rest fit.
const MAX_RETAINED_DIRECTORIES = 128;

/** The part of `fs.FSWatcher` the project watcher uses. */
export type ProjectWatchHandle = {
  close(): void;
  unref(): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
};

/** Seam for tests; the default is `fs.watch`. */
export type ProjectWatchFactory = (
  directory: string,
  options: { recursive: boolean },
  listener: (eventType: string, filename: string | null) => void,
) => ProjectWatchHandle;

export type ProjectWatcher = {
  /**
   * Per-directory mode: re-reads `listFiles` and adds or closes watches. Recursive mode: opens the root handle again
   * once the root directory exists, after the handle was lost with it.
   */
  refreshDirectories: () => Promise<void>;
  /**
   * The current stretch of watching that reports every change under the root, or undefined while there is none: on a
   * platform or volume where an event can go missing (see `watchReportsEveryChange`), before the root handle opens,
   * and after it closed. A handle that opens again begins a new stretch.
   */
  coverage: () => number | undefined;
  /**
   * True when a change to `file` raises an event that `onChange` sees: the file lies in the project and no ignore rule
   * hides it (`node_modules`, build output, the other directories that default discovery ignores, and a cache directory
   * moved into the project). Nothing reports a change to any other file.
   */
  reportsChangesTo: (file: string) => boolean;
  /** Closes every handle and cancels the pending settle timer. Safe to call twice. */
  close: () => void;
};

export type ProjectWatcherOptions = {
  root: string;
  /**
   * Called synchronously for every event outside an ignored directory, for every watch error, and when a watched
   * directory is removed. A change event that `verifyChange` took over calls it only once it turns out a change.
   */
  onChange: () => void;
  /**
   * Offered every change event that names a path outside an ignored directory, before `onChange`. True takes the event
   * over: the callee calls `onChanged` if it turns out a change. False: the event is a change at once.
   */
  verifyChange?: ((file: string, onChanged: () => void) => boolean) | undefined;
  /** Called once, `debounceMs` after the last event. */
  onSettled: () => void;
  /** Discovered project files. Read only in per-directory mode. */
  listFiles: () => Promise<readonly string[]>;
  /**
   * The directory that holds the disk cache of either engine (`resolveProjectCacheLocation`). One inside the project is
   * ignored as `.codegraph` is, so that the cache writes of a server wake nothing.
   */
  cacheDirectory?: string | undefined;
  /** Defaults to {@link DEFAULT_MCP_WATCH_DEBOUNCE_MS}. */
  debounceMs?: number | undefined;
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform | undefined;
  /** Defaults to `fs.watch`. */
  watch?: ProjectWatchFactory | undefined;
  /** Defaults to `console.error`. */
  log?: ((message: string) => void) | undefined;
};

function startTimer(callback: () => void, ms: number): NodeJS.Timeout {
  const timer = setTimeout(callback, ms);
  timer.unref();
  return timer;
}

/** True when a path relative to the project root is, or lies in, a directory that discovery ignores. */
function isIgnoredPath(relativePath: string): boolean {
  return isDiscoveryIgnored(normalizePath(relativePath));
}

type PathMatcher = (relativePath: string) => boolean;

/**
 * `target` with every link in it resolved. What does not exist yet, such as a cache directory before its first write,
 * keeps its spelling below the nearest ancestor that does. A path that cannot be resolved stays as it is.
 */
function resolvePhysicalPath(target: string): string {
  let existing = target;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(existing), path.relative(existing, target));
    } catch (error) {
      const parent = path.dirname(existing);
      if (!isMissingPathError(error) || parent === existing) return target;
      existing = parent;
    }
  }
}

/**
 * Matches the paths relative to `root` that never reach the index: what discovery ignores, and the subtree of a cache
 * directory that was moved into the project (`--cache-dir`, `CODEGRAPH_CACHE_DIR`), which the server writes to itself.
 * A cache directory outside the project, or inside a directory that discovery ignores anyway, adds nothing.
 * Whether the cache directory lies inside the project is decided on physical paths, because either one can be spelled
 * through a link: a root that is a symlink or junction, or a cache directory that names the project by its physical
 * path. The events name their paths relative to the root as it was given, and the match is made on those.
 */
function createIgnoredPathMatcher(root: string, cacheDirectory: string | undefined): PathMatcher {
  if (!cacheDirectory) return isIgnoredPath;
  const cacheRelative = path.relative(
    resolvePhysicalPath(root),
    resolvePhysicalPath(path.resolve(root, cacheDirectory)),
  );
  if (!isRelativePathInside(cacheRelative) || isIgnoredPath(cacheRelative)) return isIgnoredPath;
  // The identity key has the file system's case rules and `/` separators, as the events name paths in either form.
  const cacheKey = fileIdentityKey(cacheRelative);
  return (relativePath) => {
    if (isIgnoredPath(relativePath)) return true;
    const key = fileIdentityKey(relativePath);
    return key === cacheKey || key.startsWith(`${cacheKey}/`);
  };
}

function capacityErrorCode(error: unknown): "ENOSPC" | "EMFILE" | undefined {
  if (isFileSystemErrorCode(error, "ENOSPC")) return "ENOSPC";
  if (isFileSystemErrorCode(error, "EMFILE")) return "EMFILE";
  return undefined;
}

/**
 * True when a `rename` event names the watched directory itself: it was removed, moved, or replaced, and its watch
 * may be dead. Neither system reports an `error` or `close` for that.
 * - Windows names the directory by its absolute path (`\\?\C:\...`), over and over until the handle is closed.
 * - Linux (inotify) names it by its own name, once or twice, and then drops the watch without a word.
 * The entries of a watched directory arrive as relative names. The Linux form can also come from a change to the
 * directory's own attributes (`chmod`, `touch`) or from an entry with the same name (`pkg/pkg`). That closes a live
 * handle, which the next refresh opens again.
 */
function namesWatchedDirectory(
  directory: string,
  eventType: string,
  filename: string | null,
  reportsOwnName: boolean,
): boolean {
  if (eventType !== "rename" || !filename) return false;
  // Windows path rules on every host, so that a test on any system can send the Windows form. A relative entry name
  // is never absolute in either flavor.
  if (path.win32.isAbsolute(filename)) return true;
  return reportsOwnName && filename === path.basename(directory);
}

async function isDirectory(directory: string): Promise<boolean> {
  try {
    return (await fsp.stat(directory)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Adds `directory` and its ancestors up to the root to `directories`, stopping at the first one that `directories`
 * already holds or that is ignored. When that would add more than `room` directories, it adds none and returns false.
 */
function addDirectoryWithAncestors(
  root: string,
  directories: Set<string>,
  directory: string,
  isIgnored: PathMatcher,
  room = Infinity,
): boolean {
  const added: string[] = [];
  let current = directory;
  // A directory already in the set brought all its ancestors with it.
  while (!directories.has(current)) {
    const relative = path.relative(root, current);
    if (!isRelativePathInside(relative) || isIgnored(relative)) break;
    added.push(current);
    current = path.dirname(current);
  }
  if (added.length > room) return false;
  for (const entry of added) directories.add(entry);
  return true;
}

/** The root, every directory that holds a listed file, and their ancestors up to the root. */
function collectWatchDirectories(root: string, files: readonly string[], isIgnored: PathMatcher): Set<string> {
  const directories = new Set<string>([root]);
  for (const file of files) {
    addDirectoryWithAncestors(root, directories, path.dirname(path.resolve(root, file)), isIgnored);
  }
  return directories;
}

/**
 * True when the watch reports every change that the index can depend on, so that a quiet watch can stand in for the
 * session's freshness scan. Only Windows qualifies: its one recursive handle reports each change below a local root,
 * and a lost or overflowing handle arrives as an error, a `rename` that names the root, or a change without a name.
 * - Linux and other platforms watch only the directories that hold listed files, so a file created in another directory
 *   that already exists raises no event.
 * - On macOS, FSEvents can drop events under load, and libuv does not pass that on. libuv also recreates its one
 *   stream, missing the events in between, whenever a watch of the process opens or closes.
 * - A root on a network share, WSL included (`\\wsl$`, or a mapped drive, whose physical path is the share), gets no
 *   reliable change notification.
 * - A cache directory moved into the project is ignored here, while discovery can list its files.
 */
function watchReportsEveryChange(root: string, platform: NodeJS.Platform, ignoresCacheDirectory: boolean): boolean {
  if (platform !== "win32" || ignoresCacheDirectory) return false;
  return !resolvePhysicalPath(root).startsWith("\\\\");
}

/**
 * Watches the project for file changes. Windows and macOS use one recursive handle on the root. Other platforms
 * use one non-recursive handle per directory that holds a listed file, because Node walks the whole tree for
 * `recursive: true` there, `node_modules` included, and can exhaust inotify watches.
 * A directory that appears later gets its handle from the event that reports it, not from the next file list. No list
 * names a directory that holds only a placeholder such as `.gitkeep`, yet its first source file must raise an event.
 * The same goes for a directory that a list named for a while: once its last source file is deleted, a placeholder may
 * remain, and a source file added again must raise an event. So a handle that no list names stays, with the handles of
 * the directories above it, until its directory is removed. At most `MAX_RETAINED_DIRECTORIES` of them stay at once,
 * and the refresh closes the ones that were opened longest ago when more qualify. A handle that was lost with its
 * directory is closed (see `namesWatchedDirectory`), and `refreshDirectories` opens it again once the directory exists.
 * On Windows with a local root, `coverage` lets the session skip its freshness scan while the watch is quiet (see
 * `watchReportsEveryChange`). Everywhere else the watcher is a hint: a missed event costs speed, never correctness,
 * because the session's pull check stays the authority.
 */
export function startProjectWatcher(options: ProjectWatcherOptions): ProjectWatcher {
  const root = path.resolve(options.root);
  const isIgnored = createIgnoredPathMatcher(root, options.cacheDirectory);
  const debounceMs = options.debounceMs ?? DEFAULT_MCP_WATCH_DEBOUNCE_MS;
  const platform = options.platform ?? process.platform;
  const recursive = platform === "win32" || platform === "darwin";
  const watch: ProjectWatchFactory = options.watch ?? fs.watch;
  const log = options.log ?? ((message: string): void => console.error(message));
  // Whether `coverage` can report a stretch at all. The matcher is the default one unless a cache directory lies in the
  // project.
  const reportsEveryChange = watchReportsEveryChange(root, platform, isIgnored !== isIgnoredPath);
  // The root handle that began the current stretch of complete watching, and the stretch's number.
  let coveringRoot: { handle: ProjectWatchHandle; stretch: number } | undefined;
  const handles = new Map<string, ProjectWatchHandle>();
  // Inode of a directory a per-directory watch was opened for. A later parent rename with the same inode is not a
  // replacement; a different inode, or no recorded inode, may be a directory that was removed and created again.
  const directoryIdentity = new Map<string, { dev: number; ino: number }>();
  // Per-directory mode: the open handles that no file list names, because an event reported their directory, or a list
  // named it until it stopped, or it lies above one of those. They stay while their directory exists, up to the limit.
  const retainedDirectories = new Set<string>();
  // What the latest file list needs a watch for. The root is in every list.
  let listedDirectories: ReadonlySet<string> = new Set([root]);
  // Reported directories whose watch is still to open, in the order the events arrived.
  const pendingDirectories = new Set<string>();
  let debounceTimer: NodeJS.Timeout | undefined;
  let directoryRefresh: Promise<void> | undefined;
  let directoryRefreshAgain = false;
  let walkingPending = false;
  // The latest walk through `pendingDirectories`. A reconcile waits for it, to see every watch that events opened.
  let pendingWalk: Promise<void> = Promise.resolve();
  let closed = false;
  let disabled = false;
  let failureLogged = false;

  const settle = (): void => {
    debounceTimer = undefined;
    if (!closed) options.onSettled();
  };

  const noteChange = (): void => {
    options.onChange();
    clearTimeout(debounceTimer);
    debounceTimer = startTimer(settle, debounceMs);
  };

  // What a change event that `verifyChange` took over reports once it turns out a change. One that ends after the
  // watcher closed changes nothing: the next open counts as a change anyway.
  const noteVerifiedChange = (): void => {
    if (!closed) noteChange();
  };

  // True when `verifyChange` took over the change event that names `filename`.
  const takenOverForVerification = (eventType: string, directory: string, filename: string): boolean => {
    if (eventType !== "change" || !options.verifyChange) return false;
    return options.verifyChange(path.join(directory, filename), noteVerifiedChange);
  };

  const closeHandle = (directory: string, handle: ProjectWatchHandle): void => {
    if (handles.get(directory) === handle) {
      handles.delete(directory);
      retainedDirectories.delete(directory);
      directoryIdentity.delete(directory);
    }
    handle.close();
  };

  // Closes `directory` and every watch under it. A parent rename is how a removed directory is reported when its own
  // watch never says so; the watches under it are the same kind of handle and do not get their own event.
  const closeWatchedTree = (directory: string): void => {
    const prefix = `${directory}${path.sep}`;
    for (const [watched, handle] of [...handles]) {
      if (watched === directory || watched.startsWith(prefix)) closeHandle(watched, handle);
    }
  };

  const closeAll = (): void => {
    pendingDirectories.clear();
    for (const [directory, handle] of [...handles]) closeHandle(directory, handle);
  };

  // Out of watches or descriptors: stop watching and leave the session on its pull check.
  const disable = (code: string): void => {
    if (disabled) return;
    disabled = true;
    closeAll();
    log(`[codegraph] file watching disabled: ${code}`);
  };

  const logFailureOnce = (error: unknown): void => {
    if (failureLogged) return;
    failureLogged = true;
    log(`[codegraph] file watch failed: ${errorMessage(error)}`);
  };

  const openDirectory = (directory: string, recursiveWatch: boolean): void => {
    // Event names are relative to the watched directory; the ignore patterns are relative to the root.
    const prefix = directory === root ? "" : `${path.relative(root, directory)}/`;
    let handle: ProjectWatchHandle;
    try {
      handle = watch(directory, { recursive: recursiveWatch }, (eventType, filename) => {
        if (closed) return;
        // A queued edit still invalidates freshness, but a retired handle cannot alter the replacement watch tree.
        if (handles.get(directory) !== handle) {
          if (!filename || !isIgnored(prefix + filename)) noteChange();
          return;
        }
        // Before the ignore check: this name is the directory's own path, which may pass through an ignored name.
        if (namesWatchedDirectory(directory, eventType, filename, !recursiveWatch)) {
          // Descendant watches can disappear silently with the directory too. Leaving them in the map would keep
          // `queueDirectory` from opening their replacements after a branch switch recreates the same paths.
          closeWatchedTree(directory);
          noteChange();
          return;
        }
        if (filename && isIgnored(prefix + filename)) return;
        if (filename && takenOverForVerification(eventType, directory, filename)) return;
        noteChange();
        if (!recursive && eventType === "rename" && filename) {
          const child = path.join(directory, filename);
          // A directory that already has a watch may have been removed and created again before that watch reported
          // the loss. `queueDirectory` would ignore the event while the old handle is still in the map.
          if (handles.has(child)) void replaceWatchedDirectory(child);
          else queueDirectory(child);
        }
      });
    } catch (error) {
      // A directory that vanished before its watch opened is seen again, or gone, at the next refresh.
      const code = capacityErrorCode(error);
      if (code) disable(code);
      else logFailureOnce(error);
      return;
    }
    handle.unref();
    handle.on("error", (error) => {
      if (closed || handles.get(directory) !== handle) return;
      const code = capacityErrorCode(error);
      if (code) {
        disable(code);
      } else {
        closeHandle(directory, handle);
        logFailureOnce(error);
      }
      // The lost handle may have hidden events, so the error counts as a change.
      noteChange();
    });
    handles.set(directory, handle);
    if (reportsEveryChange && directory === root) coveringRoot = { handle, stretch: ++lastCoverageStretch };
    if (!listedDirectories.has(directory)) retainedDirectories.add(directory);
    if (!recursiveWatch) {
      try {
        const stats = fs.lstatSync(directory);
        if (stats.isDirectory()) directoryIdentity.set(directory, { dev: stats.dev, ino: stats.ino });
      } catch {
        // Not created yet, or not a real directory. A later rename records the identity or drops the handle.
      }
    }
  };

  // True when a watch for `directory` would be one more that no file list names, beyond the limit on those.
  const retainedLimitReached = (directory: string): boolean =>
    !listedDirectories.has(directory) && retainedDirectories.size >= MAX_RETAINED_DIRECTORIES;

  // Watches a directory that an event reported, if it still is one. A `mkdir -p` or a copy may have filled it before
  // this watch opened, which raised no event, so the directories inside it are queued too.
  const watchReportedDirectory = async (directory: string): Promise<void> => {
    const relative = path.relative(root, directory);
    if (!isRelativePathInside(relative) || isIgnored(relative) || handles.has(directory)) return;
    if (retainedLimitReached(directory)) return;
    let stats: fs.Stats;
    try {
      stats = await fsp.lstat(directory);
    } catch {
      // Gone again: the next refresh sees the final state.
      return;
    }
    // A link is not followed, as in discovery. A refresh may have filled the limit while the directory was checked.
    if (!stats.isDirectory() || closed || disabled || handles.has(directory) || retainedLimitReached(directory)) return;
    openDirectory(directory, false);
    if (!handles.has(directory)) return;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(directoryListingPath(directory), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) queueDirectory(path.join(directory, entry.name));
    }
  };

  const watchPendingDirectories = async (): Promise<void> => {
    try {
      // The set grows while it is walked: a directory's subdirectories join the queue behind the ones already in it.
      for (const directory of pendingDirectories) {
        pendingDirectories.delete(directory);
        if (closed || disabled) return;
        await watchReportedDirectory(directory);
      }
    } finally {
      walkingPending = false;
    }
  };

  const queueDirectory = (directory: string): void => {
    if (closed || disabled || handles.has(directory)) return;
    pendingDirectories.add(directory);
    if (walkingPending) return;
    walkingPending = true;
    pendingWalk = watchPendingDirectories().catch((error: unknown) => {
      logFailureOnce(error);
    });
  };

  // One replacement check at a time per directory. A delete and the create that follows it both arrive as `rename`,
  // and the second must see whatever the first decided instead of opening another watch beside it.
  const replacingDirectories = new Set<string>();
  const replaceAgain = new Set<string>();

  const replaceWatchedDirectoryOnce = async (directory: string): Promise<void> => {
    const handle = handles.get(directory);
    if (!handle) {
      queueDirectory(directory);
      return;
    }
    let stats: fs.Stats | undefined;
    try {
      stats = await fsp.lstat(directory);
    } catch (error) {
      if (!isMissingPathError(error)) return;
      stats = undefined;
    }
    if (handles.get(directory) !== handle || closed || disabled) return;
    if (!stats?.isDirectory()) {
      closeWatchedTree(directory);
      return;
    }
    const next = { dev: stats.dev, ino: stats.ino };
    const known = directoryIdentity.get(directory);
    // No recorded inode yet: this handle was opened on the directory that is here now. Remember it and keep the
    // watch. A known inode that differs was removed and created again under the same path.
    if (!known || (known.dev === next.dev && known.ino === next.ino)) {
      directoryIdentity.set(directory, next);
      return;
    }
    closeWatchedTree(directory);
    directoryIdentity.set(directory, next);
    queueDirectory(directory);
  };

  const replaceWatchedDirectory = async (directory: string): Promise<void> => {
    if (replacingDirectories.has(directory)) {
      replaceAgain.add(directory);
      return;
    }
    replacingDirectories.add(directory);
    try {
      do {
        replaceAgain.delete(directory);
        await replaceWatchedDirectoryOnce(directory);
      } while (replaceAgain.has(directory) && !closed && !disabled);
    } catch (error) {
      logFailureOnce(error);
    } finally {
      replacingDirectories.delete(directory);
      replaceAgain.delete(directory);
    }
  };

  const applyDirectories = async (files: readonly string[]): Promise<void> => {
    const wanted = collectWatchDirectories(root, files, isIgnored);
    // A watch that the list no longer names stays while its directory exists: a source file that is added there later
    // raises an event on no other watch. No more than MAX_RETAINED_DIRECTORIES of them can stay, the newest first, so
    // the check stops after that many directories that still exist, and the rest are rejected unseen.
    const rejected = new Map<string, ProjectWatchHandle>();
    let present = 0;
    for (const [directory, handle] of [...handles].reverse()) {
      if (wanted.has(directory)) continue;
      if (present < MAX_RETAINED_DIRECTORIES && (await isDirectory(directory))) present += 1;
      else rejected.set(directory, handle);
      if (closed || disabled) return;
    }
    // Events during the checks above may still be opening watches. Fold those in before anything is closed. After this
    // await, nothing awaits, so no event opens or closes a watch before the update ends. A watch that an event opened
    // while the directories were looked at is not rejected, and competes as the newest.
    if (walkingPending) {
      const seenWalks = new Set<Promise<void>>();
      while (walkingPending) {
        const walk = pendingWalk;
        if (seenWalks.has(walk)) break;
        seenWalks.add(walk);
        await walk;
        if (closed || disabled) return;
      }
    }
    // Watched even while no handle is open: what the list needs, and what stays with the directories above it.
    const required = new Set(wanted);
    for (const [directory, handle] of [...handles].reverse()) {
      if (wanted.has(directory) || rejected.get(directory) === handle) continue;
      // A directory stays with the ones above it that nothing else keeps, or not at all: all of them count.
      const room = MAX_RETAINED_DIRECTORIES - (required.size - wanted.size);
      addDirectoryWithAncestors(root, required, directory, isIgnored, room);
    }
    listedDirectories = wanted;
    retainedDirectories.clear();
    for (const [directory, handle] of [...handles]) {
      if (!required.has(directory)) closeHandle(directory, handle);
      else if (!wanted.has(directory)) retainedDirectories.add(directory);
    }
    for (const directory of required) {
      if (closed || disabled) return;
      if (!handles.has(directory)) openDirectory(directory, false);
    }
  };

  const reconcileDirectories = async (): Promise<void> => {
    if (recursive) {
      // The root handle is lost only with its own directory. Watch it again once that exists.
      if (handles.has(root) || !(await isDirectory(root)) || closed || disabled) return;
      openDirectory(root, true);
      return;
    }
    const files = await options.listFiles();
    await pendingWalk;
    if (closed || disabled) return;
    await applyDirectories(files);
  };

  const refreshDirectories = (): Promise<void> => {
    if (closed || disabled) return Promise.resolve();
    // One scan at a time. A call that arrives meanwhile shares it and makes it read the files once more.
    if (directoryRefresh) {
      directoryRefreshAgain = true;
      return directoryRefresh;
    }
    directoryRefresh = (async (): Promise<void> => {
      try {
        do {
          directoryRefreshAgain = false;
          await reconcileDirectories();
        } while (directoryRefreshAgain && !closed && !disabled);
      } finally {
        directoryRefresh = undefined;
      }
    })();
    return directoryRefresh;
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
    closeAll();
  };

  const coverage = (): number | undefined => {
    if (!coveringRoot || closed || disabled) return undefined;
    // An error, or a `rename` that named the root, closed the handle that began the stretch.
    return handles.get(root) === coveringRoot.handle ? coveringRoot.stretch : undefined;
  };

  const reportsChangesTo = (file: string): boolean => {
    const relative = path.relative(root, path.resolve(file));
    return isRelativePathInside(relative) && !isIgnored(relative);
  };

  if (recursive) {
    openDirectory(root, true);
  } else {
    openDirectory(root, false);
    refreshDirectories().catch((error: unknown) => {
      logFailureOnce(error);
    });
  }
  return { refreshDirectories, coverage, reportsChangesTo, close };
}

export type WatchControllerOptions = {
  root: string;
  /**
   * Runs `operation` once every operation that rebuilds the session's index or writes its artifacts has ended, and
   * keeps the next one waiting until it ends. The MCP handlers pass the lock that `refresh_index`, `artifact_build`,
   * and the SQLite rebuild take. A background refresh that overlapped one of them would leave the file signatures of
   * whichever build ended last, whatever snapshot the session serves. The same goes for a read of the file list for
   * the per-directory watches, because the first read of a session that nothing has loaded records file signatures.
   */
  runExclusive: (operation: () => Promise<void>) => Promise<void>;
  /** The directory that the session writes its disk cache to; see {@link ProjectWatcherOptions.cacheDirectory}. */
  cacheDirectory?: string | undefined;
  /** Defaults to {@link DEFAULT_MCP_WATCH_DEBOUNCE_MS}. */
  debounceMs?: number | undefined;
  /** Defaults to {@link DEFAULT_MCP_WATCH_MIN_REFRESH_INTERVAL_MS}. */
  minRefreshIntervalMs?: number | undefined;
  /** Pauses the watcher after this long without `noteActivity`. Defaults to 30 minutes; 0 never pauses. */
  idleMs?: number | undefined;
  /** Starts without watching; the first `noteActivity` opens the watches, as after an idle pause. */
  startPaused?: boolean | undefined;
  platform?: NodeJS.Platform | undefined;
  watch?: ProjectWatchFactory | undefined;
  log?: ((message: string) => void) | undefined;
};

export type WatchController = {
  /** Records a tool call: resets the idle timer, and after an idle pause reopens the watches. */
  noteActivity: () => void;
  /** Keeps the watches open during startup work, then begins the full idle interval when it settles. */
  deferIdleUntil: (activity: Promise<void>) => Promise<void>;
  /**
   * Closes every handle and cancels every timer. Safe to call twice. The promise settles once the background refresh
   * that was running and every read of the file list that had started have ended, and never rejects. A refresh that
   * still waits for its turn then checks and rebuilds nothing, and a read that still waits reads nothing. Neither can
   * be cancelled once it runs, so a caller that releases the session waits for them first: one that outlives the
   * release keeps writing the cache and restores the file signatures that the release dropped.
   */
  close: () => Promise<void>;
};

/** Throws unless `value` is a whole number of milliseconds that a timer accepts. */
export function assertMcpWatchMs(name: string, value: number | undefined): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_WATCH_TIMER_MS) {
    throw new RangeError(`${name} must be a whole number of milliseconds from 0 through ${MAX_WATCH_TIMER_MS}.`);
  }
}

/**
 * Turns file events into background refreshes of an MCP-owned session.
 * - Every event clears the session's cached freshness result at once (`markChanged`), except a change event that the
 *   session takes over to stat its file (`verifyWatchedFileEvent`), which counts only if the file changed. An event
 *   also cancels the refresh and the rerun that an earlier burst scheduled, so that none starts while events still
 *   arrive. A refresh that already waits for its turn of `runExclusive` gives the turn up when it comes: the burst that
 *   the event belongs to starts its own refresh when it settles.
 * - A settled burst starts a refresh, no sooner than `minRefreshIntervalMs` after the previous one ended.
 * - One refresh runs at a time. A settled burst during it sets one rerun flag. Its freshness check, invalidation, and
 *   rebuild run in one turn of `runExclusive`, so they never overlap an explicit refresh or an artifact build. Every
 *   read of the file list for the per-directory watches takes a turn as well. A stale result that a newer burst
 *   superseded does not rebuild in this turn (the session still has its snapshot); that burst rebuilds once, and this
 *   turn does not move the interval. A rebuild that overlapped later events schedules one more after the interval,
 *   because the snapshot may have been read before those writes and a later check can still report fresh.
 * - A refresh that throws is retried at the minimum interval, up to three attempts in a row. A new burst starts the
 *   count over. A pause or `close` cancels a retry that has not started.
 * - After `idleMs` without `noteActivity` the watches close, and a refresh that waits for its turn gives it up. The
 *   next `noteActivity` reopens them and calls `markChanged`, so the pull check sees every edit made during the pause.
 * - While the watcher reports every change under the root (Windows, a local root) and nothing it reported is still being
 *   handled, the session answers its freshness checks without a scan (`attachSessionChangeWatch`), after it compares the
 *   config files that its index's resolution read in ignored directories, which raise no event (`reportsChangesTo`).
 *   Every event that counts, pause, lost handle, and refresh ends that until a scan or build that begins afterwards
 *   matches the disk again.
 * - `deferIdleUntil` keeps the watches open during startup work and starts a full idle interval after it settles.
 * - `close` ends the watching for good. The refresh that is running finishes, and so does every read of the file list
 *   that has started. `close` returns a promise for them, so that the owner of the session can release the session
 *   after them. A read that still waits for its turn gives it up.
 */
export function createWatchController(session: AgentSession, options: WatchControllerOptions): WatchController {
  const minRefreshIntervalMs = options.minRefreshIntervalMs ?? DEFAULT_MCP_WATCH_MIN_REFRESH_INTERVAL_MS;
  const idleMs = options.idleMs ?? DEFAULT_MCP_WATCH_IDLE_MS;
  const log = options.log ?? ((message: string): void => console.error(message));
  let watcher: ProjectWatcher | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let idleDeferrals = 0;
  let refreshTimer: NodeJS.Timeout | undefined;
  let lastRefreshEndedAt: number | undefined;
  // The refresh that is running, if any. Only one runs at a time, and `close` waits for it.
  let activeRefresh: Promise<void> | undefined;
  // The reads of the file list that took their turn of `runExclusive` and have not ended. `close` waits for them too.
  const activeReads = new Set<Promise<unknown>>();
  let rerun = false;
  let closed = false;
  // True from an event until its burst settles. A retry must not start in the middle of one.
  let burstOpen = false;
  // The last refresh decided a rebuild is still required: a stale scan was superseded, a rebuild overlapped later
  // events, or a rebuild threw after the session was invalidated. The next refresh loads without trusting a fresh
  // answer from an empty or just-written signature baseline.
  let pendingRebuild = false;
  // The refresh took its turn but did not rebuild, so it must not push the next one back by the minimum interval.
  let deferredRebuild = false;
  let refreshFailed = false;
  let failureCount = 0;
  const maxRefreshAttempts = 3;
  // Bumped by every event and by `pause`. A refresh keeps the value it started under, and gives up its turn of
  // `runExclusive` when the value has moved by the time the turn comes: an event reopened the burst, so the refresh
  // that its settling starts is the one that counts, or the watching ended.
  let turnToken = 0;
  // Bumped when a watcher opens and when it pauses, so that a read of the file list that waited for its turn can tell
  // whether the watcher that asked for it is still the open one.
  let watcherToken = 0;

  // True while nothing that the watcher reported is still being handled; see `AgentChangeWatch.settled`.
  const settled = (): boolean => {
    if (burstOpen || refreshTimer || activeRefresh || rerun) return false;
    return !pendingRebuild && !refreshFailed;
  };

  const scheduleRefresh = (): void => {
    if (refreshTimer) return;
    // From the end, not the start: a refresh that outlasts the interval must not be followed by another at once.
    const waitMs =
      lastRefreshEndedAt === undefined ? 0 : Math.max(0, lastRefreshEndedAt + minRefreshIntervalMs - Date.now());
    if (!waitMs) {
      startRefresh();
      return;
    }
    refreshTimer = startTimer(() => {
      refreshTimer = undefined;
      startRefresh();
    }, waitMs);
  };

  const loadForRebuild = async (token: number): Promise<void> => {
    // Stay pending on failure: a check of an already invalidated session reports fresh.
    pendingRebuild = true;
    await session.loadProject({ symbolGraph: "skip" });
    pendingRebuild = false;
    if (!closed && token !== turnToken && watcher) pendingRebuild = true;
  };

  // Runs in one turn of `runExclusive`, so that no other refresh replaces the session between the check and the rebuild.
  const checkAndRebuild = async (token: number): Promise<void> => {
    if (pendingRebuild) {
      // A newer burst, a pause, or a close owns what happens next. The flag stays set for the refresh that still runs.
      if (closed || !watcher || token !== turnToken) return;
      session.invalidate();
      await loadForRebuild(token);
      return;
    }
    const freshness: AgentFreshnessResult = session.checkFreshness
      ? await session.checkFreshness()
      : { state: "fresh" };
    // The server closed while the check ran: a rebuild now would keep the project busy after its client left.
    if (closed) return;
    // Nobody waits in the background, so the auto-refresh limits do not apply to a stale result. A session that
    // cannot verify its configuration keeps its snapshot instead, as it does without a watcher.
    const rebuildStale = freshness.state === "stale" && freshness.reason !== CONFIGURATION_UNCHECKED_REASON;
    const shouldRebuild = rebuildStale || freshness.state === "refreshed";
    // A newer burst superseded a stale scan. The session still holds its snapshot, so wait for that burst instead of
    // rebuilding from a read the burst already replaced. `refreshed` has invalidated the session; skipping the load
    // would leave it empty, and the next check would report that as fresh.
    if (rebuildStale && token !== turnToken && watcher) {
      pendingRebuild = true;
      deferredRebuild = true;
      return;
    }
    if (!shouldRebuild) return;
    if (rebuildStale) session.invalidate();
    await loadForRebuild(token);
  };

  // Never rejects: a failure is logged. Resolves to whether the refresh took its turn.
  const refreshSession = async (current: ProjectWatcher | undefined, token: number): Promise<boolean> => {
    let tookTurn = false;
    refreshFailed = false;
    deferredRebuild = false;
    try {
      await options.runExclusive(async () => {
        // The turn comes after every refresh and build that held the session, however long those take. Events since
        // this refresh started reopened its burst, and a pause or a close ended the watching, so it is not due now.
        if (token !== turnToken) return;
        tookTurn = true;
        await withRefreshListing(session, () => checkAndRebuild(token));
      });
      // After every refresh, so a directory that a query already rebuilt around still gets its watch.
      if (tookTurn) await current?.refreshDirectories();
    } catch (error) {
      refreshFailed = true;
      log(`[codegraph] watch refresh failed: ${errorMessage(error)}`);
    }
    return tookTurn;
  };

  const startRefresh = (): void => {
    rerun = false;
    const token = turnToken;
    const refresh: Promise<void> = refreshSession(watcher, token).then((tookTurn) => {
      const deferred = deferredRebuild;
      deferredRebuild = false;
      // A refresh that gave up its turn, or that deferred the rebuild to a newer burst, did not rebuild, so it does
      // not push the next one back.
      if (tookTurn && !deferred) lastRefreshEndedAt = Date.now();
      if (!refreshFailed) failureCount = 0;
      // An event already reset the retry count for its newer burst. An older failure must not use up that budget.
      else if (tookTurn && token === turnToken) failureCount += 1;
      if (activeRefresh === refresh) activeRefresh = undefined;
      // No new burst is open: a failed attempt retries until the cap. A burst that is still arriving settles into its
      // own refresh, which sees `pendingRebuild` when the failure invalidated the session.
      if (refreshFailed && tookTurn && failureCount < maxRefreshAttempts && !burstOpen && watcher) rerun = true;
      if (rerun && watcher) scheduleRefresh();
    });
    activeRefresh = refresh;
  };

  const onSettled = (): void => {
    burstOpen = false;
    if (!watcher) return;
    if (activeRefresh) {
      rerun = true;
      return;
    }
    scheduleRefresh();
  };

  // The burst that this event belongs to schedules its own refresh when it settles. One that an earlier burst armed
  // would start in the middle of this one, so it goes now: its timer is cancelled, and a refresh that already waits
  // for its turn gives the turn up.
  const onChange = (): void => {
    burstOpen = true;
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    rerun = false;
    failureCount = 0;
    turnToken += 1;
    session.markChanged?.();
  };

  const pause = (): void => {
    clearTimeout(idleTimer);
    clearTimeout(refreshTimer);
    idleTimer = undefined;
    refreshTimer = undefined;
    burstOpen = false;
    rerun = false;
    turnToken += 1;
    watcherToken += 1;
    watcher?.close();
    watcher = undefined;
  };

  const armIdleTimer = (): void => {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    if (idleMs && !idleDeferrals) idleTimer = startTimer(pause, idleMs);
  };

  // Reads the file list for the directory scans of one watcher, in a turn of `runExclusive`. The first read of a session
  // that nothing has loaded discovers the project and records the file signatures that the freshness check compares
  // with. A read that ran beside `refresh_index` and ended last would replace the signatures of the snapshot that the
  // rebuild produced. One that ended after the owner released the session would record them into the released session,
  // so a read that runs stays in `activeReads` until it ends.
  const readFiles = async (token: number): Promise<readonly string[]> => {
    let files: readonly string[] = [];
    await options.runExclusive(async () => {
      // The watcher paused or closed while the read waited. Nothing uses the list, and a session that its owner
      // released must not load the project again.
      if (token !== watcherToken) return;
      // Tracked in the tick of the check, so that a `close` right after it finds every read that was not skipped.
      const read = (async (): Promise<readonly string[]> => (await session.listFiles?.()) ?? [])();
      activeReads.add(read);
      try {
        files = await read;
      } finally {
        activeReads.delete(read);
      }
    });
    return files;
  };

  const open = (): void => {
    watcherToken += 1;
    const token = watcherToken;
    watcher = startProjectWatcher({
      root: options.root,
      cacheDirectory: options.cacheDirectory,
      onChange,
      verifyChange: (file, onChanged) => verifyWatchedFileEvent(session, file, onChanged),
      onSettled,
      listFiles: () => readFiles(token),
      debounceMs: options.debounceMs,
      platform: options.platform,
      watch: options.watch,
      log,
    });
    armIdleTimer();
  };

  const noteActivity = (): void => {
    if (closed) return;
    if (watcher) {
      armIdleTimer();
      return;
    }
    // First call after an idle pause or a lazy start: edits made while no watch was open left no event.
    open();
    session.markChanged?.();
  };

  const deferIdleUntil = async (activity: Promise<void>): Promise<void> => {
    idleDeferrals += 1;
    clearTimeout(idleTimer);
    idleTimer = undefined;
    try {
      await activity;
    } finally {
      idleDeferrals -= 1;
      if (!closed && watcher) armIdleTimer();
    }
  };

  const close = async (): Promise<void> => {
    if (!closed) {
      closed = true;
      pause();
      attachSessionChangeWatch(session, undefined);
    }
    // Neither the refresh nor a read can be cancelled, and either writes to the session until it ends. Their failures
    // are logged where they happened, so none rejects here.
    await Promise.allSettled([activeRefresh, ...activeReads]);
  };

  attachSessionChangeWatch(session, {
    coverage: () => watcher?.coverage(),
    reportsChangesTo: (file) => watcher?.reportsChangesTo(file) ?? false,
    settled,
  });
  if (!options.startPaused) open();
  return { noteActivity, deferIdleUntil, close };
}
