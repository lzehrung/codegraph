import { AsyncLocalStorage } from "node:async_hooks";
import fsp from "node:fs/promises";
import path from "node:path";
import { boundList } from "../presentation/bounds.js";
import {
  buildDiscoveredProjectIndex,
  discoverIndexSources,
  emitIndexCheckActivity,
  emitIndexCheckStart,
  type IndexSourceListing,
} from "../indexer/build-index.js";
import { attachQuerySyntaxViews, detachQuerySyntaxViews, type QuerySyntaxViews } from "../indexer/parsed-cache.js";
import { resolveIncrementalFilePlan, type IncrementalFilePlan, type PathStats } from "../indexer/incremental-plan.js";
import { computeConfigHash } from "../indexer/build-cache/manifest.js";
import { runWithRepositoryAnchorMemo } from "../util/repository-anchor.js";
import type {
  BuildOptions,
  BuildReport,
  IncrementalBuildOptions,
  ProjectIndex,
  ResolverConfigInputs,
} from "../indexer/types.js";
import { tryLoadDetailedSymbolGraphSnapshot, writeDetailedSymbolGraphSnapshot } from "../indexer/build-cache.js";
import { buildSymbolGraphDetailed } from "../graphs/symbol-graph-detailed.js";
import { detailedGraphShadowCompareEnabled } from "../graphs/detailed-graph-shadow.js";
import {
  buildDetailedGraphWithReuse,
  indexServesIncrementalDetailedGraph,
  type DetailedGraphState,
} from "../graphs/detailed-graph-reuse.js";
import { enableDependencyRecording, isRecordingIndex } from "../indexer/dependency-recorder.js";
import { logWithLevel } from "../logging.js";
import { buildSymbolGraph, type SymbolGraph } from "../graphs/symbol-graph.js";
import type { Graph } from "../types.js";
import {
  createProjectDiscoveryContext,
  readProjectDiscoveryFileText,
  type ProjectDiscoveryContext,
  type ProjectFileDiscoveryOptions,
} from "../util/project-files.js";
import { mapLimit } from "../util/concurrency.js";
import { fileIdentityKey, normalizePath, toProjectDisplayPath } from "../util/paths.js";
import {
  hasDiscoveryOptions,
  loadCodegraphConfigThrough,
  mergeDiscoveryOptions,
  mergeGraphOptions,
} from "../config.js";
import { normalizeLanguageExtensions } from "../languages.js";
import { createAgentFileLookup } from "./normalize.js";
import { summarizeAnalysis, type AnalysisSummary } from "../analysis-summary.js";
import { runSessionInvalidationHooks } from "./session-lifecycle.js";
import {
  registerSessionWatchHooks,
  watchVouchesFreshness,
  yieldToWatchEvents,
  type AgentChangeWatch,
  type WatchedBaseline,
} from "./watched-freshness.js";
import { prepareDuplicateAnalysis, type DuplicatePreparedAnalysis } from "../duplicates.js";
import { isMissingPathError } from "../util/errors.js";
import type { ConfigFileSignature } from "../util/resolution/tsconfig.js";
import {
  PYTHON_LEGACY_SETUP,
  PYTHON_MANIFEST,
  readPythonRootManifest,
} from "../util/resolution/python-source-layout.js";

export type AgentProjectSnapshot = {
  root: string;
  files: string[];
  fileLookup?: ReadonlyMap<string, string>;
  index: ProjectIndex;
  fileGraph: Graph;
  symbolGraph: SymbolGraph;
  buildReport?: BuildReport;
  analysis: AnalysisSummary;
  fileSignatures?: ReadonlyMap<string, AgentFileSignature>;
};

export type AgentLoadProjectOptions = {
  /**
   * - `eager` (default): detailed symbol graph (sidecar or buildSymbolGraphDetailed)
   * - `basic`: in-memory buildSymbolGraph from the loaded index (no detailed sidecar)
   * - `skip`: empty symbol graph
   */
  symbolGraph?: "eager" | "basic" | "skip";
};

export type AgentFreshnessPolicy = "manual" | "check" | "auto";

export type AgentFreshnessResult =
  | { state: "fresh" }
  | { state: "refreshed"; changedFiles: string[] }
  | {
      state: "stale";
      changedFiles: string[];
      changedFileCount: number;
      omittedChangedFileCount: number;
      reason: string;
    }
  | { state: "unchecked"; reason: string };

export type AgentSessionFreshnessOptions = {
  policy?: AgentFreshnessPolicy;
  maxAutoRefreshFiles?: number;
  maxAutoRefreshBytes?: number;
};

export type AgentSessionOptions = {
  root: string;
  discovery?: ProjectFileDiscoveryOptions;
  buildOptions?: BuildOptions;
  useConfig?: boolean;
  freshness?: AgentSessionFreshnessOptions;
};

export type AgentSession = {
  root?: string;
  discoverFiles?: () => Promise<string[]>;
  listFiles?: () => Promise<string[]>;
  loadProject: (loadOptions?: AgentLoadProjectOptions) => Promise<AgentProjectSnapshot>;
  /** Bucketed duplicate-detection analysis for the current index, memoized for the session. */
  loadDuplicateAnalysis?: () => Promise<DuplicatePreparedAnalysis>;
  checkFreshness?: () => Promise<AgentFreshnessResult>;
  /**
   * Drops the cached freshness result and any in-flight freshness check so the next `checkFreshness` scans
   * again. File-watcher hint: the pull check stays the authority. Does not invalidate the index itself.
   */
  markChanged?: () => void;
  invalidate: () => void;
};

/** A session without a freshness check reports itself fresh. */
export async function checkSessionFreshness(session: AgentSession): Promise<AgentFreshnessResult> {
  return session.checkFreshness ? await session.checkFreshness() : { state: "fresh" };
}

export function assertNoPrebuiltSessionWithBuildOptions(
  options: { session?: AgentSession; buildOptions?: BuildOptions },
  consumer: string,
): void {
  if (options.session && options.buildOptions) {
    throw new Error(`${consumer} cannot combine a prebuilt session with buildOptions.`);
  }
}

const EMPTY_SYMBOL_GRAPH: SymbolGraph = {
  nodes: new Map(),
  edges: [],
};
import { NATIVE_WORKER_AUTO_FILE_THRESHOLD } from "../indexer/build-workers.js";
export { NATIVE_WORKER_AUTO_FILE_THRESHOLD };
export const AGENT_FRESHNESS_CHECK_INTERVAL_MS = 5_000;
const DEFAULT_MAX_AUTO_REFRESH_FILES = 50;
const DEFAULT_MAX_AUTO_REFRESH_BYTES = 2_000_000;
const DEFAULT_MAX_FRESHNESS_CHANGED_FILES = 25;

type AgentProjectBaseSnapshot = Omit<AgentProjectSnapshot, "symbolGraph">;

export type AgentFileSignature = {
  file: string;
  size: number;
  mtimeMs: number;
};

type AgentDiscoverySettings = {
  discoveryOptions?: ProjectFileDiscoveryOptions;
  graphOptions?: BuildOptions["graph"];
  languageExtensions?: BuildOptions["languageExtensions"];
  cacheLocation?: BuildOptions["cacheLocation"];
};

