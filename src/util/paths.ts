import fs, { type BigIntStats } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { errorMessage, isMissingPathError } from "./errors.js";
import type { probeRealpath } from "./fs-probe-cache.js";

declare const pathKind: unique symbol;
type PathOf<Kind extends string> = string & { readonly [pathKind]: Kind };

export type LogicalPath = PathOf<"logical">;
export type PhysicalPath = PathOf<"physical">;
export type FileKey = PathOf<"file-key">;
export type RelativeSpelling = PathOf<"relative-spelling">;
export type RelativeKey = PathOf<"relative-key">;

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function normalizePath(p: string): string {
  if (typeof p !== "string") return "";
  // Most paths are normalized already, and the search costs a fraction of the replacement.
  return p.includes("\\") ? p.replaceAll("\\", "/") : p;
}

export { directoryListingPath } from "./errors.js";

/**
 * Project files in listing order: ascending UTF-16 code units of the normalized path (the default string order, not a
 * locale order and not Git's UTF-8 byte order). Discovery, a full build, and an update all list files this way, so an
 * index holds its files in one order whether Git or a scan found them and whether a cache or a parse produced their
 * modules. The paths are normalized, as every discovery, manifest, and cache list holds them.
 */
export function sortProjectFiles(files: Iterable<string>): string[] {
  return Array.from(files).sort();
}

const PATH_CACHE_MAX_ENTRIES = 16_384;
const normalizedPathCache = new Map<string, string>();

function normalizeWindowsComparablePath(filePath: string): string {
  const cached = normalizedPathCache.get(filePath);
  if (cached !== undefined) return cached;
  const normalized = normalizePath(filePath).replace(
    /^([A-Za-z]):/,
    (_, driveLetter: string) => driveLetter.toUpperCase() + ":",
  );
  if (typeof filePath === "string") {
    if (normalizedPathCache.size >= PATH_CACHE_MAX_ENTRIES) normalizedPathCache.clear();
    normalizedPathCache.set(filePath, normalized);
  }
  return normalized;
}

/** Identity keys depend on the case mode; clear this cache if that mode changes. */
const fileIdentityKeyCache = new Map<string, string>();

const defaultCaseInsensitiveFileIdentity = process.platform === "win32" || process.platform === "darwin";
let caseInsensitiveFileIdentity = defaultCaseInsensitiveFileIdentity;
let fileIdentityCaseSensitivityFrozen = false;
let fileIdentityCaseSensitivityPinned = false;
let fileIdentityCaseSensitivityRoot: string | undefined;
const fileIdentityCaseSensitivityProbes = new Map<string, Promise<void>>();
let fileIdentityCaseSensitivityProbeGeneration = 0;
/**
 * Configures the assumed filesystem case sensitivity used by {@link fileIdentityKey}.
 * The first generated key or completed probe freezes the effective value; later
 * calls are ignored so one index cannot contain keys from mixed case modes.
 */
export function setFileIdentityCaseInsensitive(caseInsensitive: boolean): void {
  if (fileIdentityCaseSensitivityFrozen) return;
  caseInsensitiveFileIdentity = caseInsensitive;
  fileIdentityKeyCache.clear();
}

export function isFileIdentityCaseInsensitive(): boolean {
  return caseInsensitiveFileIdentity;
}

/**
 * Probes each indexed root and configures {@link fileIdentityKey} from the first
 * observed filesystem mode. A conflicting later root emits a process warning because
 * identity keys are process-global. Probe failures retain the platform default.
 */
export function initializeFileIdentityCaseSensitivity(projectRoot: string): Promise<void> {
  const resolvedRoot = path.resolve(projectRoot);
  const generation = fileIdentityCaseSensitivityProbeGeneration;
  let probe = fileIdentityCaseSensitivityProbes.get(resolvedRoot);
  if (!probe) {
    probe = probeFileIdentityCaseSensitivity(resolvedRoot, generation);
    fileIdentityCaseSensitivityProbes.set(resolvedRoot, probe);
  }
  return probe;
}

