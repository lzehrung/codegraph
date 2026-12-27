import fsp from "node:fs/promises";
import path from "node:path";
import { languageExtensionPatterns, type LanguageExtensionMap } from "../languages.js";
import {
  configHashChanged,
  diffBuildOptions,
  gitSignatureBlobId,
  loadManifest,
  sanitizeManifestEntriesForRoot,
  sanitizeManifestTransientFilesForRoot,
  type FileSignature,
  type IndexManifest,
  type ManifestFileEntry,
} from "./build-cache.js";
import { computeConfigHash } from "./build-cache/manifest.js";
import type { BuildOptions, IncrementalBuildOptions } from "./types.js";
import {
  getGitRepositoryRoot,
  isGitProjectRootIgnored,
  listChangedFileEntries,
  listGitIndexedBlobs,
  listGitSubmoduleDirectories,
  listSubmoduleFiles,
  listUntrackedAndFlaggedFiles,
  type GitChangedEntries,
} from "../util/git.js";
import { errorMessage, isMissingPathError } from "../util/errors.js";
import { IMPORT_RESOLUTION_ROWS, type ExternalSpecifierSeparator } from "./import-resolution-tables.js";
import { fileIdentityKey, isFileIdentityCaseInsensitive, normalizePath, pathExists } from "../util/paths.js";
import { mapLimit } from "../util/concurrency.js";
import {
  DEFAULT_RESOLUTION_EXTENSIONS,
  DIRECTORY_INDEX_STEM,
  stripKnownResolutionExtension,
} from "../util/resolution-candidates.js";
import { stripSpecifierFragmentAndQuery } from "../util/specifiers.js";
import {
  couldBeDirectorySymlink,
  createDiscoveredFileMatcher,
  createProjectDiscoveryContext,
  discoveryListsThroughGit,
  filterDiscoveredProjectFileCandidates,
  findJunctionsAbove,
  findSharedConfigHash,
  listProjectFilesWithGitCandidates,
  DEFAULT_PROJECT_PATTERNS,
  type ProjectFileDiscoveryOptions,
  type ProjectDiscoveryContext,
  type SymlinkTarget,
} from "../util/project-files.js";

export type IncrementalGitDiffOptions = {
  base?: string;
  head?: string;
  changedSince?: string;
};

export type TrackedManifestFilePlan = {
  trackedFileList: string[];
  trackedFiles: Set<string>;
  deletedTrackedFiles: Set<string>;
  /** The files that still exist and carry no Git signature: Git did not track them when they were indexed. */
  unsignedFiles: string[];
};

/** Bound concurrent existence probes so warm builds don't stall the event loop. */
export const PATH_EXISTS_PROBE_CONCURRENCY = 64;

/**
 * Probe unique paths once with bounded concurrency. Scaling: O(unique paths)
 * syscalls instead of O(call sites × paths).
 */
export async function probePathExistence(
  paths: readonly string[],
  concurrency: number = PATH_EXISTS_PROBE_CONCURRENCY,
): Promise<Map<string, boolean>> {
  const uniquePaths = Array.from(new Set(paths));
  const results = await mapLimit(uniquePaths, concurrency, async (filePath) => {
    return [filePath, await pathExists(filePath)] as const;
  });
  return new Map(results);
}

/** A path's stat, as far as discovery and freshness compare it. */
export type PathStat = { mtimeMs: number; ctimeMs: number; size: number; isFile: boolean };

/** Stats by probed spelling: null where nothing is, undefined where something is that cannot be read. */
export type PathStats = ReadonlyMap<string, PathStat | null | undefined>;

async function statPath(filePath: string): Promise<PathStat | null | undefined> {
  try {
    const stat = await fsp.stat(filePath);
    return { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, isFile: stat.isFile() };
  } catch (error) {
    return isMissingPathError(error) || !(await pathExists(filePath)) ? null : undefined;
  }
}

async function statPaths(paths: readonly string[]): Promise<Map<string, PathStat | null | undefined>> {
  // path-identity: spelling -- Callers look an answer up under the spelling they asked about.
  const uniquePaths = Array.from(new Set(paths));
  const probe = async (filePath: string) => [filePath, await statPath(filePath)] as const;
  return new Map(await mapLimit(uniquePaths, PATH_EXISTS_PROBE_CONCURRENCY, probe));
}

/** A file's stat as the start of a manifest entry's `sig`: `${mtimeMs}:${size}`. */
function statSignature(stat: { mtimeMs: number; size: number }): string {
  return `${stat.mtimeMs}:${stat.size}`;
}

/** Whether a manifest entry's `sig` starts with `signature`: a strict signature appends the content hash. */
function matchesStatSignature(sig: string, signature: string): boolean {
  return sig === signature || sig.startsWith(`${signature}:`);
}

function mappedPathObservation(
  observations: ReadonlyMap<string, string | null> | undefined,
  file: string,
): string | null | undefined {
  // path-identity: spelling -- Reuse the probe only for the exact path that Git listed.
  return observations?.get(file);
}

/**
 * The stat signature (`${mtimeMs}:${size}`) of each unique path, read once with bounded concurrency; a path that cannot
 * be read maps to null. One stat tells a caller that holds a manifest whether a path exists and whether it still
 * matches the manifest (`findStaleOrUnseenManifestFiles`), where an existence probe and a later stat are two requests.
 */
export async function probePathSignatures(
  paths: readonly string[],
  concurrency: number = PATH_EXISTS_PROBE_CONCURRENCY,
  presentMapped?: ReadonlyMap<string, string | null>,
): Promise<Map<string, string | null>> {
  const uniquePaths = Array.from(new Set(paths));
  const results = await mapLimit(uniquePaths, concurrency, async (filePath) => {
    const observed = mappedPathObservation(presentMapped, filePath);
    if (observed) return [filePath, observed] as const;
    try {
      return [filePath, statSignature(await fsp.stat(filePath))] as const;
    } catch {
      return [filePath, null] as const;
    }
  });
  return new Map<string, string | null>(results);
}

export function isMissingGitRevisionError(error: unknown): boolean {
  const message = errorMessage(error);
  return (
    message.includes("Invalid revision range") ||
    message.includes("bad revision") ||
    // A single-revision diff against WORKTREE (git diff --end-of-options <base>) reports
    // a missing base commit as "bad object", not "bad revision" (that phrasing is
    // specific to two-dot/three-dot range syntax); both mean the same thing here.
    message.includes("bad object") ||
    message.includes("unknown revision") ||
    message.includes("ambiguous argument")
  );
}

export function buildIncrementalGitDiffOptions(opts: IncrementalBuildOptions | undefined): IncrementalGitDiffOptions {
  const gitOpts: IncrementalGitDiffOptions = {};
  if (opts?.gitBase) gitOpts.base = opts.gitBase;
  if (opts?.gitHead) gitOpts.head = opts.gitHead;
  if (!opts?.gitBase && opts?.changedSince) gitOpts.changedSince = opts.changedSince;
  return gitOpts;
}

/** Splits the manifest's files by whether they still exist: as `stats` found them, or by one probe each. */
export async function partitionTrackedManifestFiles(
  trackedEntries: Record<string, ManifestFileEntry>,
  stats?: PathStats,
): Promise<TrackedManifestFilePlan> {
  const trackedFileList = Object.keys(trackedEntries);
  const existence = stats ? undefined : await probePathExistence(trackedFileList);
  const isMissing = (file: string): boolean => {
    // path-identity: spelling -- The probe answers under the manifest's own spelling.
    if (existence) return !existence.get(file);
    // path-identity: spelling -- The plan stats the manifest's files under the same spelling.
    return stats?.get(file) === null;
  };
  const trackedFiles = new Set<string>();
  const deletedTrackedFiles = new Set<string>();
  const unsignedFiles: string[] = [];
  for (const file of trackedFileList) {
    if (isMissing(file)) {
      deletedTrackedFiles.add(file);
      continue;
    }
    trackedFiles.add(file);
    if (!trackedEntries[file]?.gitSig) unsignedFiles.push(file);
  }
  return {
    trackedFileList,
    trackedFiles,
    deletedTrackedFiles,
    unsignedFiles,
  };
}

export function collectDeletedTrackedFileDependents(
  trackedEntries: Record<string, ManifestFileEntry>,
  deletedTrackedFiles: ReadonlySet<string>,
): Set<string> {
  const dependents = new Set<string>();
  if (!deletedTrackedFiles.size) return dependents;
  const deletedFileKeys = new Set(Array.from(deletedTrackedFiles, fileIdentityKey));
  for (const [file, entry] of Object.entries(trackedEntries)) {
    if (deletedFileKeys.has(fileIdentityKey(file))) continue;
    if (entry.edges.some((edge) => edge.to.type === "file" && deletedFileKeys.has(fileIdentityKey(edge.to.path)))) {
      dependents.add(file);
    }
  }
  return dependents;
}

const PYTHON_SOURCE_PATTERN = /\.pyi?$/iu;

/** The directories above `file`, nearest first, ending at the top of its path. */
function* parentDirectories(file: string): Generator<string> {
  let directory = path.posix.dirname(normalizePath(file));
  let previous: string;
  do {
    yield directory;
    previous = directory;
    directory = path.posix.dirname(directory);
  } while (directory !== previous);
}

/**
 * `from pkg import name` binds the `name` attribute of `pkg/__init__.py` when that file defines
 * one; otherwise, once `pkg/name.py` (or a namespace directory `pkg/name/` holding Python code)
 * exists, it binds the submodule. That edge is already resolved to `__init__.py`, or to the
 * directory of a namespace package, so no external edge names the added module. Returns cached
 * Python importers of every package on the added file's directory chain; they are reparsed instead
 * of reused. The walk is conservative: importers whose binding does not change reparse to the same
 * result.
 */