type AgentSessionFilePlan = AgentDiscoverySettings & {
  files: string[];
  incrementalPlan?: IncrementalFilePlan;
  sourceListing?: IndexSourceListing;
  /** When file planning began, so the build reports the wait including discovery. */
  startedAt: number;
  /**
   * Discovery reached an indexed file through a symlink or junction. An edit at the link's target, which may lie in a
   * directory that the file watcher ignores, raises no event for the indexed path. Directory links that Git lists
   * through (Windows junctions) are looked for only in a plan made while a watch covered the session, the only plan
   * that records a baseline the watcher vouches for.
   */
  reachesLinkedFiles: boolean;
};

type PreparedRefresh = { plan: AgentSessionFilePlan; discoveryContext: ProjectDiscoveryContext; mark: WatchMark };
type RefreshListing = { session: AgentSession; take?: (() => PreparedRefresh | undefined) | undefined };
const refreshListing = new AsyncLocalStorage<RefreshListing>();

/** Share a successful freshness scan only with the load in the same MCP operation. */
export async function withRefreshListing<T>(session: AgentSession, run: () => Promise<T>): Promise<T> {
  const scope: RefreshListing = { session };
  try {
    return await refreshListing.run(scope, run);
  } finally {
    scope.take = undefined;
  }
}

type AgentFreshnessDiff = {
  changedFiles: string[];
  changedBytes: number;
};

type AgentConfigurationIdentity = {
  hash: string;
  error?: string;
  /** The files whose content the hash covers. */
  files: readonly string[];
};

/** The session's change generation and watch coverage when a scan or build began. */
type WatchMark = {
  generation: number;
  coverage: number | undefined;
  /** `performance.now()`, a clock that never moves back. */
  startedAt: number;
};

/** What a check answers when the file watcher vouches for the snapshot instead of a scan. */
const WATCHED_FRESH: AgentFreshnessResult = Object.freeze({ state: "fresh" });

/**
 * The settings of `options` and of the project's config file. One operation reads that file once, so the configuration
 * hash that a session records is never newer than the settings it runs with.
 */
async function resolveAgentDiscoverySettings(
  options: AgentSessionOptions,
  discoveryContext: ProjectDiscoveryContext,
): Promise<AgentDiscoverySettings> {
  const useConfig = options.useConfig ?? true;
  const readText = (file: string): Promise<string> => readProjectDiscoveryFileText(discoveryContext, file);
  const config = useConfig ? await loadCodegraphConfigThrough(options.root, readText) : {};
  const optionDiscovery = mergeDiscoveryOptions(options.buildOptions?.discovery, options.discovery);
  const discovery = mergeDiscoveryOptions(config.discovery, optionDiscovery);
  const graph = mergeGraphOptions(config.graph, options.buildOptions?.graph);
  const graphOptions = config.graph || options.buildOptions?.graph ? graph : undefined;
  const languageExtensions =
    normalizeLanguageExtensions(options.buildOptions?.languageExtensions) ?? config.languages?.extensions;
  const cacheLocation = options.buildOptions?.cacheLocation ?? config.cache?.location;
  const discoveryOptions = hasDiscoveryOptions(discovery)
    ? { ...discovery, globRoot: discovery.globRoot ?? options.root }
    : undefined;
  return {
    ...(discoveryOptions ? { discoveryOptions } : {}),
    ...(graphOptions ? { graphOptions } : {}),
    ...(languageExtensions ? { languageExtensions } : {}),
    ...(cacheLocation ? { cacheLocation } : {}),
  };
}

/**
 * Report discovery work while it runs. Discovery walks or Git-lists the whole project
 * before any file is parsed, and on a project holding a large ignored tree that phase can
 * dominate the command. Without these updates the only output is the one "Discovering
 * source files" line, which is indistinguishable from a hang.
 */
function agentDiscoveryProgressReporter(
  options: AgentSessionOptions,
): ((progress: { activity: string; current: number; total: number }) => void) | undefined {
  const buildOptions = options.buildOptions;
  if (!buildOptions?.onProgress) return undefined;
  return ({ activity, current, total }) => {
    emitIndexCheckActivity(buildOptions, activity, current, total);
  };
}

async function resolveAgentSessionFilePlan(
  options: AgentSessionOptions,
  discoveryContext = createProjectDiscoveryContext(options.root),
  watched = false,
  mode?: "load" | "path-poll",
): Promise<AgentSessionFilePlan> {
  const startedAt = performance.now();
  const { discoveryOptions, graphOptions, languageExtensions, cacheLocation } = await resolveAgentDiscoverySettings(
    options,
    discoveryContext,
  );
  // Prefer the manifest-plus-Git reconciliation over a full recursive scan whenever it
  // can be trusted. Preserve its changed/untracked evidence so the indexer does not
  // repeat the same Git subprocesses immediately afterward.
  const incrementalOptions: BuildOptions = {
    ...options.buildOptions,
    cache: options.buildOptions?.cache ?? "disk",
    ...(discoveryOptions ? { discovery: discoveryOptions } : {}),
    ...(graphOptions ? { graph: graphOptions } : {}),
    ...(languageExtensions ? { languageExtensions } : {}),
    ...(cacheLocation ? { cacheLocation } : {}),
  };
  const incrementalPlan =
    incrementalOptions.cache === "disk"
      ? await resolveIncrementalFilePlan(
          options.root,
          incrementalOptions,
          discoveryContext,
          mode === "path-poll" ? mode : undefined,
        )
      : null;
  if (incrementalPlan) {
    let reachesLinkedFiles = incrementalPlan.linked.files.length > 0;
    if (watched && !reachesLinkedFiles) {
      reachesLinkedFiles = await listsFilesThroughDirectoryLink(options.root, incrementalPlan.files);
    }
    return {
      files: incrementalPlan.files,
      incrementalPlan,
      startedAt,
      reachesLinkedFiles,
      ...(discoveryOptions ? { discoveryOptions } : {}),
      ...(graphOptions ? { graphOptions } : {}),
      ...(languageExtensions ? { languageExtensions } : {}),
      ...(cacheLocation ? { cacheLocation } : {}),
    };
  }
  if (mode === "load" && (options.freshness?.policy !== "manual" || incrementalOptions.cache === "disk")) {
    // Hashed before the scan reads the ignore rules: a rule that changes meanwhile must differ from the recorded hash.
    await computeConfigHash(
      options.root,
      options.buildOptions?.logLevel,
      discoveryContext,
      undefined,
      options.useConfig,
    );
  }
  emitIndexCheckStart(options.buildOptions, "Discovering source files");
  const onDiscoveryProgress = agentDiscoveryProgressReporter(options);
  const sourceListing = await discoverIndexSources(
    options.root,
    incrementalOptions,
    discoveryContext,
    onDiscoveryProgress,
  );
  const { files } = sourceListing;
  let reachesLinkedFiles = !!sourceListing.links.size;
  if (watched && !reachesLinkedFiles) reachesLinkedFiles = await listsFilesThroughDirectoryLink(options.root, files);
  return {
    files,
    ...(mode === "load" ? { sourceListing } : {}),
    startedAt,
    reachesLinkedFiles,
    ...(discoveryOptions ? { discoveryOptions } : {}),
    ...(graphOptions ? { graphOptions } : {}),
    ...(languageExtensions ? { languageExtensions } : {}),
    ...(cacheLocation ? { cacheLocation } : {}),
  };
}

/**
 * True when a directory between `root` and a listed file is a symlink or junction. Git for Windows lists the files below
 * a junction as ordinary paths, so neither its listing nor the symlink screen names the link. One `lstat` per distinct
 * directory.
 */
