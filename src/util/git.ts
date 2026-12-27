import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stringifyUnknown } from "./strings.js";
import {
  createRootPathMapper,
  createRootPathRebaser,
  isCanonicalRelativePath,
  isOutsideRelativePath,
  normalizePath,
  type PathContext,
} from "./paths.js";
import { logWithLevel, type LogLevel } from "../logging.js";
import { findGitLocation } from "./repository-anchor.js";

/**
 * Default wall-clock budget for a single Git child.
 * Long enough for ordinary local repos; short enough that a locked network FS or
 * hung credential helper cannot pin an MCP request indefinitely.
 */
export const DEFAULT_GIT_TIMEOUT_MS = 30_000;

/** Budget for Git commands that can materialize or stream repository-scale content. */
export const REPOSITORY_SCALE_GIT_TIMEOUT_MS = 5 * 60_000;

type GitExcludeFile = { file: string; baseDir: string; priority: number };

/**
 * One combined listing of tracked and untracked paths, including the modes Git records in the index.
 * Resolve tracked paths on first use: a sparse checkout can flag most of a large repository.
 */
export type GitWorktreeListing = {
  untracked: string[];
  flaggedFiles: () => readonly string[];
  trackedPaths: () => ReadonlySet<string>;
  stageSpecial: () => GitStageSpecialPaths;
};

/**
 * Changed paths of one diff, including submodules and paths to screen as possible links. Windows Git
 * can report a regular file replaced by a junction as a removal instead of a symlink type change.
 */
export type GitChangedEntries = {
  files: string[];
  gitlinks: string[];
  symlinkCandidates: ReadonlyMap<string, "symlink" | "removed">;
};

/** Git facts shared only by callers in the same discovery operation. */
export type GitDiscoveryCache = {
  paths?: PathContext | undefined;
  repositories: Map<string, Promise<GitRepositoryFacts>>;
  ignoredRoots: Map<string, Promise<boolean>>;
  excludeFiles: Map<string, Promise<GitExcludeFile[]>>;
  untrackedFiles: Map<string, Promise<GitWorktreeListing>>;
  indexedBlobs: Map<string, Promise<IndexedBlob[]>>;
  workingTreeDiffs: Map<string, Promise<GitChangedEntries>>;
};

export function createGitDiscoveryCache(paths?: PathContext): GitDiscoveryCache {
  return {
    paths,
    repositories: new Map(),
    ignoredRoots: new Map(),
    excludeFiles: new Map(),
    untrackedFiles: new Map(),
    indexedBlobs: new Map(),
    workingTreeDiffs: new Map(),
  };
}

const MAX_GIT_HASH_OBJECT_ARGUMENT_BYTES = 24 * 1024;

let gitExecutableForTests: string | null = null;
let gitExecutablePrefixArgsForTests: string[] = [];
let gitTimeoutScaleForTests = 1;

/** Git's C-style path quoting single-character escapes for otherwise-unrepresentable control bytes. */
const GIT_QUOTED_PATH_SINGLE_BYTE_ESCAPES: Record<string, number> = {
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
};