export function collectPythonPackageImporters(
  trackedEntries: Record<string, ManifestFileEntry>,
  addedFiles: readonly string[],
): Set<string> {
  return pythonImportersOfPackages(
    Object.entries(trackedEntries).map(([file, entry]) => [
      file,
      entry.edges.flatMap((edge) => (edge.to.type === "file" ? [edge.to.path] : [])),
    ]),
    addedFiles,
  );
}

/**
 * Same as `collectPythonPackageImporters`, for builds without a manifest.
 * Takes the resolved import targets of each importer.
 */
export function pythonImportersOfPackages(
  importerTargets: Iterable<readonly [file: string, targets: readonly string[]]>,
  addedFiles: readonly string[],
): Set<string> {
  const packages = new Set<string>();
  for (const file of addedFiles) {
    if (!PYTHON_SOURCE_PATTERN.test(file)) continue;
    for (const directory of parentDirectories(file)) {
      // A namespace package resolves to its directory, a regular package to its initializer. The
      // directories above one already listed are listed too.
      const directoryKey = fileIdentityKey(directory);
      if (packages.has(directoryKey)) break;
      packages.add(directoryKey);
      for (const init of ["__init__.py", "__init__.pyi"]) {
        packages.add(fileIdentityKey(path.posix.join(directory, init)));
      }
    }
  }
  const importers = new Set<string>();
  if (!packages.size) return importers;
  for (const [file, targets] of importerTargets) {
    if (!PYTHON_SOURCE_PATTERN.test(file)) continue;
    if (targets.some((target) => packages.has(fileIdentityKey(target)))) importers.add(file);
  }
  return importers;
}

/**
 * Identity keys of the import targets that deleting `deletedFiles` leaves stale: each deleted file
 * and, for a Python file, each directory above it. A Python import can resolve to a namespace
 * package directory, which stops being importable when its last Python file goes and stops
 * existing with its last file, so neither shows as a deleted file.
 */
export function deletedImportTargetKeys(deletedFiles: Iterable<string>): Set<string> {
  const keys = new Set<string>();
  for (const file of deletedFiles) {
    keys.add(fileIdentityKey(file));
    if (!PYTHON_SOURCE_PATTERN.test(file)) continue;
    for (const directory of parentDirectories(file)) {
      const directoryKey = fileIdentityKey(directory);
      if (keys.has(directoryKey)) break;
      keys.add(directoryKey);
    }
  }
  return keys;
}

const RESOLUTION_ENTRY_STEMS = new Set([DIRECTORY_INDEX_STEM, "__init__", "mod", "package"]);
/** `.d.ts` and similar: a resolver probes `foo` + `.d.ts`, so `foo.d.ts` satisfies stem `foo`. */
const MULTI_PART_RESOLUTION_EXTENSIONS = DEFAULT_RESOLUTION_EXTENSIONS.filter(
  (extension) => extension.lastIndexOf(".") > 0,
);

type ExternalSpecifierResolutionRule = {
  separator: RegExp;
  importNamesDirectory?: "parent" | "ancestors";
  // Declaration imports name packages, not files, so a filename stem cannot match.
  // Any added file of the language re-resolves its importers.
  reResolveAnyAddedExtensions?: readonly string[];
  matchesModuleSegments?: boolean;
};

const PATH_SEPARATOR = /[/\\]/u;
const SLASH_SEPARATOR = /\//u;
const DOT_SEPARATOR = /\./u;
const PYTHON_SEPARATOR = /[./\\]/u;
const RUST_SEPARATOR = /::/u;

const DEFAULT_EXTERNAL_SPECIFIER_RULE: ExternalSpecifierResolutionRule = { separator: PATH_SEPARATOR };

function separatorPattern(separator: ExternalSpecifierSeparator): RegExp {
  if (separator === "slash") return SLASH_SEPARATOR;
  if (separator === "dot") return DOT_SEPARATOR;
  if (separator === "python") return PYTHON_SEPARATOR;
  if (separator === "rust") return RUST_SEPARATOR;
  return PATH_SEPARATOR;
}

function externalSpecifierResolutionRule(languageId: string): ExternalSpecifierResolutionRule {
  const data = IMPORT_RESOLUTION_ROWS[languageId]?.externalSpecifierResolution;
  if (!data) return DEFAULT_EXTERNAL_SPECIFIER_RULE;
  return {
    separator: separatorPattern(data.separator),
    ...(data.importNamesDirectory ? { importNamesDirectory: data.importNamesDirectory } : {}),
    ...(data.reResolveAnyAddedExtensions ? { reResolveAnyAddedExtensions: data.reResolveAnyAddedExtensions } : {}),
    ...(data.matchesModuleSegments ? { matchesModuleSegments: true } : {}),
  };
}

/** The stem that stands for the directory `directory` in `addedResolutionStems`; no file name can equal it. */
function directoryStem(directory: string): string {
  return `\0dir:${fileIdentityKey(path.resolve(directory))}`;
}

/**
 * Stems an added file can satisfy: its own name, the names the importer language's resolver also reaches it by
 * (a Sass partial `_c.scss` for `c`), and directories used by language-specific module imports.
 */
export function addedResolutionStems(addedFiles: readonly string[], languageId = "default"): ReadonlySet<string> {
  const rule = externalSpecifierResolutionRule(languageId);
  const row = IMPORT_RESOLUTION_ROWS[languageId];
  const addedFileStems = row?.addedFileStems;
  const stems = new Set<string>();
  for (const file of addedFiles) {
    const base = path.basename(file);
    const extension = path.extname(base);
    const fileStems = [extension ? base.slice(0, -extension.length) : base];
    const lowerBase = base.toLowerCase();
    for (const multiPart of MULTI_PART_RESOLUTION_EXTENSIONS) {
      if (lowerBase.endsWith(multiPart)) fileStems.push(base.slice(0, -multiPart.length));
    }
    for (const stem of fileStems) {
      if (stem) stems.add(stem);
    }
    // A specifier spells the whole file name when the resolver strips no extension from it: `./guide.md`, `foo.zig`.
    if (base) stems.add(base);
    for (const stem of addedFileStems?.(file) ?? []) stems.add(stem);
    const directoryEntry = fileStems.some((stem) => RESOLUTION_ENTRY_STEMS.has(stem));
    if (rule.separator === PATH_SEPARATOR) {
      // `import "."` names a directory. The resolver reads a directory through its `index` file only, so an added
      // `index` file satisfies the dots, and so does a file named like the directory beside it. A package manifest,
      // a Python initializer, and a Rust module file do not.
      const directory = path.dirname(file);
      if (fileStems.includes(DIRECTORY_INDEX_STEM)) stems.add(directoryStem(directory));
      for (const stem of fileStems) if (stem) stems.add(directoryStem(path.join(directory, stem)));
    }
    if (!rule.importNamesDirectory && !directoryEntry) continue;
    let directory = path.dirname(file);
    while (directory !== path.dirname(directory)) {
      stems.add(path.basename(directory));
      if (rule.importNamesDirectory !== "ancestors") break;
      directory = path.dirname(directory);
    }
  }
  return stems;
}

function externalSpecifierSegments(value: string, rule: ExternalSpecifierResolutionRule): string[] {
  return value.split(rule.separator).filter((segment) => segment && segment !== "." && segment !== "..");
}

/**
 * A path specifier of only `.`, `..`, and separators (`import "."`) names no stem: it names the directory it resolves
 * to from `importer`. An added `index` file of that directory, or a file named like it beside it, satisfies it. The
 * dots of another directory, or of an unknown importer, match nothing.
 */
function directorySpecifierMatches(
  specifier: string,
  rule: ExternalSpecifierResolutionRule,
  addedStems: ReadonlySet<string>,
  importer: string | undefined,
): boolean {
  if (!importer || rule.separator !== PATH_SEPARATOR) return false;
  return addedStems.has(directoryStem(path.resolve(path.dirname(importer), specifier)));
}

/**
 * True when an added file can satisfy a declaration import.
 * The file has a built-in suffix, or its configured language is the importer's language
 * (for example, a `.jvm` file mapped to Kotlin).
 */
function hasAddedFileMatchingRule(
  rule: ExternalSpecifierResolutionRule,
  languageId: string,
  addedFiles: readonly string[],
  addedFileLanguageId?: (file: string) => string | undefined,
): boolean {
  const extensions = rule.reResolveAnyAddedExtensions;
  if (!extensions || !extensions.length) return false;
  return addedFiles.some(
    (file) => extensions.includes(path.extname(file).toLowerCase()) || addedFileLanguageId?.(file) === languageId,
  );
}

/**
 * A file name can hold a `#` or a `?`, and a document link or a bundler query puts a fragment or a query after the
 * name of the file. The specifier names an added file when it does as written, or without its fragment and query.
 */
function specifierMatchesAddedStem(
  specifier: string,
  rule: ExternalSpecifierResolutionRule,
  addedStems: ReadonlySet<string>,
  importer?: string,
): boolean {
  if (spellingMatchesAddedStem(specifier, rule, addedStems, importer)) return true;
  const withoutSuffix = stripSpecifierFragmentAndQuery(specifier);
  return withoutSuffix !== specifier && spellingMatchesAddedStem(withoutSuffix, rule, addedStems, importer);
}

function spellingMatchesAddedStem(
  spelling: string,
  rule: ExternalSpecifierResolutionRule,
  addedStems: ReadonlySet<string>,
  importer: string | undefined,
): boolean {
  const segments = externalSpecifierSegments(spelling, rule);
  const lastSegment = segments.at(-1);
  if (lastSegment === undefined) return directorySpecifierMatches(spelling, rule, addedStems, importer);
  if (addedStems.has(stripKnownResolutionExtension(lastSegment))) return true;
  if (!rule.matchesModuleSegments) return false;
  for (let index = 0; index < segments.length - 1; index += 1) {
    if (addedStems.has(stripKnownResolutionExtension(segments[index]!))) return true;
  }
  return false;
}