/**
 * Resets the process-global identity probe for tests that need to exercise both
 * filesystem case modes. Production code must configure identity once and never reset it.
 *
 * Passing an explicit mode pins it: the probe will not overwrite it with the host
 * filesystem's real behavior, so a test can exercise the case-sensitive branch on a
 * case-insensitive host. Calling with no argument restores probe-driven detection.
 */
export function resetFileIdentityCaseSensitivityForTests(caseInsensitive?: boolean): void {
  fileIdentityCaseSensitivityProbeGeneration += 1;
  fileIdentityCaseSensitivityProbes.clear();
  caseInsensitiveFileIdentity = caseInsensitive ?? defaultCaseInsensitiveFileIdentity;
  fileIdentityKeyCache.clear();
  fileIdentityCaseSensitivityFrozen = false;
  fileIdentityCaseSensitivityPinned = caseInsensitive !== undefined;
  fileIdentityCaseSensitivityRoot = undefined;
}

async function probeFileIdentityCaseSensitivity(resolvedRoot: string, generation: number): Promise<void> {
  let caseInsensitive = defaultCaseInsensitiveFileIdentity;
  try {
    const caseFlippedRoot = flipPathCharacterCase(resolvedRoot);
    if (caseFlippedRoot) {
      const rootStat = await fsp.stat(resolvedRoot);
      try {
        const caseFlippedStat = await fsp.stat(caseFlippedRoot);
        caseInsensitive = rootStat.dev === caseFlippedStat.dev && rootStat.ino === caseFlippedStat.ino;
      } catch (error) {
        if (isMissingPathError(error)) caseInsensitive = false;
      }
    }
  } catch {
    // Some filesystems cannot be probed. Keep the platform default.
  }
  if (generation !== fileIdentityCaseSensitivityProbeGeneration || fileIdentityCaseSensitivityPinned) return;
  if (fileIdentityCaseSensitivityFrozen) {
    if (caseInsensitive !== caseInsensitiveFileIdentity && fileIdentityCaseSensitivityRoot) {
      process.emitWarning(
        `Codegraph file identity uses ${fileIdentityCaseSensitivityRoot} as ${caseInsensitiveFileIdentity ? "case-insensitive" : "case-sensitive"}, but ${resolvedRoot} is ${caseInsensitive ? "case-insensitive" : "case-sensitive"}. Multiple filesystem case modes are not supported in one process.`,
        { code: "CODEGRAPH_FILE_IDENTITY_CASE_MODE_CONFLICT" },
      );
    }
    return;
  }
  caseInsensitiveFileIdentity = caseInsensitive;
  fileIdentityKeyCache.clear();
  fileIdentityCaseSensitivityFrozen = true;
  fileIdentityCaseSensitivityRoot = resolvedRoot;
}

function flipPathCharacterCase(filePath: string): string | null {
  const rootLength = path.parse(filePath).root.length;
  for (let index = filePath.length - 1; index >= rootLength; index -= 1) {
    const character = filePath[index];
    if (!character) continue;
    if (character >= "a" && character <= "z") {
      return `${filePath.slice(0, index)}${character.toUpperCase()}${filePath.slice(index + 1)}`;
    }
    if (character >= "A" && character <= "Z") {
      return `${filePath.slice(0, index)}${character.toLowerCase()}${filePath.slice(index + 1)}`;
    }
  }
  return null;
}

/**
 * Canonical comparison key for a file path.
 *
 * Use this for every map key, set membership test, dedup check, and path equality
 * comparison so one physical file can never be keyed two different ways (for example
 * `./Util` resolving beside a discovered `util.ts` on a case-insensitive volume).
 *
 * Never persist or display this value. Keep {@link normalizePath} output for storage,
 * serialized artifacts, and user-facing output.
 */