async function listsFilesThroughDirectoryLink(root: string, files: readonly string[]): Promise<boolean> {
  const rootDirectory = normalizePath(path.resolve(root));
  const directories = new Set<string>();
  for (const file of files) {
    let directory = path.posix.dirname(normalizePath(path.resolve(file)));
    while (directory.length > rootDirectory.length && !directories.has(directory)) {
      directories.add(directory);
      directory = path.posix.dirname(directory);
    }
  }
  let linked = false;
  await mapLimit([...directories], FILE_SIGNATURE_STAT_CONCURRENCY, async (directory) => {
    if (linked) return;
    try {
      if ((await fsp.lstat(directory)).isSymbolicLink()) linked = true;
    } catch (error) {
      // A directory removed since the listing holds no file now; one that cannot be read may be a link.
      if (!isMissingPathError(error)) linked = true;
    }
  });
  return linked;
}

export async function listAgentSessionFiles(
  options: AgentSessionOptions,
  discoveryContext?: ProjectDiscoveryContext,
): Promise<string[]> {
  return (await resolveAgentSessionFilePlan(options, discoveryContext)).files;
}

function summarizeChangedFiles(files: readonly string[]): {
  changedFiles: string[];
  changedFileCount: number;
  omittedChangedFileCount: number;
} {
  const bounded = boundList(files, DEFAULT_MAX_FRESHNESS_CHANGED_FILES);
  return {
    changedFiles: bounded.items,
    changedFileCount: files.length,
    omittedChangedFileCount: bounded.omitted,
  };
}

const FILE_SIGNATURE_STAT_CONCURRENCY = 64;