/**
 * tsconfig `paths` substitutions for a specifier, ignoring whether each target exists. The
 * longest matching prefix selects the pattern, matching tsconfig-paths; every fallback target
 * of that pattern is returned in order, because an added file can satisfy any of them.
 */
export function tsconfigAliasMappedTails(
  specifier: string,
  paths: Readonly<Record<string, readonly string[]>>,
): string[] {
  let best: { rank: number; tails: string[] } | null = null;
  for (const [pattern, targets] of Object.entries(paths)) {
    const star = pattern.indexOf("*");
    let captured = "";
    let rank = 0;
    if (star === -1) {
      if (specifier !== pattern) continue;
      rank = pattern.length + 1000;
    } else {
      const prefix = pattern.slice(0, star);
      const suffix = pattern.slice(star + 1);
      if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
      if (specifier.length < prefix.length + suffix.length) continue;
      captured = specifier.slice(prefix.length, specifier.length - suffix.length);
      rank = prefix.length;
    }
    const tails = targets
      .filter(Boolean)
      .map((target) => (target.includes("*") ? target.replace("*", captured) : target));
    if (!tails.length) continue;
    if (!best || rank > best.rank) best = { rank, tails };
  }
  return best?.tails ?? [];
}

/**
 * True when an added file can satisfy `specifier`, written in a file of `languageId`. `importer`, the path of that
 * file, lets a specifier of only dots (`import "."`) name its directory.
 */
export function externalSpecifierMatchesAddedStem(
  specifier: string,
  languageId: string,
  addedStems: ReadonlySet<string>,
  mappedTails: readonly string[] = [],
  addedFiles: readonly string[] = [],
  addedFileLanguageId?: (file: string) => string | undefined,
  importer?: string,
): boolean {
  if (!specifier) return false;
  const rule = externalSpecifierResolutionRule(languageId);
  if (hasAddedFileMatchingRule(rule, languageId, addedFiles, addedFileLanguageId)) return true;
  if (!addedStems.size) return false;
  if (specifierMatchesAddedStem(specifier, rule, addedStems, importer)) return true;
  return mappedTails.some((tail) => specifierMatchesAddedStem(tail, rule, addedStems));
}

/**
 * Tracked files with a module-specifier edge. Used only when the tracked set gained a file;
 * the caller keeps only specifiers whose stem matches an added file. A deletion does not call
 * this: collectDeletedTrackedFileDependents already rebuilds importers of the deleted file,
 * and a lost file cannot make an unresolved specifier start resolving.
 *
 * Resolved edges stay candidates too: a newly added higher-priority file can supersede their
 * current target just as it can resolve an external edge.
 */
export function collectSpecifierEdgeCandidates(
  trackedEntries: Record<string, ManifestFileEntry>,
  trackedFileSetChanged: boolean,
): Set<string> {
  const candidates = new Set<string>();
  if (!trackedFileSetChanged) return candidates;
  for (const [file, entry] of Object.entries(trackedEntries)) {
    if (entry.edges.length || entry.declarationSpecifiers?.length) candidates.add(file);
  }
  return candidates;
}

export function buildTrackedFileReverseDependencies(
  trackedEntries: Record<string, ManifestFileEntry>,
): Map<string, Set<string>> {
  const reverseDeps = new Map<string, Set<string>>();
  for (const [file, entry] of Object.entries(trackedEntries)) {
    for (const edge of entry.edges) {
      if (edge.to.type !== "file") continue;
      const importedFileKey = fileIdentityKey(edge.to.path);
      let bucket = reverseDeps.get(importedFileKey);
      if (!bucket) {
        bucket = new Set<string>();
        reverseDeps.set(importedFileKey, bucket);
      }
      bucket.add(file);
    }
  }
  return reverseDeps;
}

export function collectTrackedFileDependents(
  trackedEntries: Record<string, ManifestFileEntry>,
  changedFiles: ReadonlySet<string>,
  reverseDeps = buildTrackedFileReverseDependencies(trackedEntries),
): Set<string> {
  const dependents = new Set<string>();
  if (!changedFiles.size) return dependents;

  const enqueued = new Set(Array.from(changedFiles, fileIdentityKey));
  const queue = [...enqueued];
  let head = 0;
  while (head < queue.length) {
    const targetKey = queue[head]!;
    head += 1;
    for (const dependent of reverseDeps.get(targetKey) ?? []) {
      const dependentKey = fileIdentityKey(dependent);
      if (enqueued.has(dependentKey)) continue;
      enqueued.add(dependentKey);
      dependents.add(dependent);
      queue.push(dependentKey);
    }
  }

  return dependents;
}

/**
 * Files that import one of the files named by `fileKeys` (`fileIdentityKey` values), by the previous
 * build's manifest edges and without following their own importers. An importer caches only what a
 * target's public surface covers, so a file whose surface changed invalidates exactly these.
 */
export function collectDirectDependents(
  reverseDeps: ReadonlyMap<string, ReadonlySet<string>>,
  fileKeys: Iterable<string>,
): Set<string> {
  const dependents = new Set<string>();
  for (const fileKey of fileKeys) {
    for (const dependent of reverseDeps.get(fileKey) ?? []) dependents.add(dependent);
  }
  return dependents;
}

/** The patterns a full discovery matches: the default ones, and the extensions the configuration maps to a language. */
function discoveryPatterns(languageExtensions: LanguageExtensionMap | undefined): string[] {
  const mapped = languageExtensionPatterns(languageExtensions);
  return mapped.length ? [...DEFAULT_PROJECT_PATTERNS, ...mapped] : DEFAULT_PROJECT_PATTERNS;
}

/** The candidates that a full discovery lists: its patterns, ignore globs and Git ignore files decide. */
async function discoveredCandidates(
  projectRoot: string,
  candidates: readonly string[],
  opts: BuildOptions | undefined,
  discoveryContext: ProjectDiscoveryContext | undefined,
): Promise<Set<string>> {
  return new Set(
    await filterDiscoveredProjectFileCandidates(projectRoot, candidates, discoveryPatterns(opts?.languageExtensions), {
      ...opts?.discovery,
      ...(opts?.logLevel ? { logLevel: opts.logLevel } : {}),
      ...(discoveryContext ? { discoveryContext } : {}),
    }),
  );
}

/**
 * The manifest files whose membership in the project is proven: discovery listed them when it indexed them. A transient
 * file is the exception, a file that a caller named although discovery did not list it: it stays only while discovery
 * lists it again (`transientFiles`).
 */
export function provenMembership(
  trackedEntries: Readonly<Record<string, ManifestFileEntry>>,
  transientFiles?: ReadonlySet<string>,
): (file: string) => boolean {
  return (file) => Object.hasOwn(trackedEntries, file) && !transientFiles?.has(file);
}

/**
 * Apply full-build discovery rules to new Git candidates while preserving manifest and explicit-file membership.
 * `listedOnly` names the manifest files that stay only while discovery lists them: the transient files, which a caller
 * named although discovery did not list them.
 */
export async function filterIncrementalDiscoveryCandidates(
  projectRoot: string,
  files: readonly string[],
  trackedEntries: Record<string, ManifestFileEntry>,
  opts: BuildOptions | undefined,
  discoveryContext?: ProjectDiscoveryContext,
  listedOnly?: ReadonlySet<string>,
): Promise<string[]> {
  const staysWithoutDiscovery = provenMembership(trackedEntries, listedOnly);
  const newCandidates = Array.from(new Set(files.filter((file) => !staysWithoutDiscovery(file))));
  const discoveredFiles = await discoveredCandidates(projectRoot, newCandidates, opts, discoveryContext);
  return files.filter((file) => staysWithoutDiscovery(file) || discoveredFiles.has(file));
}

/** Prefer Git content identity; an unchanged untracked file can gain its first Git signature after staging. */
export function manifestFileSignatureMatches(
  entry: ManifestFileEntry | undefined,
  signature: FileSignature,
  strict?: boolean,
): boolean {
  if (!entry) return false;
  const hasGitIdentities = !!entry.gitSig && !!signature.gitSig;
  if (hasGitIdentities) return entry.gitSig === signature.gitSig;
  if (entry.sig === signature.sig) return true;
  const gainedGitIdentity = !entry.gitSig && !!signature.gitSig;
  if (!gainedGitIdentity || strict) return false;
  return entry.sig.startsWith(`${signature.sig}:`);
}

/**
 * Previously dirty tracked paths stay candidates after restoration or reversion makes Git's diff empty.
 * New manifests record those paths, so a clean indexed state needs no blob listing. Older or invalid metadata
 * falls back to comparing reusable index blob ids; entries without one still need signature validation.
 *
 * The dirty record is trusted only beside the flagged record written with it. A manifest without that one predates
 * the record of the files a flag hid, so its dirty record says nothing about them: only the blob ids do.
 */
export async function collectGitManifestChangeCandidates(
  projectRoot: string,
  trackedEntries: Record<string, ManifestFileEntry>,
  discoveryContext: ProjectDiscoveryContext,
  recorded?: Pick<IndexManifest, "gitDirtyFiles" | "gitFlaggedFiles">,
): Promise<string[]> {
  const { gitDirtyFiles, gitFlaggedFiles } = recorded ?? {};
  if (gitDirtyFiles && gitFlaggedFiles) return gitDirtyFiles;
  const indexed = await listGitIndexedBlobs(projectRoot, discoveryContext.git);
  const candidates: string[] = [];
  for (const { rel, blob } of indexed) {
    const file = normalizePath(path.isAbsolute(rel) ? rel : path.resolve(projectRoot, rel));
    const entry = trackedEntries[file];
    if (!entry?.gitSig || !blob || gitSignatureBlobId(entry.gitSig) !== blob) candidates.push(file);
  }
  return candidates;
}