export function fileIdentityKey(filePath: string): string {
  fileIdentityCaseSensitivityFrozen = true;
  const cached = fileIdentityKeyCache.get(filePath);
  if (cached !== undefined) return cached;
  const normalized = normalizeWindowsComparablePath(filePath);
  const key = caseInsensitiveFileIdentity ? normalized.toLowerCase() : normalized;
  if (typeof filePath === "string") {
    if (fileIdentityKeyCache.size >= PATH_CACHE_MAX_ENTRIES) fileIdentityKeyCache.clear();
    fileIdentityKeyCache.set(filePath, key);
  }
  return key;
}

/** Home and filesystem roots are not implicit project-state anchors. */
export function isForbiddenAnchor(
  candidate: string,
  homedir: string = os.homedir(),
  caseInsensitive?: boolean,
): boolean {
  const resolved = path.resolve(candidate);
  const home = path.resolve(homedir);
  const filesystemRoot = path.parse(resolved).root;
  if (caseInsensitive === undefined) {
    return (
      fileIdentityKey(resolved) === fileIdentityKey(home) ||
      fileIdentityKey(resolved) === fileIdentityKey(filesystemRoot)
    );
  }
  // Discovery must compare paths without freezing the index's filesystem case mode.
  let candidateKey = normalizePath(resolved);
  let homeKey = normalizePath(home);
  let filesystemRootKey = normalizePath(filesystemRoot);
  if (caseInsensitive) {
    candidateKey = candidateKey.toLowerCase();
    homeKey = homeKey.toLowerCase();
    filesystemRootKey = filesystemRootKey.toLowerCase();
  }
  return candidateKey === homeKey || candidateKey === filesystemRootKey;
}

function isWindowsQualifiedAbsolutePath(filePath: string): boolean {
  const normalizedPath = normalizePath(filePath);
  return /^[A-Za-z]:\//.test(normalizedPath) || normalizedPath.startsWith("//");
}

function isPosixQualifiedAbsolutePath(filePath: string): boolean {
  const normalizedPath = normalizePath(filePath);
  return path.posix.isAbsolute(normalizedPath) && !isWindowsQualifiedAbsolutePath(normalizedPath);
}

export function isAbsoluteFilePath(filePath: string): boolean {
  return path.posix.isAbsolute(filePath) || path.win32.isAbsolute(filePath);
}

/**
 * Whether a relative path, as `path.relative` returns it, leaves the directory it is relative to:
 * its first segment is exactly `..`, or it is absolute (a path on another drive).
 * A child whose name only starts with dots, such as `..helpers`, stays inside.
 */
export function isOutsideRelativePath(relativePath: string): boolean {
  if (path.isAbsolute(relativePath)) return true;
  if (!relativePath.startsWith("..")) return false;
  if (relativePath.length === 2) return true;
  const separator = relativePath[2];
  return separator === "/" || separator === path.sep;
}

export function resolveFilePathFromRoot(projectRoot: string, filePath: string): string {
  if (isAbsoluteFilePath(filePath)) {
    return filePath;
  }
  if (isWindowsQualifiedAbsolutePath(projectRoot)) {
    return path.win32.resolve(projectRoot, filePath);
  }
  if (isPosixQualifiedAbsolutePath(projectRoot)) {
    return path.posix.resolve(normalizePath(projectRoot), normalizePath(filePath));
  }
  return path.resolve(projectRoot, filePath);
}

function resolveComparableProjectRoot(projectRoot: string): string {
  if (isAbsoluteFilePath(projectRoot)) {
    return projectRoot;
  }
  return path.resolve(projectRoot);
}