/** A file's freshness signature, or undefined when nothing, or no file, is at `resolvedFile`. */
async function readAgentFileSignature(resolvedFile: string): Promise<AgentFileSignature | undefined> {
  try {
    const stat = await fsp.stat(resolvedFile);
    if (!stat.isFile()) return undefined;
    return { file: resolvedFile, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

function sameAgentFileSignature(previous: AgentFileSignature, current: AgentFileSignature): boolean {
  return previous.size === current.size && previous.mtimeMs === current.mtimeMs;
}

/** The signature of each file, from `stats` where the operation's file plan has read the file already. */
async function collectAgentFileSignatures(
  files: readonly string[],
  stats?: PathStats,
): Promise<Map<string, AgentFileSignature>> {
  const signatures = new Map<string, AgentFileSignature>();
  const unread: string[] = [];
  for (const file of files) {
    // A file that the plan spells another way is only read again.
    const stat = stats?.get(file);
    if (!stat) {
      unread.push(file);
      continue;
    }
    const resolvedFile = normalizePath(path.resolve(file));
    if (stat.isFile) signatures.set(resolvedFile, { file: resolvedFile, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  await mapLimit(unread, FILE_SIGNATURE_STAT_CONCURRENCY, async (file) => {
    const resolvedFile = normalizePath(path.resolve(file));
    let signature: AgentFileSignature | undefined;
    try {
      signature = await readAgentFileSignature(resolvedFile);
    } catch (error) {
      throw new Error(`Unable to verify freshness for ${resolvedFile}`, { cause: error });
    }
    if (signature) signatures.set(resolvedFile, signature);
  });
  return signatures;
}

/** The signature of each config file that a resolution read or looked for, by resolved path; undefined where no file is. */
type ConfigInputSignatures = ReadonlyMap<string, AgentFileSignature | undefined>;

async function readConfigInputSignatures(
  resolvedFiles: readonly string[],
): Promise<Map<string, AgentFileSignature | undefined>> {
  const signatures = new Map<string, AgentFileSignature | undefined>();
  await mapLimit([...resolvedFiles], FILE_SIGNATURE_STAT_CONCURRENCY, async (resolvedFile) => {
    try {
      signatures.set(resolvedFile, await readAgentFileSignature(resolvedFile));
    } catch (error) {
      throw new Error(`Unable to verify freshness for ${resolvedFile}`, { cause: error });
    }
  });
  return signatures;
}

/**
 * The signatures of the config files the index's TypeScript resolution read or looked for
 * (`ProjectIndex.resolverConfigInputs`), beyond the files the session already signs: a `tsconfig.json` that discovery
 * lists is checked with the rest of the listing, while the base a config extends, which no discovery lists, is only
 * seen here. A project whose configs extend nothing has none, and a check then reads no file for them.
 *
 * The baseline is what the resolution read: each config as it was when it was read, and each config it looked for and did
 * not find as absent. A stat taken after the build would take an edit made while the index was being built for the state the
 * index came from, and a check would report fresh for an index that resolved through the old file. An index whose inputs carry
 * no read-time signatures keeps the stat taken after the build.
 */
async function signConfigInputs(
  inputs: ResolverConfigInputs | undefined,
  signed: ReadonlyMap<string, unknown>,
): Promise<ConfigInputSignatures | undefined> {
  if (!inputs) return undefined;
  if (inputs.readSignatures) return readTimeConfigInputs(inputs, inputs.readSignatures, signed);
  const unsigned = new Set<string>();
  for (const file of [...inputs.readFiles, ...inputs.absentFiles]) {
    const resolvedFile = normalizePath(path.resolve(file));
    if (!signed.has(resolvedFile)) unsigned.add(resolvedFile);
  }
  return unsigned.size ? await readConfigInputSignatures([...unsigned]) : undefined;
}

function readTimeConfigInputs(
  inputs: ResolverConfigInputs,
  readSignatures: readonly ConfigFileSignature[],
  signed: ReadonlyMap<string, unknown>,
): ConfigInputSignatures | undefined {
  const baseline = new Map<string, AgentFileSignature | undefined>();
  inputs.readFiles.forEach((file, index) => {
    const resolvedFile = normalizePath(path.resolve(file));
    const read = readSignatures[index];
    if (read && !signed.has(resolvedFile)) {
      baseline.set(resolvedFile, { file: resolvedFile, size: read.size, mtimeMs: read.mtimeMs });
    }
  });
  for (const file of inputs.absentFiles) {
    const resolvedFile = normalizePath(path.resolve(file));
    if (!signed.has(resolvedFile)) baseline.set(resolvedFile, undefined);
  }
  return baseline.size ? baseline : undefined;
}

/** A listed config that the resolution read is checked with the listing, so its baseline there is what the resolution read. */
function useReadTimeSignatures(
  inputs: ResolverConfigInputs | undefined,
  signatures: Map<string, AgentFileSignature>,
): void {
  const readSignatures = inputs?.readSignatures;
  if (!inputs || !readSignatures) return;
  inputs.readFiles.forEach((file, index) => {
    const resolvedFile = normalizePath(path.resolve(file));
    const read = readSignatures[index];
    if (read && signatures.has(resolvedFile)) {
      signatures.set(resolvedFile, { file: resolvedFile, size: read.size, mtimeMs: read.mtimeMs });
    }
  });
}

function sameConfigInputSignature(
  previous: AgentFileSignature | undefined,
  current: AgentFileSignature | undefined,
): boolean {
  if (previous === undefined || current === undefined) return previous === current;
  return sameAgentFileSignature(previous, current);
}

/** A config file whose signature differs from the recorded one, with the bytes it adds to the refresh budget. */
type ConfigInputChange = { file: string; bytes: number };

/**
 * The config files whose signature differs from `recorded`: edited, created, or removed since the index was built. Each
 * carries the size the diff of the listed files gives a file: what it is now, or what it was when it went away.
 */
async function changedConfigInputs(recorded: ConfigInputSignatures | undefined): Promise<ConfigInputChange[]> {
  if (!recorded) return [];
  const current = await readConfigInputSignatures([...recorded.keys()]);
  const changed: ConfigInputChange[] = [];
  for (const [file, previous] of recorded) {
    const now = current.get(file);
    if (sameConfigInputSignature(previous, now)) continue;
    changed.push({ file, bytes: (now ?? previous)?.size ?? 0 });
  }
  return changed;
}

/** True when the file at `resolvedFile` still has `recorded`, by the comparison that the freshness scan makes. */
async function fileKeepsSignature(resolvedFile: string, recorded: AgentFileSignature): Promise<boolean> {
  try {
    const current = await readAgentFileSignature(resolvedFile);
    return current !== undefined && sameAgentFileSignature(recorded, current);
  } catch {
    // The scan cannot verify such a file either; it reports the failure instead of an answer.
    return false;
  }
}

/** The identity keys of the files whose content the configuration hash covers. */
function configurationInputKeys(identity: AgentConfigurationIdentity): ReadonlySet<string> {
  return new Set(identity.files.map((file) => fileIdentityKey(file)));
}

function agentFileSignatureFromManifest(file: string, signature: string): AgentFileSignature | undefined {
  const firstSeparator = signature.indexOf(":");
  if (firstSeparator < 1) return undefined;
  const secondSeparator = signature.indexOf(":", firstSeparator + 1);
  const sizeEnd = secondSeparator < 0 ? signature.length : secondSeparator;
  const mtimeMs = Number(signature.slice(0, firstSeparator));
  const size = Number(signature.slice(firstSeparator + 1, sizeEnd));
  if (!Number.isFinite(mtimeMs) || !Number.isFinite(size) || mtimeMs < 0 || size < 0) return undefined;
  return { file, size, mtimeMs };
}

/**
 * The baseline that later freshness checks compare with: each file as it was when the index read it, or when the plan
 * did, before Git's diff read the worktree. A stat taken after the build would hide an edit that landed in between.
 */
async function collectBuiltAgentFileSignatures(
  files: readonly string[],
  index: ProjectIndex,
  stats: PathStats | undefined,
): Promise<Map<string, AgentFileSignature>> {
  const signatures = new Map<string, AgentFileSignature>();
  const missing: string[] = [];
  for (const file of files) {
    const resolvedFile = normalizePath(path.resolve(file));
    const entry = index.manifestSignaturesFresh ? index.manifestEntries?.get(resolvedFile) : undefined;
    const signature = entry ? agentFileSignatureFromManifest(resolvedFile, entry.sig) : undefined;
    if (signature) {
      signatures.set(resolvedFile, signature);
    } else {
      missing.push(resolvedFile);
    }
  }
  if (missing.length) {
    const fallback = await collectAgentFileSignatures(missing, stats);
    for (const [file, signature] of fallback) signatures.set(file, signature);
  }
  return signatures;
}

function diffAgentFileSignatures(
  previous: ReadonlyMap<string, AgentFileSignature | undefined>,
  current: ReadonlyMap<string, AgentFileSignature>,
): AgentFreshnessDiff {
  const changedFiles: string[] = [];
  let changedBytes = 0;
  for (const [file, currentSignature] of current.entries()) {
    const previousSignature = previous.get(file);
    if (!previousSignature || !sameAgentFileSignature(previousSignature, currentSignature)) {
      changedFiles.push(file);
      changedBytes += currentSignature.size;
    }
  }
  for (const [file, previousSignature] of previous.entries()) {
    if (current.has(file)) continue;
    changedFiles.push(file);
    changedBytes += previousSignature?.size ?? 0;
  }
  changedFiles.sort();
  return { changedFiles, changedBytes };
}

/**
 * `diff` with the changed config files that the resolution read added to it. A file counts once, in the budget and in the
 * list, whatever its spellings: one file on a case-insensitive file system can be listed and read under two, and a
 * config that is both listed and read (a newly created `extends` target) is in both. The listing's spelling is kept.
 */
function mergeConfigChanges(diff: AgentFreshnessDiff, configChanges: readonly ConfigInputChange[]): AgentFreshnessDiff {
  if (!configChanges.length) return diff;
  const counted = new Set(diff.changedFiles.map((file) => fileIdentityKey(file)));
  const changedFiles = [...diff.changedFiles];
  let changedBytes = diff.changedBytes;
  for (const { file, bytes } of configChanges) {
    const identity = fileIdentityKey(file);
    if (counted.has(identity)) continue;
    counted.add(identity);
    changedFiles.push(file);
    changedBytes += bytes;
  }
  changedFiles.sort();
  return { changedFiles, changedBytes };
}

/** Request sessions end with an invalidate and never build again, so they keep no query views for a next build. */
const requestSessions = new WeakSet<AgentSession>();

export function createRequestSession(
  request: Pick<AgentSessionOptions, "root" | "buildOptions">,
  extra: Omit<AgentSessionOptions, "root" | "buildOptions"> = {},
): AgentSession {
  const session = createAgentSession({
    root: request.root,
    ...(request.buildOptions ? { buildOptions: request.buildOptions } : {}),
    ...extra,
  });
  requestSessions.add(session);
  return session;
}

export async function withRequestSession<T>(
  request: Pick<AgentSessionOptions, "root" | "buildOptions">,
  run: (session: AgentSession) => Promise<T>,
  extra: Omit<AgentSessionOptions, "root" | "buildOptions"> = {},
): Promise<T> {
  const session = createRequestSession(request, extra);
  try {
    return await run(session);
  } finally {
    session.invalidate();
  }
}
export function createAgentSession(options: AgentSessionOptions): AgentSession {
  const pythonManifestFile = normalizePath(path.resolve(options.root, PYTHON_MANIFEST));
  const pythonManifestKey = fileIdentityKey(pythonManifestFile);
  const pythonInputFiles = [pythonManifestFile, ...PYTHON_LEGACY_SETUP.map((name) => path.join(options.root, name))];
  let cachedFilePlan: Promise<AgentSessionFilePlan> | undefined;
  let cachedFiles: Promise<string[]> | undefined;
  let cachedBase: Promise<AgentProjectBaseSnapshot> | undefined;
  let cachedSymbolGraph: Promise<SymbolGraph> | undefined;
  let cachedBasicSymbolGraph: Promise<SymbolGraph> | undefined;
  let cachedEagerSnapshot: Promise<AgentProjectSnapshot> | undefined;
  let cachedBasicSnapshot: Promise<AgentProjectSnapshot> | undefined;
  let cachedSkippedSnapshot: Promise<AgentProjectSnapshot> | undefined;
  let cachedFileSignatures: Map<string, AgentFileSignature | undefined> | undefined;
  let cachedConfigurationIdentity: AgentConfigurationIdentity | undefined;
  let cachedDuplicateAnalysis: Promise<DuplicatePreparedAnalysis> | undefined;
  // `cachedConfigurationIdentity.files` by identity key: the files that the scan reads whole.
  let cachedConfigurationInputs: ReadonlySet<string> | undefined;
  // The config files that the index's resolution read beyond the listed files (see `signConfigInputs`).
  let cachedConfigInputSignatures: ConfigInputSignatures | undefined;
  // `cachedConfigInputSignatures` by the files that the watch raises no event for (`configInputsOutsideWatch`), for the
  // signatures and the watch that it was sorted for.
  let unwatchedConfigInputs:
    | { recorded: ConfigInputSignatures; watch: AgentChangeWatch; outside: ConfigInputSignatures | undefined }
    | undefined;

  let lastFreshnessCheckedAt = 0;
  let lastFreshnessResult: AgentFreshnessResult | undefined;
  let freshnessInFlight: Promise<AgentFreshnessResult> | undefined;
  // Bumped by markChanged. A scan that started under an older generation may have read files before the edit
  // that bumped it, so it must not cache its result.
  let changeGeneration = 0;
  // The file watcher that may answer freshness checks between scans, and the scan or build that it vouches for.
  let changeWatch: AgentChangeWatch | undefined;
  let watchedBaseline: WatchedBaseline | undefined;
  // When the cached file plan began to discover files.
  let cachedFilePlanMark: WatchMark | undefined;
  // Freshness answers that the watcher gave instead of a scan. A tool call compares the count before and after it runs.
  let vouchedAnswers = 0;
  // While positive, every check scans: a tool call that a reported change may have made stale runs again.
  let vouchingSuspensions = 0;
  // Bumped by invalidate, so that a build it detached can tell.
  let invalidations = 0;
  // The index that `cachedBase` resolved to. `invalidate` takes its query views and releases it; the next build that
  // serves the session takes the views over.
  let cachedBaseIndex: ProjectIndex | undefined;
  let pendingViews: QuerySyntaxViews | undefined;
  // Change events whose file is being stat'ed, to tell a read that updated the last-access time from an edit.
  const pendingEventChecks = new Set<Promise<void>>();
  // Incremental detailed graph (`detailed-graph-reuse.ts`): a session with a cache records what each detailed graph
  // unit reads when every file of the index is in a language served incrementally, and keeps the last build's units
  // across `invalidate`, so that the next build rebuilds only the units whose recorded inputs changed. A request session
  // builds once and a session without a cache keeps nothing, so neither records. The shadow-compare debug option
  // (`CODEGRAPH_DEBUG_DETAILED_GRAPH_SHADOW_COMPARE`) records every language and compares each build with a full one;
  // after a mismatch the session builds every detailed graph in full and records nothing (plan section 4.4).
  const keepsDetailedGraphUnits = options.buildOptions?.cache !== "off";
  const shadowDetailedGraph = keepsDetailedGraphUnits && detailedGraphShadowCompareEnabled();
  let detailedGraphState: DetailedGraphState | undefined;
  let detailedGraphReuseOff = false;
  const recordsDetailedGraphUnits = (index: ProjectIndex): boolean => {
    if (!keepsDetailedGraphUnits || detailedGraphReuseOff || requestSessions.has(session)) return false;
    return shadowDetailedGraph || indexServesIncrementalDetailedGraph(index);
  };

  const invalidate = (): void => {
    runSessionInvalidationHooks(session);
    invalidations += 1;
    if (cachedBaseIndex && !requestSessions.has(session)) {
      pendingViews = detachQuerySyntaxViews(cachedBaseIndex, options.buildOptions?.logLevel);
    }
    cachedBaseIndex = undefined;
    cachedFilePlan = undefined;
    cachedFiles = undefined;
    cachedBase = undefined;
    cachedSymbolGraph = undefined;
    cachedBasicSymbolGraph = undefined;
    cachedEagerSnapshot = undefined;
    cachedBasicSnapshot = undefined;
    cachedSkippedSnapshot = undefined;
    cachedFileSignatures = undefined;
    cachedConfigurationIdentity = undefined;
    cachedConfigurationInputs = undefined;
    cachedConfigInputSignatures = undefined;
    unwatchedConfigInputs = undefined;
    cachedDuplicateAnalysis = undefined;
    lastFreshnessCheckedAt = 0;
    lastFreshnessResult = undefined;
    freshnessInFlight = undefined;
    watchedBaseline = undefined;
    cachedFilePlanMark = undefined;
  };

  const markChanged = (): void => {
    changeGeneration += 1;
    lastFreshnessCheckedAt = 0;
    lastFreshnessResult = undefined;
    freshnessInFlight = undefined;
  };

  const markWatch = (): WatchMark => ({
    generation: changeGeneration,
    coverage: changeWatch?.coverage(),
    startedAt: performance.now(),
  });

  // `signatures` matched the disk when `mark` was taken. The watcher vouches for that until it reports a change.
  const recordWatchedBaseline = (
    signatures: object,
    mark: WatchMark,
    plan: Pick<AgentSessionFilePlan, "discoveryOptions" | "reachesLinkedFiles">,
  ): void => {
    // Unwatched when the scan or build began, or a change was reported since: nothing vouches for what came after.
    if (mark.coverage === undefined || mark.generation !== changeGeneration) return;
    // Include globs reopen the trees that default discovery ignores, and the watcher ignores their events.
    if (plan.discoveryOptions?.includeGlobs?.length) return;
    // An edit at a link's target, perhaps in an ignored directory, raises no event for the indexed path.
    if (plan.reachesLinkedFiles) return;
    watchedBaseline = { signatures, generation: mark.generation, coverage: mark.coverage, startedAt: mark.startedAt };
  };

  // A build reads the disk from its first discovery on: the file plan's, when the plan was made before the build began.
  const recordBuildBaseline = (
    signatures: object,
    buildMark: WatchMark,
    planMark: WatchMark | undefined,
    plan: Pick<AgentSessionFilePlan, "discoveryOptions" | "reachesLinkedFiles">,
  ): void => {
    // No plan to start from, or a change was reported between the plan and the build.
    if (planMark?.generation !== buildMark.generation) return;
    // The watch stopped or opened again between the plan and the build.
    if (planMark.coverage !== buildMark.coverage) return;
    const startedAt = Math.min(planMark.startedAt, buildMark.startedAt);
    recordWatchedBaseline(signatures, { ...buildMark, startedAt }, plan);
  };

  const loadFilePlan = async (discoveryContext?: ProjectDiscoveryContext): Promise<AgentSessionFilePlan> => {
    if (cachedFilePlan) return cachedFilePlan;
    const mark = markWatch();
    const loadPromise = resolveAgentSessionFilePlan(
      options,
      discoveryContext,
      mark.coverage !== undefined,
      discoveryContext ? "load" : undefined,
    ).then(async (plan) => {
      if (options.freshness?.policy !== "manual" && !cachedFileSignatures) {
        const signatures: Map<string, AgentFileSignature | undefined> = await collectAgentFileSignatures(
          plan.files,
          plan.incrementalPlan?.stats,
        );
        // Keep discovered paths even when they vanish before stat, so deletion remains detectable.
        for (const file of plan.files) {
          const resolvedFile = normalizePath(path.resolve(file));
          if (!signatures.has(resolvedFile)) signatures.set(resolvedFile, undefined);
        }
        if (cachedFilePlan === loadPromise) cachedFileSignatures = signatures;
      }
      return plan;
    });
    cachedFilePlan = loadPromise;
    cachedFilePlanMark = mark;
    loadPromise.catch(() => {
      if (cachedFilePlan !== loadPromise) return;
      cachedFilePlan = undefined;
      cachedFilePlanMark = undefined;
    });
    return loadPromise;
  };

  const loadFiles = async (): Promise<string[]> => {
    if (cachedBase) return (await cachedBase).files;
    if (cachedFiles) return cachedFiles;
    const loadPromise = loadFilePlan().then((plan) => plan.files);
    cachedFiles = loadPromise;
    loadPromise.catch(() => {
      if (cachedFiles === loadPromise) cachedFiles = undefined;
    });
    return loadPromise;
  };

  const loadBase = async (): Promise<AgentProjectBaseSnapshot> => {
    if (cachedBase) return cachedBase;
    const refresh = refreshListing.getStore();
    const take = refresh?.session === session ? refresh.take : undefined;
    if (take && refresh) refresh.take = undefined;
    const prepared = take?.();
    const loadPromise = runWithRepositoryAnchorMemo(async () => {
      const buildMark = markWatch();
      const invalidationsAtStart = invalidations;
      const discoveryContext = prepared?.discoveryContext ?? createProjectDiscoveryContext(options.root);
      // A previous listing already paid for planning. Let the build revalidate membership directly instead of
      // making another listing first: a new file or a self-hiding ignore rule can leave the manifest generation intact.
      const hasListing = cachedFilePlan !== undefined;
      let filePlan = prepared?.plan;
      if (!filePlan) {
        filePlan = hasListing
          ? {
              ...(await resolveAgentDiscoverySettings(options, discoveryContext)),
              files: [],
              startedAt: buildMark.startedAt,
              reachesLinkedFiles: false,
            }
          : await loadFilePlan(discoveryContext);
      }
      // The plan hashed the configuration before it listed any file, and the context shares that hash. A session that
      // reuses an earlier listing hashes it here, before the build. A manual one checks nothing later, so it keeps none.
      const configurationIdentity =
        options.freshness?.policy === "manual"
          ? undefined
          : await computeConfigHash(
              options.root,
              options.buildOptions?.logLevel,
              discoveryContext,
              undefined,
              options.useConfig,
            );
      const { incrementalPlan, sourceListing, ...filePlanSettings } = filePlan;
      const { discoveryOptions, graphOptions, languageExtensions, cacheLocation, startedAt } = filePlanSettings;
      let files = filePlan.files;
      const planMark = prepared?.mark ?? (hasListing ? buildMark : cachedFilePlanMark);
      let reachesLinkedFiles = filePlan.reachesLinkedFiles;
      const buildOptions: IncrementalBuildOptions = {
        ...options.buildOptions,
        ...(graphOptions ? { graph: graphOptions } : {}),
        cache: options.buildOptions?.cache ?? "disk",
        keepParsed: options.buildOptions?.keepParsed ?? true,
        discoveryContext,
        // Discovery ran before this build, so the completion event must measure from there.
        progressStartedAt: options.buildOptions?.progressStartedAt ?? startedAt,
        // A session that checks freshness keeps each config's metadata as the resolution read it. A manual one never
        // compares it, and a build that nothing follows takes no metadata at all.
        ...(options.freshness?.policy === "manual" ? {} : { recordConfigSignatures: true }),
        ...(discoveryOptions ? { discovery: discoveryOptions } : {}),
        ...(languageExtensions ? { languageExtensions } : {}),
        ...(cacheLocation ? { cacheLocation } : {}),
      };
      // Let the incremental build decide after it identifies parse misses. Session file counts
      // include cache hits and files that cannot use native workers, so forcing a pool here can
      // start idle workers for a small incremental update.
      const buildReport: BuildReport = options.buildOptions?.report ?? { timings: {} };
      buildOptions.report = buildReport;
      const index = await buildDiscoveredProjectIndex(options.root, buildOptions, {
        ...(incrementalPlan ? { incrementalPlan } : {}),
        ...(sourceListing ? { sourceListing } : {}),
        onSourceFiles: (accepted, reachedLinks) => {
          files = accepted;
          reachesLinkedFiles ||= hasListing && reachedLinks;
        },
      });
      if (hasListing && buildMark.coverage !== undefined && !reachesLinkedFiles) {
        reachesLinkedFiles = await listsFilesThroughDirectoryLink(options.root, files);
      }
      const fileSignatures =
        options.freshness?.policy === "manual"
          ? undefined
          : await collectBuiltAgentFileSignatures(files, index, incrementalPlan?.stats);
      if (fileSignatures) useReadTimeSignatures(index.resolverConfigInputs, fileSignatures);
      const configInputSignatures = fileSignatures
        ? await signConfigInputs(index.resolverConfigInputs, fileSignatures)
        : undefined;
      // A build that `invalidate` detached no longer serves the session's snapshot, and leaves the views to the build
      // that does.
      if (invalidations === invalidationsAtStart) {
        cachedFilePlan = Promise.resolve({ ...filePlanSettings, files, reachesLinkedFiles });
        cachedFileSignatures = fileSignatures;
        cachedConfigInputSignatures = configInputSignatures;
        cachedConfigurationIdentity = configurationIdentity;
        cachedConfigurationInputs = configurationIdentity ? configurationInputKeys(configurationIdentity) : undefined;
        const views = pendingViews;
        pendingViews = undefined;
        if (views) attachQuerySyntaxViews(views, index, options.buildOptions?.logLevel);
        cachedBaseIndex = index;
        if (fileSignatures) {
          recordBuildBaseline(fileSignatures, buildMark, planMark, { ...filePlanSettings, reachesLinkedFiles });
        }
      }
      // Before anything queries the index, so that every memo entry records what it read.
      if (recordsDetailedGraphUnits(index)) enableDependencyRecording(index);
      const fileGraph = index.graph;

      return {
        root: options.root,
        files,
        fileLookup: createAgentFileLookup(files),
        index,
        fileGraph,
        ...(fileSignatures ? { fileSignatures } : {}),
        buildReport,
        analysis: summarizeAnalysis({ index, report: buildReport }),
      };
    });
    cachedBase = loadPromise;
    loadPromise.catch(() => {
      if (cachedBase === loadPromise) cachedBase = undefined;
    });

    return loadPromise;
  };

  const loadSymbolGraph = async (base: AgentProjectBaseSnapshot): Promise<SymbolGraph> => {
    if (cachedSymbolGraph) return cachedSymbolGraph;
    const loadPromise = (async () => {
      const { graphOptions, cacheLocation } = await loadFilePlan();
      const cacheOptions: BuildOptions = {
        ...options.buildOptions,
        ...(graphOptions ? { graph: graphOptions } : {}),
        cache: options.buildOptions?.cache ?? "disk",
        ...(cacheLocation ? { cacheLocation } : {}),
      };
      const persisted = await tryLoadDetailedSymbolGraphSnapshot(
        options.root,
        cacheOptions,
        base.index,
        base.buildReport,
      );
      if (persisted) return persisted;
      // An index that started recording before a shadow mismatch turned reuse off builds in full as well.
      const reusesUnits = isRecordingIndex(base.index) && !detailedGraphReuseOff;
      const built = reusesUnits
        ? await buildReusingSymbolGraph(base.index)
        : await buildUnrecordedSymbolGraph(base.index);
      await writeDetailedSymbolGraphSnapshot(options.root, cacheOptions, base.index, built);
      return built;
    })();
    cachedSymbolGraph = loadPromise;
    loadPromise.catch(() => {
      if (cachedSymbolGraph === loadPromise) cachedSymbolGraph = undefined;
    });
    return loadPromise;
  };

  const buildReusingSymbolGraph = async (index: ProjectIndex): Promise<SymbolGraph> => {
    const invalidationsAtStart = invalidations;
    const { graph, state, record } = await buildDetailedGraphWithReuse(index, detailedGraphState, {
      logLevel: options.buildOptions?.logLevel,
      shadow: shadowDetailedGraph,
    });
    if (record.fallbackReason === "shadow-mismatch") {
      // A reused unit missed an input its keys did not cover, so no kept unit is trusted again.
      detailedGraphReuseOff = true;
      logWithLevel(
        options.buildOptions?.logLevel,
        "warn",
        "Warning: incremental detailed symbol graph builds are off for the rest of this session after a shadow compare mismatch.",
      );
    }
    if (detailedGraphReuseOff) {
      detailedGraphState = undefined;
      return graph;
    }
    // A build that `invalidate` detached may finish after a newer one: the newer build's state stands.
    if (invalidations === invalidationsAtStart || !detailedGraphState) detailedGraphState = state;
    return graph;
  };

  const buildUnrecordedSymbolGraph = async (index: ProjectIndex): Promise<SymbolGraph> => {
    // An index that does not record cannot use kept units: holding them would only keep their memory.
    detailedGraphState = undefined;
    return await buildSymbolGraphDetailed(index);
  };

  const loadBasicSymbolGraph = async (base: AgentProjectBaseSnapshot): Promise<SymbolGraph> => {
    // Prefer an already-loaded detailed graph (superset) when present.
    if (cachedSymbolGraph) return cachedSymbolGraph;
    if (cachedBasicSymbolGraph) return cachedBasicSymbolGraph;
    const loadPromise = buildSymbolGraph(base.index);
    cachedBasicSymbolGraph = loadPromise;
    loadPromise.catch(() => {
      if (cachedBasicSymbolGraph === loadPromise) cachedBasicSymbolGraph = undefined;
    });
    return loadPromise;
  };

  const loadProject = async (loadOptions?: AgentLoadProjectOptions): Promise<AgentProjectSnapshot> => {
    if (loadOptions?.symbolGraph === "skip") {
      cachedSkippedSnapshot ??= loadBase().then((base) => ({
        ...base,
        symbolGraph: EMPTY_SYMBOL_GRAPH,
      }));
      cachedSkippedSnapshot.catch(() => {
        cachedSkippedSnapshot = undefined;
      });
      return await cachedSkippedSnapshot;
    }

    if (loadOptions?.symbolGraph === "basic") {
      // If detailed was already loaded in this session, reuse it.
      if (cachedEagerSnapshot) return await cachedEagerSnapshot;
      cachedBasicSnapshot ??= loadBase().then(async (base) => ({
        ...base,
        symbolGraph: await loadBasicSymbolGraph(base),
      }));
      cachedBasicSnapshot.catch(() => {
        cachedBasicSnapshot = undefined;
      });
      return await cachedBasicSnapshot;
    }

    cachedEagerSnapshot ??= loadBase().then(async (base) => ({
      ...base,
      symbolGraph: await loadSymbolGraph(base),
    }));
    cachedEagerSnapshot.catch(() => {
      cachedEagerSnapshot = undefined;
    });
    return await cachedEagerSnapshot;
  };

  const loadDuplicateAnalysis = async (): Promise<DuplicatePreparedAnalysis> => {
    if (cachedDuplicateAnalysis) return cachedDuplicateAnalysis;
    const loadPromise = loadBase().then((base) => prepareDuplicateAnalysis(base.index, { projectRoot: options.root }));
    cachedDuplicateAnalysis = loadPromise;
    loadPromise.catch(() => {
      if (cachedDuplicateAnalysis === loadPromise) cachedDuplicateAnalysis = undefined;
    });
    return loadPromise;
  };

  // A result scanned less than the check interval ago, or the scan that is running.
  const reusableFreshness = (): AgentFreshnessResult | Promise<AgentFreshnessResult> | undefined => {
    if (lastFreshnessResult && Date.now() - lastFreshnessCheckedAt < AGENT_FRESHNESS_CHECK_INTERVAL_MS) {
      return lastFreshnessResult;
    }
    return freshnessInFlight;
  };

  const watchVouches = (watch: AgentChangeWatch): boolean =>
    watchVouchesFreshness(watchedBaseline, watch, {
      signatures: cachedFileSignatures,
      generation: changeGeneration,
      now: performance.now(),
    });

  // The recorded config inputs that `watch` raises no event for (a package's config under `node_modules`), for the
  // signatures that were recorded with the snapshot. Undefined when the watch reports on every one of them.
  const configInputsOutsideWatch = (watch: AgentChangeWatch): ConfigInputSignatures | undefined => {
    const recorded = cachedConfigInputSignatures;
    if (!recorded) return undefined;
    let sorted = unwatchedConfigInputs;
    if (sorted?.recorded !== recorded || sorted.watch !== watch) {
      const outside = new Map([...recorded].filter(([file]) => !watch.reportsChangesTo(file)));
      sorted = { recorded, watch, outside: outside.size ? outside : undefined };
      unwatchedConfigInputs = sorted;
    }
    return sorted.outside;
  };

  // True when none of `inputs` changed since the snapshot recorded it. A file that cannot be verified is not vouched for:
  // the scan that follows reports the failure.
  const configInputsUnchanged = async (inputs: ConfigInputSignatures): Promise<boolean> => {
    try {
      return !(await changedConfigInputs(inputs)).length;
    } catch {
      return false;
    }
  };

  // True when the file watcher vouches that nothing changed since the last scan or build that matched the disk.
  const watchAnswersFreshness = async (watch: AgentChangeWatch): Promise<boolean> => {
    if (vouchingSuspensions) return false;
    // A rebuild that is running records the baseline that this answer starts from.
    if (cachedBase) await cachedBase;
    if (!watchedBaseline) return false;
    // An event that the system already queued must reach `markChanged` before the decision, through the stat that tells
    // a change event for an indexed file from a read.
    await settleWatchEvents();
    // A change event that arrived after those is still being checked.
    if (vouchingSuspensions || pendingEventChecks.size) return false;
    if (!watchVouches(watch)) return false;
    // A watch quiet about a config in an ignored directory says nothing about it, so its stat answers instead. An event
    // or a rebuild that came during the stat is seen by deciding once more.
    const unwatched = configInputsOutsideWatch(watch);
    if (unwatched) {
      if (!(await configInputsUnchanged(unwatched))) return false;
      if (vouchingSuspensions || pendingEventChecks.size || !watchVouches(watch)) return false;
    }
    if (cachedBaseIndex && pythonInputFiles.some((file) => !watch.reportsChangesTo(file))) {
      if (readPythonRootManifest(options.root)?.digest !== cachedBaseIndex.pythonPackagingDigest) return false;
    }
    vouchedAnswers += 1;
    return true;
  };

  // Lets queued watch events reach the session, and waits for the stats of the change events that arrived by then.
  const settleWatchEvents = async (): Promise<void> => {
    await yieldToWatchEvents();
    if (pendingEventChecks.size) await Promise.allSettled(pendingEventChecks);
  };

  // A change event for an indexed file whose size and mtime still match what the snapshot recorded changes nothing that
  // the scan compares, so it need not end the watcher's answers. Only an event that arrives while the watcher vouches
  // is checked; the others are changes at once, and so is one for a file whose content the configuration hash covers.
  const verifyFileEvent = (file: string, onChanged: () => void): boolean => {
    const baseline = watchedBaseline;
    const signatures = cachedFileSignatures;
    if (!signatures || baseline?.signatures !== signatures || baseline.generation !== changeGeneration) return false;
    const resolvedFile = normalizePath(path.resolve(file));
    const recorded = signatures.get(resolvedFile);
    if (!recorded) return false;
    const key = fileIdentityKey(resolvedFile);
    if (key === pythonManifestKey || cachedConfigurationInputs?.has(key)) return false;
    const check: Promise<void> = (async () => {
      const unchanged = await fileKeepsSignature(resolvedFile, recorded);
      // A rebuild replaced the signatures while the stat ran: the comparison no longer speaks for the snapshot.
      if (!unchanged || cachedFileSignatures !== signatures) onChanged();
    })().finally(() => {
      pendingEventChecks.delete(check);
    });
    pendingEventChecks.add(check);
    return true;
  };

  const checkFreshness = async (): Promise<AgentFreshnessResult> => {
    const policy = options.freshness?.policy ?? "check";
    if (policy === "manual") {
      // Manual sessions validate their first load, but keep no later freshness baseline.
      // Do not claim freshness once the caller can have changed the files on disk.
      return {
        state: "unchecked",
        reason: "freshness policy is manual; call invalidate() explicitly after edits",
      };
    }
    if (!cachedBase && !cachedFilePlan && !cachedFiles && !cachedFileSignatures) return { state: "fresh" };

    // A change event whose stat still runs may be an edit, which clears a reused or joined result once it is known.
    if (pendingEventChecks.size) await Promise.allSettled(pendingEventChecks);
    const reused = reusableFreshness();
    if (reused) return await reused;
    // Only a session that a watcher watches waits here, so every other one starts its scan in the same turn.
    if (changeWatch) {
      if (await watchAnswersFreshness(changeWatch)) return WATCHED_FRESH;
      const joined = reusableFreshness();
      if (joined) return await joined;
    }

    const scanMark = markWatch();
    const scan = runWithRepositoryAnchorMemo(async (): Promise<AgentFreshnessResult> => {
      if (cachedBase) await cachedBase;
      else if (cachedFilePlan) await cachedFilePlan;
      // The baseline that this scan checks, read before any file is: the stats below cannot be older than it.
      const signatures = cachedFileSignatures;
      if (!signatures) return { state: "fresh" };
      const configInputs = cachedConfigInputSignatures;
      const indexedPython = cachedBaseIndex;
      // File-only sessions have no indexed configuration baseline. Poll their source signatures without rehashing
      // ignore rules; an index load or update validates the full discovery configuration.
      const indexedConfiguration = cachedConfigurationIdentity;
      const discoveryContext = createProjectDiscoveryContext(options.root);
      const [currentConfigurationIdentity, currentFilePlan] = await Promise.all([
        indexedConfiguration
          ? computeConfigHash(
              options.root,
              options.buildOptions?.logLevel,
              discoveryContext,
              undefined,
              options.useConfig,
            )
          : undefined,
        resolveAgentSessionFilePlan(
          options,
          discoveryContext,
          scanMark.coverage !== undefined,
          indexedConfiguration ? "load" : "path-poll",
        ),
      ]);
      const [currentSignatures, configChanges] = await Promise.all([
        collectAgentFileSignatures(currentFilePlan.files, currentFilePlan.incrementalPlan?.stats),
        changedConfigInputs(configInputs),
      ]);
      if (indexedPython) {
        const current = readPythonRootManifest(options.root);
        if (current?.digest !== indexedPython.pythonPackagingDigest) {
          configChanges.push({ file: pythonManifestFile, bytes: current?.size ?? 0 });
        }
      }
      // `invalidate` dropped that baseline, or a rebuild replaced it, while the files were read. The stats may predate
      // the replacement and report it as changed. This scan then changes nothing: it neither invalidates the newer
      // snapshot nor caches, and what its caller loads next was built after the scan began.
      if (cachedFileSignatures !== signatures) return { state: "fresh" };
      const configurationIdentity = cachedConfigurationIdentity;
      // A config file that the index's resolution read changes what files resolve to, whichever file lists it.
      const diff = mergeConfigChanges(diffAgentFileSignatures(signatures, currentSignatures), configChanges);
      const changedPaths = diff.changedFiles;
      const configurationFileChanged =
        !!currentConfigurationIdentity &&
        (!!configurationIdentity?.error ||
          !!currentConfigurationIdentity.error ||
          configurationIdentity?.hash !== currentConfigurationIdentity.hash);
      const configurationChanged = configurationFileChanged || !!configChanges.length;
      let result: AgentFreshnessResult;
      if (!changedPaths.length && !configurationChanged) {
        result = { state: "fresh" };
      } else {
        const changedFiles = changedPaths.map((file) => toProjectDisplayPath(options.root, file));
        if (currentConfigurationIdentity?.error) {
          result = {
            state: "stale",
            ...summarizeChangedFiles(changedFiles),
            reason: "session configuration could not be checked",
          };
        } else if (policy === "check") {
          result = {
            state: "stale",
            ...summarizeChangedFiles(changedFiles),
            reason: configurationChanged
              ? "session snapshot configuration is older than configuration on disk"
              : "session snapshot is older than files on disk",
          };
        } else {
          const maxFiles = options.freshness?.maxAutoRefreshFiles ?? DEFAULT_MAX_AUTO_REFRESH_FILES;
          const maxBytes = options.freshness?.maxAutoRefreshBytes ?? DEFAULT_MAX_AUTO_REFRESH_BYTES;
          if (changedPaths.length > maxFiles) {
            result = {
              state: "stale",
              ...summarizeChangedFiles(changedFiles),
              reason: `changed file count exceeds ${maxFiles}`,
            };
          } else if (diff.changedBytes > maxBytes) {
            result = {
              state: "stale",
              ...summarizeChangedFiles(changedFiles),
              reason: `changed byte count exceeds ${maxBytes}`,
            };
          } else {
            // The stats were compared with the baseline that is still the session's, so the change is real even when
            // markChanged detached this scan. Holding the refresh back would starve it while events keep arriving.
            invalidate();
            const scope = refreshListing.getStore();
            if (scope?.session === session && indexedConfiguration) {
              const revision = invalidations;
              scope.take = () => {
                if (revision !== invalidations || scanMark.generation !== changeGeneration) return undefined;
                if (scanMark.coverage !== changeWatch?.coverage()) return undefined;
                return { plan: currentFilePlan, discoveryContext, mark: scanMark };
              };
            }
            result = { state: "refreshed", changedFiles };
          }
        }
      }
      if (scanMark.generation === changeGeneration) {
        lastFreshnessCheckedAt = Date.now();
        lastFreshnessResult = result;
        // A scan reporting staleness cannot vouch for the old snapshot. A refresh already cleared its old baseline.
        if (result.state === "fresh") recordWatchedBaseline(signatures, scanMark, currentFilePlan);
        else if (result.state === "stale") watchedBaseline = undefined;
      }
      return result;
    }).finally(() => {
      // `markChanged` and `invalidate` detach a running scan, and a newer one may hold the slot by the time this one
      // ends. That scan is not this one's to clear.
      if (freshnessInFlight === scan) freshnessInFlight = undefined;
    });
    freshnessInFlight = scan;

    return scan;
  };

  const session: AgentSession = {
    root: options.root,
    discoverFiles: () => listAgentSessionFiles(options),
    listFiles: loadFiles,
    loadProject,
    loadDuplicateAnalysis,
    checkFreshness,
    markChanged,
    invalidate,
  };
  registerSessionWatchHooks(session, {
    attach: (watch) => {
      changeWatch = watch;
      watchedBaseline = undefined;
    },
    lease: () => ({ vouched: vouchedAnswers, generation: changeGeneration, coverage: changeWatch?.coverage() }),
    suspend: () => {
      vouchingSuspensions += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        vouchingSuspensions -= 1;
      };
    },
    settleEvents: settleWatchEvents,
    verifyFileEvent,
  });
  return session;
}