const NO_FILES: ReadonlySet<string> = new Set();

/**
 * The paths of `untracked` that `isProven` holds and that only a mapped extension makes eligible: the default patterns
 * alone leave them out of the listing.
 */
function findProvenMappedFiles(
  projectRoot: string,
  discovery: ProjectFileDiscoveryOptions | undefined,
  untracked: readonly string[],
  languageExtensions: LanguageExtensionMap | undefined,
  isProven: ((file: string) => boolean) | undefined,
): ReadonlySet<string> {
  if (!isProven || !languageExtensionPatterns(languageExtensions).length) return NO_FILES;
  const matchesDefaults = createDiscoveredFileMatcher(
    projectRoot,
    discovery?.globRoot ?? projectRoot,
    DEFAULT_PROJECT_PATTERNS,
    discovery,
  );
  return new Set(untracked.filter((file) => isProven(file) && !matchesDefaults(file)));
}

type UntrackedProjectListing = {
  files: string[];
  /** The lstat signatures of accepted regular files. Null means a link passed discovery, not a target signature. */
  presentMapped?: ReadonlyMap<string, string | null>;
  rejectedMapped?: readonly string[];
};

/**
 * List new, untracked files that Git sees but the manifest does not yet know about,
 * filtered to the same discovery patterns/ignores a full scan would apply. That includes the extensions
 * `languageExtensions` maps to a language: a file with one that this listing dropped would never reach an update, so a
 * file that an ignore rule stopped hiding would stay out of the index. A mapped-only path that `isProven` holds
 * skips screening only while it is a regular file. A link can now point outside the root or at an ignored target,
 * so discovery checks it alongside new and transient candidates. The lstat replaces the candidate probe for a
 * regular file; an accepted file link still needs its target signature during an index update.
 *
 * Modified and deleted tracked files are detected via Git diffs, manifest/blob reconciliation and per-file
 * signature checks. A file that was just created and never committed or staged has none of those signals.
 * Errors are not swallowed here; callers decide whether a failure should fall back to a full scan.
 *
 * When `discovery.useGitignore` is `false`, Git's `--exclude-standard` is dropped too:
 * that mode explicitly wants gitignored files included, so filtering untracked
 * candidates through `.gitignore` here would be exactly backwards. The default
 * project-file ignores (`node_modules`, `.git`, build output, ...) and the full
 * scan's symlink policy still apply regardless of this setting.
 */
export async function listUntrackedProjectFiles(
  projectRoot: string,
  discovery: ProjectFileDiscoveryOptions | undefined,
  gitAvailable: boolean,
  discoveryContext?: ProjectDiscoveryContext,
  languageExtensions?: LanguageExtensionMap,
  isProven?: (file: string) => boolean,
  concurrency = PATH_EXISTS_PROBE_CONCURRENCY,
): Promise<UntrackedProjectListing> {
  if (!gitAvailable) return { files: [] };
  const context = discoveryContext ?? createProjectDiscoveryContext(projectRoot);
  // The same Git child also names the tracked files Git cannot compare; see `listGitWorktreeSignals`.
  const { untracked } = await listUntrackedAndFlaggedFiles(projectRoot, {
    respectGitignore: discovery?.useGitignore !== false,
    discoveryCache: context.git,
  });
  const patterns = discoveryPatterns(languageExtensions);
  const screening = { ...discovery, discoveryContext: context };
  const proven = findProvenMappedFiles(projectRoot, discovery, untracked, languageExtensions, isProven);
  if (!proven.size) {
    return { files: await filterDiscoveredProjectFileCandidates(projectRoot, untracked, patterns, screening) };
  }
  const probes = await mapLimit([...proven], concurrency, async (file) => {
    try {
      const stat = await fsp.lstat(file);
      if (stat.isFile()) return [file, statSignature(stat)] as const;
      if (stat.isSymbolicLink()) return [file, undefined] as const;
    } catch {
      // Without a readable entry this path cannot keep its membership.
    }
    return [file, null] as const;
  });
  const presentMapped = new Map<string, string | null>();
  let links: Set<string> | undefined;
  for (const [file, signature] of probes) {
    if (signature === undefined) {
      // path-identity: spelling -- The link was probed under its listed spelling.
      (links ??= new Set()).add(file);
    } else if (signature !== null) {
      // path-identity: spelling -- Keep the stat signature with the spelling that was probed.
      presentMapped.set(file, signature);
    }
  }
  const unproven = untracked.filter((file) => {
    if (!proven.has(file)) return true;
    // path-identity: spelling -- Match the link evidence to the same listed spelling.
    return links?.has(file) ?? false;
  });
  const screened = new Set(
    await filterDiscoveredProjectFileCandidates(projectRoot, unproven, patterns, {
      ...screening,
      ...(links ? { knownFileLinks: links } : {}),
    }),
  );
  if (links) {
    for (const file of links) if (screened.has(file)) presentMapped.set(file, null);
  }
  return {
    files: untracked.filter((file) => mappedPathObservation(presentMapped, file) !== undefined || screened.has(file)),
    presentMapped,
    rejectedMapped: [...proven].filter((file) => mappedPathObservation(presentMapped, file) === undefined),
  };
}

/** What a full listing reaches through symlinks, against what the manifest indexed. */
export type LinkedFilesPlan = {
  /** The files the listing reaches through symlinks: below each safe symlinked directory, and symlinks that are files. */
  files: string[];
  /** Manifest entries a symlink reached or was, which the listing no longer reaches. */
  retiredFiles: string[];
  /**
   * The next manifest's record: the symlinks the listing screened, the screened paths with nothing at them, and the
   * paths recorded before.
   */
  links: string[];
  /** Current link observations, before the manifest record retains paths that are no longer links. */
  observed?: { links: ReadonlyMap<string, SymlinkTarget>; symlinkDirectories: readonly string[] };
};

const NO_LINKED_FILES: LinkedFilesPlan = { files: [], retiredFiles: [], links: [] };

/** Matches a link itself and the paths below it, by file identity. */
export function linkedPathMatcher(links: Iterable<string>): ((file: string) => boolean) | undefined {
  const linkKeys = new Set<string>();
  for (const link of links) linkKeys.add(fileIdentityKey(link));
  if (!linkKeys.size) return undefined;
  return (file) => {
    const key = fileIdentityKey(file);
    for (let end = key.length; end > 0; end = key.lastIndexOf("/", end - 1)) {
      if (linkKeys.has(key.slice(0, end))) return true;
    }
    return false;
  };
}

/** The manifest entries a link reaches or is. With no links, the caller need not visit the entries. */
export function findLinkedManifestEntries(entries: Iterable<string>, links: Iterable<string>): string[] {
  const isLinked = linkedPathMatcher(links);
  return isLinked ? Array.from(entries).filter(isLinked) : [];
}

/** The manifest entries a symlink reached or was (`findLinkedManifestEntries`) that `listed` does not hold. */
export function findRetiredLinkedEntries(
  entries: Iterable<string>,
  links: Iterable<string>,
  listed: Iterable<string>,
): string[] {
  const linked = findLinkedManifestEntries(entries, links);
  if (!linked.length) return linked;
  const listedKeys = new Set(Array.from(listed, fileIdentityKey));
  return linked.filter((entry) => !listedKeys.has(fileIdentityKey(entry)));
}

/** The worktree's changes since the manifest's commit `base`, read once per discovery operation. */
export async function listWorktreeChanges(
  projectRoot: string,
  base: string,
  context: ProjectDiscoveryContext,
): Promise<GitChangedEntries> {
  return await listChangedFileEntries(projectRoot, {
    base,
    head: "WORKTREE",
    includeRenameSources: true,
    includeHiddenSubmoduleChanges: true,
    discoveryCache: context.git,
  });
}

/**
 * Starts the diff that a plan or an update of `manifest` reads after it hashed the configuration, so that its Git
 * process runs beside the ones the hash waits for. `listWorktreeChanges` finds the answer, or the failure, in
 * `context`. Below the top of a work tree the diff waits to hear that Git lists the root. The promise never rejects,
 * and settles when the process has ended.
 */
export async function startWorktreeDiff(
  projectRoot: string,
  manifest: Pick<IndexManifest, "lastCommit">,
  context: ProjectDiscoveryContext,
): Promise<void> {
  const { git, paths } = context;
  if (!manifest.lastCommit) return;
  // The worktree diff is also membership evidence and must not precede the publication baseline.
  try {
    const worktree = await getGitRepositoryRoot(projectRoot, git);
    if (!worktree) return;
    if (fileIdentityKey(worktree) !== fileIdentityKey(projectRoot)) {
      const physical = await paths.physical(projectRoot);
      if (fileIdentityKey(worktree) !== fileIdentityKey(physical) && (await isGitProjectRootIgnored(physical, git))) {
        return;
      }
    }
    await listWorktreeChanges(projectRoot, manifest.lastCommit, context);
  } catch {
    // Whoever reads the diff gets the same failure from the context.
  }
}

/**
 * The paths to screen for symlinks: recorded links, Git's symlink and possible junction changes, and paths whose
 * names a directory link can bear (`couldBeDirectorySymlink`). Without sufficient Git evidence, screen the paths
 * a full listing screens.
 */
async function findSymlinkCandidates(args: {
  projectRoot: string;
  manifest: Pick<IndexManifest, "lastCommit" | "symlinks">;
  untracked: readonly string[];
  context: ProjectDiscoveryContext;
}): Promise<{ paths: string[]; possibleJunctions?: ReadonlySet<string> } | undefined> {
  const { manifest } = args;
  if (!manifest.symlinks || !manifest.lastCommit) return undefined;
  const changed = await listWorktreeChanges(args.projectRoot, manifest.lastCommit, args.context);
  if (changed.gitlinks.length) return undefined;
  const watched = new Set([
    ...manifest.symlinks,
    ...changed.files.filter(couldBeDirectorySymlink),
    ...args.untracked.filter(couldBeDirectorySymlink),
  ]);
  const paths = Array.from(watched);
  let possibleJunctions: Set<string> | undefined;
  for (const [file, kind] of changed.symlinkCandidates) {
    // path-identity: spelling -- These candidates retain the spellings reported by Git and the manifest.
    if (watched.has(file)) continue;
    paths.push(file);
    if (kind === "removed") {
      // path-identity: spelling -- The screen reports back this same candidate spelling.
      (possibleJunctions ??= new Set()).add(file);
    }
  }
  return { paths, ...(possibleJunctions ? { possibleJunctions } : {}) };
}