function isRelativeToRoot(normalizedRoot: string, normalizedFile: string): boolean {
  const rootIsWindowsPath = isWindowsQualifiedAbsolutePath(normalizedRoot);
  const fileIsWindowsPath = isWindowsQualifiedAbsolutePath(normalizedFile);
  const rootIsPosixPath = isPosixQualifiedAbsolutePath(normalizedRoot);
  const fileIsPosixPath = isPosixQualifiedAbsolutePath(normalizedFile);
  const comparableRoot = rootIsWindowsPath ? normalizeWindowsComparablePath(normalizedRoot) : normalizedRoot;
  const comparableFile = fileIsWindowsPath ? normalizeWindowsComparablePath(normalizedFile) : normalizedFile;

  if (rootIsWindowsPath && fileIsWindowsPath) {
    if (comparableFile === comparableRoot) {
      return true;
    }
    const relativePath = normalizePath(path.win32.relative(comparableRoot, comparableFile));
    const escapesRoot = relativePath === ".." || relativePath.startsWith("../");
    return !escapesRoot && !path.win32.isAbsolute(relativePath);
  }

  if (rootIsWindowsPath || fileIsWindowsPath) {
    return false;
  }

  if (rootIsPosixPath && fileIsPosixPath) {
    if (comparableFile === comparableRoot) {
      return true;
    }
    const relativePath = path.posix.relative(comparableRoot, comparableFile);
    const escapesRoot = relativePath === ".." || relativePath.startsWith("../");
    return !escapesRoot && !path.posix.isAbsolute(relativePath);
  }

  if (rootIsPosixPath || fileIsPosixPath) {
    return false;
  }

  if (comparableFile === comparableRoot) {
    return true;
  }
  const relativePath = normalizePath(path.relative(comparableRoot, comparableFile));
  const escapesRoot = relativePath === ".." || relativePath.startsWith("../");
  return !escapesRoot && !path.isAbsolute(relativePath);
}

/** An absolute root in `/` spelling that does not end in one: not a UNC path, a drive, or `/`, whose rules differ. */
const PLAIN_ABSOLUTE_ROOT = /^(?:[A-Za-z]:)?\/[^/\\](?:[^\\]*[^/\\])?$/u;

/**
 * The part of `filePath` below `projectRoot` where the file is spelled as the root, `/`, and a canonical relative path,
 * and undefined for any other spelling. Listings, manifests and cache rows spell their files this way, so the checks of
 * a whole project skip the full comparison, which costs a few microseconds for each file.
 */
export function relativeAsSpelled(projectRoot: string, filePath: string): string | undefined {
  if (!filePath.startsWith(projectRoot) || filePath[projectRoot.length] !== "/") return undefined;
  const relativePath = filePath.slice(projectRoot.length + 1);
  return isCanonicalRelativePath(relativePath) && PLAIN_ABSOLUTE_ROOT.test(projectRoot) ? relativePath : undefined;
}

export function isFilePathWithinRoot(
  projectRoot: string,
  filePath: string,
  realpathMemo?: Map<string, string>,
): boolean {
  if (relativeAsSpelled(projectRoot, filePath) !== undefined) return true;
  const normalizedRoot = normalizePath(resolveComparableProjectRoot(projectRoot));
  const normalizedFile = normalizePath(resolveFilePathFromRoot(normalizedRoot, filePath));
  if (isRelativeToRoot(normalizedRoot, normalizedFile)) return true;
  return windowsAliasRelativePath(normalizedRoot, normalizedFile, realpathMemo) !== null;
}

export function assertFilePathWithinRoot(projectRoot: string, filePath: string, label: string = "File"): string {
  if (relativeAsSpelled(projectRoot, filePath) !== undefined) return filePath;
  const normalizedRoot = normalizePath(resolveComparableProjectRoot(projectRoot));
  const normalizedFile = normalizePath(resolveFilePathFromRoot(normalizedRoot, filePath));
  if (!isFilePathWithinRoot(normalizedRoot, normalizedFile)) {
    throw new Error(`${label} is outside project root: ${normalizedFile} (root: ${normalizedRoot})`);
  }
  return normalizedFile;
}

export type FilePathWithinRootResult =
  | { status: "ok"; file: string }
  | { status: "error"; reason: "outside_project_root"; error: string };

