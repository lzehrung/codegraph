import { constants as fsConstants, type BigIntStats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";

import { isMissingPathError } from "./errors.js";
import { isFilePathWithinRoot, normalizePath, toProjectRelativePath } from "./paths.js";

/** A project path that lies outside the root it must stay under; the message names the path and the root. */
export class OutsideProjectRootError extends Error {
  override name = "OutsideProjectRootError";
}

export type ConfinedReadableFile = {
  handle: FileHandle;
  realPath: string;
  displayPath: string;
  size: number;
};

type ConfinedFileTestHook = (realPath: string) => void | Promise<void>;
type PreOpenStat = {
  /** Which pre-open call produced the stat, so a mismatch names the API that disagreed. */
  source: "stat" | "lstat";
  stat: BigIntStats;
};
type PreparedReadableFile = {
  displayPath: string;
  expectedStats: readonly PreOpenStat[];
  realPath: string;
};

let afterConfinedPathVerifiedForTests: ConfinedFileTestHook | undefined;

/**
 * Test-only seam after the trusted file identity is captured and before the descriptor opens.
 * Production code must leave this unset.
 */
export function setAfterConfinedPathVerifiedForTests(hook: ConfinedFileTestHook | undefined): void {
  afterConfinedPathVerifiedForTests = hook;
}

export async function resolveReadableFile(
  realRoot: string,
  root: string,
  filePath: string,
): Promise<PreparedReadableFile> {
  const candidatePath = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(root, filePath);
  assertCandidatePathWithinRoot(realRoot, root, candidatePath, "File");
  const candidateStat = await fs.stat(candidatePath, { bigint: true });
  assertRegularFileStat(candidateStat, candidatePath);
  const realPath = await assertRealPathCandidateWithinRoot(realRoot, candidatePath, "File");
  const expectedStat = await fs.lstat(realPath, { bigint: true });
  assertRegularFileStat(expectedStat, realPath);
  const displayPath =
    toProjectRelativePath(root, candidatePath) ?? toProjectRelativePath(realRoot, realPath) ?? normalizePath(realPath);
  return {
    realPath,
    displayPath,
    expectedStats: [
      { source: "stat", stat: candidateStat },
      { source: "lstat", stat: expectedStat },
    ],
  };
}

/**
 * Resolve a project path, open it, and verify the opened descriptor before any read.
 *
 * Flow: capture the lexical file identity (following any alias) -> realpath confinement -> capture
 * the resolved regular file identity -> optional test hook -> open the realpath'd target -> `fstat`
 * on that descriptor -> compare it to every pre-open identity -> callers read only through the
 * returned handle (never re-resolve the path string).
 *
 * POSIX: open uses `O_RDONLY | O_NOFOLLOW` so a leaf symlink swap fails the open with ELOOP.
 * win32: Node's `fs.open` has no portable `O_NOFOLLOW` (`fs.constants.O_NOFOLLOW` is absent).
 * Guarantee there is post-open identity: `fstat.ino` and the creation time must match every
 * pre-open identity, so a swap to another file fails the open. `dev` is compared as well when both
 * sides expose it, except where {@link windowsPathStatDevIsUnreliable} says the path-based stat
 * reports a wrong one. Without `dev`, `ino` is what stops a cross-volume junction swap. The creation
 * time only covers an accidental file-ID collision between volumes, because whoever owns a file can
 * set its creation time.
 *
 * In-root symlinks still work: confinement realpaths them first, then the open targets the
 * resolved regular file inside the root, not the symlink leaf.
 *
 * A pre-existing in-root hard link remains indistinguishable from one whose other directory entry
 * is outside the root. Pathname confinement proves the opened descriptor, not hard-link provenance.
 */
export async function openConfinedReadableFile(
  realRoot: string,
  root: string,
  filePath: string,
): Promise<ConfinedReadableFile> {
  const { realPath, displayPath, expectedStats } = await resolveReadableFile(realRoot, root, filePath);
  if (afterConfinedPathVerifiedForTests) {
    await afterConfinedPathVerifiedForTests(realPath);
  }
  const { handle, size } = await openVerifiedRegularFile(realPath, expectedStats);
  return { handle, realPath, displayPath, size };
}
export async function readConfinedUtf8File(realRoot: string, root: string, filePath: string): Promise<string> {
  return (await readConfinedUtf8FileWithSize(realRoot, root, filePath)).source;
}

/**
 * Like {@link readConfinedUtf8File}, with the byte length of the file as read. The decoded text cannot give it back:
 * a byte sequence that is not UTF-8 decodes to replacement characters of another length.
 */
export async function readConfinedUtf8FileWithSize(
  realRoot: string,
  root: string,
  filePath: string,
): Promise<{ source: string; size: number }> {
  const confined = await openConfinedReadableFile(realRoot, root, filePath);
  try {
    const bytes = await confined.handle.readFile();
    return { source: bytes.toString("utf8"), size: bytes.length };
  } finally {
    await confined.handle.close();
  }
}

export async function resolveProjectFile(realRoot: string, root: string, filePath: string): Promise<string> {
  const candidatePath = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(root, filePath);
  assertCandidatePathWithinRoot(realRoot, root, candidatePath, "File");
  const realPath = await assertRealPathCandidateWithinRoot(realRoot, candidatePath, "File");
  const lexicalRelativePath = toProjectRelativePath(root, candidatePath);
  if (lexicalRelativePath) return normalizePath(path.resolve(root, lexicalRelativePath));
  const realRelativePath = toProjectRelativePath(realRoot, realPath);
  if (realRelativePath) return normalizePath(path.resolve(root, realRelativePath));
  throw new OutsideProjectRootError(
    `File is outside project root: ${normalizePath(realPath)} (root: ${normalizePath(realRoot)})`,
  );
}

/**
 * The `/`-separated path of `filePath` relative to `root`, without touching the file: a path under `root`, or under
 * `realRoot` when it spells the root's real location. Throws `OutsideProjectRootError` for any other path, and an
 * error for the root itself, which names no file.
 */
export function projectRelativePathWithinRoot(realRoot: string, root: string, filePath: string): string {
  const candidatePath = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(root, filePath);
  const relativePath = toProjectRelativePath(root, candidatePath) ?? toProjectRelativePath(realRoot, candidatePath);
  if (relativePath === null) {
    throw new OutsideProjectRootError(
      `File is outside project root: ${normalizePath(candidatePath)} (root: ${normalizePath(root)})`,
    );
  }
  if (!relativePath) throw new Error(`File names the project root, not a file under it: ${normalizePath(root)}`);
  return relativePath;
}

function assertCandidatePathWithinRoot(realRoot: string, root: string, candidatePath: string, label: string): void {
  if (isFilePathWithinRoot(root, candidatePath) || isFilePathWithinRoot(realRoot, candidatePath)) return;
  throw new OutsideProjectRootError(
    `${label} is outside project root: ${normalizePath(candidatePath)} (root: ${normalizePath(root)})`,
  );
}

export async function assertRealPathCandidateWithinRoot(
  realRoot: string,
  filePath: string,
  label: string,
): Promise<string> {
  const existingPath = await findNearestExistingPath(filePath);
  const realExistingPath = await fs.realpath(existingPath);
  const relativeSuffix = path.relative(existingPath, filePath);
  const realTargetPath = path.resolve(realExistingPath, relativeSuffix);
  if (!isFilePathWithinRoot(realRoot, realTargetPath)) {
    throw new OutsideProjectRootError(
      `${label} is outside project root: ${normalizePath(realTargetPath)} (root: ${normalizePath(realRoot)})`,
    );
  }
  const finalRealPath = await fs.realpath(filePath);
  if (!isFilePathWithinRoot(realRoot, finalRealPath)) {
    throw new OutsideProjectRootError(
      `${label} is outside project root: ${normalizePath(finalRealPath)} (root: ${normalizePath(realRoot)})`,
    );
  }
  return finalRealPath;
}

/**
 * `assertRealPathCandidateWithinRoot` for many files; one that does not exist passes. A file that is no link lies inside
 * the root exactly when its directory does. So one real path per directory and one `lstat` per file answer for all but
 * links, missing files, and files in a directory outside the root.
 */
export async function assertRealPathCandidatesWithinRoot(
  realRoot: string,
  files: readonly string[],
  label: string,
): Promise<void> {
  const insideByDirectory = new Map<string, Promise<boolean>>();
  const isDirectoryInside = (directory: string): Promise<boolean> => {
    // Another spelling of a directory only resolves it once more.
    let inside = insideByDirectory.get(directory);
    if (!inside) {
      // path-identity: physical -- Confinement compares where the directory really is.
      inside = fs.realpath(directory).then(
        (realDirectory) => isFilePathWithinRoot(realRoot, realDirectory),
        () => false,
      );
      insideByDirectory.set(directory, inside);
    }
    return inside;
  };
  await Promise.all(
    files.map(async (file) => {
      const [stat, inside] = await Promise.all([
        fs.lstat(file).catch(() => undefined),
        isDirectoryInside(path.dirname(file)),
      ]);
      if (inside && stat && !stat.isSymbolicLink()) return;
      try {
        await assertRealPathCandidateWithinRoot(realRoot, file, label);
      } catch (error) {
        if (!isMissingPathError(error)) throw error;
      }
    }),
  );
}

export async function findNearestExistingPath(filePath: string): Promise<string> {
  let current = filePath;
  while (current !== path.dirname(current)) {
    try {
      await fs.stat(current);
      return current;
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      current = path.dirname(current);
    }
  }
  return current;
}

async function openVerifiedRegularFile(
  realPath: string,
  expectedStats: readonly PreOpenStat[],
): Promise<{ handle: FileHandle; size: number }> {
  // O_NONBLOCK guards against a verified regular file being swapped for a FIFO before this open:
  // without it, opening a FIFO for O_RDONLY blocks until a writer connects, hanging the caller
  // before the fstat() below can reject the non-regular target. POSIX ignores O_NONBLOCK on
  // regular files, so normal reads through the returned handle are unaffected.
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let handle: FileHandle;
  try {
    handle = await fs.open(realPath, openFlags);
  } catch (error) {
    throw rewriteNoFollowOpenError(error, realPath);
  }

  try {
    const postStat = await handle.stat({ bigint: true });
    assertRegularFileStat(postStat, realPath);
    for (const expected of expectedStats) {
      if (sameFileIdentity(expected.stat, postStat)) continue;
      const differing = differingIdentityFields(expected.stat, postStat);
      throw new Error(
        `File changed between verification and open: ${normalizePath(realPath)} (possible path confinement race; ` +
          `${differing.join(", ")} changed: ${describeIdentity(expected.source, expected.stat)} vs ` +
          `${describeIdentity("fstat", postStat)})`,
      );
    }
    return { handle, size: Number(postStat.size) };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

type FileIdentity = Pick<BigIntStats, "dev" | "ino" | "birthtimeNs">;
type IdentityField = keyof FileIdentity;

/**
 * Whether a path-based `stat`/`lstat` reports a `dev` that cannot be compared with the one of an
 * opened descriptor. libuv 1.49.0 through 1.50.0 (Node 22.12 through 22.16, Node 23.1 through 23.11,
 * and Node 24.0 and 24.1) answer a Windows path-based stat through `GetFileInformationByName` but
 * declare `FILE_STAT_BASIC_INFORMATION` with `FileId128` before `VolumeSerialNumber`, so the `dev`
 * they report is the high half of the 128-bit file ID. NTFS IDs fit in 64 bits, so that reads as 0
 * and is already treated as unknown. ReFS, including a Dev Drive, has 128-bit IDs and reports a
 * nonzero number that is not the volume serial of the descriptor. libuv 1.51.0 declares the
 * structure correctly. `ino` and the creation time come from the right fields in every version.
 *
 * The gate goes by libuv version, not by whether the misread happens. On a Windows build without
 * `GetFileInformationByName`, libuv 1.49 and 1.50 fall back to a handle-based path stat whose `dev`
 * is correct, and the gate drops that comparison too. What remains is `ino` and the creation time.
 */
export function windowsPathStatDevIsUnreliable(platform: NodeJS.Platform, libuvVersion: string | undefined): boolean {
  if (platform !== "win32") return false;
  const version = /^(\d+)\.(\d+)\./.exec(libuvVersion ?? "");
  if (!version) return false;
  const [major, minor] = [Number(version[1]), Number(version[2])];
  return major === 1 && minor >= 49 && minor < 51;
}

const PATH_STAT_DEV_IS_UNRELIABLE = windowsPathStatDevIsUnreliable(process.platform, process.versions.uv);

/**
 * Whether the opened descriptor is the file that a path-based stat described before the open. `ino`
 * must match, and so must the creation time (nanosecond precision): an unlink and recreate on the
 * same filesystem can reuse an inode, and no descriptor is held open across the pre-open checks to
 * pin identity, so ino/dev equality alone cannot prove it is the same file. A `dev` that either side
 * leaves at 0 is unknown, and a `dev` from a path-based stat that `pathStatDevIsUnreliable` flags is
 * not compared.
 */
export function sameFileIdentity(
  preStat: FileIdentity,
  postStat: FileIdentity,
  pathStatDevIsUnreliable: boolean = PATH_STAT_DEV_IS_UNRELIABLE,
): boolean {
  if (preStat.ino !== postStat.ino) return false;
  if (preStat.birthtimeNs !== postStat.birthtimeNs) return false;
  return !deviceDiffers(preStat, postStat, pathStatDevIsUnreliable);
}

/** The fields that make {@link sameFileIdentity} false, for the error of a rejected open. */
export function differingIdentityFields(
  preStat: FileIdentity,
  postStat: FileIdentity,
  pathStatDevIsUnreliable: boolean = PATH_STAT_DEV_IS_UNRELIABLE,
): IdentityField[] {
  const differing: IdentityField[] = [];
  if (preStat.ino !== postStat.ino) differing.push("ino");
  if (preStat.birthtimeNs !== postStat.birthtimeNs) differing.push("birthtimeNs");
  if (deviceDiffers(preStat, postStat, pathStatDevIsUnreliable)) differing.push("dev");
  return differing;
}

function deviceDiffers(preStat: FileIdentity, postStat: FileIdentity, pathStatDevIsUnreliable: boolean): boolean {
  const bothExposeDev = preStat.dev !== 0n && postStat.dev !== 0n;
  const devIsComparable = bothExposeDev && !pathStatDevIsUnreliable;
  return devIsComparable && preStat.dev !== postStat.dev;
}

function describeIdentity(source: string, identity: FileIdentity): string {
  return `${source} {dev=${identity.dev} ino=${identity.ino} birthtimeNs=${identity.birthtimeNs}}`;
}

function assertRegularFileStat(stat: BigIntStats, filePath: string): void {
  if (stat.isFile()) return;
  throw new Error(`Confined file target is not a file: ${normalizePath(filePath)}`);
}

function rewriteNoFollowOpenError(error: unknown, filePath: string): Error {
  if (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ELOOP" || error.code === "EMLINK" || error.code === "EINVAL")
  ) {
    return new Error(
      `File changed between verification and open: ${normalizePath(filePath)} (possible path confinement race)`,
    );
  }
  if (error instanceof Error) return error;
  return new Error(String(error));
}