/**
 * Manifest entries that Git lists untracked and discovery would index, but that the untracked listing's filter did not
 * accept: an untracked file replaced by a symlink to a path outside the root, or to nothing, stays in the manifest,
 * and an existence probe still finds it. The filter ran on every untracked candidate already, so nothing is probed.
 */
function findRejectedUntrackedEntries(args: {
  projectRoot: string;
  discovery: ProjectFileDiscoveryOptions | undefined;
  untracked: readonly string[];
  accepted: readonly string[];
  trackedEntries: Record<string, ManifestFileEntry>;
}): string[] {
  // Most updates have none: an untracked file the manifest holds that the listing's filter did not accept.
  const indexed = args.untracked.filter((file) => Object.hasOwn(args.trackedEntries, file));
  if (!indexed.length) return indexed;
  const accepted = new Set(args.accepted.map(fileIdentityKey));
  const notAccepted = indexed.filter((file) => !accepted.has(fileIdentityKey(file)));
  if (!notAccepted.length) return notAccepted;
  const matchesDiscovery = createDiscoveredFileMatcher(
    args.projectRoot,
    args.discovery?.globRoot ?? args.projectRoot,
    DEFAULT_PROJECT_PATTERNS,
    args.discovery,
  );
  return notAccepted.filter((file) => matchesDiscovery(file));
}

/**
 * The record an update writes. Links stay while they are links. A path that held a link but now holds nothing, a
 * directory, or something unreadable stays only while Git tracks it: Git reports no change when a tracked link returns
 * to what the last commit holds, and says nothing of an untracked path that is gone.
 */
function nextSymlinkRecord(args: {
  links: readonly string[];
  absent: readonly string[];
  recorded: readonly string[];
  tracked: (() => ReadonlySet<string>) | undefined;
}): string[] {
  const links = new Set(args.links);
  const undecided = Array.from(new Set([...args.absent, ...args.recorded])).filter((file) => !links.has(file));
  if (!undecided.length) return Array.from(links);
  const tracked = args.tracked?.();
  if (!tracked) return [...links, ...undecided];
  const trackedKeys = new Set(Array.from(tracked, fileIdentityKey));
  return [...links, ...undecided.filter((file) => trackedKeys.has(fileIdentityKey(file)))];
}

/**
 * Lists what a full listing reaches through symlinks, and the manifest entries it no longer reaches. Git lists neither
 * the files below a symlinked directory nor a link whose target changed, so an update that reads Git's changes alone
 * keeps a file whose link was retargeted, misses one added below a link, and cannot find a link that returned.
 *
 * Screen the manifest's recorded symlinks and the paths Git's diff and untracked listing name. An untracked file
 * that became a link to nowhere indexable is no candidate by name, so rejected paths can retire its manifest row.
 */
export async function reconcileLinkedFiles(args: {
  projectRoot: string;
  manifest: Pick<IndexManifest, "lastCommit" | "symlinks">;
  trackedEntries: Record<string, ManifestFileEntry>;
  opts: BuildOptions | undefined;
  context: ProjectDiscoveryContext;
  /** The untracked files the update's discovery accepted. */
  untrackedFiles: readonly string[];
  rejectedMapped?: readonly string[] | undefined;
}): Promise<LinkedFilesPlan> {
  const listing = await listUntrackedAndFlaggedFiles(args.projectRoot, {
    respectGitignore: args.opts?.discovery?.useGitignore !== false,
    discoveryCache: args.context.git,
  });
  const candidates = await findSymlinkCandidates({ ...args, untracked: listing.untracked });
  const rejected = findRejectedUntrackedEntries({
    projectRoot: args.projectRoot,
    discovery: args.opts?.discovery,
    untracked: listing.untracked,
    accepted: args.untrackedFiles,
    trackedEntries: args.trackedEntries,
  });
  if (args.rejectedMapped?.length) rejected.push(...args.rejectedMapped);
  // Git may list junction descendants itself. Keep the ones that pass the same target checks as the full listing.
  const gitListedFiles =
    candidates && args.untrackedFiles.length ? findLinkedManifestEntries(args.untrackedFiles, candidates.paths) : [];
  // It reports nothing when a junction with the same texts takes the place of a tracked directory, or gives it back.
  const entries = Object.keys(args.trackedEntries);
  const junctions = await findJunctionsAbove(args.projectRoot, entries);
  gitListedFiles.push(...findLinkedManifestEntries(entries, junctions));
  const recorded = process.platform === "win32" ? (args.manifest.symlinks ?? []) : [];
  if (recorded.length) gitListedFiles.push(...findLinkedManifestEntries(listing.trackedPaths?.() ?? [], recorded));
  if (candidates && !candidates.paths.length && !gitListedFiles.length) {
    return { ...NO_LINKED_FILES, retiredFiles: rejected };
  }
  const possibleJunctions = candidates?.possibleJunctions;
  let links: ReadonlyMap<string, SymlinkTarget> | undefined;
  let missing: readonly string[] = [];
  let watched: readonly string[] = [];
  let symlinkDirectories: readonly string[] = [];
  const files = await listProjectFilesWithGitCandidates(
    args.projectRoot,
    discoveryPatterns(args.opts?.languageExtensions),
    {
      ...args.opts?.discovery,
      ...(args.opts?.logLevel ? { logLevel: args.opts.logLevel } : {}),
      discoveryContext: args.context,
      linkedOnly: candidates
        ? {
            candidates: candidates.paths,
            // A removed spelling can still open a regular file renamed by case alone.
            ...(possibleJunctions ? { screenOnly: possibleJunctions } : {}),
            gitListedFiles,
          }
        : { gitListedFiles },
      onSymlinkDirectoriesDiscovered: (directories) => {
        symlinkDirectories = directories;
      },
      onSymlinksDiscovered: (screenedLinks, screenedMissing, screenedWatched) => {
        links = screenedLinks;
        missing = screenedMissing;
        watched = screenedWatched;
      },
    },
  );
  // A file below a path that holds a link, or nothing, and that the listing does not reach is gone. A path that holds
  // anything else is ordinary, and Git reports its files.
  const screened = [...(links?.keys() ?? []), ...missing];
  const unreached = findRetiredLinkedEntries(entries, screened, files);
  // Keep actual links, but don't turn ordinary removals screened for a junction into watched symlink paths.
  const absent = [...missing, ...watched];
  const record = nextSymlinkRecord({
    links: links ? [...links.keys()] : [],
    // path-identity: spelling -- Absence is reported under the spelling sent to the screen.
    absent: possibleJunctions ? absent.filter((file) => !possibleJunctions.has(file)) : absent,
    recorded: args.manifest.symlinks ?? [],
    tracked: listing.trackedPaths,
  });
  return {
    files,
    retiredFiles: Array.from(new Set([...unreached, ...rejected])),
    links: record,
    ...(links?.size ? { observed: { links, symlinkDirectories } } : {}),
  };
}

/** What lists the project now, as far as it can say that an indexed file left it. */
export type FileListing = {
  /** Whether the listing holds `file`, spelled exactly so. */
  holds: (file: string) => boolean;
  /** Every listed path as the listing spells it. Read only when a difference in case could explain a gap. */
  paths: () => Iterable<string>;
  /** Whether a file that the listing lacks is a file that a full discovery lacks. Asked only once a file is lacking. */
  isAuthoritative: () => Promise<boolean>;
};

/**
 * Git's listing of the worktree, which an update reads for its untracked files (`listGitWorktreeSignals`). It names a
 * submodule by one path and nothing inside it, and it says nothing of a discovery that scans the file system (an
 * ignored scan root, a gitignore root elsewhere): `context` holds the operation's own answer to which one the discovery
 * takes (`discoveryListsThroughGit`).
 */
export function gitWorktreeListing(
  signals: GitWorktreeSignals,
  projectRoot: string,
  discovery: ProjectFileDiscoveryOptions | undefined,
  context: ProjectDiscoveryContext,
  logLevel?: BuildOptions["logLevel"],
): FileListing {
  return {
    // The untracked paths come first: an indexed file without a Git signature is one, so the tracked paths stay unread.
    holds: (file) => signals.isUntracked(file) || signals.isCurrentSpelling(file),
    paths: signals.listedFiles,
    isAuthoritative: () => discoveryListsThroughGit(context, projectRoot, discovery, logLevel),
  };
}

/** The listing of a full discovery that an update ran itself: it lists what discovery lists. */
export function discoveredListing(files: readonly string[]): FileListing {
  let listed: ReadonlySet<string> | undefined;
  return {
    holds: (file) => (listed ??= new Set(files)).has(file),
    paths: () => files,
    isAuthoritative: () => Promise.resolve(true),
  };
}

/**
 * Whether the listing holds a directory above `file` as one path. Git lists a submodule that way and names none of the
 * files inside it, which only the submodule's own repository lists.
 */
function isInsideListedEntry(file: string, rootPrefix: string, listing: FileListing): boolean {
  let directory = path.posix.dirname(file);
  while (directory.startsWith(rootPrefix)) {
    if (listing.holds(directory)) return true;
    directory = path.posix.dirname(directory);
  }
  return false;
}