export function resolveFilePathWithinRoot(
  projectRoot: string,
  filePath: string,
  label?: string,
): FilePathWithinRootResult {
  try {
    return { status: "ok", file: assertFilePathWithinRoot(projectRoot, filePath, label) };
  } catch (error) {
    return {
      status: "error",
      reason: "outside_project_root",
      error: errorMessage(error),
    };
  }
}

export function toProjectRelativePath(
  projectRoot: string,
  filePath: string,
  realpathMemo?: Map<string, string>,
): string | null {
  const spelled = relativeAsSpelled(projectRoot, filePath);
  if (spelled !== undefined) return spelled;
  const normalizedRoot = normalizePath(resolveComparableProjectRoot(projectRoot));
  const normalizedFile = normalizePath(resolveFilePathFromRoot(normalizedRoot, filePath));
  if (isRelativeToRoot(normalizedRoot, normalizedFile)) {
    if (isWindowsQualifiedAbsolutePath(normalizedRoot) && isWindowsQualifiedAbsolutePath(normalizedFile)) {
      const comparableRoot = normalizeWindowsComparablePath(normalizedRoot);
      const comparableFile = normalizeWindowsComparablePath(normalizedFile);
      return normalizePath(path.win32.relative(comparableRoot, comparableFile));
    }
    if (isPosixQualifiedAbsolutePath(normalizedRoot) && isPosixQualifiedAbsolutePath(normalizedFile)) {
      return path.posix.relative(normalizedRoot, normalizedFile);
    }
    return normalizePath(path.relative(normalizedRoot, normalizedFile));
  }
  return windowsAliasRelativePath(normalizedRoot, normalizedFile, realpathMemo);
}

function resolveWindowsRealpath(filePath: string, realpathMemo?: Map<string, string>): string {
  if (!realpathMemo) return fs.realpathSync.native(filePath);
  const key = fileIdentityKey(filePath);
  const cached = realpathMemo.get(key);
  if (cached !== undefined) return cached;
  const resolved = fs.realpathSync.native(filePath);
  realpathMemo.set(key, resolved);
  return resolved;
}

function windowsAliasRelativePath(
  normalizedRoot: string,
  normalizedFile: string,
  realpathMemo?: Map<string, string>,
): string | null {
  if (process.platform !== "win32") return null;
  if (!isWindowsQualifiedAbsolutePath(normalizedRoot) || !isWindowsQualifiedAbsolutePath(normalizedFile)) {
    return null;
  }
  try {
    const realRoot = resolveWindowsRealpath(normalizedRoot, realpathMemo);
    const realFile = resolveWindowsRealpath(normalizedFile, realpathMemo);
    const directRelativePath = normalizePath(path.win32.relative(realRoot, realFile));
    const escapesRoot = directRelativePath === ".." || directRelativePath.startsWith("../");
    if (!escapesRoot && !path.win32.isAbsolute(directRelativePath)) {
      return normalizePath(directRelativePath);
    }

    // realpathSync.native resolves every path component. When both realpaths have the
    // same filesystem identity as the inputs, neither path contains a reparse point.
    // The lexical non-membership that reached this code is then authoritative, so the
    // ancestor stat walk cannot discover a hidden containment.
    const rootHasNoReparsePoint = fileIdentityKey(realRoot) === fileIdentityKey(normalizedRoot);
    const fileHasNoReparsePoint = fileIdentityKey(realFile) === fileIdentityKey(normalizedFile);
    if (rootHasNoReparsePoint && fileHasNoReparsePoint) {
      return null;
    }

    const rootStat = fs.statSync(realRoot, { bigint: true });
    let ancestorPath = realFile;
    while (true) {
      const ancestorStat = fs.statSync(ancestorPath, { bigint: true });
      if (sameWindowsDirectoryIdentity(rootStat, ancestorStat)) {
        return normalizePath(path.win32.relative(ancestorPath, realFile));
      }
      const parentPath = path.dirname(ancestorPath);
      if (parentPath === ancestorPath) return null;
      ancestorPath = parentPath;
    }
  } catch {
    return null;
  }
}

function sameWindowsDirectoryIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.ino !== 0n && left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

export function toProjectDisplayPath(projectRoot: string | undefined, filePath: string): string {
  if (!projectRoot) return normalizePath(filePath);
  return toProjectRelativePath(projectRoot, filePath) ?? normalizePath(filePath);
}

/** Resolve an exact filesystem spelling without caching the result or changing filesystem errors. */
export function resolvePhysicalPath(filePath: string): Promise<PhysicalPath> {
  return fsp.realpath(filePath) as Promise<PhysicalPath>;
}

class OperationPaths {
  readonly logicalRoot: LogicalPath;
  private readonly root: string;
  private physicalRoot: Promise<PhysicalPath> | undefined;
  readonly initializeIdentity = initializeFileIdentityCaseSensitivity;
  readonly fileKey = fileIdentityKey as (filePath: string) => FileKey;

  /** A lookup key within the scope that produced `relative`, not a persisted spelling. */
  memberKey(relative: RelativeSpelling): RelativeKey {
    return fileIdentityKey(relative) as RelativeKey;
  }

  constructor(projectRoot: string) {
    this.root = path.resolve(projectRoot);
    this.logicalRoot = normalizePath(resolveComparableProjectRoot(projectRoot)) as LogicalPath;
  }

  /** The real path of `filePath`. The project root's is resolved once per operation. */
  physical(filePath: string): Promise<PhysicalPath> {
    if (path.resolve(filePath) !== this.root) return resolvePhysicalPath(filePath);
    return (this.physicalRoot ??= resolvePhysicalPath(filePath));
  }

  get caseInsensitive(): boolean {
    return isFileIdentityCaseInsensitive();
  }

  logical(filePath: string): LogicalPath {
    return normalizePath(resolveFilePathFromRoot(this.logicalRoot, filePath)) as LogicalPath;
  }

  display(filePath: LogicalPath): string {
    return toProjectDisplayPath(this.logicalRoot, filePath);
  }

  /** The scope's spelling: an empty string for its root and `null` outside it. */
  relative(filePath: string, scope: string = this.logicalRoot): RelativeSpelling | null {
    return toProjectRelativePath(scope, filePath) as RelativeSpelling | null;
  }
}

/** One operation's path domains. Case mode and path conversion keep the legacy helper rules. */
export type PathContext = Readonly<OperationPaths>;

/** Creating a context does not probe the filesystem or freeze the case mode. */
export function createPathContext(projectRoot: string): PathContext {
  return new OperationPaths(projectRoot);
}

/**
 * Matches a relative path that is not canonical: empty, rooted, drive-qualified, holding a backslash or NUL, or
 * with an empty, `.` or `..` segment or a trailing separator.
 */
const NON_CANONICAL_RELATIVE_PATH = /^$|^[\\/]|^[A-Za-z]:|[\\\0]|\/\/|\/$|(?:^|\/)\.\.?(?:\/|$)/u;

/**
 * Whether `candidate` is a canonical relative path: `/`-separated, with no empty, `.` or `..` segment, no trailing
 * separator, and no root or drive prefix. Git lists its paths this way, and the manifest records them this way.
 */
export function isCanonicalRelativePath(candidate: string): boolean {
  return !NON_CANONICAL_RELATIVE_PATH.test(candidate);
}

export type RootPathMapper = {
  /** `normalizePath(path.resolve(root, relativePath))`; an absolute `relativePath` is only normalized. */
  toAbsolute: (relativePath: string) => string;
  /** The `/`-separated path of a normalized absolute path relative to the root, or `.` for the root itself. */
  toRelative: (absolutePath: string) => string;
};

const IS_WINDOWS = process.platform === "win32";

/**
 * `normalizePath(path.resolve(file))`. A path that is spelled like that already, as listings spell theirs, comes back
 * as it is, so that a question about each file of a project makes no copy of its path.
 */
