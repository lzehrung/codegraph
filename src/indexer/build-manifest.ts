import path from "node:path";
import { performance } from "node:perf_hooks";
import { getGitHeadOrEmptyTree, listChangedFileEntries, listFlaggedTrackedFiles } from "../util/git.js";
import { logWithLevel } from "../logging.js";
import {
  computeConfigHash,
  MANIFEST_VERSION,
  recordConfigHashResult,
  summarizeBuildOptions,
  transformManifestEntries,
  writeManifest,
  type IndexManifest,
  type ManifestFileEntry,
} from "./build-cache.js";
import { cacheRelativePath, pruneDiskModuleCache } from "./build-cache/module-cache.js";
import type { JsonCandidateRecord } from "./build-cache/json-candidates.js";
import type { GraphCacheEntry, GraphBuildOptions } from "../graphs/types.js";
import {
  createDiscoveredFileMatcher,
  DEFAULT_PROJECT_PATTERNS,
  type ProjectDiscoveryContext,
} from "../util/project-files.js";
import { createRootPathMapper, sortProjectFiles } from "../util/paths.js";
import { languageExtensionPatterns } from "../languages.js";
import type { BuildOptions, BuildReport, ManifestReport } from "./types.js";
import { compareStrings } from "../util/strings.js";

export function toManifestFileEntry(entry: GraphCacheEntry): ManifestFileEntry | undefined {
  if (!entry.sig) return undefined;
  return {
    sig: entry.sig,
    ...(entry.gitSig ? { gitSig: entry.gitSig } : {}),
    ...(entry.sqlCorpusSig ? { sqlCorpusSig: entry.sqlCorpusSig } : {}),
    ...(entry.declarationSpecifiers ? { declarationSpecifiers: entry.declarationSpecifiers } : {}),
    edges: entry.edges,
  };
}

/**
 * Store the declared-container index with project-relative file paths, matching how manifest
 * file keys are stored, so a relocated project root does not invalidate the index. Names and
 * file lists are sorted for a stable serialized form.
 */
function serializeDeclaredContainers(
  projectRoot: string,
  index: Map<string, readonly string[]> | Record<string, readonly string[]>,
): Record<string, string[]> {
  const entries = index instanceof Map ? [...index] : Object.entries(index);
  const serialized: Record<string, string[]> = {};
  for (const [name, files] of entries.sort(([left], [right]) => compareStrings(left, right))) {
    serialized[name] = files
      .map((file) => cacheRelativePath(projectRoot, file))
      .sort((left, right) => compareStrings(left, right));
  }
  return serialized;
}

function recordManifestTimingStep(timings: BuildReport["timings"] | undefined, name: string, startedAt: number): void {
  if (!timings) return;
  (timings.steps ??= []).push({ name, ms: Math.round(performance.now() - startedAt) });
}

/** The manifest's file entries in listing order (see `sortProjectFiles`), so two builds of one tree write one key order. */
function recordInListingOrder(
  files: Map<string, ManifestFileEntry> | Record<string, ManifestFileEntry>,
): Record<string, ManifestFileEntry> {
  const byFile = files instanceof Map ? files : new Map(Object.entries(files));
  const ordered: Record<string, ManifestFileEntry> = {};
  for (const file of sortProjectFiles(byFile.keys())) {
    const entry = byFile.get(file);
    if (entry) ordered[file] = entry;
  }
  return ordered;
}