/**
 * Indexed files that exist but that the listing no longer holds. An ignore file inside an untracked directory can hide
 * every file the directory holds, and no remaining candidate has that ignore file on its ancestor chain, so the
 * configuration hash never names it (an ignore file beside a candidate does change the hash). A full discovery would
 * not list these files, and the manifest cannot say which importers lost them as targets.
 *
 * A file that was tracked when it was indexed carries a Git signature, and a tracked file stays listed, so only the
 * files without one are looked up: an update of a project whose indexed files are all tracked reads nothing, and one
 * with an untracked file asks one set lookup for it. The files a symlink reached, the transient files, the files the
 * caller names, and the files inside a submodule are not the listing's to hold.
 */
export async function findIndexedFilesNoLongerListed(args: {
  projectRoot: string;
  /** The indexed files that exist and carry no Git signature (`partitionTrackedManifestFiles`). */
  unsignedFiles: readonly string[];
  /** What lists the project now; undefined when this update read none, as when it reuses a plan's reconciliation. */
  listing: FileListing | undefined;
  manifest: Pick<IndexManifest, "symlinks" | "transientFiles">;
  /** Files the caller asked for by name, which discovery does not have to list. */
  requestedFiles?: readonly string[];
}): Promise<string[]> {
  const { listing } = args;
  if (!listing || !args.unsignedFiles.length) return [];
  const lacking = args.unsignedFiles.filter((file) => !listing.holds(file));
  if (!lacking.length) return [];
  const notListedByDesign = new Set(
    [
      ...findLinkedManifestEntries(lacking, args.manifest.symlinks ?? []),
      ...(args.manifest.transientFiles ?? []),
      ...(args.requestedFiles ?? []),
    ].map(fileIdentityKey),
  );
  const root = normalizePath(path.resolve(args.projectRoot));
  const rootPrefix = root.endsWith("/") ? root : `${root}/`;
  const unlisted = lacking.filter(
    (file) => !notListedByDesign.has(fileIdentityKey(file)) && !isInsideListedEntry(file, rootPrefix, listing),
  );
  if (!unlisted.length || !(await listing.isAuthoritative())) return [];
  // Only now can the listing's spelling matter: a directory renamed in case outside Git leaves a file spelled one way in
  // the manifest and another in the listing, and it is still listed.
  const listedKeys = new Set(Array.from(listing.paths(), fileIdentityKey));
  return unlisted.filter((file) => !listedKeys.has(fileIdentityKey(file)));
}

/** Verify an override against the same listing and matcher as ordinary discovery. */
export async function findUndiscoveredFiles(args: {
  projectRoot: string;
  files: readonly string[];
  listing: FileListing;
  symlinks: string[];
  opts: BuildOptions | undefined;
  context: ProjectDiscoveryContext;
}): Promise<Set<string>> {
  const { files } = args;
  if (!files.length) return new Set();
  const unlisted = new Set(
    await findIndexedFilesNoLongerListed({
      projectRoot: args.projectRoot,
      unsignedFiles: files,
      listing: args.listing,
      manifest: { symlinks: args.symlinks },
    }),
  );
  // Git lists tracked paths even when an ignore rule hides them. The discovery matcher decides for those paths.
  const discovered = await discoveredCandidates(
    args.projectRoot,
    // path-identity: spelling -- The absence check returns the given candidate spellings without changing them.
    files.filter((file) => !unlisted.has(file)),
    args.opts,
    args.context,
  );
  // path-identity: spelling -- The discovery matcher only filters the candidate list, it does not respell it.
  return new Set(files.filter((file) => !discovered.has(file)));
}

/** `files` without the excluded ones; the same array when nothing is excluded. */
function withoutFiles(files: string[], excluded: ReadonlySet<string>): string[] {
  return excluded.size ? files.filter((file) => !excluded.has(file)) : files;
}

/**
 * What the untracked listing's Git child reports about tracked files: those Git cannot compare, and each path's
 * spelling. Each is read on first use.
 */
export type GitWorktreeSignals = {
  flaggedFiles: () => readonly string[];
  /** Whether the listing names `file` as an untracked path, which needs no tracked path read. */
  isUntracked: (file: string) => boolean;
  isCurrentSpelling: (file: string) => boolean;
  /** Every tracked and untracked path as the listing spells it. */
  listedFiles: () => Iterable<string>;
};

function* listedPaths(tracked: ReadonlySet<string>, untracked: ReadonlySet<string>): Generator<string> {
  yield* tracked;
  yield* untracked;
}

/**
 * Tracked files whose worktree Git cannot compare with the index, and the spelling Git records for each tracked or
 * untracked path. Both come from the listing `listUntrackedProjectFiles` reads, so a caller that lists untracked files
 * first (or at the same time) spawns no further Git child.
 */
export async function listGitWorktreeSignals(
  projectRoot: string,
  discovery: ProjectFileDiscoveryOptions | undefined,
  discoveryContext: ProjectDiscoveryContext,
): Promise<GitWorktreeSignals> {
  const listing = await listUntrackedAndFlaggedFiles(projectRoot, {
    respectGitignore: discovery?.useGitignore !== false,
    discoveryCache: discoveryContext.git,
  });
  const untracked = new Set(listing.untracked);
  return {
    flaggedFiles: listing.flaggedFiles,
    isUntracked: (file) => untracked.has(file),
    isCurrentSpelling: (file) =>
      // path-identity: spelling -- The worktree listing intentionally distinguishes paths renamed only in case.
      listing.trackedPaths().has(file) ||
      // path-identity: spelling -- An untracked path must also have the same spelling.
      untracked.has(file),
    listedFiles: () => listedPaths(listing.trackedPaths(), untracked),
  };
}

/**
 * Files the manifest has not seen, or whose current stat differs from the manifest's `mtime:size` signature. A file
 * that cannot be read counts as stale. Non-strict signatures are `${mtimeMs}:${size}`; strict ones append the content
 * hash, so either form matches when the stat prefix does. `signatures` holds the stats that a caller read already
 * (`probePathSignatures`): a file in it costs no request here.
 */
export async function findStaleOrUnseenManifestFiles(
  files: readonly string[],
  trackedEntries: Record<string, ManifestFileEntry>,
  concurrency: number = PATH_EXISTS_PROBE_CONCURRENCY,
  signatures?: ReadonlyMap<string, string | null>,
): Promise<string[]> {
  const stale = await mapLimit([...files], concurrency, async (file) => {
    const entry = trackedEntries[file];
    if (!entry?.sig) return true;
    const known = signatures?.get(file);
    if (known !== undefined) return known === null || !matchesStatSignature(entry.sig, known);
    try {
      return !matchesStatSignature(entry.sig, statSignature(await fsp.stat(file)));
    } catch {
      return true;
    }
  });
  return files.filter((_, index) => stale[index]);
}

/**
 * The submodules an update lists, and their files as Git spells them. A changed submodule is one path (its gitlink) in
 * the superproject's diff, so its own tracked and untracked files are listed as cold discovery lists them. The
 * submodules are the diff's changed gitlinks plus the ones the manifest recorded as dirty, so a submodule restored
 * since is reconciled once. A manifest that recorded none (absent or invalid) reconciles every submodule.
 */
async function listReconciledSubmoduleFiles(args: {
  projectRoot: string;
  changedSubmodules: readonly string[];
  /** Submodules the manifest recorded as dirty, or undefined when it recorded none. */
  recordedSubmodules: readonly string[] | undefined;
  opts: BuildOptions | undefined;
  context: ProjectDiscoveryContext;
  concurrency: number;
}): Promise<string[]> {
  const directories = new Set([...args.changedSubmodules, ...(args.recordedSubmodules ?? [])]);
  if (args.recordedSubmodules === undefined) {
    for (const directory of await listGitSubmoduleDirectories(args.projectRoot)) directories.add(directory);
  }
  const initialized = await mapLimit([...directories], args.concurrency, async (directory) =>
    (await pathExists(path.join(directory, ".git"))) ? directory : null,
  );
  const respectGitignore = args.opts?.discovery?.useGitignore !== false;
  const listings = await mapLimit(
    initialized.filter((directory): directory is string => directory !== null),
    args.concurrency,
    (directory) => listSubmoduleFiles(directory, { respectGitignore, discoveryCache: args.context.git }),
  );
  return listings.flat();
}

function parentDirectory(file: string): string {
  const separator = file.lastIndexOf("/");
  if (separator < 0) return ".";
  return file.slice(0, separator);
}

/**
 * The files among `files` that exist. A directory is probed only once its parent is known to exist, so the files of an
 * absent directory tree cost one probe at its top: a sparse checkout flags every file it leaves out, and most of those
 * directories are absent. A file is probed only when its directory exists.
 */
async function findExistingFiles(
  projectRoot: string,
  files: readonly string[],
  concurrency: number,
): Promise<string[]> {
  if (!files.length) return [];
  const root = normalizePath(path.resolve(projectRoot));
  const rootPrefix = root.endsWith("/") ? root : `${root}/`;
  const directoryProbes = new Map<string, Promise<boolean>>();
  const directoryExists = (directory: string): Promise<boolean> => {
    let probe = directoryProbes.get(directory);
    if (!probe) {
      probe = probeDirectory(directory);
      directoryProbes.set(directory, probe);
    }
    return probe;
  };
  const probeDirectory = async (directory: string): Promise<boolean> => {
    // The root, and anything outside it, is not probed: callers pass files inside the root.
    if (!directory.startsWith(rootPrefix)) return true;
    return (await directoryExists(parentDirectory(directory))) && (await pathExists(directory));
  };
  const directories = new Set(files.map(parentDirectory));
  const existingDirectories = new Set<string>();
  await mapLimit([...directories], concurrency, async (directory) => {
    if (await directoryExists(directory)) existingDirectories.add(directory);
  });
  const inExistingDirectory = files.filter((file) => existingDirectories.has(parentDirectory(file)));
  const existence = await probePathExistence(inExistingDirectory, concurrency);
  return inExistingDirectory.filter((file) => existence.get(file));
}