export function resolvedPath(file: string): string {
  const isAbsolute = IS_WINDOWS ? /^[A-Za-z]:\//u.test(file) : file.startsWith("/");
  if (isAbsolute && isCanonicalRelativePath(file.slice(IS_WINDOWS ? 3 : 1))) return file;
  return normalizePath(path.resolve(file));
}

/**
 * Converts many paths under one root, which `path.resolve` and `path.relative` do at about a microsecond each: a list
 * of every flagged file in a sparse checkout is large enough for that to show. A canonical relative path joins the
 * root's prefix, which resolves to the same string; any other path takes the full resolution.
 */
export function createRootPathMapper(root: string): RootPathMapper {
  const resolvedRoot = normalizePath(path.resolve(root));
  const prefix = resolvedRoot.endsWith("/") ? resolvedRoot : `${resolvedRoot}/`;
  return {
    toAbsolute: (relativePath) => {
      if (isCanonicalRelativePath(relativePath)) return prefix + relativePath;
      return normalizePath(path.isAbsolute(relativePath) ? relativePath : path.resolve(root, relativePath));
    },
    toRelative: (absolutePath) => {
      if (absolutePath.startsWith(prefix)) return absolutePath.slice(prefix.length);
      return normalizePath(path.relative(resolvedRoot, absolutePath)) || ".";
    },
  };
}

/** Rebase absolute paths within a known scope without resolving files or folding their spelling. */
export function createRootPathRebaser(fromRoot: string, toRoot: string): (file: string) => string {
  const from = createRootPathMapper(fromRoot);
  const to = createRootPathMapper(toRoot);
  return (file) => {
    const relative = from.toRelative(file);
    return relative === "." || isCanonicalRelativePath(relative) ? to.toAbsolute(relative) : file;
  };
}

export function normalizeResolutionHints(hints?: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const hint of hints ?? []) {
    const normalized = hint.replace(/\\/g, "/").trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, "");
}

export async function readUtf8WithoutBom(filePath: string): Promise<string> {
  return stripBom(await fsp.readFile(filePath, "utf8"));
}

let loadedProbeRealpath: typeof probeRealpath | undefined;

/**
 * The probe cache loads with the first physical check. A static import would put it in the startup module budget of
 * `doctor`, which loads this module but never checks a physical path (`tests/cli-startup-eager-modules.test.ts`).
 */
async function loadProbeRealpath(): Promise<typeof probeRealpath> {
  loadedProbeRealpath ??= (await import("./fs-probe-cache.js")).probeRealpath;
  return loadedProbeRealpath;
}

export async function isPhysicalPathWithinRoot(projectRoot: string, filePath: string): Promise<boolean> {
  if (!isFilePathWithinRoot(projectRoot, filePath)) return false;
  const realpathOf = await loadProbeRealpath();
  try {
    const realRoot = await realpathOf(projectRoot);
    if (realRoot === null) return false;
    const realCandidate = await realpathOf(filePath);
    if (realCandidate === null) return false;
    return isFilePathWithinRoot(realRoot, realCandidate);
  } catch {
    return false;
  }
}

/** The directories of some files and those around them, up to `root`. All of them are normalized absolute paths. */
export function directoriesAround(root: string, files: Iterable<string>): Set<string> {
  const directories = new Set<string>();
  for (const file of files) {
    let directory = path.posix.dirname(file);
    while (directory.length >= root.length && !directories.has(directory)) {
      directories.add(directory);
      directory = path.posix.dirname(directory);
    }
  }
  return directories;
}

export async function confineResolvedPath(
  projectRoot: string,
  filePath: string | null | undefined,
): Promise<string | null> {
  if (!filePath) return null;
  const resolved = path.resolve(filePath);
  if (!(await isPhysicalPathWithinRoot(projectRoot, resolved))) return null;
  return filePath;
}