/** Decodes Git's optional C-style quoted pathname representation without trimming legal path bytes. */
export function decodeGitPath(rawPath: string): string {
  if (!rawPath.startsWith('"') || !rawPath.endsWith('"')) {
    return rawPath;
  }

  const inner = rawPath.slice(1, -1);
  const bytes: number[] = [];
  for (let index = 0; index < inner.length; ) {
    const char = inner[index]!;
    if (char !== "\\") {
      const codePoint = inner.codePointAt(index)!;
      bytes.push(...Buffer.from(String.fromCodePoint(codePoint), "utf8"));
      index += codePoint > 0xffff ? 2 : 1;
      continue;
    }
    const octal = inner.slice(index + 1, index + 4).match(/^[0-7]{1,3}/);
    if (octal) {
      bytes.push(parseInt(octal[0], 8) & 0xff);
      index += 1 + octal[0].length;
      continue;
    }
    const next = inner[index + 1];
    if (next === "\\" || next === '"') {
      bytes.push(next.charCodeAt(0));
      index += 2;
      continue;
    }
    const singleByteEscape = GIT_QUOTED_PATH_SINGLE_BYTE_ESCAPES[next ?? ""];
    if (singleByteEscape !== undefined) {
      bytes.push(singleByteEscape);
      index += 2;
      continue;
    }
    bytes.push(0x5c);
    index += 1;
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Test-only override of the Git executable. Pass null to restore.
 * `prefixArgs` are prepended so tests can run `node fake-git.cjs <git-args>` on Windows,
 * where spawning a `.cmd` wrapper is EINVAL.
 */
export function setGitExecutableForTests(
  executable: string | null,
  prefixArgs: readonly string[] = [],
  timeoutScale = 1,
): void {
  gitExecutableForTests = executable;
  gitExecutablePrefixArgsForTests = executable ? [...prefixArgs] : [];
  gitTimeoutScaleForTests = executable ? timeoutScale : 1;
}

export type RunGitOptions = {
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  maxBuffer?: number | undefined;
  /** Keep a bounded stderr tail without failing a successful command for prolific warnings. */
  truncateStderr?: boolean;
  input?: string | undefined;
  /** Test hook: observe the spawned child (e.g. to assert timeout kill). */
  onSpawn?: ((child: { pid?: number }) => void) | undefined;
};

function resolveGitTimeoutMs(timeoutMs: number | undefined): number {
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Math.floor(timeoutMs);
  }
  return DEFAULT_GIT_TIMEOUT_MS;
}

function appendBoundedTail(current: string, chunk: string, maxBytes: number): string {
  function utf8Tail(value: string, byteLimit: number): string {
    let start = value.length;
    let bytes = 0;
    while (start) {
      const last = value.charCodeAt(start - 1);
      const preceding = start > 1 ? value.charCodeAt(start - 2) : undefined;
      const isSurrogatePair =
        last >= 0xdc00 && last <= 0xdfff && preceding !== undefined && preceding >= 0xd800 && preceding <= 0xdbff;
      const codeUnits = isSurrogatePair ? 2 : 1;
      let codePointBytes = 3;
      if (isSurrogatePair) {
        codePointBytes = 4;
      } else if (last <= 0x7f) {
        codePointBytes = 1;
      } else if (last <= 0x7ff) {
        codePointBytes = 2;
      }
      if (bytes + codePointBytes > byteLimit) break;
      bytes += codePointBytes;
      start -= codeUnits;
    }
    return value.slice(start);
  }

  if (maxBytes <= 0) return "";
  const retainedChunk = utf8Tail(chunk, maxBytes);
  const retainedChunkBytes = Buffer.byteLength(retainedChunk, "utf8");
  if (retainedChunkBytes >= maxBytes) return retainedChunk;
  return utf8Tail(current, maxBytes - retainedChunkBytes) + retainedChunk;
}

function killGitChild(child: ChildProcess): void {
  if (child.killed || child.exitCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
  // Escalate if the child ignores SIGTERM (common on Windows for hung helpers).
  setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, 1_000).unref?.();
}

type GitOutput<T> = { stdout: T; stderr: string };

/**
 * Central bounded Git execution: timeout + optional AbortSignal, always kills the child.
 * Preserves stderr/stdout in rejection messages for diagnosis.
 */
export function runGit<T>(
  projectRoot: string,
  args: string[],
  options: RunGitOptions & { readStdout: (stream: Readable) => Promise<T> },
): Promise<GitOutput<T>>;
export function runGit(projectRoot: string, args: string[], options?: RunGitOptions): Promise<GitOutput<string>>;
export async function runGit<T>(
  projectRoot: string,
  args: string[],
  options?: RunGitOptions & { readStdout?: (stream: Readable) => Promise<T> },
): Promise<GitOutput<T | string>> {
  const timeoutMs = Math.max(1, Math.floor(resolveGitTimeoutMs(options?.timeoutMs) * gitTimeoutScaleForTests));
  const maxBuffer = options?.maxBuffer ?? 64 * 1024 * 1024;
  const executable = gitExecutableForTests ?? "git";
  const childArgs = gitExecutablePrefixArgsForTests.length ? [...gitExecutablePrefixArgsForTests, ...args] : args;
  const signal = options?.signal;

  if (signal?.aborted) {
    throw createGitError(projectRoot, args, new Error("aborted before start"));
  }

  return await new Promise<GitOutput<T | string>>((resolve, reject) => {
    const child = spawn(executable, childArgs, {
      cwd: projectRoot,
      env: process.env,
      stdio: [options?.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    options?.onSpawn?.(child.pid === undefined ? {} : { pid: child.pid });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let totalBytes = 0;
    let stderrBytes = 0;
    let stderrOverflowed = false;

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      fn();
    };

    const stop = () => {
      killGitChild(child);
      // A helper can outlive Git; close inherited pipes so it cannot keep the request open.
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      stop();
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const stdoutStream = child.stdout;
    const stderrStream = child.stderr;
    if (!stdoutStream || !stderrStream) {
      killGitChild(child);
      settle(() => reject(createGitError(projectRoot, args, new Error("git child missing stdio pipes"))));
      return;
    }

    // Decode incrementally per stream: a naive `chunk.toString()` on each independent
    // Buffer can split a multibyte UTF-8 sequence across chunk boundaries, replacing both
    // halves with U+FFFD. StringDecoder buffers a dangling partial sequence until the next
    // chunk completes it.
    const readStdout = options?.readStdout;
    const output = readStdout ? Promise.resolve().then(() => readStdout(stdoutStream)) : undefined;
    const stdoutDecoder = output ? undefined : new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    output?.catch((error: unknown) => {
      if (timedOut || aborted) return;
      stop();
      settle(() => reject(createGitError(projectRoot, args, error)));
    });
    if (stdoutDecoder)
      stdoutStream.on("data", (chunk: Buffer | string) => {
        const chunkBytes = typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.length;
        totalBytes += chunkBytes;
        if (totalBytes > maxBuffer) {
          killGitChild(child);
          settle(() =>
            reject(createGitError(projectRoot, args, new Error(`stdout exceeded maxBuffer (${maxBuffer} bytes)`))),
          );
          return;
        }
        stdout += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
      });
    stderrStream.on("data", (chunk: Buffer | string) => {
      if (stderrOverflowed) return;
      const chunkBytes = typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.length;
      stderrBytes += chunkBytes;
      const decoded = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
      stderr = appendBoundedTail(stderr, decoded, maxBuffer);
      if (!options?.truncateStderr && stderrBytes > maxBuffer) {
        stderrOverflowed = true;
        killGitChild(child);
        settle(() =>
          reject(
            createGitError(
              projectRoot,
              args,
              new Error(`stderr exceeded maxBuffer (${maxBuffer} bytes): ${stderr.trim()}`),
            ),
          ),
        );
      }
    });
    child.on("error", (error) => {
      settle(() => reject(createGitError(projectRoot, args, error)));
    });
    child.on("close", (code, signalName) => {
      if (stdoutDecoder) stdout += stdoutDecoder.end();
      stderr = appendBoundedTail(stderr, stderrDecoder.end(), maxBuffer);
      settle(() => {
        if (timedOut) {
          reject(
            createGitError(
              projectRoot,
              args,
              new Error(`timed out after ${timeoutMs}ms${stderr ? `: ${stderr.trim()}` : ""}`),
            ),
          );
          return;
        }
        if (aborted) {
          reject(createGitError(projectRoot, args, new Error(`aborted${stderr ? `: ${stderr.trim()}` : ""}`)));
          return;
        }
        if (code !== 0) {
          reject(
            new Error(
              `git ${args.join(" ")} failed (${code ?? signalName ?? "unknown"}): ${stderr || stdout || "unknown error"}`,
            ),
          );
          return;
        }
        if (output) {
          void output.then(
            (value) => resolve({ stdout: value, stderr }),
            (error: unknown) => reject(createGitError(projectRoot, args, error)),
          );
        } else {
          resolve({ stdout, stderr });
        }
      });
    });

    if (options?.input !== undefined) {
      if (!child.stdin) {
        killGitChild(child);
        settle(() => reject(createGitError(projectRoot, args, new Error("git child missing stdin pipe"))));
        return;
      }
      // Git can reject the request without reading stdin. Its exit and stderr carry the actual error.
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.input);
    }
  });
}

async function runGitCollectStdout(projectRoot: string, args: string[]): Promise<string> {
  const { stdout } = await runGit(projectRoot, args);
  return stdout;
}

export function isGitWorktreeSentinel(value: string): boolean {
  return value.toUpperCase() === "WORKTREE";
}

export function isGitIndexSentinel(value: string): boolean {
  const normalized = value.toUpperCase();
  return normalized === "INDEX" || normalized === "STAGED";
}

const UNSAFE_REVISION_CHARACTERS = /[\0\r\n]/;
export function assertSafeRevision(value: string, label: string): string {
  if (UNSAFE_REVISION_CHARACTERS.test(value)) {
    throw new Error(`Invalid ${label}: revisions must not contain NUL or newline characters.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${label}: revision must not be empty.`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid ${label} "${trimmed}": revisions must not start with "-".`);
  }
  return trimmed;
}

export function gitDiffArgs(base: string, head: string, extraArgs: string[] = []): string[] {
  const safeBase = assertSafeRevision(base, "base");
  // Disable repository-configured helpers: review and impact consume Git's unified
  // text directly and must not execute external diff or text conversion commands.
  const diffSafetyArgs = ["--no-ext-diff", "--no-textconv"];
  // Explicit so rename detection stops depending on the user's `diff.renames` config
  // (git defaults it to true since 2.9, but a disabled config would silently change output).
  const renameArgs = ["--find-renames"];
  if (isGitWorktreeSentinel(head)) {
    return ["diff", ...diffSafetyArgs, ...renameArgs, ...extraArgs, "--end-of-options", safeBase];
  }
  if (isGitIndexSentinel(head)) {
    return ["diff", "--cached", ...diffSafetyArgs, ...renameArgs, ...extraArgs, "--end-of-options", safeBase];
  }
  const safeHead = assertSafeRevision(head, "head");
  return ["diff", ...diffSafetyArgs, ...renameArgs, ...extraArgs, "--end-of-options", `${safeBase}..${safeHead}`];
}

type GitRepositoryFacts = { inside: boolean; root: string | null; excludes?: string; head?: string | null };

function gitRepositoryFacts(
  resolvedRoot: string,
  cache?: GitDiscoveryCache,
  knownWorktree?: boolean,
): Promise<GitRepositoryFacts> {
  const cached = cache?.repositories.get(resolvedRoot);
  if (cached) return cached;
  const facts = readGitRepositoryFacts(resolvedRoot, cache?.paths, knownWorktree);
  cache?.repositories.set(resolvedRoot, facts);
  return facts;
}

/** Reuse Git's answers when its original cwd and the worktree root are aliases of the same directory. */
export function rememberGitWorktreeRoot(cache: GitDiscoveryCache, worktreeRoot: string, reportedFrom: string): void {
  const resolvedRoot = path.resolve(worktreeRoot);
  if (cache.repositories.has(resolvedRoot)) return;
  const from = gitRepositoryFacts(path.resolve(reportedFrom), cache);
  cache.repositories.set(
    resolvedRoot,
    from.then((facts) => ({ ...facts, root: worktreeRoot })),
  );
}

async function mayDiscoverGitRepository(projectRoot: string, paths?: PathContext): Promise<boolean> {
  if (process.env.GIT_DIR !== undefined || process.env.GIT_WORK_TREE !== undefined) return true;
  let physicalRoot: string;
  try {
    // path-identity: physical -- Git discovers the repository through the physical ancestors of its cwd.
    physicalRoot = paths ? await paths.physical(projectRoot) : fs.realpathSync.native(projectRoot);
  } catch {
    return true;
  }
  return findGitLocation(physicalRoot) !== null;
}

function readGitRepositoryFacts(
  resolvedRoot: string,
  paths: PathContext | undefined,
  knownWorktree?: boolean,
): Promise<GitRepositoryFacts> {
  return (async () => {
    if (!knownWorktree && !(await mayDiscoverGitRepository(resolvedRoot, paths))) return { inside: false, root: null };
    try {
      // `--git-path` also handles linked worktrees and absorbed submodules.
      const { stdout } = await runGit(resolvedRoot, [
        "rev-parse",
        "--is-inside-work-tree",
        "--show-toplevel",
        "--git-path",
        "info/exclude",
        "--default",
        "HEAD",
      ]);
      const lines = stdout.split(/\r?\n/);
      const inside = lines[0]?.trim() === "true";
      const rootText = lines[1]?.trim() ?? "";
      const root = rootText ? normalizePath(rootText) : null;
      // An unborn HEAD has no output. Ambiguous paths with line breaks must not supply a baseline.
      if (lines.length === 4) return { inside, root, excludes: lines[2]?.trim() ?? "", head: null };
      const head = lines[3]?.trim() ?? "";
      if (lines.length === 5 && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head)) {
        return { inside, root, excludes: lines[2]?.trim() ?? "", head };
      }
      return { inside, root };
    } catch {
      return { inside: false, root: null };
    }
  })();
}

export async function getGitHead(projectRoot: string): Promise<string | null> {
  return (await readGitAnswer(projectRoot, ["rev-parse", "HEAD"])) || null;
}

/** Use only HEAD captured before discovery. A fresh read here could hide newly committed paths from the next update. */
export async function getListedGitHead(
  projectRoot: string,
  cache: GitDiscoveryCache | undefined,
): Promise<string | null> {
  const facts = await cache?.repositories.get(path.resolve(projectRoot));
  if (!facts?.inside || facts.head === undefined) return null;
  if (facts.head !== null) return facts.head;
  // Git computes the empty tree in this repository's object format.
  const { stdout } = await runGit(projectRoot, ["hash-object", "-t", "tree", "--stdin"], { input: "" });
  return stdout.trim() || null;
}

export async function isGitRepo(projectRoot: string, cache?: GitDiscoveryCache): Promise<boolean> {
  const resolvedRoot = path.resolve(projectRoot);
  if (cache) return (await gitRepositoryFacts(resolvedRoot, cache)).inside;
  if (!(await mayDiscoverGitRepository(resolvedRoot))) return false;
  return (await readGitAnswer(resolvedRoot, ["rev-parse", "--is-inside-work-tree"])) === "true";
}

export async function getGitRepositoryRoot(projectRoot: string, cache?: GitDiscoveryCache): Promise<string | null> {
  const resolvedRoot = path.resolve(projectRoot);
  if (!cache) {
    if (!(await mayDiscoverGitRepository(resolvedRoot))) return null;
    return normalizePath(await readGitAnswer(resolvedRoot, ["rev-parse", "--show-toplevel"])) || null;
  }
  const facts = await gitRepositoryFacts(resolvedRoot, cache);
  return facts.inside ? facts.root : null;
}

export async function isGitPathTracked(projectRoot: string, file: string): Promise<boolean> {
  return await runGitPathPredicate(projectRoot, ["ls-files", "--error-unmatch", "--", normalizePath(file)]);
}

export async function isGitPathIgnored(projectRoot: string, file: string): Promise<boolean> {
  return await runGitPathPredicate(projectRoot, ["check-ignore", "--quiet", "--no-index", "--", normalizePath(file)]);
}

/** Check several paths in one Git process, retaining Git's full ignore and negation rules. */
export async function areGitPathsIgnored(projectRoot: string, files: readonly string[]): Promise<boolean> {
  if (!files.length) return true;
  const normalized = files.map(normalizePath);
  const args = ["check-ignore", "--no-index", "-z", "--stdin"];
  try {
    const { stdout } = await runGit(projectRoot, args, { input: `${normalized.join("\0")}\0` });
    const ignored = new Set(stdout.split("\0"));
    return normalized.every((file) => ignored.has(file));
  } catch (error) {
    return handleGitPathPredicateError(projectRoot, args, error);
  }
}

/** Whether Git ignores the requested root in this discovery operation. */
export async function isGitProjectRootIgnored(projectRoot: string, cache?: GitDiscoveryCache): Promise<boolean> {
  const resolvedRoot = path.resolve(projectRoot);
  const cached = cache?.ignoredRoots.get(resolvedRoot);
  if (cached) return await cached;
  const check = isGitPathIgnored(resolvedRoot, resolvedRoot);
  cache?.ignoredRoots.set(resolvedRoot, check);
  return await check;
}

/**
 * The paths among `paths` (relative to `projectRoot`) that Git's ignore rules exclude, spelled as given, from one
 * `git check-ignore --no-index` for all of them. A path below an excluded directory is excluded too. Each path goes to
 * Git as `./path`, so a name that starts with `:` stays a name rather than pathspec magic.
 */
export async function listGitIgnoredPaths(projectRoot: string, paths: readonly string[]): Promise<Set<string>> {
  const ignored = new Set<string>();
  if (!paths.length) return ignored;
  const args = ["check-ignore", "--no-index", "-z", "--stdin"];
  try {
    const { stdout } = await runGit(projectRoot, args, { input: `./${paths.join("\0./")}\0` });
    for (const listed of stdout.split("\0")) {
      if (listed) ignored.add(listed.slice("./".length));
    }
  } catch (error) {
    handleGitPathPredicateError(projectRoot, args, error);
  }
  return ignored;
}

/** Records that Git ignores `projectRoot`, as a check of several paths at once found. */
export function rememberGitProjectRootIgnored(cache: GitDiscoveryCache, projectRoot: string): void {
  const resolvedRoot = path.resolve(projectRoot);
  if (!cache.ignoredRoots.has(resolvedRoot)) cache.ignoredRoots.set(resolvedRoot, Promise.resolve(true));
}

async function runGitPathPredicate(projectRoot: string, args: string[]): Promise<boolean> {
  try {
    await runGit(projectRoot, args);
    return true;
  } catch (error) {
    return handleGitPathPredicateError(projectRoot, args, error);
  }
}

function handleGitPathPredicateError(projectRoot: string, args: string[], error: unknown): false {
  const message = error instanceof Error ? error.message : String(error);
  // Git uses exit code 1 when a path is not tracked or none of the requested paths is ignored.
  if (/\bfailed \(1\):/.test(message)) return false;
  if (error instanceof Error && message.startsWith(`git ${args.join(" ")} failed in ${projectRoot}:`)) {
    throw error;
  }
  throw createGitError(projectRoot, args, error);
}

type IndexedBlob = {
  rel: string;
  /** The blob id the index holds, set only when the worktree file provably has that content. */
  blob: string | undefined;
};

const GIT_LISTING_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Tracked files, optionally restricted to `relFileSet`, in index order, with the blob id for each file whose
 * worktree content Git already knows to match its index entry. `trustIndex` is false to read every file again.
 *
 * An entry is reusable when it is a plain cached regular file (not flagged assume-unchanged or skip-worktree, which
 * hide edits from Git, and not unmerged) and `git ls-files --modified` does not list it. That is the check
 * `git status` relies on: a stat match, or a content comparison when the stat differs. Every other file is read
 * with `git hash-object`. The two ids agree, except for a file whose committed blob is not its worktree bytes after
 * a Git clean filter (Git LFS, or a line-ending conversion that `hash-object` applies and the index entry predates):
 * the index id then names the committed content, which stays the same while the file is unchanged.
 */
async function listIndexedBlobs(
  projectRoot: string,
  relFileSet: ReadonlySet<string> | undefined,
  trustIndex: boolean,
): Promise<IndexedBlob[]> {
  if (!trustIndex) {
    const { stdout } = await runGit(projectRoot, ["ls-files", "-z"], { maxBuffer: GIT_LISTING_MAX_BUFFER });
    return stdout
      .split("\0")
      .filter((rel) => rel && (!relFileSet || relFileSet.has(rel)))
      .map((rel) => ({ rel, blob: undefined }));
  }
  // With --stage and --modified together, Git emits a staged entry and a separate `C` entry
  // for each modified path. Allow both full listings under the previous per-process buffer cap.
  const { stdout } = await runGit(projectRoot, ["ls-files", "-v", "-s", "-m", "-z"], {
    maxBuffer: 2 * GIT_LISTING_MAX_BUFFER,
  });
  const entries = new Map<string, IndexedBlob>();
  for (const record of stdout.split("\0")) {
    // `<tag> <mode> <blob> <stage>\t<path>`
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const rel = record.slice(tab + 1);
    if (relFileSet && !relFileSet.has(rel)) continue;
    const previous = entries.get(rel);
    if (previous) {
      // Modified paths and unmerged paths both have more than one entry.
      previous.blob = undefined;
      continue;
    }
    const [tag, mode, blob, stage] = record.slice(0, tab).split(" ");
    const regularFile = mode === "100644" || mode === "100755";
    const reusable = tag === "H" && stage === "0" && regularFile;
    entries.set(rel, { rel, blob: reusable ? blob : undefined });
  }
  return [...entries.values()];
}

/** Tracked paths and reusable worktree blob ids, shared only within one discovery operation. */
export async function listGitIndexedBlobs(
  projectRoot: string,
  discoveryCache?: GitDiscoveryCache,
): Promise<IndexedBlob[]> {
  const root = path.resolve(projectRoot);
  const cached = discoveryCache?.indexedBlobs.get(root);
  if (cached) return await cached;
  const listing = listIndexedBlobs(projectRoot, undefined, true);
  discoveryCache?.indexedBlobs.set(root, listing);
  return await listing;
}

/**
 * Blob ids of the tracked files among `files`, keyed by normalized absolute path. A tracked file whose worktree
 * content matches its index entry reuses the index's blob id; the others are hashed with `git hash-object`.
 * `strict` hashes every file instead of trusting Git's stat-based change detection.
 */
export async function getGitBlobHashes(
  projectRoot: string,
  files: string[],
  opts?: { gitAvailable?: boolean; logLevel?: LogLevel; strict?: boolean; discoveryCache?: GitDiscoveryCache },
): Promise<Map<string, string>> {
  const gitAvailable = opts?.gitAvailable ?? true;
  if (!gitAvailable) return new Map();
  const relFileSet = new Set(
    files
      .map((file) => normalizePath(path.relative(projectRoot, file)))
      .filter((rel) => rel && !isOutsideRelativePath(rel) && rel !== "."),
  );
  if (!relFileSet.size) return new Map();
  try {
    // Deliberately no path arguments here: passing one argv entry per requested file hits
    // Windows' ~32,767-character command-line limit past roughly 1,100 files, failing the
    // whole call with ENAMETOOLONG and silently discarding every git signature for the
    // build. Listing every tracked file and intersecting against the requested set in
    // memory costs a little extra parsing but stays correct at any repo size.
    // Full-repo NUL listings can exceed Node's default 1 MiB execFile maxBuffer on large
    // trees; raising it keeps the argv-limit fix from regressing into a silent maxBuffer miss.
    const cachedListing = opts?.discoveryCache?.indexedBlobs.get(path.resolve(projectRoot));
    let indexed: IndexedBlob[];
    if (opts?.strict) {
      indexed = await listIndexedBlobs(projectRoot, relFileSet, false);
    } else if (cachedListing) {
      indexed = (await cachedListing).filter((entry) => relFileSet.has(entry.rel));
    } else {
      indexed = await listIndexedBlobs(projectRoot, relFileSet, true);
    }
    if (!indexed.length) return new Map();
    const rehashedRel = indexed.filter((entry) => entry.blob === undefined).map((entry) => entry.rel);
    const hashes = await hashGitPaths(projectRoot, rehashedRel);
    if (hashes.length !== rehashedRel.length) {
      logWithLevel(
        opts?.logLevel,
        "warn",
        `Warning: git hash-object returned ${hashes.length} hash(es) for ${rehashedRel.length} ` +
          "requested file(s); discarding Git signatures for this build.",
      );
      return new Map();
    }
    const out = new Map<string, string>();
    let rehashed = 0;
    for (const entry of indexed) {
      const hash = entry.blob ?? hashes[rehashed++];
      if (!hash) continue;
      const abs = normalizePath(path.resolve(projectRoot, entry.rel));
      out.set(abs, hash);
    }
    return out;
  } catch (error) {
    // A genuine git invocation failure, not "no git repository" (already handled above by
    // the early `gitAvailable` return). Losing Git signatures means every file falls back to
    // full content hashing, an easy-to-miss O(repo) regression, so surface it instead of
    // failing silently.
    logWithLevel(
      opts?.logLevel,
      "warn",
      "Warning: Failed to read Git blob hashes; falling back to content hashing.",
      error,
    );
    return new Map();
  }
}

async function hashGitPaths(projectRoot: string, trackedRel: string[]): Promise<string[]> {
  const batches: string[][] = [];
  let currentBatch: string[] = [];
  let currentBatchBytes = 0;

  for (const rel of trackedRel) {
    // `hash-object --stdin-paths` accepts newline-delimited input, so it cannot represent a
    // pathname containing a newline. Passing an absolute pathname as an argv value keeps every
    // legal Git pathname atomic and also works when projectRoot is below the repository root.
    const absolutePath = path.resolve(projectRoot, rel);
    const pathBytes = Buffer.byteLength(absolutePath, "utf8") + 1;
    const wouldExceedBatchLimit =
      currentBatch.length && currentBatchBytes + pathBytes > MAX_GIT_HASH_OBJECT_ARGUMENT_BYTES;
    if (wouldExceedBatchLimit) {
      batches.push(currentBatch);
      currentBatch = [];
      currentBatchBytes = 0;
    }
    currentBatch.push(absolutePath);
    currentBatchBytes += pathBytes;
  }
  if (currentBatch.length) batches.push(currentBatch);

  const hashes: string[] = [];
  for (const batch of batches) {
    const { stdout } = await runGit(projectRoot, ["hash-object", "--", ...batch]);
    hashes.push(
      ...stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
  }
  return hashes;
}

type GitChangedFileOptions = {
  changedSince?: string | undefined;
  base?: string | undefined;
  head?: string | undefined;
  discoveryCache?: GitDiscoveryCache;
  /** @internal Retain deleted rename sources when recording incremental worktree history. */
  includeRenameSources?: boolean;
  /**
   * @internal Also report a submodule whose untracked or configured-ignored content a default diff hides, so incremental
   * updates can reconcile the submodule's own files.
   */
  includeHiddenSubmoduleChanges?: boolean;
};

/**
 * List files changed in Git.
 * - base/head: compares commits in the explicit range `${base}..${head ?? "HEAD"}`.
 *   WORKTREE compares base to the working tree, and STAGED/INDEX compares base to the index.
 * - changedSince: runs `git diff <rev>` (that revision vs current working tree/index).
 */
export async function listChangedFiles(projectRoot: string, opts: GitChangedFileOptions): Promise<string[]> {
  return (await listChangedFileEntries(projectRoot, opts)).files;
}

/** {@link listChangedFiles} plus the changed submodule (gitlink) paths, which Git reports as one path per submodule. */
export async function listChangedFileEntries(
  projectRoot: string,
  opts: GitChangedFileOptions,
): Promise<GitChangedEntries> {
  const cache = opts.discoveryCache?.workingTreeDiffs;
  if (opts.head !== "WORKTREE" || !opts.base || !cache) return await listChangedFileEntriesUncached(projectRoot, opts);
  const key = [
    path.resolve(projectRoot),
    opts.base,
    opts.includeRenameSources ? 1 : 0,
    opts.includeHiddenSubmoduleChanges ? 1 : 0,
  ].join("\0");
  const cached = cache.get(key);
  if (cached) return await cached;
  const diff = listChangedFileEntriesUncached(projectRoot, opts);
  cache.set(key, diff);
  return await diff;
}

const GIT_GITLINK_MODE = "160000";
const GIT_SYMLINK_MODE = "120000";

/** Parse `git diff --name-only -z`. The trailing split segment is empty, and a real filename can start or end with whitespace. */
function parseNameOnlyDiffEntries(projectRoot: string, stdout: string): GitChangedEntries {
  const files = new Set<string>();
  const toAbsolute = createGitListedPathResolver(projectRoot);
  for (const rel of stdout.split("\0")) {
    const abs = rel ? toAbsolute(rel) : "";
    if (abs) files.add(abs);
  }
  return { files: Array.from(files), gitlinks: [], symlinkCandidates: new Map() };
}

/**
 * Parse `git diff --raw -z`: `:<src mode> <dst mode> <src id> <dst id> <status>` then one path, or two for a rename
 * or copy. A rename reports its destination, as `--name-only` does. A gitlink names a submodule, not a file.
 */
function parseRawDiffEntries(projectRoot: string, stdout: string): GitChangedEntries {
  const fields = stdout.split("\0");
  const files = new Set<string>();
  const gitlinks = new Set<string>();
  const symlinkCandidates = new Map<string, "symlink" | "removed">();
  const toAbsolute = createGitListedPathResolver(projectRoot);
  for (let index = 0; index < fields.length; index += 1) {
    const meta = fields[index];
    if (!meta?.startsWith(":")) continue;
    const [sourceMode, destinationMode, , , status = ""] = meta.slice(1).split(" ");
    const pathCount = status.startsWith("R") || status.startsWith("C") ? 2 : 1;
    const rel = fields[index + pathCount];
    index += pathCount;
    const abs = rel ? toAbsolute(rel) : "";
    if (!abs) continue;
    files.add(abs);
    if (sourceMode === GIT_GITLINK_MODE || destinationMode === GIT_GITLINK_MODE) gitlinks.add(abs);
    if (destinationMode === GIT_SYMLINK_MODE) symlinkCandidates.set(abs, "symlink");
    else if (destinationMode === "000000" && process.platform === "win32") symlinkCandidates.set(abs, "removed");
  }
  return { files: Array.from(files), gitlinks: Array.from(gitlinks), symlinkCandidates };
}

async function listChangedFileEntriesUncached(
  projectRoot: string,
  opts: GitChangedFileOptions,
): Promise<GitChangedEntries> {
  // -z NUL-delimits entries; git also quotes/octal-escapes non-ASCII bytes in the unquoted forms, corrupting them, so
  // -z is required, not cosmetic. --raw (instead of --name-only) names each entry's modes, which identify a gitlink.
  const reportsSubmodules = !!opts.includeHiddenSubmoduleChanges;
  const format = reportsSubmodules ? "--raw" : "--name-only";
  const submoduleArgs = reportsSubmodules ? ["--ignore-submodules=none"] : [];
  let args = [
    "diff",
    "--relative",
    "--no-ext-diff",
    "--no-textconv",
    "--find-renames",
    format,
    "-z",
    "--diff-filter=ACDMRTUXB",
    ...submoduleArgs,
  ];
  if (opts.base) {
    const head = opts.head ?? "HEAD";
    args = gitDiffArgs(opts.base, head, ["--relative", format, "-z", "--diff-filter=ACDMRTUXB", ...submoduleArgs]);
  } else if (opts.changedSince) {
    args.push("--end-of-options", assertSafeRevision(opts.changedSince, "changedSince"));
  } else {
    return { files: [], gitlinks: [], symlinkCandidates: new Map() };
  }
  // A rename reports only its destination; dirty history must also retain the deleted source.
  if (opts.includeRenameSources) {
    const renameFlagIndex = args.indexOf("--find-renames");
    if (renameFlagIndex < 0) throw new Error("Git diff arguments are missing the rename policy.");
    args[renameFlagIndex] = "--no-renames";
  }
  args.push("--");
  try {
    const stdout = await runGitCollectStdout(projectRoot, args);
    return reportsSubmodules ? parseRawDiffEntries(projectRoot, stdout) : parseNameOnlyDiffEntries(projectRoot, stdout);
  } catch (error) {
    throw createGitError(projectRoot, args, error);
  }
}

function createGitListedPathResolver(projectRoot: string): (listedPath: string) => string {
  const rootPaths = createRootPathMapper(projectRoot);
  let rebase: ((file: string) => string) | undefined;
  return (listedPath) => {
    const file = rootPaths.toAbsolute(listedPath);
    if (!path.isAbsolute(listedPath) || isCanonicalRelativePath(rootPaths.toRelative(file))) return file;
    // A Git absolute path can use the real worktree spelling even if the command ran through an alias.
    // Resolve that root once, and preserve the path's scope-relative spelling (including a deleted file's case).
    rebase ??= createRootPathRebaser(fs.realpathSync.native(projectRoot), projectRoot);
    return rebase(file);
  };
}

/**
 * List files Git tracks under `projectRoot`, as absolute normalized paths.
 *
 * Paired with `listUntrackedFiles` this enumerates exactly the working-tree files
 * Git considers part of the project, which is the indexable candidate set: Git
 * applies ignore rules while walking, so ignored trees are never descended into.
 * A recursive directory scan instead costs O(files on disk), which on trees full
 * of generated artifacts is orders of magnitude larger than the project itself.
 * `recurseSubmodules` also lists files tracked inside initialized submodules, whose
 * contents are otherwise invisible here: a submodule is a separate repository, so the
 * superproject records only a gitlink and reports nothing under it. Paths stay relative
 * to `projectRoot`, so they resolve the same way as the non-recursive listing.
 *
 * Deliberately no pathspec arguments: one argv entry per file hits Windows'
 * ~32,767-character command-line limit past roughly 1,100 files. Full-repo NUL
 * listings can also exceed Node's default 1 MiB stdout buffer on large trees, so
 * this raises `maxBuffer` for the same reason `getGitBlobHashes` does.
 */
export async function listTrackedFiles(
  projectRoot: string,
  opts?: { gitAvailable?: boolean; logLevel?: LogLevel; recurseSubmodules?: boolean },
): Promise<string[]> {
  if (!(opts?.gitAvailable ?? true)) return [];
  const args = ["ls-files", "-z"];
  if (opts?.recurseSubmodules) args.push("--recurse-submodules");
  try {
    const { stdout } = await runGit(projectRoot, args, { maxBuffer: 64 * 1024 * 1024 });
    // `git ls-files -z` NUL-delimits entries; the trailing split segment is always an
    // empty string rather than a filename, so drop empties without trimming (leading
    // and trailing whitespace can be a legitimate part of a real filename).
    const out: string[] = [];
    const toAbsolute = createGitListedPathResolver(projectRoot);
    for (const rel of stdout.split("\0").filter(Boolean)) {
      const abs = toAbsolute(rel);
      if (abs) out.push(abs);
    }
    return Array.from(new Set(out));
  } catch (error) {
    throw createGitError(projectRoot, args, error);
  }
}
/**
 * List `.gitignore` files Git knows about under `projectRoot`, including tracked,
 * untracked, and ignored files.
 *
 * Separate `--cached`, unignored `--others`, and ignored `--others` listings
 * include every rule source Git evaluates. An ignored `.gitignore` can itself
 * affect paths beneath it. NUL-delimited output keeps legal whitespace and
 * quoting in pathnames intact. The caller supplies each repository or alias root
 * separately, so paths remain relative to the same logical root used to invoke Git.
 * `excludePathspecs` are extra Git pathspecs appended after the `.gitignore` matchers
 * so callers can skip trees they never index, such as virtualenvs, without walking them.
 * Project discovery does not use this ignored listing: `git ls-files --others --ignored`
 * still descends into every gitignored tree, which times out on a large ignored data
 * directory. Discovery instead stats `.gitignore` files on ancestor directories of the
 * files Git already listed.
 */
export async function listGitIgnoreFiles(
  projectRoot: string,
  opts?: { gitAvailable?: boolean; excludePathspecs?: readonly string[] },
): Promise<string[]> {
  if (!(opts?.gitAvailable ?? true)) return [];
  const pathspec = [".gitignore", ":(glob)**/.gitignore", ...(opts?.excludePathspecs ?? [])];
  const commands = [
    ["ls-files", "--cached", "-z", "--", ...pathspec],
    ["ls-files", "--others", "--exclude-standard", "-z", "--", ...pathspec],
    ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...pathspec],
  ];
  const results = await Promise.all(
    commands.map(async (args) => {
      try {
        return await runGit(projectRoot, args, { maxBuffer: 64 * 1024 * 1024 });
      } catch (error) {
        throw createGitError(projectRoot, args, error);
      }
    }),
  );
  const out: string[] = [];
  const toAbsolute = createGitListedPathResolver(projectRoot);
  for (const { stdout } of results) {
    for (const rel of stdout.split("\0").filter(Boolean)) {
      const abs = toAbsolute(rel);
      if (abs) out.push(abs);
    }
  }
  return Array.from(new Set(out));
}

type GitStageSpecialPaths = {
  gitlinks: string[];
  symlinks: string[];
};

function parseGitStageSpecialPaths(projectRoot: string, records: string[], modeAt = 0): GitStageSpecialPaths {
  const gitlinks: string[] = [];
  const symlinks: string[] = [];
  const toAbsolute = createGitListedPathResolver(projectRoot);
  for (const record of records) {
    if (record.startsWith("?")) continue;
    const gitlink = record.startsWith(`${GIT_GITLINK_MODE} `, modeAt);
    if (!gitlink && !record.startsWith(`${GIT_SYMLINK_MODE} `, modeAt)) continue;
    const tabIndex = record.indexOf("\t");
    if (tabIndex < 0) continue;
    const listed = record.slice(tabIndex + 1);
    // In a submodule that is not checked out, Git answers for the superproject: the folder is its own gitlink.
    if (listed !== "./") (gitlink ? gitlinks : symlinks).push(toAbsolute(listed));
  }
  return { gitlinks, symlinks };
}

/**
 * Index paths Git records as gitlinks (160000) or symlinks (120000).
 *
 * One `--stage` listing per repository. `recurse` walks gitlink directories as nested
 * repositories; symlink paths are never treated as gitlinks.
 */
export async function listGitStageSpecialPaths(
  projectRoot: string,
  opts?: { gitAvailable?: boolean; recurse?: boolean },
  direct?: GitStageSpecialPaths,
): Promise<GitStageSpecialPaths> {
  if (!(opts?.gitAvailable ?? true)) return { gitlinks: [], symlinks: [] };
  const args = ["ls-files", "--stage", "-z"];
  try {
    direct ??= parseGitStageSpecialPaths(projectRoot, (await runGitCollectStdout(projectRoot, args)).split("\0"));
    if (!opts?.recurse || !direct.gitlinks.length) {
      return {
        gitlinks: Array.from(new Set(direct.gitlinks)),
        symlinks: Array.from(new Set(direct.symlinks)),
      };
    }
    const nested = await Promise.all(
      direct.gitlinks.map(async (directory) => await listGitStageSpecialPaths(directory, opts)),
    );
    return {
      gitlinks: Array.from(new Set([...direct.gitlinks, ...nested.flatMap((entry) => entry.gitlinks)])),
      symlinks: Array.from(new Set([...direct.symlinks, ...nested.flatMap((entry) => entry.symlinks)])),
    };
  } catch (error) {
    throw createGitError(projectRoot, args, error);
  }
}

/**
 * Directories of initialized submodules under `projectRoot`, as absolute paths.
 *
 * Read from the index rather than `.gitmodules` so the result reflects what Git
 * actually tracks: a gitlink entry carries mode 160000. Callers enumerating untracked
 * files need this because `--recurse-submodules` cannot combine with `--others`, so
 * untracked files inside a submodule require a separate listing rooted there.
 *
 * `recurse` descends into each submodule to find gitlinks it records in turn. A
 * superproject's index lists only its own direct submodules, so without this a new
 * file inside a submodule of a submodule is invisible to untracked enumeration even
 * though the tracked listing recurses all the way down.
 */
export async function listGitSubmoduleDirectories(
  projectRoot: string,
  opts?: { gitAvailable?: boolean; recurse?: boolean },
): Promise<string[]> {
  return (await listGitStageSpecialPaths(projectRoot, opts)).gitlinks;
}

/**
 * Git's non-`.gitignore` ignore sources for `projectRoot`, paired with the directory
 * their patterns resolve against.
 *
 * Git consults the per-repository exclude file and the user's `core.excludesFile` in
 * addition to `.gitignore`, and matches both as if declared at the repository root.
 * Callers that filter paths Git never listed need these or they apply a strictly
 * narrower rule set than Git did. Missing or unset sources are omitted rather than
 * treated as an error, since neither is required to exist.
 */
export async function listGitExcludeFiles(
  projectRoot: string,
  opts?: { gitAvailable?: boolean; discoveryCache?: GitDiscoveryCache | undefined; knownWorktree?: boolean },
): Promise<GitExcludeFile[]> {
  if (!(opts?.gitAvailable ?? true)) return [];
  const resolvedRoot = path.resolve(projectRoot);
  const cached = opts?.discoveryCache?.excludeFiles.get(resolvedRoot);
  if (cached) return await cached;
  const check = listGitExcludeFilesUncached(resolvedRoot, opts?.discoveryCache, opts?.knownWorktree);
  opts?.discoveryCache?.excludeFiles.set(resolvedRoot, check);
  return await check;
}

/** Git's one-line answer to `args`, or an empty string when it has none. */
async function readGitAnswer(projectRoot: string, args: string[]): Promise<string> {
  try {
    return (await runGitCollectStdout(projectRoot, args)).trim();
  } catch {
    return "";
  }
}

async function listGitExcludeFilesUncached(
  projectRoot: string,
  cache: GitDiscoveryCache | undefined,
  knownWorktree: boolean | undefined,
): Promise<GitExcludeFile[]> {
  const [facts, configured] = await Promise.all([
    gitRepositoryFacts(projectRoot, cache, knownWorktree),
    readGitAnswer(projectRoot, ["config", "--get", "core.excludesFile"]),
  ]);
  let baseDir = !cache || facts.inside ? facts.root : null;
  if (!cache && baseDir && facts.excludes === undefined) baseDir = await getGitRepositoryRoot(projectRoot);
  if (!baseDir) return [];
  // An ambiguous line-oriented response falls back to the standalone exclude query.
  const repositoryExcludes =
    facts.excludes ?? (await readGitAnswer(projectRoot, ["rev-parse", "--git-path", "info/exclude"]));
  const candidates: Array<{ file: string; priority: number }> = [];
  if (repositoryExcludes) {
    candidates.push({ file: normalizePath(path.resolve(projectRoot, repositoryExcludes)), priority: 1 });
  }
  if (configured) {
    const expanded = configured.startsWith("~")
      ? path.join(os.homedir(), configured.slice(1))
      : path.resolve(projectRoot, configured);
    candidates.push({ file: normalizePath(expanded), priority: 0 });
  }
  const sources: GitExcludeFile[] = [];
  const uniqueCandidates = new Map<string, number>();
  for (const candidate of candidates) {
    uniqueCandidates.set(
      candidate.file,
      Math.max(uniqueCandidates.get(candidate.file) ?? candidate.priority, candidate.priority),
    );
  }
  for (const [file, priority] of uniqueCandidates) {
    try {
      if ((await fsp.stat(file)).isFile()) sources.push({ file, baseDir, priority });
    } catch {
      // Configured but absent; Git ignores it too.
    }
  }
  return sources;
}

/**
 * List files in the working tree that Git does not track (new, uncommitted files).
 *
 * Used to cheaply detect newly created project files without a full recursive
 * directory scan: combined with tracked manifest entries and a commit-range
 * diff, it lets incremental builds stay correct without re-walking the tree.
 * `respectGitignore` mirrors Git's own `--exclude-standard`; pass `false` only
 * when the caller intentionally wants gitignored files included. Callers still
 * need to apply their own project-pattern, ignore, and realpath confinement
 * checks before treating these paths as indexable project files.
 */
export async function listUntrackedFiles(
  projectRoot: string,
  opts?: { gitAvailable?: boolean; respectGitignore?: boolean; discoveryCache?: GitDiscoveryCache },
): Promise<string[]> {
  if (!(opts?.gitAvailable ?? true)) return [];
  if (opts?.discoveryCache) return (await listUntrackedAndFlaggedFiles(projectRoot, opts)).untracked;
  const records = await readWorktreeRecords(
    projectRoot,
    ["ls-files", "--others", "-z"],
    opts?.respectGitignore ?? true,
  );
  const absolute = createGitListedPathResolver(projectRoot);
  const untracked = new Set<string>();
  for (const record of records) if (record) untracked.add(absolute(record));
  return Array.from(untracked);
}

/**
 * Untracked files plus the tracked files Git cannot compare with the worktree, from one `git ls-files` process
 * that replaces the plain untracked listing for the same operation.
 *
 * A tracked file flagged assume-unchanged (`h`) or skip-worktree (`S`) is omitted from every Git diff and status, so an
 * edit to it, or its reversion, leaves no Git signal. The listing also names every tracked spelling, which tells a
 * path's current case from a stale one on a case-insensitive file system.
 */
export async function listUntrackedAndFlaggedFiles(
  projectRoot: string,
  opts?: { respectGitignore?: boolean; discoveryCache?: GitDiscoveryCache },
): Promise<GitWorktreeListing> {
  const respectGitignore = opts?.respectGitignore ?? true;
  const cache = opts?.discoveryCache?.untrackedFiles;
  const key = worktreeListingCacheKey(projectRoot, respectGitignore);
  const cached = cache?.get(key);
  if (cached) return await cached;
  const pending = listWorktreeListingUncached(projectRoot, respectGitignore);
  cache?.set(key, pending);
  return await pending;
}

/** List all candidates, using Git's own recursion only when the index actually holds a submodule. */
export async function listGitWorktreeCandidates(
  projectRoot: string,
  opts?: { discoveryCache?: GitDiscoveryCache },
): Promise<{ tracked: Iterable<string>; untracked: string[]; stageSpecial: GitStageSpecialPaths }> {
  const listing = await listUntrackedAndFlaggedFiles(projectRoot, opts);
  const direct = listing.stageSpecial();
  const { untracked } = listing;
  if (!direct.gitlinks.length) return { tracked: listing.trackedPaths(), untracked, stageSpecial: direct };
  const [tracked, stageSpecial] = await Promise.all([
    listTrackedFiles(projectRoot, { recurseSubmodules: true }),
    listGitStageSpecialPaths(projectRoot, { recurse: true }, direct),
  ]);
  return { tracked, untracked, stageSpecial };
}

function worktreeListingCacheKey(projectRoot: string, respectGitignore: boolean): string {
  return `${path.resolve(projectRoot)}\0${respectGitignore ? 1 : 0}`;
}

/** Whether a `git ls-files -v` tag marks a tracked entry Git cannot compare with the worktree: assume-unchanged or skip-worktree. */
function isFlaggedTag(tag: string): boolean {
  const isAssumeUnchanged = tag >= "a" && tag <= "z";
  return tag === "S" || isAssumeUnchanged;
}

async function readWorktreeRecords(projectRoot: string, args: string[], respectGitignore: boolean): Promise<string[]> {
  if (respectGitignore) args.push("--exclude-standard");
  try {
    const { stdout } = await runGit(projectRoot, args, { maxBuffer: 2 * GIT_LISTING_MAX_BUFFER });
    return stdout.split("\0");
  } catch (error) {
    throw createGitError(projectRoot, args, error);
  }
}

async function listWorktreeListingUncached(
  projectRoot: string,
  respectGitignore: boolean,
): Promise<GitWorktreeListing> {
  const args = ["ls-files", "--cached", "--others", "-v", "-z", "--stage"];
  const records = await readWorktreeRecords(projectRoot, args, respectGitignore);
  const toAbsolute = createGitListedPathResolver(projectRoot);
  const untracked = new Set<string>();
  // Others: `? <path>`. Tracked: `<tag> <mode> <blob> <stage>\t<path>`.
  // An untracked path itself may contain a tab. Parse its tag first and never trim names.
  const flaggedListed: string[] = [];
  for (const record of records) {
    const tag = record.charAt(0);
    if (!tag || tag === "H") continue;
    if (tag === "?") untracked.add(toAbsolute(record.slice(2)));
    else if (isFlaggedTag(tag)) flaggedListed.push(record.slice(record.indexOf("\t") + 1));
  }
  let flaggedFiles: readonly string[] | undefined;
  let trackedPaths: Set<string> | undefined;
  return {
    untracked: Array.from(untracked),
    flaggedFiles: () => (flaggedFiles ??= flaggedListed.map(toAbsolute)),
    stageSpecial: () => parseGitStageSpecialPaths(projectRoot, records, 2),
    trackedPaths: () => {
      if (trackedPaths) return trackedPaths;
      trackedPaths = new Set<string>();
      for (const record of records) {
        if (record && !record.startsWith("?")) trackedPaths.add(toAbsolute(record.slice(record.indexOf("\t") + 1)));
      }
      return trackedPaths;
    },
  };
}

/**
 * The tracked files flagged assume-unchanged or skip-worktree. A manifest records them beside the dirty files Git's diff
 * names. The update that writes the manifest has already listed them, with the untracked files, in its discovery
 * cache's listing, which is reused whichever ignore mode it used because the flagged files do not depend on it. A flag
 * set after that listing is not in the record: the next update verifies the files flagged then. One Git child lists
 * them only when the operation made no listing.
 */
export async function listFlaggedTrackedFiles(
  projectRoot: string,
  opts?: { gitAvailable?: boolean; discoveryCache?: GitDiscoveryCache },
): Promise<readonly string[]> {
  if (!(opts?.gitAvailable ?? true)) return [];
  const listed = await flaggedFilesOfCachedListing(projectRoot, opts?.discoveryCache);
  if (listed) return listed;
  const args = ["ls-files", "-v", "-z"];
  try {
    const stdout = await runGitCollectStdout(projectRoot, args);
    const toAbsolute = createGitListedPathResolver(projectRoot);
    const flagged = new Set<string>();
    for (const record of stdout.split("\0")) {
      if (isFlaggedTag(record.charAt(0))) flagged.add(toAbsolute(record.slice(2)));
    }
    return Array.from(flagged);
  } catch (error) {
    throw createGitError(projectRoot, args, error);
  }
}

/** The flagged files of a listing that read tracked entries, or undefined when the cache holds none (or a failed one). */
async function flaggedFilesOfCachedListing(
  projectRoot: string,
  cache: GitDiscoveryCache | undefined,
): Promise<readonly string[] | undefined> {
  if (!cache) return undefined;
  for (const respectGitignore of [true, false]) {
    const pending = cache.untrackedFiles.get(worktreeListingCacheKey(projectRoot, respectGitignore));
    const listing = await pending?.catch(() => undefined);
    if (listing?.flaggedFiles) return listing.flaggedFiles();
  }
  return undefined;
}

/**
 * Project file candidates of one initialized submodule, as cold discovery lists them: its tracked files (nested
 * submodules included) plus the untracked files of the submodule and of every nested submodule. The superproject's
 * own listings and diffs name only the submodule's gitlink.
 */
export async function listSubmoduleFiles(
  submoduleDir: string,
  opts: { respectGitignore: boolean; discoveryCache?: GitDiscoveryCache },
): Promise<string[]> {
  const [tracked, nestedDirectories] = await Promise.all([
    listTrackedFiles(submoduleDir, { recurseSubmodules: true }),
    listGitSubmoduleDirectories(submoduleDir, { recurse: true }),
  ]);
  const untracked = await Promise.all(
    [submoduleDir, ...nestedDirectories].map((directory) => listUntrackedFiles(directory, opts)),
  );
  return Array.from(new Set([...tracked, ...untracked.flat()]));
}

/**
 * Get unified diff text from Git.
 * - base/head: compares commits in the explicit range `${base}..${head ?? "HEAD"}`.
 *   WORKTREE compares base to the working tree, and STAGED/INDEX compares base to the index.
 * - changedSince: runs `git diff <rev>` (that revision vs current working tree/index).
 */
export async function getUnifiedDiff(
  projectRoot: string,
  opts: {
    changedSince?: string | undefined;
    base?: string | undefined;
    head?: string | undefined;
  },
): Promise<string> {
  let args = [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--find-renames",
    "--unified=0",
    "--no-color",
    "--diff-filter=ACDMRTUXB",
  ];
  if (opts.base) {
    const head = opts.head ?? "HEAD";
    args = gitDiffArgs(opts.base, head, ["--unified=0", "--no-color", "--diff-filter=ACDMRTUXB"]);
  } else if (opts.changedSince) {
    args.push("--end-of-options", assertSafeRevision(opts.changedSince, "changedSince"));
  } else {
    return "";
  }
  args.push("--");
  try {
    return await runGitCollectStdout(projectRoot, args);
  } catch (error) {
    throw createGitError(projectRoot, args, error);
  }
}

export function isGitTimeoutError(error: unknown): boolean {
  const detail = error instanceof Error ? error.message : stringifyUnknown(error);
  return /timed out after \d+ms/i.test(detail);
}

function createGitError(projectRoot: string, args: string[], error: unknown): Error {
  let detail = stringifyUnknown(error);
  if (
    typeof error === "object" &&
    error !== null &&
    "stderr" in error &&
    typeof error.stderr === "string" &&
    error.stderr.trim()
  ) {
    detail = error.stderr.trim();
  } else if (error instanceof Error && error.message) {
    detail = error.message;
  }
  return new Error(`git ${args.join(" ")} failed in ${projectRoot}: ${detail}`);
}