/** Changes Git's diff and index listings cannot show, found by comparing files with the manifest. */
export type GitHiddenChanges = {
  /**
   * Files for a signature check: the submodule, flagged and respelled files whose stat differs from the manifest, or
   * that it has not seen.
   */
  files: string[];
  /** Manifest paths retired because Git now spells their file differently (a case-only rename). */
  retiredTrackedFiles: string[];
  /** Paths a caller removes from its own candidates: the retired keys, and candidates Git does not spell that way. */
  droppedSpellings: Set<string>;
};

/**
 * Reconciles the changes Git's diff and index listings cannot show. Each file it names is one an update verifies
 * against the manifest by stat, because Git has nothing to say about it.
 *
 * - A changed submodule is one path (its gitlink) in the superproject's diff, so its own files are listed
 *   (`listReconciledSubmoduleFiles`). Inside a submodule only that listing says how Git spells a file, so it also
 *   settles a case-only rename there.
 * - A tracked file flagged assume-unchanged or skip-worktree is omitted from every Git diff. The files flagged now and
 *   those the manifest recorded as flagged are both verified: clearing a flag (`git sparse-checkout add` does) shows
 *   a file that differs from `lastCommit` in the diff, but one that matches it nowhere. A flagged file the manifest
 *   has is compared by stat. One it lacks is a file that was absent, or is not discovered; it is indexed when it now
 *   exists and discovery accepts it.
 * - Git's diff names no file when a case-only rename arrives through the index's spelling alone (a branch switch,
 *   `git reset --hard`, `git checkout -f`), so every manifest key is compared with the spelling of the listing the update
 *   already read (`findRespelledTrackedFiles`).
 *
 * `args.trackedEntries` loses the manifest keys retired for a case-only rename, so the candidates that follow see the
 * file's new spelling as unseen.
 */
export async function reconcileGitHiddenChanges(args: {
  projectRoot: string;
  trackedEntries: Record<string, ManifestFileEntry>;
  /** Files Git's diff, the manifest's dirty record or the untracked listing already named. */
  gitCandidates: readonly string[];
  /** The gitlinks Git's diff reports as changed. */
  changedSubmodules: readonly string[];
  /** What the manifest recorded about submodules and flags; undefined when there is no manifest. */
  manifest: Pick<IndexManifest, "gitDirtySubmodules" | "gitFlaggedFiles"> | undefined;
  signals: GitWorktreeSignals;
  opts: BuildOptions | undefined;
  context: ProjectDiscoveryContext;
  concurrency?: number;
}): Promise<GitHiddenChanges> {
  const concurrency = args.concurrency ?? PATH_EXISTS_PROBE_CONCURRENCY;
  const submoduleFiles = await listReconciledSubmoduleFiles({
    projectRoot: args.projectRoot,
    changedSubmodules: args.changedSubmodules,
    recordedSubmodules: args.manifest?.gitDirtySubmodules,
    opts: args.opts,
    context: args.context,
    concurrency,
  });
  let submoduleSpellings: Set<string> | undefined;
  const isCurrentSpelling = (file: string): boolean => {
    if (args.signals.isCurrentSpelling(file)) return true;
    submoduleSpellings ??= new Set(submoduleFiles);
    return submoduleSpellings.has(file);
  };
  // Iterated more than once: the exact-spelling check reads it, and so does the folding pass.
  const listedFiles: Iterable<string> = {
    *[Symbol.iterator]() {
      yield* args.signals.listedFiles();
      yield* submoduleFiles;
    },
  };
  const respelled = findRespelledTrackedFiles(args.trackedEntries, listedFiles, isCurrentSpelling, args.gitCandidates);
  for (const key of respelled.retiredTrackedFiles) delete args.trackedEntries[key];

  const verified = new Set(
    await filterIncrementalDiscoveryCandidates(
      args.projectRoot,
      [...submoduleFiles, ...respelled.respelledFiles],
      args.trackedEntries,
      args.opts,
      args.context,
    ),
  );
  const flagged = new Set([...args.signals.flaggedFiles(), ...(args.manifest?.gitFlaggedFiles ?? [])]);
  const unindexedFlagged: string[] = [];
  for (const file of flagged) {
    if (respelled.droppedSpellings.has(file)) continue;
    if (Object.hasOwn(args.trackedEntries, file)) verified.add(file);
    else unindexedFlagged.push(file);
  }
  const reappeared = await filterIncrementalDiscoveryCandidates(
    args.projectRoot,
    await findExistingFiles(args.projectRoot, unindexedFlagged, concurrency),
    args.trackedEntries,
    args.opts,
    args.context,
  );
  for (const file of reappeared) verified.add(file);
  return {
    files: await findStaleOrUnseenManifestFiles([...verified], args.trackedEntries, concurrency),
    retiredTrackedFiles: respelled.retiredTrackedFiles,
    droppedSpellings: respelled.droppedSpellings,
  };
}

/**
 * Whether the listing settles every spelling by exact lookups, so no path needs case folding: each manifest key and each
 * candidate is listed verbatim, and no two listed paths differ only in case. Then no key is retired and no candidate
 * dropped. Listed paths are `/`-separated, so lowercasing one is its `fileIdentityKey` on a case-insensitive file
 * system. A path without an uppercase letter can collide only with one that has, which finds it by lookup; a listing
 * without uppercase letters is checked by one lowercase pass and no allocation.
 */
function isSpellingSettled(
  trackedEntries: Record<string, ManifestFileEntry>,
  listedFiles: Iterable<string>,
  isListed: (file: string) => boolean,
  candidates: readonly string[],
): boolean {
  if (!candidates.every((candidate) => isListed(candidate))) return false;
  if (!Object.keys(trackedEntries).every((key) => isListed(key))) return false;
  const lowercased = new Set<string>();
  for (const file of listedFiles) {
    const lowercase = file.toLowerCase();
    if (lowercase === file) continue;
    if (isListed(lowercase) || lowercased.has(lowercase)) return false;
    lowercased.add(lowercase);
  }
  return true;
}

/**
 * On a case-insensitive file system a rename that only changes case leaves the manifest key spelled the old way, and an
 * existence probe still finds the file. Both spellings then index one file: the stale key's edges outlive the rename and
 * which spelling a module carries depends on processing order. Git's listing spells each file one way, and a cold build
 * keeps that spelling, so the update does too:
 *
 * - A manifest key that the listing does not spell, or that a later listed spelling of the same file replaces, is retired
 *   when the listing spells that file another way. A listed spelling the manifest does not hold is `respelledFiles`, which
 *   an update indexes as new.
 * - A candidate the manifest does not hold, which names a spelling the listing does not use for that file (a diff names
 *   both spellings of a renamed file), is dropped. `droppedSpellings` holds those and the retired keys, which a diff still
 *   names as deleted.
 *
 * An index can hold one path in two spellings at once (after a conflicted stash pop, or `git checkout HEAD -- <old
 * spelling>` following a staged case rename). A cold build then keeps the last spelling it lists
 * (`normalizeIndexedFileInputs`), and so does this.
 *
 * The comparison is in memory, with no Git child and no stat. An exact-spelling check (`isSpellingSettled`) settles the
 * common update without case folding. Otherwise every listed path is case-folded once, and keys and candidates the
 * listing spells itself are settled by an exact lookup. `listedFiles` is read twice then, so it must be re-iterable (a
 * generator is not).
 */
export function findRespelledTrackedFiles(
  trackedEntries: Record<string, ManifestFileEntry>,
  listedFiles: Iterable<string>,
  isListed: (file: string) => boolean,
  candidates: readonly string[] = [],
): { retiredTrackedFiles: string[]; respelledFiles: string[]; droppedSpellings: Set<string> } {
  const unrespelled = { retiredTrackedFiles: [], respelledFiles: [], droppedSpellings: new Set<string>() };
  if (!isFileIdentityCaseInsensitive()) return unrespelled;
  if (isSpellingSettled(trackedEntries, listedFiles, isListed, candidates)) return unrespelled;
  const spellingByIdentity = new Map<string, string>();
  // Listed spellings that a later listed spelling of the same file replaces.
  const outranked = new Set<string>();
  for (const file of listedFiles) {
    const identity = fileIdentityKey(file);
    const earlier = spellingByIdentity.get(identity);
    if (earlier !== undefined && earlier !== file) outranked.add(earlier);
    spellingByIdentity.set(identity, file);
  }
  const isListedSpelling = (file: string): boolean => isListed(file) && !outranked.has(file);
  const retired = new Set<string>();
  const respelledFiles = new Set<string>();
  const replacedBy = (file: string): string | undefined => {
    const spelling = spellingByIdentity.get(fileIdentityKey(file));
    return spelling === file ? undefined : spelling;
  };
  for (const key of Object.keys(trackedEntries)) {
    if (isListedSpelling(key)) continue;
    const spelling = replacedBy(key);
    if (spelling === undefined) continue;
    retired.add(key);
    if (!Object.hasOwn(trackedEntries, spelling)) respelledFiles.add(spelling);
  }
  const droppedSpellings = new Set(retired);
  for (const candidate of new Set(candidates)) {
    if (Object.hasOwn(trackedEntries, candidate) || isListedSpelling(candidate)) continue;
    const spelling = replacedBy(candidate);
    if (spelling === undefined) continue;
    droppedSpellings.add(candidate);
    if (!Object.hasOwn(trackedEntries, spelling)) respelledFiles.add(spelling);
  }
  return {
    retiredTrackedFiles: Array.from(retired),
    respelledFiles: Array.from(respelledFiles),
    droppedSpellings,
  };
}

/**
 * Whether Git can vouch for this build's discovery. A default Git listing that declined the scan root cannot cover
 * additions or freshness there. Opting out of ignore rules uses an unfiltered worktree listing when Git covers the root.
 */