export async function writeIndexManifestSnapshot(args: {
  projectRoot: string;
  opts: BuildOptions | undefined;
  graphOptions: GraphBuildOptions;
  files: Map<string, ManifestFileEntry> | Record<string, ManifestFileEntry>;
  publicationId: string;
  projectEdgesDigest: string | undefined;
  timings: BuildReport["timings"] | undefined;
  manifestReport: ManifestReport | undefined;
  allowEmpty?: boolean;
  transientFiles?: string[];
  /** Absolute paths of the symlinks, and of the missing candidates, a listing screened; see `IndexManifest.symlinks`. */
  symlinks?: string[];
  /** Resolver inputs not represented in the manifest's file list, already project-relative. */
  unlistedSymlinkTargets?: IndexManifest["unlistedSymlinkTargets"];
  declaredContainers?: Map<string, readonly string[]> | Record<string, readonly string[]>;
  jsonCandidates?: JsonCandidateRecord[];
  resolverEnvironmentFingerprint?: string;
  /** When present, used verbatim instead of hashing config files again. */
  configHash?: { hash: string; error?: string };
  /** When present, used for hashing instead of creating a standalone discovery context. */
  discoveryContext?: ProjectDiscoveryContext;
}): Promise<boolean> {
  const files = recordInListingOrder(args.files);
  if (!Object.keys(files).length && !args.allowEmpty) return false;
  const writeManifestStart = performance.now();
  const gitHeadStartedAt = performance.now();
  const lastCommit = await getGitHeadOrEmptyTree(args.projectRoot, args.discoveryContext?.git);
  recordManifestTimingStep(args.timings, "git-head", gitHeadStartedAt);
  let gitDirtyFiles: string[] | undefined;
  let gitDirtySubmodules: string[] | undefined;
  let gitFlaggedFiles: string[] | undefined;
  if (lastCommit) {
    try {
      // The diff is not shared with the update that precedes this write: an edit made while that update ran must be
      // recorded, or the next update would trust a state older than the one it indexed. The flagged files come from that
      // update's own listing, so no further Git child runs; a flag set after the listing is verified by the next update
      // only while it is still set.
      const flaggedListingOptions = args.discoveryContext ? { discoveryCache: args.discoveryContext.git } : {};
      const [changedResult, flaggedResult] = await Promise.allSettled([
        listChangedFileEntries(args.projectRoot, {
          base: lastCommit,
          head: "WORKTREE",
          includeRenameSources: true,
          includeHiddenSubmoduleChanges: true,
        }),
        listFlaggedTrackedFiles(args.projectRoot, flaggedListingOptions),
      ]);
      // A failed Git child must not leave the other holding the project directory open.
      if (changedResult.status === "rejected") throw changedResult.reason;
      if (flaggedResult.status === "rejected") throw flaggedResult.reason;
      const changed = changedResult.value;
      const matchesDiscovery = createDiscoveredFileMatcher(
        args.projectRoot,
        args.opts?.discovery?.globRoot ?? args.projectRoot,
        [...DEFAULT_PROJECT_PATTERNS, ...languageExtensionPatterns(args.opts?.languageExtensions)],
        args.opts?.discovery,
      );
      // A submodule is recorded as one directory; its own files are listed when the next update reconciles it.
      const gitlinks = new Set(changed.gitlinks);
      // A dirty file matters to the next update when it is indexed now, or could be once it changes back.
      const mayBeIndexed = (file: string): boolean => Object.hasOwn(files, file) || matchesDiscovery(file);
      gitDirtyFiles = changed.files.filter((file) => !gitlinks.has(file) && mayBeIndexed(file));
      gitDirtySubmodules = changed.gitlinks;
      // Every flagged file is recorded, indexed or not: clearing a flag can bring back a file the index never saw.
      gitFlaggedFiles = flaggedResult.value.map(createRootPathMapper(args.projectRoot).toRelative);
    } catch (error) {
      logWithLevel(
        args.opts?.logLevel,
        "warn",
        "Warning: Failed to record Git worktree changes; incremental updates will reconcile tracked blob ids.",
        error,
      );
    }
  }
  const configHashStartedAt = performance.now();
  const configHashResult =
    args.configHash ?? (await computeConfigHash(args.projectRoot, args.opts?.logLevel, args.discoveryContext));
  recordManifestTimingStep(args.timings, "config-hash", configHashStartedAt);
  const configHash = recordConfigHashResult(args.manifestReport, configHashResult, args.opts?.logLevel);
  const transformStartedAt = performance.now();
  const manifestData: IndexManifest = {
    version: MANIFEST_VERSION,
    projectRoot: path.resolve(args.projectRoot).replace(/\\/g, "/"),
    updatedAt: Date.now(),
    publicationId: args.publicationId,
    ...(lastCommit ? { lastCommit } : {}),
    ...(gitDirtyFiles !== undefined
      ? { gitDirtyFiles: gitDirtyFiles.map((file) => cacheRelativePath(args.projectRoot, file)) }
      : {}),
    ...(gitDirtySubmodules !== undefined
      ? { gitDirtySubmodules: gitDirtySubmodules.map((directory) => cacheRelativePath(args.projectRoot, directory)) }
      : {}),
    ...(gitFlaggedFiles !== undefined ? { gitFlaggedFiles } : {}),
    ...(configHash ? { configHash } : {}),
    graphOptions: args.graphOptions,
    buildOptions: summarizeBuildOptions(args.opts),
    ...(args.resolverEnvironmentFingerprint
      ? { resolverEnvironmentFingerprint: args.resolverEnvironmentFingerprint }
      : {}),
    files: transformManifestEntries(args.projectRoot, files, true),
    ...(args.projectEdgesDigest !== undefined ? { projectEdgesDigest: args.projectEdgesDigest } : {}),
    ...(args.declaredContainers !== undefined
      ? { declaredContainers: serializeDeclaredContainers(args.projectRoot, args.declaredContainers) }
      : {}),
    ...(args.jsonCandidates !== undefined ? { jsonCandidates: args.jsonCandidates } : {}),
    transientFiles: (args.transientFiles ?? []).map((file) =>
      path.relative(args.projectRoot, file).replace(/\\/g, "/"),
    ),
    ...(args.symlinks !== undefined
      ? { symlinks: sortProjectFiles(new Set(args.symlinks.map(createRootPathMapper(args.projectRoot).toRelative))) }
      : {}),
    ...(args.unlistedSymlinkTargets !== undefined ? { unlistedSymlinkTargets: args.unlistedSymlinkTargets } : {}),
  };
  recordManifestTimingStep(args.timings, "manifest-transform", transformStartedAt);
  const manifestWriteStartedAt = performance.now();
  const manifestWritten = await writeManifest(args.projectRoot, args.opts, manifestData, files);
  recordManifestTimingStep(args.timings, "manifest-write", manifestWriteStartedAt);
  if (manifestWritten) {
    // Time this only when pruning actually runs. A failed manifest write skips it, and a
    // recorded step would report work that never happened.
    const cachePruneStartedAt = performance.now();
    pruneDiskModuleCache(args.projectRoot, Object.keys(files), args.opts);
    recordManifestTimingStep(args.timings, "cache-prune", cachePruneStartedAt);
  }
  if (args.timings) {
    args.timings.writeManifestMs = Math.round(performance.now() - writeManifestStart);
  }
  return manifestWritten;
}