export async function canUseIncrementalDiscoveryFastPath(
  projectRoot: string,
  opts: BuildOptions | undefined,
  context: ProjectDiscoveryContext,
): Promise<boolean> {
  if (opts?.cacheStrict) return false;
  const discovery = opts?.discovery?.useGitignore === false ? undefined : opts?.discovery;
  return await discoveryListsThroughGit(context, projectRoot, discovery, opts?.logLevel);
}

/**
 * Resolve the current project file list from the on-disk manifest plus a cheap Git
 * reconciliation, without building or parsing anything. Returns `null` whenever the
 * fast path cannot be trusted to be complete: no manifest yet, a discovery-option
 * change since the manifest was written, an ignore configuration that the caller's
 * operation hashed and that differs from the manifest's, an indexed file that Git's
 * listing no longer holds, no Git repository, `--cache-strict`, or a
 * Git command failure (most commonly a manifest commit that no longer exists, e.g.
 * after a rebase or shallow-clone gc). Callers must fall back to a full
 * `listProjectFiles()` scan when this returns `null`.
 */
export type IncrementalFilePlan = {
  files: string[];
  manifestUpdatedAt: number;
  /** Discovery hash used to check this plan, absent on a path-only freshness poll. */
  configHash: string | undefined;
  workingTreeDiffFiles: string[];
  untrackedFiles: string[];
  /** Candidate probes from this plan, for an index update in the same discovery operation. */
  presentMapped?: ReadonlyMap<string, string | null>;
  /** Manifest paths retired because Git now spells their file differently (a case-only rename). */
  retiredTrackedFiles: string[];
  /** The part of `workingTreeDiffFiles` Git cannot report on: submodule and flagged files, verified by stat. */
  hiddenChangeFiles: string[];
  linked: LinkedFilesPlan;
  /**
   * The manifest's files as they were before Git's diff read the worktree, and each candidate as it was after. Whatever
   * changes later differs from them, so they are the freshness baseline of an index that this plan leads to.
   */
  stats: PathStats;
};

export async function resolveIncrementalFilePlan(
  projectRoot: string,
  opts: BuildOptions | undefined,
  discoveryContext?: ProjectDiscoveryContext,
  mode?: "path-poll",
): Promise<IncrementalFilePlan | null> {
  const manifest = await loadManifest(projectRoot, opts);
  if (!manifest) return null;
  if (!manifest.buildOptions) return null;
  const changedOptions = diffBuildOptions(manifest.buildOptions, opts);
  if (changedOptions.some((option) => ["discovery", "languageExtensions", "coreAlgorithm"].includes(option)))
    return null;

  if (opts?.cacheStrict) return null;
  if (!manifest.lastCommit) return null;

  let worktreeDiff: Promise<void> | undefined;
  try {
    const trackedEntries = sanitizeManifestEntriesForRoot(projectRoot, manifest.files);
    const manifestTransient = new Set(
      sanitizeManifestTransientFilesForRoot(projectRoot, projectRoot, manifest.transientFiles),
    );
    const context = discoveryContext ?? createProjectDiscoveryContext(projectRoot);
    const stats = await statPaths(Object.keys(trackedEntries));
    if (mode !== "path-poll") worktreeDiff = startWorktreeDiff(projectRoot, manifest, context);
    // A bare listing checks ignore rules: Git lists tracked paths that discovery may now hide. A path-only
    // freshness poll only checks source changes and does not validate the configuration that led to the list.
    const configHash =
      mode === "path-poll"
        ? undefined
        : await (findSharedConfigHash(context, projectRoot) ?? computeConfigHash(projectRoot, opts?.logLevel, context));
    if (configHash) {
      if (configHashChanged(manifest, configHash)) return null;
      if (!(await canUseIncrementalDiscoveryFastPath(projectRoot, opts, context))) return null;
    }
    const { trackedFiles, unsignedFiles } = await partitionTrackedManifestFiles(trackedEntries, stats);

    // Diff against the working tree, not just the current commit: a file that was
    // `git add`ed but never committed is neither in the manifest (not yet indexed) nor
    // reported by `git ls-files --others` (it is no longer "untracked" once staged), so
    // a commit-only diff would miss it entirely whenever HEAD hasn't moved. Diffing the
    // last-indexed commit against WORKTREE catches staged and unstaged tracked-file
    // changes together, including new commits made since (working tree reflects those
    // too when clean), so this replaces the narrower commit-to-commit comparison.
    const [diffResult, untrackedResult, candidatesResult, signalsResult] = await Promise.allSettled([
      listWorktreeChanges(projectRoot, manifest.lastCommit, context),
      listUntrackedProjectFiles(
        projectRoot,
        opts?.discovery,
        true,
        context,
        opts?.languageExtensions,
        provenMembership(trackedEntries, manifestTransient),
      ),
      collectGitManifestChangeCandidates(projectRoot, trackedEntries, context, manifest),
      listGitWorktreeSignals(projectRoot, opts?.discovery, context),
    ]);
    // A failed Git probe must not leave another child holding the project directory open.
    if (diffResult.status === "rejected") throw diffResult.reason;
    if (untrackedResult.status === "rejected") throw untrackedResult.reason;
    if (candidatesResult.status === "rejected") throw candidatesResult.reason;
    if (signalsResult.status === "rejected") throw signalsResult.reason;
    const diff = diffResult.value;
    const { files: untrackedFiles, presentMapped, rejectedMapped } = untrackedResult.value;
    const manifestCandidates = candidatesResult.value;
    const signals = signalsResult.value;
    const hidden = await reconcileGitHiddenChanges({
      projectRoot,
      trackedEntries,
      gitCandidates: [...diff.files, ...manifestCandidates, ...untrackedFiles],
      changedSubmodules: diff.gitlinks,
      manifest,
      signals,
      opts,
      context,
    });
    // An ignore file that no remaining candidate has above it hides files without changing that hash: the listing that
    // names the untracked files no longer holds them. A file the listing spells another way (a case-only rename) is
    // retired above, and is no file that the listing lost.
    const respelledFiles = new Set(hidden.retiredTrackedFiles);
    const listing = gitWorktreeListing(signals, projectRoot, opts?.discovery, context, opts?.logLevel);
    const unlisted = await findIndexedFilesNoLongerListed({
      projectRoot,
      unsignedFiles: respelledFiles.size ? unsignedFiles.filter((file) => !respelledFiles.has(file)) : unsignedFiles,
      listing,
      manifest,
    });
    if (unlisted.length) return null;
    for (const file of hidden.retiredTrackedFiles) trackedFiles.delete(file);
    // A transient file is one that a caller named and discovery did not list. This plan names no file, so it keeps such
    // a file only while discovery lists it, whether Git's diff names the file (an edited one) or not.
    const excludedTransient = await findUndiscoveredFiles({
      projectRoot,
      files: Array.from(manifestTransient).filter((file) => trackedFiles.has(file)),
      listing,
      symlinks: manifest.symlinks ?? [],
      opts,
      context,
    });
    for (const file of excludedTransient) trackedFiles.delete(file);
    const gitDiffFiles = await filterIncrementalDiscoveryCandidates(
      projectRoot,
      [...new Set([...diff.files, ...manifestCandidates])].filter((file) => !hidden.droppedSpellings.has(file)),
      trackedEntries,
      opts,
      context,
    );
    const workingTreeDiffFiles = withoutFiles([...new Set([...gitDiffFiles, ...hidden.files])], excludedTransient);

    // Git lists neither the files below a symlinked directory nor a link's changed target: a full listing's own
    // reading of the symlinks supplies them, and names the manifest files that no symlink reaches any more.
    const linked = await reconcileLinkedFiles({
      projectRoot,
      manifest,
      trackedEntries,
      opts,
      context,
      untrackedFiles,
      rejectedMapped,
    });
    // A retired file can still be a diff candidate that exists: its link now points outside the root.
    const retiredLinked = new Set(linked.retiredFiles);
    for (const file of retiredLinked) trackedFiles.delete(file);
    const files = new Set<string>(trackedFiles);
    const diffFiles = withoutFiles(workingTreeDiffFiles, retiredLinked);
    const acceptedUntracked = withoutFiles(untrackedFiles, retiredLinked);
    const isPresentMapped = (file: string): boolean => mappedPathObservation(presentMapped, file) !== undefined;
    const candidatePaths = [...diffFiles, ...acceptedUntracked].filter((file) => !isPresentMapped(file));
    // path-identity: spelling -- Each probe answers under the spelling it received.
    for (const [file, stat] of await statPaths(candidatePaths)) stats.set(file, stat);
    // path-identity: spelling -- Every candidate that is not mapped was probed under this spelling.
    const exists = (file: string): boolean => isPresentMapped(file) || stats.get(file) !== null;
    for (const file of diffFiles) if (exists(file)) files.add(file);
    for (const file of acceptedUntracked) if (exists(file)) files.add(file);
    for (const file of linked.files) files.add(file);
    return {
      files: Array.from(files).sort(),
      manifestUpdatedAt: manifest.updatedAt,
      configHash: configHash?.hash,
      workingTreeDiffFiles: diffFiles,
      untrackedFiles: acceptedUntracked,
      ...(presentMapped ? { presentMapped } : {}),
      retiredTrackedFiles: hidden.retiredTrackedFiles,
      hiddenChangeFiles: withoutFiles(withoutFiles(hidden.files, excludedTransient), retiredLinked),
      linked,
      stats,
    };
  } catch {
    // Any failure here (stale/missing manifest commit, transient Git error, ...) means
    // the fast path cannot be trusted. Fall back to a full scan rather than risk an
    // incomplete or stale file list.
    return null;
  } finally {
    // An early return must not leave a Git process holding the project directory open.
    await worktreeDiff;
  }
}
