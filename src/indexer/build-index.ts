import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  languageExtensionPatterns,
  supportById,
  supportForFile,
  supportForFileWithoutHeaderSample,
  type LanguageSupport,
} from "../languages.js";
import { isUnmappedCHeader } from "../languages/extension-mapping.js";
import { isJsTsLanguage } from "../languages/js-family.js";
import {
  DECLARATION_RESOLVED_IMPORT_LANGUAGES,
  IMPORT_RESOLUTION_ROWS,
  type AddedSpecifierMatcher,
} from "./import-resolution-tables.js";
import { loadWorkspaceConfig, type WorkspaceConfig } from "../util/workspace.js";
import {
  DEFAULT_PROJECT_PATTERNS,
  createProjectDiscoveryContext,
  discoverProjectFilesWithGitCandidates,
  getSharedGitCandidates,
  listProjectFilesWithGitCandidates,
  type GitCandidateSet,
  type ProjectDiscoveryContext,
  type ProjectFileInfo,
  type SymlinkTarget,
} from "../util/project-files.js";
import { isGitRepo, getGitBlobHashes, listChangedFiles } from "../util/git.js";
import {
  clearResolutionCaches,
  loadNearestTsconfigFor,
  resolveImportSpecifier,
  type MatchPathFn,
} from "../util/resolution.js";
import { collectJvmFileFacts } from "../util/jvm-tree.js";
import { projectFactsSlot } from "../util/project-file-facts.js";
import { isJvmLanguage, readsSyntaxTree } from "../util/syntax-tree.js";
import { indexLanguagePolicyFor } from "./index-language-policies/index.js";
import { primeCsharpNamespaceFacts, setCsharpNamespaceFactsReader } from "../util/resolution/csharp.js";
import { primeJvmFileFacts, resolveJvmPackageImportPaths, setJvmFileFactsReader } from "../util/resolution/jvm.js";
import { primePhpModuleImportNames, setPhpModuleImportNamesReader } from "../util/resolution/php-module-facts-cache.js";
import { runWithProjectScanDiscovery } from "../util/resolution/project-symbols.js";
import { loadTsconfigResolutionInputsFor } from "../util/resolution/tsconfig.js";
import { isCppNamedModuleSpecifier } from "../util/resolution/cpp.js";
import { resolveModuleSpecifierEdges } from "../graphs/edge-resolution.js";
import { resolveSpecifierTargets } from "../util/resolution/specifier-targets.js";
import { specifierTargetPolicyFor } from "../util/resolution/language-specifiers.js";
import type { SpecifierTargetPolicy } from "../util/resolution/language-policy-types.js";
import {
  createRootPathMapper,
  fileIdentityKey,
  initializeFileIdentityCaseSensitivity,
  isFilePathWithinRoot,
  normalizePath,
  pathExists,
  sortProjectFiles,
} from "../util/paths.js";
import { stripSpecifierFragmentAndQuery } from "../util/specifiers.js";
import { mapLimit } from "../util/concurrency.js";
import { pushAll } from "../util/collections.js";
import { compareStrings } from "../util/strings.js";
import { openConfinedReadableFile, readConfinedUtf8File, readConfinedUtf8FileWithSize } from "../util/confined-file.js";
import { buildWithEngine, readsManifests, type EngineBuild, type EngineBuildInput } from "../engine/build.js";
import type { EngineHistory } from "../engine/view.js";
import { selectEngine } from "../engine/selection.js";
import { resolveWorkerThreadCount } from "../util/worker-threads.js";
import { runWithProbeCache } from "../util/fs-probe-cache.js";
import { pythonPackagingInputs, setPythonResolutionFiles } from "../util/resolution/python.js";
import { PYTHON_MANIFEST } from "../util/resolution/python-source-layout.js";
import { logWithLevel } from "../logging.js";
import { collectGraph } from "../graph-builder.js";
import { extractAngularJsFileFacts } from "../languages/frameworks/angularjs.js";
import { collectAngularJsFrameworkEdges } from "../graphs/angularjs.js";
import { EMPTY_PROJECT_EDGE_DIGEST, isProjectEdgeDigest, projectEdgeDigest } from "../graphs/project-edge-digest.js";
import { collectEdgesForFile, type FileEdgeSource } from "../graph-edge-collector.js";
import { buildGraphAdjacency } from "../graphs/adjacency.js";
import type { GraphBuildOptions, GraphCacheEntry } from "../graphs/types.js";
import { isGraphOnlyLanguage } from "../document-links.js";
import {
  attemptParsePreparedFileContext,
  sourceContentFingerprint,
  syntaxProjectionLimitDetail,
  type ParsedFileContext,
} from "./parse-context.js";
import { ProjectedSyntaxTree } from "../native/projected-tree.js";
import { collectImportsForFile } from "./imports.js";
import type { ImportDegradedHook } from "./imports/context.js";
import { pythonPackageInitializerReaders } from "./imports/python.js";
import { collectLocalsAndExportsFromSource } from "./locals-and-exports.js";
import { phpModuleImportNamesFromDeclarations } from "./php-namespace-symbols.js";
import type { PhpModuleImportNames } from "./php-module-facts-types.js";
import {
  buildModuleRecord,
  collectJsonDependencies,
  finishModuleRecord,
  isModuleRecordLanguage,
  resolveCrossModuleSymbolExports,
} from "./module-record.js";
import type { ModuleRecord, ModuleRecordTask } from "./module-record-types.js";
import { collectParseErrorRanges } from "./parse-errors.js";
import { expandStarImports, unexpandedModule } from "./expand-star-imports.js";
import { edgeKey } from "./shared.js";
import { BloomFilter, buildBloomFilterFromSource, type BloomFilterCache } from "../util/bloom-filter.js";
import type { NativeBloomFilterPayload } from "../worker/native-bloom-types.js";
import { initNativeBackendReport, recordParserBackendDegradation } from "../native/native-backend-report.js";
import { closeDuplicateUnitCacheDatabase } from "../duplicates.js";
import { assertNativeRequiredAvailable, isNativeRequiredUnavailableError } from "../native/tree-sitter-native.js";
import { isNodeSqliteUnavailableError } from "../sqlite-driver.js";
import type { SyntaxTreeLike } from "../languages/types.js";
import type { Edge, FileId, Graph } from "../types.js";
import {
  buildBloomFilterForFile,
  contentSignatureForFile,
  closeDiskCacheDatabase,
  diskModuleCacheExists,
  collectWorkspaceManifestDependencyEdges,
  computeConfigHash,
  configHashChanged,
  diffBuildOptions,
  fileSignature,
  fileSignatureFromSource,
  graphOptionsEqual,
  initFileReport,
  initManifestReport,
  loadManifest,
  normalizeGraphOptions,
  normalizeIndexedFileInputs,
  normalizeIndexedFileInputsWithinRoot,
  normalizeLanguageExtensions,
  signProjectIndexSnapshot,
  recordConfigHashResult,
  recordFileFailure,
  sanitizeManifestEntriesForRoot,
  sanitizeManifestTransientFilesForRoot,
  listDiskCachedModuleFiles,
  listMemoryCachedModuleFiles,
  loadModuleFromCache,
  memoryCacheEvictionSerial,
  memoryEngineHistory,
  memoryCacheLostPayloads,
  peekCachedModule,
  removeModulesFromCache,
  settleMemoryCacheEvictions,
  tryLoadPersistedBloomFilters,
  tryLoadProjectIndexSnapshot,
  tryLoadProjectSnapshotModules,
  tryLoadWorkspaceManifestEdgesFromSnapshot,
  verifyManifestEntries,
  writeModulesToCache,
  writeProjectIndexSnapshot,
  type FileSignature,
  type IndexManifest,
  type ManifestFileEntry,
  type PendingModuleCacheWrite,
} from "./build-cache.js";
import {
  inspectJsonCandidates,
  memoryJsonCandidates,
  canImportJson,
  relativeSpecifierCanImportJson,
  setMemoryJsonCandidates,
  updateJsonCandidates,
  validateJsonCandidates,
  type JsonCandidateRecord,
  type MemoryJsonCandidates,
} from "./build-cache/json-candidates.js";
import {
  FILE_LIST_MODULE_KEY_PREFIX,
  loadAllCachedModules,
  memoryCachedBloomFilter,
  moduleRowOwner,
  newModulePublicationId,
  publishedModuleRowKey,
  rememberMemoryBloomFilter,
  unownedModuleRowKey,
  type ModuleCacheLookup,
} from "./build-cache/module-cache.js";
import { unlistedPythonBindingCheck } from "./build-cache/project-snapshot.js";
import { readResolverEnvironment, updateResolverConfigScope } from "./build-cache/resolver-environment.js";
import type { CargoManifestRead } from "../util/resolution/cargo-targets.js";
import {
  createScopeInputs,
  differsOnlyInScopeManifests,
  isScopeManifest,
  listIndexManifestFiles,
  scopeManifestIdentityOf,
  type IndexManifestFiles,
  type ScopeManifestChange,
  type ScopeInputs,
} from "./build-cache/scope-manifests.js";
import { moduleSignatureEnvironment, moduleSignatureFor } from "./build-cache/module-signature.js";
import { cacheRoot } from "./build-cache/location.js";
import { repositoryAnchorMemoActive, runWithRepositoryAnchorMemo } from "../util/repository-anchor.js";
import {
  type BuildOptions,
  type BuildReport,
  type BuildTimingReport,
  type GraphDeltaReport,
  type ImportBinding,
  type IncrementalBuildOptions,
  type ModuleIndex,
  type ProjectIndex,
  type ProjectIndexManifestEntry,
  type SymbolDef,
  SymbolKind,
} from "./types.js";
import { isUnsupportedParserInputError } from "../languages/file-prep.js";

import { isSqlFilePath } from "../languages/sql/classify-sql-file.js";
import { buildSqlFactCache, sqlCorpusSignature, type SqlFactCache } from "../languages/sql/source-graph.js";
import { collectIndexInputs, digestIndexInputs } from "./index-inputs.js";
import { finalizeProjectIndex } from "./finalize.js";
import { toManifestFileEntry, writeIndexManifestSnapshot } from "./build-manifest.js";
import { GraphDeltaJournal } from "./graph-delta-journal.js";
import {
  prepareFileContextForBuild,
  nativeWorkerWork,
  emptyWorkerPoolSetup,
  preparedNativeOutcome,
  setupWorkerPool,
  shouldEnableNativeWorkers,
  teardownWorkerPool,
  type WorkerPoolSetupResult,
  preparedProjectFileFacts,
  readProjectFileFactsWithWorker,
} from "./build-workers.js";
import type { PreparedFileContextWithWorkerBloomFilter } from "./build-file-types.js";
import {
  buildIncrementalGitDiffOptions,
  canUseIncrementalDiscoveryFastPath,
  buildTrackedFileReverseDependencies,
  addedResolutionStems,
  collectDeletedTrackedFileDependents,
  deletedImportTargetKeys,
  collectDirectDependents,
  collectTrackedFileDependents,
  collectSpecifierEdgeCandidates,
  collectPythonPackageImporters,
  pythonImportersOfPackages,
  externalSpecifierMatchesAddedStem,
  tsconfigAliasMappedTails,
  isMissingGitRevisionError,
  listUntrackedProjectFiles,
  findIndexedFilesNoLongerListed,
  findUndiscoveredFiles,
  collectGitManifestChangeCandidates,
  discoveredListing,
  gitWorktreeListing,
  findRespelledTrackedFiles,
  findRetiredLinkedEntries,
  findStaleOrUnseenManifestFiles,
  linkedPathMatcher,
  listGitWorktreeSignals,
  listWorktreeChanges,
  provenMembership,
  manifestFileSignatureMatches,
  filterIncrementalDiscoveryCandidates,
  partitionTrackedManifestFiles,
  probePathExistence,
  probePathSignatures,
  reconcileGitHiddenChanges,
  reconcileLinkedFiles,
  startWorktreeDiff,
  type GitWorktreeSignals,
  type IncrementalFilePlan,
  type LinkedFilesPlan,
} from "./incremental-plan.js";
import {
  declarationImportRecheck,
  declarationLanguageGroup,
  declarationNameChanges,
  deletedDeclarationNameChanges,
  graphDeclarationSpecifiersChanged,
  propagateReexportSurfaceChanges,
  publicSurfaceKind,
  publicSurfaceSignature,
  recordDeclarationNameChanges,
} from "./public-surface.js";
import type { DeclarationNameChanges } from "./public-surface-types.js";
import { parsedCacheMaxEntries, setParsedCacheEntry } from "./parsed-cache.js";
import { buildReferenceCandidateIndex } from "./reference-candidates.js";

type IndexedFileModuleResult = {
  module: ModuleIndex;
  cacheWrite?: PendingModuleCacheWrite | undefined;
  graphContext: FileEdgeSource;
};

/**
 * How a build indexes JavaScript and TypeScript files through module records (`module-record.ts`): on the main thread
 * whenever it parses such a file there, and in the native workers when `inWorkers` is set.
 */
type ModuleRecordPolicy = { inWorkers: boolean };

type IndexedFileBuildArgs = {
  file: string;
  support: LanguageSupport;
  projectRoot: string;
  opts: BuildOptions | undefined;
  report: BuildReport | undefined;
  graphOptions: GraphBuildOptions;
  workspaceConfig?: WorkspaceConfig;
  matchPath?: MatchPathFn;
  workerSetup: WorkerPoolSetupResult;
  parsedMap: Map<string, ParsedFileContext>;
  parsedCacheMaxEntries: number;
  bloomFilterCache: BloomFilterCache | undefined;
  fileSignatures: Map<string, FileSignature>;
  cacheEnabled: boolean;
  resolverEnvironmentFingerprint?: string | null;
  /** The manifests governing each file, which its module signature records. */
  scopeManifests?: ScopeInputs;
  confinedRoot?: string;
  trustedSource?: string | undefined;
  /** Index JavaScript and TypeScript files through module records; without it every file is indexed as before them. */
  moduleRecords?: ModuleRecordPolicy;
  preparedFile?: PreparedFileContextWithWorkerBloomFilter;
};

type ProjectFileExtraction = { prepared: PreparedFileContextWithWorkerBloomFilter } | { error: unknown };

function earlyModuleFactFiles(
  files: readonly string[],
  extensions: BuildOptions["languageExtensions"],
  hasPreviousModule?: (file: string) => boolean,
): string[] {
  return files.filter((file) => {
    const language = supportForFileWithoutHeaderSample(file, extensions);
    if (!language) return false;
    if (readsSyntaxTree(language.id)) return true;
    // Signature-only languages normally extract during module construction. Only comparison with a prior row waits.
    return !!indexLanguagePolicyFor(language.id).module?.moduleResolutionSignature && !!hasPreviousModule?.(file);
  });
}

function editedModuleDeclarations(
  changed: readonly string[],
  extractions: ReadonlyMap<string, ProjectFileExtraction>,
  previous: (file: string) => ModuleIndex | undefined,
  extensions: BuildOptions["languageExtensions"],
): string[] {
  return changed.filter((file) => {
    const language = supportForFileWithoutHeaderSample(file, extensions);
    if (!language || !indexLanguagePolicyFor(language.id).module?.moduleResolutionSignature) return false;
    // path-identity: spelling -- The pre-resolution extraction keeps the selected input spelling.
    const extraction = extractions.get(file);
    const signature =
      extraction && "prepared" in extraction ? extraction.prepared.moduleResolutionSignature : "unknown";
    const old = previous(file);
    return !old || signature === "unknown" || signature !== old.moduleResolutionSignature;
  });
}

/** PHP proof and module construction share one extraction without a project-wide preparation barrier. */
function installPhpProjectFileReader(args: {
  files: Iterable<string>;
  opts: BuildOptions | undefined;
  workerSetup: () => WorkerPoolSetupResult;
  report: BuildReport | undefined;
  projectRoot: string;
  confinedRoot?: string;
  trustedSources?: ReadonlyMap<string, string> | undefined;
}): (file: string) => Promise<PreparedFileContextWithWorkerBloomFilter> {
  const phpFiles = new Map<string, string>();
  for (const file of args.files) {
    const support = supportForFileWithoutHeaderSample(file, args.opts?.languageExtensions);
    if (support && indexLanguagePolicyFor(support.id).module?.prepare) {
      phpFiles.set(fileIdentityKey(file), file);
    }
  }
  const pending = new Map<
    string,
    Promise<{ prepared: PreparedFileContextWithWorkerBloomFilter; names: PhpModuleImportNames | null }>
  >();
  const prepare = (file: string) => {
    const key = fileIdentityKey(file);
    const indexedFile = phpFiles.get(key);
    if (!indexedFile) return undefined;
    let extraction = pending.get(key);
    if (!extraction) {
      extraction = (async () => {
        const support = supportForFileWithoutHeaderSample(indexedFile, args.opts?.languageExtensions)!;
        const prepareModule = indexLanguagePolicyFor(support.id).module!.prepare!;
        const prepared = await prepareFileContextForBuild(
          indexedFile,
          support,
          args.opts,
          args.workerSetup(),
          args.report,
          args.confinedRoot,
          args.projectRoot,
          args.trustedSources?.get(indexedFile),
          args.opts?.useBloomFilters ?? true,
        );
        prepareModule(prepared, args.opts, collectLocalsAndExportsFromSource);
        return { prepared, names: prepared.phpModuleImportNames ?? null };
      })();
      pending.set(key, extraction);
    }
    return extraction;
  };
  setPhpModuleImportNamesReader(async (file) => (await prepare(file))?.names);
  return async (file) => {
    const extraction = prepare(file);
    if (!extraction) throw new Error(`PHP file is outside the active extraction scope: ${file}`);
    const result = await extraction;
    pending.delete(fileIdentityKey(file));
    return result.prepared;
  };
}

/**
 * C#/JVM extraction finishes before any import lookup can scan the project. No capped task waits for an unstarted
 * file: workers return each file's own facts with its extraction, then the normal build consumes that extraction once.
 */
async function extractProjectFilesBeforeResolution(args: {
  files: string[];
  opts: BuildOptions | undefined;
  report: BuildReport | undefined;
  workerSetup: WorkerPoolSetupResult;
  concurrency: number;
  projectRoot: string;
  confinedRoot?: string;
  trustedSources?: ReadonlyMap<string, string> | undefined;
}): Promise<Map<string, ProjectFileExtraction>> {
  const extracted = await mapLimit(args.files, args.concurrency, async (file) => {
    const support = supportForFileWithoutHeaderSample(file, args.opts?.languageExtensions)!;
    const policy = indexLanguagePolicyFor(support.id).module!;
    try {
      const prepared = await prepareFileContextForBuild(
        file,
        support,
        args.opts,
        args.workerSetup,
        args.report,
        args.confinedRoot,
        args.projectRoot,
        args.trustedSources?.get(file),
        args.opts?.useBloomFilters ?? true,
      );
      if (policy.moduleResolutionSignature)
        prepared.moduleResolutionSignature = policy.moduleResolutionSignature(prepared);
      if (policy.projectFacts) {
        const facts = preparedProjectFileFacts(prepared);
        policy.projectFacts.prime(
          file,
          facts,
          args.opts?.languageExtensions,
          primeCsharpNamespaceFacts,
          primeJvmFileFacts,
        );
      }
      return [file, { prepared }] as const;
    } catch (error) {
      if (isNativeRequiredUnavailableError(error) || isNodeSqliteUnavailableError(error)) throw error;
      if (isConfinedFileReadError(error)) throw error;
      policy.projectFacts?.prime(
        file,
        undefined,
        args.opts?.languageExtensions,
        primeCsharpNamespaceFacts,
        primeJvmFileFacts,
      );
      return [file, { error }] as const;
    }
  });
  return new Map<string, ProjectFileExtraction>(extracted);
}

/** Unindexed project-scan candidates use facts-only tasks; indexed files have already primed their facts. */
function installProjectFileFactsReaders(workerSetup: WorkerPoolSetupResult, report: BuildReport | undefined): void {
  if (!workerSetup.pool) return;
  setJvmFileFactsReader(
    async (file, languageId) =>
      (await readProjectFileFactsWithWorker(file, languageId, workerSetup, report))?.jvmFacts ?? null,
  );
  setCsharpNamespaceFactsReader(
    async (file) =>
      (await readProjectFileFactsWithWorker(file, "csharp", workerSetup, report))?.csharpNamespaceFacts ?? null,
  );
}

/** The Go files that the TypeScript engine owns. */
function goFilesAmong(
  files: readonly string[],
  opts: BuildOptions | undefined,
  isEngineFile: (file: string) => boolean,
): string[] {
  return files.filter((file) => {
    const language = supportForFileWithoutHeaderSample(file, opts?.languageExtensions)?.id;
    return readsManifests(language, "go-module") && !isEngineFile(file);
  });
}

/**
 * How the Rust engine reads for a build, an update and a reopened index alike. A confined build reads nothing whose real
 * path leaves the root. Any other one reads what its listing admitted.
 */
function engineReads(projectRoot: string, confinedRoot?: string): Pick<EngineBuildInput, "readBytes" | "readManifest"> {
  const read = async (file: string): Promise<Buffer> => {
    if (!confinedRoot) return await fsp.readFile(file);
    const { handle } = await openConfinedReadableFile(confinedRoot, projectRoot, file);
    try {
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  };
  return {
    readBytes: async (file) => {
      try {
        return await read(file);
      } catch (error) {
        // The engine reports a source that cannot be read. One that may not be read stops the build.
        if (isConfinedFileReadError(error)) throw error;
        return null;
      }
    },
    readManifest: async (file) => (await read(file)).toString("utf8"),
  };
}

function isConfinedFileReadError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /outside project root|possible path confinement race|changed between verification and open|confined file target/u.test(
      error.message,
    )
  );
}

/**
 * The listed spelling of each requested file, keyed by `fileIdentityKey`. On a case-insensitive file system a requested
 * file that a listing holds under another spelling is that listed file, and the listing's spelling wins: the file keeps
 * one module, one position, and one spelling in a cold and an updated build.
 */
function findListedSpellings(listedFiles: Iterable<string>, requestedFiles: readonly string[]): Map<string, string> {
  const spellings = new Map<string, string>();
  if (!requestedFiles.length) return spellings;
  const requestedKeys = new Set(requestedFiles.map(fileIdentityKey));
  for (const file of listedFiles) {
    const key = fileIdentityKey(file);
    if (requestedKeys.has(key) && !spellings.has(key)) spellings.set(key, file);
  }
  return spellings;
}

/** A placeholder module. `parseErrorRanges` stays unset: no parser ran, so its parse state is unknown. */
function createEmptyModuleIndex(file: string): ModuleIndex {
  return { file, exports: [], imports: [], locals: [] };
}

/** A file with no language support: nothing is parsed, so it has no parse errors. */
function unparsedModuleIndex(file: string): ModuleIndex {
  return { ...createEmptyModuleIndex(file), parseErrorRanges: [] };
}

/**
 * A file whose processing failed. Its symbols are missing from the index, so it is flagged as parser-degraded: the flag
 * keeps the analysis summary incomplete, and marks a module that is never written to the module cache, so the project
 * snapshot embeds it instead of leaving its stale disk row to be restored.
 */
function failedModuleIndex(file: string): ModuleIndex {
  return { ...createEmptyModuleIndex(file), parserDegraded: true };
}

/**
 * Declared-container index (container name to declaring files) rebuilt from already-loaded
 * modules. Because `ModuleIndex.declaredContainers` is cached with the module, this reflects
 * unchanged files from cache and changed files from their fresh parse without rereading source.
 */
function declaredContainerIndexFromModules(modules: Iterable<ModuleIndex>): Map<string, string[]> {
  const byName = new Map<string, Set<string>>();
  for (const mod of modules) {
    if (!mod.declaredContainers?.length) continue;
    const file = normalizePath(mod.file);
    for (const name of mod.declaredContainers) {
      let files = byName.get(name);
      if (!files) {
        files = new Set<string>();
        byName.set(name, files);
      }
      files.add(file);
    }
  }
  const index = new Map<string, string[]>();
  for (const [name, files] of byName) {
    index.set(
      name,
      [...files].sort((left, right) => compareStrings(left, right)),
    );
  }
  return index;
}

/** Container names whose declaring-file set differs between two builds. */
function declaredContainerNamesChanged(previous: Map<string, string[]>, next: Map<string, string[]>): Set<string> {
  const changed = new Set<string>();
  for (const name of new Set([...previous.keys(), ...next.keys()])) {
    const previousFiles = previous.get(name) ?? [];
    const nextFiles = next.get(name) ?? [];
    if (previousFiles.length === nextFiles.length && previousFiles.every((file, i) => file === nextFiles[i])) {
      continue;
    }
    changed.add(name);
  }
  return changed;
}

/**
 * Files whose cached edges name a container declaration that changed. These consumers have no
 * content change of their own, so signature and reverse-dependency invalidation cannot see
 * them; the declared-container index has to.
 */
function collectDeclaredContainerConsumers(
  trackedEntries: Record<string, ManifestFileEntry>,
  changedNames: ReadonlySet<string>,
): Set<string> {
  const consumers = new Set<string>();
  if (!changedNames.size) return consumers;
  for (const [file, entry] of Object.entries(trackedEntries)) {
    if (entry.edges.some((edge) => edge.raw !== undefined && changedNames.has(edge.raw))) {
      consumers.add(file);
    }
  }
  return consumers;
}

function manifestDeclaredContainerIndex(manifest: IndexManifest | null): Map<string, string[]> {
  const entries = manifest?.declaredContainers;
  if (!entries) return new Map();
  return new Map(Object.entries(entries));
}

/**
 * Declarations in added or changed files, which the cache cannot supply. A file's policy
 * extracts its own names without a parse so a second declarer is not missed.
 */
async function collectMissDeclaredContainers(
  files: readonly string[],
  concurrency: number,
  languageExtensions: BuildOptions["languageExtensions"],
  confined?: {
    confinedRoot?: string;
    projectRoot?: string;
    trustedSources?: ReadonlyMap<string, string>;
  },
): Promise<Map<string, string[]>> {
  const byName = new Map<string, Set<string>>();
  await mapLimit([...files], concurrency, async (file) => {
    const languageId = supportForFileWithoutHeaderSample(file, languageExtensions)?.id;
    const collect = languageId ? indexLanguagePolicyFor(languageId).module?.declaredContainers : undefined;
    if (!collect) return;
    let source: string | undefined = confined?.trustedSources?.get(file);
    if (source === undefined) {
      try {
        source =
          confined?.confinedRoot && confined?.projectRoot
            ? await readConfinedUtf8File(confined.confinedRoot, confined.projectRoot, file)
            : await fsp.readFile(file, "utf8");
      } catch {
        return;
      }
    }
    for (const name of collect(source)) {
      let bucket = byName.get(name);
      if (!bucket) byName.set(name, (bucket = new Set()));
      bucket.add(normalizePath(file));
    }
  });
  const index = new Map<string, string[]>();
  for (const [name, declaringFiles] of byName) {
    index.set(
      name,
      [...declaringFiles].sort((left, right) => compareStrings(left, right)),
    );
  }
  return index;
}

/** Declared C++ modules in the previous rows of changed files, as module name to declaring files. */
function previousCppDeclaredContainers(previousModules: ReadonlyMap<string, ModuleIndex>): Map<string, Set<string>> {
  const byName = new Map<string, Set<string>>();
  for (const [file, mod] of previousModules) mergeDeclaredContainers(byName, file, mod.declaredContainers);
  return byName;
}

/** Fold one file's declared containers into name-to-declaring-files buckets. */
function mergeDeclaredContainers(
  byName: Map<string, Set<string>>,
  file: string,
  declared: readonly string[] | undefined,
): void {
  if (!declared || !declared.length) return;
  const normalized = normalizePath(file);
  for (const name of declared) {
    let bucket = byName.get(name);
    if (!bucket) byName.set(name, (bucket = new Set()));
    bucket.add(normalized);
  }
}

/** Sort name-to-declaring-files buckets into the shape declaredContainerNamesChanged compares. */
function sortedDeclaredContainerIndex(byName: ReadonlyMap<string, ReadonlySet<string>>): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const [name, files] of byName) {
    index.set(
      name,
      [...files].sort((left, right) => compareStrings(left, right)),
    );
  }
  return index;
}

/** Whether a cached module has an import binding the previous build left unresolved. */
function cachedModuleHasExternalImport(mod: ModuleIndex): boolean {
  return mod.imports.some((binding) => typeof binding.resolved !== "string");
}

type FileListRecheck = {
  specifiers: Map<ModuleIndex, ReadonlySet<string>>;
  linkedTarget?: (file: string) => boolean;
  languageExtensions: BuildOptions["languageExtensions"];
};

/**
 * Gives the C# namespace scan and the JVM package scan the facts a reused module holds, so they parse nothing for
 * that file. They come from the file's own tree and depend on no other file, so the module's matching signature
 * keeps them valid.
 */
function primeReusedFileFacts(file: string, mod: ModuleIndex, opts: BuildOptions | undefined): void {
  const slot = mod.syntaxTreeUnavailableReason
    ? projectFactsSlot(supportForFileWithoutHeaderSample(file, opts?.languageExtensions)?.id)
    : undefined;
  if (mod.csharpNamespaceFacts) {
    primeCsharpNamespaceFacts(file, mod.csharpNamespaceFacts, opts?.languageExtensions);
  } else if (slot === "csharp" && mod.syntaxTreeUnavailableReason) {
    // The reused module already recorded that this file cannot be projected. A namespace scan must not read it again.
    primeCsharpNamespaceFacts(file, null, opts?.languageExtensions);
  }
  if (mod.jvmFacts) {
    primeJvmFileFacts(file, mod.jvmFacts);
  } else if (slot === "jvm" && mod.syntaxTreeUnavailableReason) {
    // No bounded package head was stored. A package scan must not read the unprojectable file again.
    primeJvmFileFacts(file, null);
  }
  if (mod.phpDeclarationNames) {
    primePhpModuleImportNames(file, phpModuleImportNamesFromDeclarations(mod.phpDeclarationNames, mod));
  }
}

/** The files with a row in the disk cache of a build that uses it. */
function diskCachedModuleRowFiles(projectRoot: string, opts: BuildOptions | undefined): string[] {
  if ((opts?.cache ?? "off") !== "disk") return [];
  const relativeFiles = listDiskCachedModuleFiles(projectRoot, opts);
  if (!relativeFiles) return [];
  const files: string[] = [];
  for (const relative of relativeFiles) {
    const file = normalizePath(path.resolve(projectRoot, relative));
    // A cache row is persisted data. Ignore a row that names a path outside the project.
    if (isFilePathWithinRoot(projectRoot, file)) files.push(file);
  }
  return files;
}

/** Cached spellings by file identity. Disk keys can retain multiple spellings of the same file. */
type CachedModuleRowFiles = ReadonlyMap<string, string | readonly string[]>;

function cachedModuleRowFiles(projectRoot: string, opts: BuildOptions | undefined): CachedModuleRowFiles {
  const rows = new Map<string, string | string[]>();
  for (const file of listMemoryCachedModuleFiles(projectRoot)) rows.set(fileIdentityKey(file), file);
  for (const file of diskCachedModuleRowFiles(projectRoot, opts)) {
    const key = fileIdentityKey(file);
    const previous = rows.get(key);
    if (!previous) rows.set(key, file);
    else if (typeof previous !== "string") previous.push(file);
    else if (previous !== file) rows.set(key, [previous, file]);
  }
  return rows;
}

type NoManifestDeletedRows = {
  deleted: Array<{ file: string; languageId: string | undefined; mod: ModuleIndex | null }>;
  rows: CachedModuleRowFiles;
  listedKeys: ReadonlySet<string>;
  /**
   * Declaration-language groups that have a row the build omits and that still exists. A build over an explicit file
   * list cannot re-resolve the importers it omits, so it keeps what a deleted declarer of such a group tells them.
   */
  omittedLiveGroups: ReadonlySet<string>;
};

/**
 * Files that have a cached row, are not in the build, and left the project.
 * A deleted file leaves no cache miss, so a later restoration could look like a hit instead of an addition.
 *
 * A build that lists the whole project holds every file a cold build would list, so a row it lacks is a file that left
 * the project: deleted, hidden by an ignore rule, or no longer reached by a symlink. Each stops being a resolution
 * target for the declaration languages, and a later return counts as an addition. A build over an explicit file list
 * omits files without retiring them, so an existence probe separates its deleted files from the files outside it.
 * The manifest path does not need this: the manifest lists the previous files.
 */
async function collectNoManifestDeletedFiles(args: {
  files: readonly string[];
  projectRoot: string;
  opts: BuildOptions | undefined;
  concurrency: number;
  /** Whether the build lists the whole project (full discovery or a declared project scope). */
  listsWholeProject: boolean;
  publishedFiles: Readonly<Record<string, ManifestFileEntry>> | undefined;
  acceptsListRows: boolean;
}): Promise<NoManifestDeletedRows> {
  const live = new Set(args.files.map(fileIdentityKey));
  const rows = cachedModuleRowFiles(args.projectRoot, args.opts);
  const candidates: Array<{ file: string; languageId: string | undefined }> = [];
  for (const [key, row] of rows) {
    if (live.has(key)) continue;
    const file = typeof row === "string" ? row : row[0]!;
    const languageId = supportForFileWithoutHeaderSample(file, args.opts?.languageExtensions)?.id;
    const isDeclarationFile = languageId && DECLARATION_RESOLVED_IMPORT_LANGUAGES.has(languageId);
    if (!args.listsWholeProject && !isDeclarationFile) continue;
    candidates.push({ file, languageId });
  }
  const omittedLiveGroups = new Set<string>();
  const result: NoManifestDeletedRows = { deleted: [], rows, listedKeys: live, omittedLiveGroups };
  if (!candidates.length) return result;
  const withRow = (candidate: { file: string; languageId: string | undefined }) => ({
    file: candidate.file,
    languageId: candidate.languageId,
    mod:
      peekCachedModule(
        args.projectRoot,
        candidate.file,
        args.opts,
        // path-identity: spelling -- History is read from the slot of this stored spelling.
        args.publishedFiles?.[candidate.file]?.rowOwner ?? null,
        args.acceptsListRows,
      )?.mod ?? null,
  });
  if (args.listsWholeProject) {
    result.deleted = candidates.map(withRow);
    return result;
  }
  const missing = await findMissingFiles(
    candidates.map((candidate) => candidate.file),
    args.concurrency,
  );
  for (const candidate of candidates) {
    // path-identity: spelling -- The set holds the spellings of the candidates that were probed.
    if (missing.has(candidate.file)) result.deleted.push(withRow(candidate));
    else if (candidate.languageId) omittedLiveGroups.add(declarationLanguageGroup(candidate.languageId));
  }
  return result;
}

/** Selects stored rows to retire from the listing that already supplied the deletion candidates. */
async function fileListRowsToRetire(
  provenMissing: ReadonlySet<string>,
  state: NoManifestDeletedRows,
  languageExtensions: BuildOptions["languageExtensions"],
): Promise<string[]> {
  const retired: string[] = [];
  const seen = new Set<string>();
  let cppRows: string[] | undefined;
  for (const file of provenMissing) {
    const key = fileIdentityKey(file);
    if (seen.has(key)) continue;
    const row = state.rows.get(key);
    if (!row) continue;
    seen.add(key);
    const languageId = supportForFileWithoutHeaderSample(file, languageExtensions)?.id;
    const group =
      languageId && DECLARATION_RESOLVED_IMPORT_LANGUAGES.has(languageId)
        ? declarationLanguageGroup(languageId)
        : undefined;
    if (group && state.omittedLiveGroups.has(group)) continue;
    const unneeded = group === "cpp" ? (cppRows ??= []) : retired;
    if (typeof row === "string") unneeded.push(row);
    else pushAll(unneeded, row);
  }
  if (!cppRows) return retired;

  // A live unmapped header can need the deletion evidence. Check for one only when retiring a C++ row.
  const extensions = normalizeLanguageExtensions(languageExtensions);
  for (const [key, row] of state.rows) {
    if (state.listedKeys.has(key)) continue;
    const file = typeof row === "string" ? row : row[0]!;
    if (isUnmappedCHeader(file, extensions) && (await pathExists(file))) return retired;
  }
  pushAll(retired, cppRows);
  return retired;
}

/** The files among `files` that no longer exist. */
async function findMissingFiles(
  files: readonly string[],
  concurrency: number,
  knownExistence?: ReadonlyMap<string, boolean>,
): Promise<Set<string>> {
  const unprobed = knownExistence?.size
    ? files.filter((file) => {
        // path-identity: spelling -- Reuse only a probe of the same manifest spelling.
        return !knownExistence.has(file);
      })
    : files;
  const existence = await probePathExistence(unprobed, concurrency);
  return new Set(
    files.filter((file) => {
      // path-identity: spelling -- Manifest paths retain their exact spelling for existence probes.
      const known = knownExistence?.get(file);
      return !(known ?? existence.get(file));
    }),
  );
}

/** Retires proven-missing rows when a manifest, not a row listing, supplied the deletion candidates. */
function retireProvenMissingRows(projectRoot: string, files: readonly string[], opts: BuildOptions | undefined): void {
  const missing = new Set(files.map(fileIdentityKey));
  const isDisk = (opts?.cache ?? "off") === "disk";
  const stored = isDisk ? diskCachedModuleRowFiles(projectRoot, opts) : listMemoryCachedModuleFiles(projectRoot);
  removeModulesFromCache(
    projectRoot,
    stored.filter((file) => missing.has(fileIdentityKey(file))),
    opts,
  );
}

/** The signature a file's module is cached under; undefined when the build has no signature for the file. */
function moduleCacheSignature(args: IndexedFileBuildArgs): (() => Promise<string>) | undefined {
  const sigInfo = args.fileSignatures.get(args.file);
  if (!sigInfo) return undefined;
  return async () =>
    args.cacheEnabled
      ? await moduleCacheSignatureForFile(
          args.file,
          sigInfo,
          args.opts,
          args.resolverEnvironmentFingerprint,
          args.scopeManifests,
        )
      : sigInfo.cacheSig;
}

function bloomFilterFromWorker(payload: NativeBloomFilterPayload): BloomFilter {
  return BloomFilter.fromBuffer(Buffer.from(payload.bits), payload.size, payload.hashCount, payload.itemCount);
}

async function finishModuleRecordForBuild(
  args: IndexedFileBuildArgs,
  record: ModuleRecord,
  sup: LanguageSupport,
): Promise<IndexedFileModuleResult> {
  const cacheSignature = moduleCacheSignature(args);
  const finished = await finishModuleRecord(record, {
    file: args.file,
    support: sup,
    projectRoot: args.projectRoot,
    graphOptions: args.graphOptions,
    ...(args.workspaceConfig ? { workspaceConfig: args.workspaceConfig } : {}),
    ...(args.matchPath ? { matchPath: args.matchPath } : {}),
    ...(args.opts?.logLevel ? { logLevel: args.opts.logLevel } : {}),
    ...(args.opts?.languageExtensions ? { languageExtensions: args.opts.languageExtensions } : {}),
    ...(args.report ? { report: args.report } : {}),
    parsedFiles: args.parsedMap,
    ...(cacheSignature ? { cacheSignature } : {}),
  });
  return {
    module: finished.module,
    ...(finished.cacheWrite ? { cacheWrite: finished.cacheWrite } : {}),
    graphContext: finished.edgeSource,
  };
}

/** Reuse the failed extraction for graph edges without losing independently parsed embedded blocks. */
function unprojectableEdgeSource(sup: LanguageSupport): FileEdgeSource {
  return readsSyntaxTree(sup.id) ? { sup, specifiers: [] } : { sup, nativeQueries: null };
}

async function buildIndexedModuleForFile(args: IndexedFileBuildArgs): Promise<IndexedFileModuleResult> {
  const recordTask: ModuleRecordTask | undefined =
    args.moduleRecords && isModuleRecordLanguage(args.support.id)
      ? {
          projectRoot: args.projectRoot,
          dynamicImportHeuristics: !!args.graphOptions.dynamicImportHeuristics,
          ...(args.opts?.logLevel ? { logLevel: args.opts.logLevel } : {}),
        }
      : undefined;
  const prepared =
    args.preparedFile ??
    (await prepareFileContextForBuild(
      args.file,
      args.support,
      args.opts,
      args.workerSetup,
      args.report,
      args.confinedRoot,
      args.projectRoot,
      args.trustedSource,
      !!args.bloomFilterCache,
      args.moduleRecords?.inWorkers ? recordTask : undefined,
    ));
  if (prepared.moduleRecord) {
    if (args.bloomFilterCache && prepared.workerBloomFilter) {
      args.bloomFilterCache.set(args.file, bloomFilterFromWorker(prepared.workerBloomFilter));
    }
    return await finishModuleRecordForBuild(args, prepared.moduleRecord, prepared.sup);
  }
  const { source, sup, nativeQueries, embeddedBlocks } = prepared;
  const modulePolicy = indexLanguagePolicyFor(sup.id).module;
  const sourceModule = modulePolicy?.sourceModule;
  let tree: SyntaxTreeLike | undefined;
  // Every degradation recorded below also marks the module, including a failed import extraction of the file's source
  // or of one of its embedded blocks. A later build that reuses the module from a cache has no report of this one, and
  // still counts the file.
  let parserDegraded = false;
  // Set when a lookup over other files, not this file's own extraction, left part of its imports unresolved.
  let importLookupIncomplete = false;
  const recordTreeUnavailable = (entry: Parameters<typeof recordParserBackendDegradation>[1]): void => {
    parserDegraded = true;
    recordParserBackendDegradation(args.report, entry);
  };
  const graphOnlyLanguage = isGraphOnlyLanguage(sup.id),
    nativeSourceLimitSkip = prepared.nativeFallbackReason === "sourceTooLarge";

  const extractionTree =
    prepared.projectFactsParse?.parsed?.tree ??
    (prepared.syntaxTree ? new ProjectedSyntaxTree(source, prepared.syntaxTree) : undefined);
  if (extractionTree) {
    const parsedTree = extractionTree;
    tree = parsedTree;
    setParsedCacheEntry(
      args.parsedMap,
      args.file,
      {
        source,
        tree: parsedTree,
        sup,
        ...(embeddedBlocks ? { embeddedBlocks } : {}),
        nativeQueries,
      },
      args.parsedCacheMaxEntries,
    );
  } else if (!nativeQueries && !graphOnlyLanguage && !sourceModule && !nativeSourceLimitSkip) {
    const parseAttempt = prepared.projectFactsParse ?? attemptParsePreparedFileContext(prepared);
    const parsed = parseAttempt.parsed;
    if (parsed) {
      tree = parsed.tree;
      setParsedCacheEntry(args.parsedMap, args.file, parsed, args.parsedCacheMaxEntries);
    } else {
      recordTreeUnavailable({
        file: args.file,
        languageId: prepared.sup.id,
        ...(parseAttempt.nativeFallbackReason ? { nativeFallbackReason: parseAttempt.nativeFallbackReason } : {}),
        ...(parseAttempt.nativeError ? { nativeError: parseAttempt.nativeError } : {}),
        ...(parseAttempt.jsError ? { jsError: parseAttempt.jsError } : {}),
      });
    }
  } else if (nativeQueries && !graphOnlyLanguage && !sourceModule) {
    // A native query without a transferred tree can still use the native syntax tree.
    const parseAttempt = prepared.projectFactsParse ?? attemptParsePreparedFileContext(prepared);
    const parsed = parseAttempt.parsed;
    if (parsed) {
      tree = parsed.tree;
      setParsedCacheEntry(args.parsedMap, args.file, parsed, args.parsedCacheMaxEntries);
    } else {
      recordTreeUnavailable({
        file: args.file,
        languageId: sup.id,
        ...(parseAttempt.nativeFallbackReason ? { nativeFallbackReason: parseAttempt.nativeFallbackReason } : {}),
        ...(parseAttempt.nativeError ? { nativeError: parseAttempt.nativeError } : {}),
      });
    }
  }
  if (sourceModule && !tree) {
    recordTreeUnavailable({
      file: args.file,
      languageId: sup.id,
      ...(prepared.nativeFallbackReason ? { nativeFallbackReason: prepared.nativeFallbackReason } : {}),
      ...(prepared.nativeError ? { nativeError: prepared.nativeError } : {}),
    });
  }

  const jvmLanguageId = isJvmLanguage(sup.id) ? sup.id : undefined;
  // A projected tree supplies full facts. An unprojectable file still keeps the bounded package head
  // `collectProjectFileFacts` already parsed, so a warm build primes the same package as a cold one.
  const preparedJvmFacts = jvmLanguageId ? prepared.projectFacts?.jvmFacts : undefined;
  const jvmFacts =
    jvmLanguageId && tree ? (preparedJvmFacts ?? collectJvmFileFacts(tree, jvmLanguageId)) : preparedJvmFacts;
  const csharpFacts = tree ? modulePolicy?.projectFacts?.namespaceFacts?.(tree, prepared.projectFacts) : undefined;
  if (jvmFacts) primeJvmFileFacts(args.file, jvmFacts);
  if (csharpFacts) primeCsharpNamespaceFacts(args.file, csharpFacts, args.opts?.languageExtensions);

  const lacksParserContext = !graphOnlyLanguage && !nativeQueries;

  if (args.bloomFilterCache && !nativeSourceLimitSkip) {
    const filter = prepared.workerBloomFilter
      ? bloomFilterFromWorker(prepared.workerBloomFilter)
      : buildBloomFilterFromSource(source, sup);
    args.bloomFilterCache.set(args.file, filter);
  }

  // A file the main thread parsed is indexed through the same module record a worker would have built. A worker that
  // declined the record decided it from the file's content, so the main thread would decline it as well.
  if (
    recordTask &&
    !prepared.moduleRecordFallback &&
    tree instanceof ProjectedSyntaxTree &&
    !embeddedBlocks &&
    !prepared.nativeFallbackReason &&
    isModuleRecordLanguage(sup.id)
  ) {
    const outcome = await buildModuleRecord({
      ...recordTask,
      file: args.file,
      source,
      support: sup,
      nativeQueries,
      tree,
    });
    if ("record" in outcome) return await finishModuleRecordForBuild(args, outcome.record, sup);
  }

  // A failed extraction leaves this file's imports incomplete, so it marks the module like a missing syntax tree.
  const onDegraded: ImportDegradedHook = (cause) => {
    parserDegraded = true;
    if (cause === "lookup") importLookupIncomplete = true;
  };
  // Single builder so an option added here always reaches both the primary source and
  // every embedded (SFC) block, instead of one path silently missing a future option.
  const sharedImportOptions = {
    graphOptions: args.graphOptions,
    ...(args.workspaceConfig ? { workspaceConfig: args.workspaceConfig } : {}),
    ...(args.matchPath ? { matchPath: args.matchPath } : {}),
    ...(args.opts?.logLevel ? { logLevel: args.opts.logLevel } : {}),
    ...(args.opts?.languageExtensions ? { languageExtensions: args.opts.languageExtensions } : {}),
    ...(args.report ? { report: args.report } : {}),
    parsedFiles: args.parsedMap,
    onDegraded,
  };
  const imports =
    nativeSourceLimitSkip || sourceModule
      ? []
      : await collectImportsForFile(args.file, args.projectRoot, {
          source,
          sup,
          ...(readsSyntaxTree(sup.id) ? { tree: tree ?? null } : {}),
          ...(nativeQueries !== undefined ? { nativeQueries } : {}),
          ...sharedImportOptions,
        });
  if (!nativeSourceLimitSkip) {
    for (const block of embeddedBlocks ?? []) {
      pushAll(
        imports,
        await collectImportsForFile(args.file, args.projectRoot, {
          source: block.source,
          sup: block.sup,
          ...sharedImportOptions,
        }),
      );
    }
  }
  let mod: ModuleIndex;
  if (sourceModule) {
    mod = sourceModule(args.file, source);
  } else if (prepared.phpModule) {
    mod = prepared.phpModule;
  } else if (lacksParserContext) {
    mod = { ...createEmptyModuleIndex(args.file), imports };
  } else {
    mod = collectLocalsAndExportsFromSource(args.file, source, sup, imports, {
      ...(tree ? { tree } : {}),
      ...(nativeQueries !== undefined ? { nativeQueries } : {}),
      ...(args.opts?.logLevel ? { logLevel: args.opts.logLevel } : {}),
    });
  }
  if (isJsTsLanguage(sup.id)) {
    const angularJsFacts = extractAngularJsFileFacts(source, tree);
    if (angularJsFacts) mod.angularJsFacts = angularJsFacts;
  }
  mod.imports = imports;
  if (tree instanceof ProjectedSyntaxTree) {
    mod.parseErrorRanges = prepared.phpModule?.parseErrorRanges ?? collectParseErrorRanges(tree);
  } else if (graphOnlyLanguage) mod.parseErrorRanges = [];
  else delete mod.parseErrorRanges;
  const nativeOutcome = preparedNativeOutcome(prepared);
  if (nativeOutcome) mod.nativeOutcome = nativeOutcome;
  if (parserDegraded) mod.parserDegraded = true;
  const projectionLimit = syntaxProjectionLimitDetail(prepared.nativeError);
  if (projectionLimit) {
    mod.syntaxTreeUnavailableReason = projectionLimit;
    mod.syntaxTreeUnavailableFingerprint = sourceContentFingerprint(prepared.originalSource ?? source);
  }
  if (importLookupIncomplete) mod.importLookupIncomplete = true;
  const collectDeclaredContainers = modulePolicy?.declaredContainers;
  if (collectDeclaredContainers) {
    const declaredContainers = collectDeclaredContainers(source);
    if (declaredContainers.length) mod.declaredContainers = declaredContainers;
  }
  if (csharpFacts) mod.csharpNamespaceFacts = csharpFacts;
  if (jvmFacts) mod.jvmFacts = jvmFacts;
  modulePolicy?.collectFacts?.(args.file, source, tree, sup, nativeQueries, mod);
  const resolutionSignature = Object.hasOwn(prepared, "moduleResolutionSignature")
    ? prepared.moduleResolutionSignature
    : modulePolicy?.moduleResolutionSignature?.(prepared);
  if (resolutionSignature !== undefined) mod.moduleResolutionSignature = resolutionSignature;
  await resolveCrossModuleSymbolExports(
    args.file,
    mod,
    sup,
    args.projectRoot,
    args.graphOptions,
    args.workspaceConfig,
    args.matchPath,
  );

  const cacheSignature =
    projectionLimit || (!prepared.nativeFallbackReason && !lacksParserContext) ? moduleCacheSignature(args) : undefined;
  const cacheWrite: PendingModuleCacheWrite | undefined = cacheSignature
    ? { file: args.file, sig: await cacheSignature(), mod }
    : undefined;

  // Languages that read directives from the syntax tree have none once projection fails, and collecting edges
  // must not project the file again. SQL and single-file components still contribute edges from their source
  // and embedded blocks, on a cold build and on a warm one.
  const projectionAlreadyFailed = projectionLimit !== undefined && !tree && readsSyntaxTree(sup.id);
  return {
    module: mod,
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    graphContext: projectionAlreadyFailed
      ? unprojectableEdgeSource(sup)
      : {
          source,
          sup,
          ...(nativeQueries !== undefined ? { nativeQueries } : {}),
          ...(tree ? { tree } : {}),
          ...(embeddedBlocks ? { embeddedBlocks } : {}),
        },
  };
}

function ensureJsonModule(modules: Map<FileId, ModuleIndex>, filePath: string): void {
  const resolved = path.resolve(filePath);
  const normalized = normalizePath(resolved);
  const key = fileIdentityKey(normalized);
  if (modules.has(key)) return;
  if (!fs.existsSync(resolved)) return;
  const pos = { line: 1, column: 1, index: 0 };
  const symbol: SymbolDef = {
    file: normalized,
    localName: "default",
    kind: SymbolKind.Default,
    range: { start: pos, end: pos },
  };
  modules.set(key, {
    file: normalized,
    exports: [{ type: "local", exportedAs: "default", target: symbol }],
    imports: [],
    parseErrorRanges: [],
    locals: [symbol],
  });
}

/**
 * Indexes each JSON file an import of `modules` names and no module covers, in the order the modules first name
 * them. The modules are what the index holds, so a module an update replaced leaves no file behind.
 */
function ensureJsonModules(modules: Map<FileId, ModuleIndex>): void {
  const jsonFiles = new Map<string, string>();
  for (const mod of modules.values()) collectJsonDependencies(mod.imports, jsonFiles);
  for (const jsonPath of jsonFiles.values()) ensureJsonModule(modules, jsonPath);
}

/**
 * Lists `modules` in the order of `files`, the project's listing order (see `sortProjectFiles`). A module of no
 * listed file keeps its place after them. An update loads the cached modules first and the ones it extracts again
 * after them, so its map has them in that order until this lists them as a full build does.
 */
function orderModulesByFiles(modules: Map<FileId, ModuleIndex>, files: Iterable<string>): void {
  const ordered = new Map<FileId, ModuleIndex>();
  for (const file of files) {
    const key = fileIdentityKey(file);
    const mod = modules.get(key);
    if (mod) ordered.set(key, mod);
  }
  for (const [key, mod] of modules) {
    if (!ordered.has(key)) ordered.set(key, mod);
  }
  modules.clear();
  for (const [key, mod] of ordered) modules.set(key, mod);
}

function graphEdgeKey(edge: Edge): string {
  return edgeKey(edge, true, fileIdentityKey);
}

function externalEdgeTargetKey(to: Edge["to"]): string {
  return to.type === "file" ? `file:${fileIdentityKey(to.path)}` : `external:${to.name}`;
}

/** The specifier an edge was written with: its raw text, or an external edge's name when it kept none. */
function edgeSpecifier(edge: Edge): string {
  return edge.to.type === "external" ? edge.raw || edge.to.name : edge.raw;
}

const PRECISE_SPECIFIER_RESOLUTION_LANGUAGES: Record<string, true> = {
  c: true,
  cpp: true,
  js: true,
  jsx: true,
  python: true,
  ts: true,
  tsx: true,
};

async function specifierResolutionChanged(
  file: string,
  entry: ManifestFileEntry,
  projectRoot: string,
  workspaceConfig: WorkspaceConfig | undefined,
  graphOptions: GraphBuildOptions,
  languageExtensions: BuildOptions["languageExtensions"],
  loadMatchPath: (file: string) => Promise<MatchPathFn | undefined>,
  addedFiles: readonly string[],
  addedResolutionForLanguage: AddedResolutionForLanguage,
  loadTsconfigPaths: (file: string) => Promise<Record<string, readonly string[]> | undefined>,
): Promise<boolean> {
  const support = supportForFileWithoutHeaderSample(file, languageExtensions);
  if (!support) return false;
  // Declaration languages re-resolve through the extension rule in externalSpecifierMatchesAddedStem,
  // so no filename stems are needed here.
  const { stems, matcher, linkedTarget } = addedResolutionForLanguage(support.id);
  if (!addedFiles.length && !stems.size && !matcher && !linkedTarget) return false;
  const addedFileLanguageId = (file: string): string | undefined =>
    supportForFileWithoutHeaderSample(file, languageExtensions)?.id;
  const specifierEdges = entry.edges;
  if (!specifierEdges.length) {
    // A declaration-resolved name can gain a target even if it had no edge to recheck.
    return (
      !!entry.declarationSpecifiers?.length && addedFiles.some((added) => addedFileLanguageId(added) === support.id)
    );
  }
  const modulePolicy = indexLanguagePolicyFor(support.id).module;
  const usesTsconfigPaths = modulePolicy?.tsconfigPaths;
  const matchesAddedSpecifier = matcher ? (await matcher)(file) : undefined;

  const matching: Edge[] = [];
  const needsAlias: Edge[] = [];
  for (const edge of specifierEdges) {
    const specifier = edgeSpecifier(edge);
    const matchesAddedStem = externalSpecifierMatchesAddedStem(
      specifier,
      support.id,
      stems,
      [],
      addedFiles,
      addedFileLanguageId,
      file,
    );
    if (matchesAddedStem || matchesAddedSpecifier?.(specifier, edge.to.type === "external")) {
      matching.push(edge);
      continue;
    }
    const relative = specifier.startsWith(".") || specifier.startsWith("/") || /^[A-Za-z]:[\\/]/.test(specifier);
    if (linkedTarget) {
      const wasReachedThroughLink = edge.to.type === "file" && linkedTarget(edge.to.path);
      const pathSpecifier = relative ? stripSpecifierFragmentAndQuery(specifier) : undefined;
      const mayReachThroughLink =
        pathSpecifier &&
        linkedTarget(
          pathSpecifier.startsWith("/")
            ? path.join(projectRoot, pathSpecifier)
            : path.resolve(path.dirname(file), pathSpecifier),
        );
      if (wasReachedThroughLink || mayReachThroughLink) {
        matching.push(edge);
        continue;
      }
    }
    if (usesTsconfigPaths && specifier && !relative) needsAlias.push(edge);
  }
  if (needsAlias.length) {
    const paths = await loadTsconfigPaths(file);
    if (paths && Object.keys(paths).length) {
      for (const edge of needsAlias) {
        const mapped = tsconfigAliasMappedTails(edgeSpecifier(edge), paths);
        if (
          mapped.length &&
          externalSpecifierMatchesAddedStem(
            edgeSpecifier(edge),
            support.id,
            stems,
            mapped,
            addedFiles,
            addedFileLanguageId,
          )
        ) {
          matching.push(edge);
        }
      }
    }
  }
  if (!matching.length) return false;
  // Stylesheet, document, and other unstored per-occurrence inputs cannot be
  // re-resolved from the edge. The caller only reaches this on an add.
  if (!PRECISE_SPECIFIER_RESOLUTION_LANGUAGES[support.id]) return true;
  const needsSource = modulePolicy?.specifierNeedsSource;
  if (needsSource && matching.some((edge) => needsSource(edge, projectRoot))) return true;

  const matchPath = usesTsconfigPaths ? await loadMatchPath(file) : undefined;
  const groups = new Map<string, Edge[]>();
  for (const edge of matching) {
    const key = `${edge.raw}\0${edge.includeForm ?? ""}\0${edge.typeOnly ? 1 : 0}`;
    const group = groups.get(key);
    if (group) group.push(edge);
    else groups.set(key, [edge]);
  }
  const targetPolicy = specifierTargetPolicyFor(support.id);
  for (const group of groups.values()) {
    const sample = group[0]!;
    const resolved = await resolveModuleSpecifierEdges(
      {
        spec: sample.raw,
        ...(sample.typeOnly ? { typeOnly: true } : {}),
        ...(sample.includeForm ? { includeForm: sample.includeForm } : {}),
      },
      {
        support,
        file,
        projectRoot,
        workspaceConfig,
        matchPath,
        resolveNodeModules: !!graphOptions.resolveNodeModules,
        ...(graphOptions.resolutionHints ? { resolutionHints: graphOptions.resolutionHints } : {}),
        ...(languageExtensions ? { languageExtensions } : {}),
      },
      targetPolicy,
    );
    const resolvedKeys = (resolved ?? []).map((item) => externalEdgeTargetKey(item.to)).sort();
    const cachedKeys = group.map((edge) => externalEdgeTargetKey(edge.to)).sort();
    if (resolvedKeys.length !== cachedKeys.length) return true;
    for (let index = 0; index < resolvedKeys.length; index += 1) {
      if (resolvedKeys[index] !== cachedKeys[index]) return true;
    }
  }
  return false;
}

async function moduleCacheSignatureForFile(
  file: string,
  sigInfo: FileSignature,
  opts?: BuildOptions,
  resolverEnvironmentFingerprint?: string | null,
  scopeManifests?: ScopeInputs,
): Promise<string> {
  return moduleSignatureFor(
    await contentSignatureForFile(file, sigInfo),
    moduleSignatureEnvironment(opts, resolverEnvironmentFingerprint),
    scopeManifests?.identity(file),
  );
}

function projectPatternsForLanguageExtensions(opts?: BuildOptions): string[] | undefined {
  const customPatterns = languageExtensionPatterns(opts?.languageExtensions);
  if (!customPatterns.length) return undefined;
  return [...DEFAULT_PROJECT_PATTERNS, ...customPatterns];
}

function toProjectIndexManifestEntry(
  entry: Pick<ManifestFileEntry, "sig" | "gitSig"> & { cacheSig?: string },
): ProjectIndexManifestEntry {
  // A git signature alone is already a strong content identity (`fileSignature()` derives
  // `cacheSig` the same way: `gitSig ?? contentHash ?? sig`), so entries sourced from the disk
  // manifest (which does not persist `cacheSig`) still get one whenever `gitSig` is available.
  const cacheSig = entry.cacheSig ?? entry.gitSig;
  return {
    sig: entry.sig,
    ...(entry.gitSig ? { gitSig: entry.gitSig } : {}),
    ...(cacheSig ? { cacheSig } : {}),
  };
}

function projectIndexManifestEntries(
  entries: Iterable<readonly [string, Pick<ManifestFileEntry, "sig" | "gitSig"> & { cacheSig?: string }]>,
): Map<string, ProjectIndexManifestEntry> {
  return new Map(Array.from(entries, ([file, entry]) => [file, toProjectIndexManifestEntry(entry)]));
}

type ManifestMode = "off" | "read-only" | "read-write";

type BuildIndexHelperOptions = {
  manifestMode?: ManifestMode;
  warnNoFilesMessage?: string;
  ignoreExistingManifest?: boolean;
  /** Even when edges cannot be reused, this manifest still proves ownership of previously published rows. */
  publicationManifest?: Readonly<IndexManifest> | null;
  /** Strict worktree hashes from verification in this build, not Git's staged blobs. */
  verifiedGitBlobs?: Map<string, string>;
  reportDiscoveryProgress?: boolean;
  projectFiles?: ProjectFileInfo[] | Promise<ProjectFileInfo[]>;
  transientFiles?: string[];
  symlinks?: string[];
  confineReads?: boolean;
  configHash?: { hash: string; error?: string };
  discoveryContext: ProjectDiscoveryContext;
  rebuildResolvedModules?: boolean;
  onSourceFiles?: (files: string[], reachedLinks: boolean) => void;
  graphDelta?: GraphDeltaJournal;
  deltaSelection?: readonly string[];
  sourceListing?: IndexSourceListing;
  /** What the owner of the builds keeps from one to the next. */
  engineHistory?: EngineHistory;
  /** What an incremental build has found out about the listed files before it leaves them to this one. */
  reconciled?: ReconciledFiles;
};

type ReconciledFiles = {
  fileSignatures: Map<string, FileSignature>;
  unlistedSymlinkTargets: NonNullable<IndexManifest["unlistedSymlinkTargets"]>;
  /** The recorded links that the listing does not reach and that lead elsewhere now. */
  changedUnlistedLinks: string[];
  completeCheckProgress: (total: number) => void;
};

type IndexBuildRunState = {
  normalizedProjectRoot: string;
  report: BuildReport | undefined;
  timings: BuildReport["timings"] | undefined;
  totalStart: number;
  cacheMode: NonNullable<BuildOptions["cache"]>;
  cacheEnabled: boolean;
  graphOptions: GraphBuildOptions;
};

function createIndexBuildRunState(
  projectRoot: string,
  opts: BuildOptions | undefined,
  graphOptions = normalizeGraphOptions(opts?.graph),
): IndexBuildRunState {
  const report = opts?.report ?? { timings: {} };
  initNativeBackendReport(report);
  const cacheMode = opts?.cache ?? "off";
  return {
    normalizedProjectRoot: normalizePath(path.resolve(projectRoot)),
    report,
    timings: report?.timings,
    // Delegated rebuilds mint a fresh run state after the preamble; reuse the caller's
    // origin so totalMs covers the whole wait, matching progress completion.
    totalStart: opts?.progressStartedAt ?? performance.now(),
    cacheMode,
    cacheEnabled: cacheMode !== "off",
    graphOptions,
  };
}

type IndexProgressMode = "build" | "update";

function emitIndexLifecycleProgress(
  opts: BuildOptions | undefined,
  phase: "start" | "complete",
  mode: IndexProgressMode,
  total: number,
  elapsedMs?: number,
): void {
  let message = "Index ready";
  if (phase === "start") {
    const action = mode === "build" ? "Building" : "Updating";
    message = `${action} project index`;
  }
  opts?.onProgress?.({
    type: "progress",
    phase,
    mode,
    message,
    current: phase === "complete" ? total : 0,
    total,
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
  });
}

export function emitIndexCheckStart(opts: BuildOptions | undefined, activity: string = "Checking project index"): void {
  opts?.onProgress?.({
    type: "progress",
    phase: "start",
    mode: "check",
    message: activity,
    activity,
    current: 0,
    total: 0,
  });
}

export function emitIndexCheckActivity(
  opts: BuildOptions | undefined,
  activity: string,
  current: number = 0,
  total: number = 0,
): void {
  opts?.onProgress?.({
    type: "progress",
    phase: "update",
    mode: "check",
    message: activity,
    activity,
    current,
    total,
  });
}

function emitIndexBuildActivity(
  opts: BuildOptions | undefined,
  activity: string,
  current: number,
  total: number,
  mode: IndexProgressMode = "build",
): void {
  opts?.onProgress?.({
    type: "progress",
    phase: "update",
    mode,
    message: activity,
    activity,
    current,
    total,
  });
}

/**
 * Names and times a post-parse persistence phase (cache write, manifest, graph finalize,
 * snapshot write) so the interactive spinner shows what is happening instead of freezing at
 * the last "Indexed N/N files" count, and so `--report` exposes each phase's cost.
 */
async function timeIndexBuildPhase<T>(args: {
  opts: BuildOptions | undefined;
  timings: BuildTimingReport | undefined;
  buildStartedAt: number | undefined;
  stepName: string;
  activity: string;
  current: number;
  total: number;
  mode?: IndexProgressMode;
  fn: () => Promise<T> | T;
}): Promise<T> {
  if (args.buildStartedAt !== undefined) {
    emitIndexBuildActivity(args.opts, args.activity, args.current, args.total, args.mode ?? "build");
  }
  const startedAt = performance.now();
  const result = await args.fn();
  recordBuildTimingStep(args.timings, { name: args.stepName, ms: Math.round(performance.now() - startedAt) });
  return result;
}

function createCountedCheckProgress(opts: BuildOptions | undefined, activity: string, total: number): () => void {
  emitIndexCheckActivity(opts, activity, 0, total);
  let completed = 0;
  return () => {
    completed += 1;
    if (completed === total || completed % 100 === 0) {
      emitIndexCheckActivity(opts, activity, completed, total);
    }
  };
}

const TRANSIENT_BUILD_TIMING_STEP_NAMES: Record<string, true> = {
  "git-list": true,
  "git-ignore": true,
  "filesystem-scan": true,
  "cache-probe": true,
  "persist-cache": true,
  "workspace-manifests": true,
  "index-manifest": true,
  "file-identity": true,
  "clear-resolution-caches": true,
  "load-manifest": true,
  "diff-build-options": true,
  "git-head": true,
  "config-hash": true,
  "manifest-transform": true,
  "manifest-write": true,
  "cache-prune": true,
  "metadata-discovery": true,
  "engine-manifests": true,
  "engine-restore": true,
  "engine-read": true,
  "engine-commit": true,
  "engine-commit-facts": true,
  "engine-commit-tables": true,
  "engine-unlisted": true,
  "engine-modules": true,
  finalize: true,
  "snapshot-write": true,
};

/**
 * Clears named step timings and coarse discovery fields left over from a prior build that
 * reused the same `BuildReport` object (for example an MCP session's `buildOptions.report`
 * across `refresh_index` calls), so a reused report never mixes this build's steps with a
 * previous one's.
 */
function resetTransientBuildTimings(timings: BuildTimingReport | undefined): void {
  if (!timings) return;
  delete timings.gitListMs;
  delete timings.filesystemScanMs;
  delete timings.sourceDiscoveryMs;
  delete timings.metadataDiscoveryMs;
  delete timings.cacheProbeMs;
  const remaining = (timings.steps ?? []).filter(
    (step) => !Object.hasOwn(TRANSIENT_BUILD_TIMING_STEP_NAMES, step.name),
  );
  if (remaining.length) {
    timings.steps = remaining;
    return;
  }
  delete timings.steps;
}

function recordBuildTimingStep(timings: BuildTimingReport | undefined, step: { name: string; ms: number }): void {
  if (!timings) return;
  (timings.steps ??= []).push(step);
  if (step.name === "git-list") {
    timings.gitListMs = step.ms;
    return;
  }
  if (step.name === "filesystem-scan") timings.filesystemScanMs = step.ms;
}

async function recordTimedBuildStep<T>(
  timings: BuildTimingReport | undefined,
  name: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const startedAt = performance.now();
  const result = await fn();
  recordBuildTimingStep(timings, { name, ms: Math.round(performance.now() - startedAt) });
  return result;
}

function buildConcurrency(opts: BuildOptions | undefined): number {
  return resolveWorkerThreadCount({ requested: Number(opts?.threads || 0), defaultCount: 8, max: 64 });
}

async function prepareFileSignatures(args: {
  projectRoot: string;
  files: string[];
  gitSigMap: Map<string, string>;
  cacheEnabled: boolean;
  signatureStrict: boolean | undefined;
  concurrency: number;
  observedStats?: ReadonlyMap<string, string | null>;
  confinedRoot?: string;
  trustedSources?: Map<string, string> | undefined;
}): Promise<Map<string, FileSignature>> {
  const entries = await mapLimit(args.files, args.concurrency, async (file) => {
    const gitSig = args.gitSigMap.get(file);
    const read = args.confinedRoot
      ? await readConfinedUtf8FileWithSize(args.confinedRoot, args.projectRoot, file)
      : undefined;
    if (read !== undefined) {
      args.trustedSources?.set(file, read.source);
      return [file, fileSignatureFromSource(read.source, read.size, gitSig)] as const;
    }
    // path-identity: spelling -- The update probed this exact listed spelling.
    const observedStat = args.observedStats?.get(file) ?? undefined;
    const sigInfo = await fileSignature(file, args.signatureStrict, gitSig, {
      forceContentHash: args.cacheEnabled && !gitSig,
      observedStat,
    });
    return [file, sigInfo] as const;
  });
  return new Map(entries);
}

async function getBuildGitBlobHashes(
  projectRoot: string,
  files: string[],
  opts: Parameters<typeof getGitBlobHashes>[2],
  verifiedGitBlobs?: Map<string, string>,
): Promise<Map<string, string>> {
  if (!verifiedGitBlobs?.size) return await getGitBlobHashes(projectRoot, files, opts);
  const uncoveredFiles = files.filter((file) => !verifiedGitBlobs.has(file));
  if (uncoveredFiles.length) {
    for (const [file, hash] of await getGitBlobHashes(projectRoot, uncoveredFiles, opts)) {
      verifiedGitBlobs.set(file, hash);
    }
  }
  return verifiedGitBlobs;
}

type FullDiscoveryBuildHelpers = Pick<
  BuildIndexHelperOptions,
  | "ignoreExistingManifest"
  | "publicationManifest"
  | "reportDiscoveryProgress"
  | "configHash"
  | "discoveryContext"
  | "verifiedGitBlobs"
  | "graphDelta"
  | "deltaSelection"
  | "rebuildResolvedModules"
  | "onSourceFiles"
  | "sourceListing"
  | "engineHistory"
>;

type FullDiscoveryBuildOptions = BuildOptions & Pick<IncrementalBuildOptions, "additionalFiles">;

/**
 * Cached modules and file edges to rebuild because something they depend on changed.
 * A cached module is keyed by its own content, but its import bindings depend on other files.
 * A module is stale when:
 * - it changed;
 * - an import or re-export target no longer exists, or a Python namespace package directory it targets lost a file;
 * - an added file can satisfy one of its specifiers;
 * - it resolves imports through namespace or package declarations, and a file it depends on changed;
 * - a Python `from pkg import name` of it read a changed `pkg/__init__.py` to choose between the attribute and the
 *   submodule (`pythonPackageInitializerReaders`);
 * - a lookup of its imports over other files could not read one of them (`importLookupIncomplete`). Nothing records
 *   that file when no module covers it, so the file reading again changes no signature, manifest edge, or cache row.
 *
 * With a manifest, the manifest gives the previous files and edges.
 * Without one (a memory cache, or a disk cache that no manifest-writing build has seen),
 * the cached import bindings replace the edges.
 *
 * A build over an explicit file list omits files without deleting them, so it cannot retire the row of a file that
 * left. It returns the files that its own existence probes proved missing (`provenMissing`), and its caller deletes
 * their rows, so that a file that returns counts as an addition. A declaration file keeps its row while a live row of
 * its language group is omitted: the importers that the build omits read the deletion from that row.
 */
async function collectStaleCachedModules(args: {
  files: readonly string[];
  cachedModules: ReadonlyMap<string, { sigInfo: FileSignature; mod: ModuleIndex }>;
  /** Cache misses: files the cache held at another signature, and files it has not seen. */
  cacheMisses: { changed: readonly string[]; added: readonly string[] };
  /** Previous-build modules of changed files, keyed by file, for declaration diffing. */
  previousModules: ReadonlyMap<string, ModuleIndex>;
  editedDeclarations: readonly string[];
  /** Changed files whose previous row could not be decoded, so their old declarations are unknown. */
  previousUnavailable: readonly string[];
  /** Current signature of every file in the build. */
  signatures: ReadonlyMap<string, FileSignature>;
  manifestFiles: Record<string, ManifestFileEntry> | null;
  cachedGraphEntries: ReadonlyMap<string, ManifestFileEntry> | undefined;
  edgeTargetExistence: ReadonlyMap<string, boolean> | undefined;
  manifest: IndexManifest | null;
  publishedFiles: Readonly<Record<string, ManifestFileEntry>> | undefined;
  acceptsListRows: boolean;
  projectRoot: string;
  workspaceConfig: WorkspaceConfig | undefined;
  graphOptions: GraphBuildOptions;
  cargoManifests: readonly CargoManifestRead[] | undefined;
  opts: BuildOptions | undefined;
  loadMatchPathForFile: (file: string) => Promise<MatchPathFn | undefined>;
  concurrency: number;
  canRetireDeletedFiles: boolean;
  recoverJsonFiles: ReadonlySet<string>;
  unlistedLinks: readonly string[];
  fileListRecheck?: FileListRecheck;
  confinedRoot?: string | undefined;
  trustedSources?: ReadonlyMap<string, string> | undefined;
}): Promise<{ stale: Set<string>; deletedFiles: string[]; provenMissing: string[] }> {
  const { cachedModules, manifestFiles, cachedGraphEntries } = args;
  let hasCachedInputs = !!cachedModules.size;
  if (!hasCachedInputs && manifestFiles && cachedGraphEntries?.size) {
    // Without a module hit, only a new resolution candidate can invalidate a still-reusable file edge.
    let hasAddition = !!args.unlistedLinks.length;
    let hasReusableEdges = false;
    for (const [file, signature] of args.signatures) {
      hasAddition ||= !Object.hasOwn(manifestFiles, file);
      if (!hasReusableEdges) {
        // path-identity: spelling -- Only this listed spelling can reuse the entry during edge collection.
        const entry = cachedGraphEntries.get(file);
        const recordsSpecifiers = entry?.edges.length || entry?.declarationSpecifiers?.length;
        if (recordsSpecifiers) {
          hasReusableEdges = manifestFileSignatureMatches(entry, signature, args.opts?.cacheStrict);
        }
      }
      if (hasAddition && hasReusableEdges) {
        hasCachedInputs = true;
        break;
      }
    }
  }
  if (!hasCachedInputs && !args.canRetireDeletedFiles) {
    return { stale: new Set<string>(), deletedFiles: [], provenMissing: [] };
  }
  const deletedState = manifestFiles
    ? undefined
    : await collectNoManifestDeletedFiles({
        files: args.files,
        projectRoot: args.projectRoot,
        opts: args.opts,
        concurrency: args.concurrency,
        listsWholeProject: args.canRetireDeletedFiles,
        publishedFiles: args.publishedFiles,
        acceptsListRows: args.acceptsListRows,
      });
  const deletedRows = deletedState?.deleted ?? [];
  const deletedFiles = deletedRows.map(({ file }) => file);
  if (!hasCachedInputs) return { stale: new Set<string>(), deletedFiles, provenMissing: [] };
  const { importers: stale, missingTargets } = await cachedModulesWithMissingTargets(
    cachedModules,
    args.concurrency,
    args.recoverJsonFiles,
    args.fileListRecheck,
    args.edgeTargetExistence,
  );
  // A build over an explicit file list proves a file missing with the probes it runs anyway: a cached target that no
  // longer exists, a declaration row it omits, and a manifest file it omits. Its caller retires those rows.
  const provenMissing = new Set<string>();
  if (!args.canRetireDeletedFiles) {
    for (const file of missingTargets) provenMissing.add(file);
    // path-identity: spelling -- The row files keep their stored spelling; the caller compares them by file identity.
    for (const file of deletedFiles) provenMissing.add(file);
  }
  for (const [file, { mod }] of cachedModules) {
    if (mod.importLookupIncomplete) stale.add(file);
  }
  // A deletion can leave a target that no existence probe finds missing: a file that an ignore rule or a symlink no
  // longer reaches still exists, and a Python namespace package directory can outlive its last Python file
  // (`deletedImportTargetKeys`).
  const markImportersOfDeletedTargets = (deleted: Iterable<string>): void => {
    const deletedKeys = deletedImportTargetKeys(deleted);
    for (const [file, { mod }] of cachedModules) {
      if (stale.has(file)) continue;
      const targets = cachedModuleTargets(mod, args.recoverJsonFiles.has(file));
      if (targets.some((target) => deletedKeys.has(fileIdentityKey(target)))) stale.add(file);
    }
  };
  if (deletedFiles.length) markImportersOfDeletedTargets(deletedFiles);
  const resolvesFromDeclarations = (file: string): boolean =>
    DECLARATION_RESOLVED_IMPORT_LANGUAGES.has(
      supportForFileWithoutHeaderSample(file, args.opts?.languageExtensions)?.id ?? "",
    );
  // A scoped build can omit a file without retiring its cache row. Its return with
  // different content can satisfy an unresolved import even when it is a cache miss.
  const unknownPreviousFiles = args.previousUnavailable.length
    ? new Set(args.previousUnavailable.map(fileIdentityKey))
    : undefined;
  const canRestoreResolution = (file: string): boolean => {
    if (resolvesFromDeclarations(file)) return true;
    if (args.previousModules.get(file)?.syntaxTreeUnavailableReason) return true;
    return !!unknownPreviousFiles?.has(fileIdentityKey(file));
  };
  const loadTsconfigPaths = (importer: string) =>
    loadTsconfigResolutionInputsFor(importer, args.projectRoot, args.opts?.logLevel).then((inputs) => inputs?.paths);
  // The changed and added files, which can be package initializers that a Python importer read.
  let changedOrAddedFiles: readonly string[];
  if (manifestFiles) {
    const currentKeys = new Set(args.files.map(fileIdentityKey));
    // A cache miss proves a change, even when a non-strict manifest signature (mtime:size) matches.
    const changed = new Set<string>(args.cacheMisses.changed);
    const added: string[] = [];
    for (const file of args.files) {
      const entry = manifestFiles[file];
      if (!entry) added.push(file);
      const sigInfo = args.signatures.get(file);
      if (!sigInfo) continue;
      if (!manifestFileSignatureMatches(entry, sigInfo, args.opts?.cacheStrict)) changed.add(file);
    }
    // Cache hits do not hold the declarations of added or changed files.
    // Add the C++ module declarations of those files before the comparison.
    // Otherwise a second file that declares an existing module name changes nothing,
    // and the importer keeps its old target.
    const nextDeclaredContainers = declaredContainerIndexFromModules(
      [...cachedModules.values()].map((cached) => cached.mod),
    );
    const declarationMisses = [...new Set([...added, ...changed])].filter((file) => {
      const languageId = supportForFileWithoutHeaderSample(file, args.opts?.languageExtensions)?.id;
      return !!languageId && !!indexLanguagePolicyFor(languageId).module?.declaredContainers;
    });
    if (declarationMisses.length) {
      const missDeclaredContainers = await collectMissDeclaredContainers(
        declarationMisses,
        args.concurrency,
        args.opts?.languageExtensions,
        {
          ...(args.confinedRoot ? { confinedRoot: args.confinedRoot, projectRoot: args.projectRoot } : {}),
          ...(args.trustedSources ? { trustedSources: args.trustedSources } : {}),
        },
      );
      for (const [name, declaringFiles] of missDeclaredContainers) {
        const merged = new Set([...(nextDeclaredContainers.get(name) ?? []), ...declaringFiles]);
        nextDeclaredContainers.set(
          name,
          [...merged].sort((left, right) => compareStrings(left, right)),
        );
      }
    }
    const declaredContainerConsumers = collectDeclaredContainerConsumers(
      manifestFiles,
      declaredContainerNamesChanged(manifestDeclaredContainerIndex(args.manifest), nextDeclaredContainers),
    );
    const missingFromBuild = Object.keys(manifestFiles).filter((file) => !currentKeys.has(fileIdentityKey(file)));
    // A build that lists the whole project retires every manifest file it lacks, as `collectNoManifestDeletedFiles`
    // retires a row: a file that an ignore rule or a symlink no longer reaches still exists. A build over an explicit
    // file list omits files without retiring them, so only its missing files are deleted.
    const deleted = args.canRetireDeletedFiles
      ? new Set(missingFromBuild)
      : await findMissingFiles(missingFromBuild, args.concurrency, args.edgeTargetExistence);
    if (deleted.size) markImportersOfDeletedTargets(deleted);
    if (!args.canRetireDeletedFiles) {
      for (const file of deleted) provenMissing.add(file);
    }
    changedOrAddedFiles = [...changed, ...added];
    for (const file of [
      ...changed,
      ...collectDeletedTrackedFileDependents(manifestFiles, deleted),
      ...declaredContainerConsumers,
    ]) {
      stale.add(file);
    }
    for (const file of collectTrackedFileDependents(manifestFiles, changed)) {
      if (resolvesFromDeclarations(file)) stale.add(file);
    }
    // A changed or deleted declaration-language file can change which files declare a namespace
    // or package that an importer names. A deleted duplicate can resolve an ambiguous import.
    // Treat these files like added files.
    const removedPaths = [...deleted].filter((file) =>
      rechecksDeletedSpecifierPath(file, args.opts?.languageExtensions),
    );
    const resolutionInputs = [...added, ...[...changed, ...deleted].filter(canRestoreResolution)];
    if (resolutionInputs.length || args.unlistedLinks.length || removedPaths.length || args.editedDeclarations.length) {
      const addedResolutionForLanguage = addedResolutionByLanguage(
        args.projectRoot,
        resolutionInputs,
        args.cargoManifests,
        args.unlistedLinks,
        removedPaths,
        args.editedDeclarations,
      );
      const mixesAdditionsWithChanges = added.length && added.length !== resolutionInputs.length;
      const additionsResolution = mixesAdditionsWithChanges
        ? addedResolutionByLanguage(
            args.projectRoot,
            added,
            args.cargoManifests,
            args.unlistedLinks,
            removedPaths,
            args.editedDeclarations,
          )
        : addedResolutionForLanguage;
      const candidates = [...collectSpecifierEdgeCandidates(manifestFiles, true)].filter((file) => {
        if (stale.has(file)) return false;
        if (cachedModules.has(file)) return true;
        // Without a module row, only new resolution paths can invalidate a reusable edge.
        if (!added.length && !args.unlistedLinks.length && !removedPaths.length && !args.editedDeclarations.length)
          return false;
        // path-identity: spelling -- The edge collector reuses the manifest entry under this exact path.
        if (!cachedGraphEntries?.has(file)) return false;
        // path-identity: spelling -- Signatures use the current file list's spellings.
        return args.signatures.has(file);
      });
      const changedResolution = await mapLimit(candidates, args.concurrency, async (candidate) => {
        const checkOnlyAdditions = mixesAdditionsWithChanges && !cachedModules.has(candidate);
        return specifierResolutionChanged(
          candidate,
          manifestFiles[candidate]!,
          args.projectRoot,
          args.workspaceConfig,
          args.graphOptions,
          args.opts?.languageExtensions,
          args.loadMatchPathForFile,
          checkOnlyAdditions ? added : resolutionInputs,
          checkOnlyAdditions ? additionsResolution : addedResolutionForLanguage,
          loadTsconfigPaths,
        );
      });
      candidates.forEach((candidate, index) => {
        if (changedResolution[index]) stale.add(candidate);
      });
      for (const importer of collectPythonPackageImporters(manifestFiles, added)) stale.add(importer);
      if (added.length || removedPaths.length || args.editedDeclarations.length) {
        const cachedImporters: Array<readonly [string, ModuleIndex, readonly Edge[]]> = [];
        for (const [file, { mod }] of cachedModules) {
          if (!stale.has(file)) cachedImporters.push([file, mod, manifestFiles[file]?.edges ?? []]);
        }
        const importersWithoutEdges = await importersOfAddedFilesWithoutEdges({
          importers: cachedImporters,
          addedFiles: added,
          addedResolutionForLanguage: additionsResolution,
          loadTsconfigPaths,
          languageExtensions: args.opts?.languageExtensions,
          concurrency: args.concurrency,
        });
        for (const importer of importersWithoutEdges) stale.add(importer);
      }
      if (added.length) {
        const implicitImporters = await implicitImportersOfAddedFiles({
          projectRoot: args.projectRoot,
          addedFiles: added,
          importers: () => cachedModules.keys(),
          languageExtensions: args.opts?.languageExtensions,
        });
        for (const importer of implicitImporters) stale.add(importer);
      }
    }
  } else {
    changedOrAddedFiles = [...args.cacheMisses.changed, ...args.cacheMisses.added];
    const added = [...args.cacheMisses.added, ...args.cacheMisses.changed.filter(canRestoreResolution)];
    const removedPaths = deletedFiles.filter((file) =>
      rechecksDeletedSpecifierPath(file, args.opts?.languageExtensions),
    );
    if (added.length || removedPaths.length || args.editedDeclarations.length) {
      const addedResolutionForLanguage = addedResolutionByLanguage(
        args.projectRoot,
        added,
        args.cargoManifests,
        [],
        removedPaths,
        args.editedDeclarations,
      );
      for (const [file, { mod }] of cachedModules) {
        if (stale.has(file)) continue;
        const addedCanSatisfy = await addedFileCanSatisfy({
          file,
          specifiers: cachedModuleSpecifiers(mod),
          addedFiles: added,
          anyLanguageFile: true,
          addedResolutionForLanguage,
          cachedModule: mod,
          loadTsconfigPaths,
          languageExtensions: args.opts?.languageExtensions,
        });
        if (addedCanSatisfy) stale.add(file);
      }
    }
    if (added.length) {
      // `from . import mod` targets `__init__.py`, so no specifier names an added `mod.py`.
      // Find these importers through their cached targets.
      const packageImporters = pythonImportersOfPackages(
        Array.from(cachedModules, ([file, { mod }]) => [file, cachedModuleTargets(mod)] as const),
        added,
      );
      for (const file of packageImporters) stale.add(file);
    }
    if (args.cacheMisses.added.length) {
      const implicitImporters = await implicitImportersOfAddedFiles({
        projectRoot: args.projectRoot,
        addedFiles: args.cacheMisses.added,
        importers: () => cachedModules.keys(),
        languageExtensions: args.opts?.languageExtensions,
      });
      for (const importer of implicitImporters) stale.add(importer);
    }
    // C++ module specifiers name declarations, not file stems. The stem check cannot see
    // a second declarer, a file that stopped declaring a module, or a deleted declarer.
    // A deleted file leaves no cache miss, so the rows of omitted files are scanned separately.
    // Cache hits cancel out of the comparison. Only stale rows, deleted files, and misses change it.
    const cppPrevious = previousCppDeclaredContainers(args.previousModules);
    const unknownDeclarationLanguages = new Set<string>();
    for (const deleted of deletedRows) {
      const canCollectDeclarations =
        deleted.languageId && indexLanguagePolicyFor(deleted.languageId).module?.declaredContainers;
      if (canCollectDeclarations && deleted.mod?.declaredContainers) {
        mergeDeclaredContainers(cppPrevious, deleted.file, deleted.mod.declaredContainers);
      } else if (deleted.languageId && DECLARATION_RESOLVED_IMPORT_LANGUAGES.has(deleted.languageId)) {
        unknownDeclarationLanguages.add(declarationLanguageGroup(deleted.languageId));
      }
    }
    // Some previous declarations are unknown when a payload was evicted,
    // or when the old row of a changed file cannot be decoded.
    // Re-resolve every cached importer of the affected languages.
    // This is rare: eviction starts past the cache limit, where builds miss the cache anyway.
    const unknownDeclarationHistory = new Set<string>();
    if ((args.opts?.cache ?? "off") === "memory" && memoryCacheLostPayloads(args.projectRoot)) {
      for (const languageId of DECLARATION_RESOLVED_IMPORT_LANGUAGES) {
        unknownDeclarationHistory.add(declarationLanguageGroup(languageId));
      }
    }
    // An unmapped `.h` file is C or C++ by its content, so classify with `supportForFile`.
    for (const file of args.previousUnavailable) {
      const languageId = supportForFile(file, args.opts?.languageExtensions)?.id;
      if (languageId && DECLARATION_RESOLVED_IMPORT_LANGUAGES.has(languageId)) {
        unknownDeclarationHistory.add(declarationLanguageGroup(languageId));
      }
    }
    if (unknownDeclarationHistory.size) {
      for (const [file, { mod }] of cachedModules) {
        if (stale.has(file) || !mod.imports.length) continue;
        const languageId = supportForFile(file, args.opts?.languageExtensions)?.id ?? "";
        if (unknownDeclarationHistory.has(declarationLanguageGroup(languageId))) stale.add(file);
      }
    }
    const declarationAdded = added.filter((file) => {
      const languageId = supportForFileWithoutHeaderSample(file, args.opts?.languageExtensions)?.id;
      return !!languageId && !!indexLanguagePolicyFor(languageId).module?.declaredContainers;
    });
    const missDeclaredContainers = declarationAdded.length
      ? await collectMissDeclaredContainers(declarationAdded, args.concurrency, args.opts?.languageExtensions, {
          ...(args.confinedRoot ? { confinedRoot: args.confinedRoot, projectRoot: args.projectRoot } : {}),
          ...(args.trustedSources ? { trustedSources: args.trustedSources } : {}),
        })
      : new Map<string, string[]>();
    const changedContainers = declaredContainerNamesChanged(
      sortedDeclaredContainerIndex(cppPrevious),
      missDeclaredContainers,
    );
    if (changedContainers.size || unknownDeclarationLanguages.size) {
      for (const [file, { mod }] of cachedModules) {
        if (stale.has(file)) continue;
        if (
          changedContainers.size &&
          cachedModuleSpecifiers(mod).some((specifier) => changedContainers.has(specifier))
        ) {
          stale.add(file);
          continue;
        }
        if (unknownDeclarationLanguages.size) {
          const languageId = supportForFile(file, args.opts?.languageExtensions)?.id ?? "default";
          const group = declarationLanguageGroup(languageId);
          if (unknownDeclarationLanguages.has(group) && cachedModuleHasExternalImport(mod)) stale.add(file);
        }
      }
    }
    // The cached modules' own targets are the reverse dependencies.
    const reverseDependencies = new Map<string, Set<string>>();
    for (const [file, { mod }] of cachedModules) {
      for (const target of cachedModuleTargets(mod)) {
        const key = fileIdentityKey(target);
        let dependents = reverseDependencies.get(key);
        if (!dependents) reverseDependencies.set(key, (dependents = new Set()));
        dependents.add(file);
      }
    }
    const queue = args.cacheMisses.changed.map(fileIdentityKey);
    const enqueued = new Set(queue);
    for (let head = 0; head < queue.length; head += 1) {
      for (const dependent of reverseDependencies.get(queue[head]!) ?? []) {
        if (resolvesFromDeclarations(dependent)) stale.add(dependent);
        const key = fileIdentityKey(dependent);
        if (enqueued.has(key)) continue;
        enqueued.add(key);
        queue.push(key);
      }
    }
  }
  // A Python `from pkg import name` reads `pkg/__init__.py` to choose between the attribute and the submodule.
  const initializerReaders = await pythonPackageInitializerReaders(
    args.projectRoot,
    changedOrAddedFiles,
    cachedModules,
    stale,
    args.concurrency,
  );
  for (const file of initializerReaders) stale.add(file);
  // A package star depends on every package file, not just its representative edge. A type
  // wildcard (`import p.C.*` naming class `p.C`) turns into a package star once package `p.C` exists.
  const isJvmFile = (file: string): boolean => {
    const languageId = supportForFileWithoutHeaderSample(file, args.opts?.languageExtensions)?.id;
    return isJvmLanguage(languageId);
  };
  const dependsOnJvmPackage = (imp: ImportBinding): boolean =>
    imp.kind === "star" && (!!imp.jvmPackageFiles || !!imp.jvmTypeWildcardName || typeof imp.resolved !== "string");
  if (args.cacheMisses.added.some(isJvmFile) || args.cacheMisses.changed.some(isJvmFile)) {
    const packageImporters: Array<readonly [string, ModuleIndex]> = [];
    for (const [file, cached] of cachedModules) {
      if (stale.has(file) || !isJvmFile(file)) continue;
      if (cached.mod.imports.some(dependsOnJvmPackage)) packageImporters.push([file, cached.mod]);
    }
    const changed = await mapLimit(packageImporters, args.concurrency, async ([file, mod]) => {
      for (const imp of mod.imports) {
        if (imp.kind !== "star" || !dependsOnJvmPackage(imp)) continue;
        const current = await resolveJvmPackageImportPaths(args.projectRoot, imp.from, file);
        const previous = imp.jvmPackageFiles ?? [];
        if (
          current.length !== previous.length ||
          current.some((target, index) => fileIdentityKey(target) !== fileIdentityKey(previous[index]!))
        ) {
          return true;
        }
      }
      return false;
    });
    packageImporters.forEach(([file], index) => {
      if (changed[index]) stale.add(file);
    });
  }
  let rowsToRetire: string[] = [];
  if (provenMissing.size) {
    rowsToRetire = deletedState
      ? await fileListRowsToRetire(provenMissing, deletedState, args.opts?.languageExtensions)
      : [...provenMissing];
  }
  return { stale, deletedFiles, provenMissing: rowsToRetire };
}

/** Files a cached module depends on, including every JVM wildcard package file. */
function cachedModuleTargets(
  mod: ModuleIndex,
  recoverRelativeJson = false,
  fileListRecheck?: FileListRecheck,
): string[] {
  const targets: string[] = [];
  // The JSON recovery loop records its own final results below.
  const recheck = !recoverRelativeJson && !mod.syntaxTreeUnavailableReason ? fileListRecheck : undefined;
  let unresolved: Set<string> | undefined;
  let rawForImportMember: SpecifierTargetPolicy["rawForImportMember"] | null;
  for (const binding of mod.imports) {
    if (typeof binding.resolved === "string") {
      const recoverJsonTarget =
        recoverRelativeJson && binding.from.startsWith(".") && binding.resolved.toLowerCase().endsWith(".json");
      if (!recoverJsonTarget) targets.push(binding.resolved);
    } else if (recheck) {
      const specifiers = (unresolved ??= new Set());
      specifiers.add(binding.from);
      if (binding.kind === "named") {
        if (rawForImportMember === undefined) {
          const support = supportForFileWithoutHeaderSample(mod.file, recheck.languageExtensions);
          rawForImportMember = (support && specifierTargetPolicyFor(support.id).rawForImportMember) ?? null;
        }
        const raw = rawForImportMember?.(binding);
        if (raw !== undefined) specifiers.add(raw);
      }
    }
    if (binding.kind !== "star" || !binding.jvmPackageFiles) continue;
    for (const file of binding.jvmPackageFiles) {
      if (file !== binding.resolved) targets.push(file);
    }
  }
  for (const entry of mod.exports) {
    if (entry.type === "local" || !entry.moduleSpecifier) continue;
    if (entry.fromModule === entry.moduleSpecifier) {
      if (recheck) (unresolved ??= new Set()).add(entry.moduleSpecifier);
      continue;
    }
    const recoverJsonTarget =
      recoverRelativeJson && entry.moduleSpecifier.startsWith(".") && entry.fromModule.toLowerCase().endsWith(".json");
    if (!recoverJsonTarget) targets.push(entry.fromModule);
  }
  if (unresolved) recheck?.specifiers.set(mod, unresolved);
  return targets;
}

/** Specifiers a cached module wrote: import sources and re-export sources. */
function cachedModuleSpecifiers(mod: ModuleIndex): string[] {
  const specifiers = mod.imports.map((binding) => binding.from);
  for (const entry of mod.exports) {
    if (entry.type !== "local") specifiers.push(entry.moduleSpecifier ?? entry.fromModule);
  }
  return specifiers;
}

/** Specifiers a cached module wrote that no manifest edge records, by whether they resolved to a project file. */
type SpecifiersWithoutEdges = { resolved: string[]; unresolved: string[] };

/**
 * Specifiers of a cached module that no manifest edge records, by spelling or by resolved file, such as a CommonJS
 * `require` in a TypeScript file. A language with an `implicitImportersOfAddedFiles` hook owns its resolved star
 * imports that no edge records (Composer `autoload.files`), so `ownsImplicitStars` leaves those to the hook.
 */
function specifiersWithoutEdges(
  mod: ModuleIndex,
  edges: readonly Edge[],
  ownsImplicitStars: boolean,
): SpecifiersWithoutEdges {
  const recordedSpecifiers = new Set<string>();
  const recordedTargets = new Set<string>();
  for (const edge of edges) {
    recordedSpecifiers.add(edgeSpecifier(edge));
    if (edge.to.type === "file") recordedTargets.add(fileIdentityKey(edge.to.path));
  }
  const recorded = (specifier: string, target: string | undefined): boolean =>
    recordedSpecifiers.has(specifier) || (target !== undefined && recordedTargets.has(fileIdentityKey(target)));
  const source = unexpandedModule(mod);
  const resolved = new Set<string>();
  const unresolved = new Set<string>();
  for (const binding of source.imports) {
    const target = typeof binding.resolved === "string" ? binding.resolved : undefined;
    if (recorded(binding.from, target)) continue;
    if (target === undefined) unresolved.add(binding.from);
    else if (!ownsImplicitStars || binding.kind !== "star") resolved.add(binding.from);
  }
  for (const entry of source.exports) {
    if (entry.type === "local") continue;
    const specifier = entry.moduleSpecifier ?? entry.fromModule;
    const target = entry.fromModule === specifier ? undefined : entry.fromModule;
    if (recorded(specifier, target)) continue;
    if (target === undefined) unresolved.add(specifier);
    else resolved.add(specifier);
  }
  return { resolved: [...resolved].filter((specifier) => !unresolved.has(specifier)), unresolved: [...unresolved] };
}

/**
 * Whether an added file can satisfy one of the `specifiers` that `file` wrote: its stem matches one, or, when
 * `anyLanguageFile` is set, the language re-resolves its imports on any added file of the language. Only extracting
 * `file` again tells whether it does.
 */
async function addedFileCanSatisfy(args: {
  file: string;
  specifiers: readonly string[];
  addedFiles: readonly string[];
  anyLanguageFile: boolean;
  addedResolutionForLanguage: AddedResolutionForLanguage;
  cachedModule?: ModuleIndex;
  loadTsconfigPaths: (file: string) => Promise<Record<string, readonly string[]> | undefined>;
  languageExtensions: BuildOptions["languageExtensions"];
}): Promise<boolean> {
  const languageId = supportForFileWithoutHeaderSample(args.file, args.languageExtensions)?.id ?? "default";
  const { stems, matcher } = args.addedResolutionForLanguage(languageId);
  const tsconfigPaths = indexLanguagePolicyFor(languageId).module?.tsconfigPaths
    ? await args.loadTsconfigPaths(args.file)
    : undefined;
  const addedFileLanguageId = (added: string): string | undefined =>
    supportForFileWithoutHeaderSample(added, args.languageExtensions)?.id;
  if (
    args.specifiers.some((specifier) =>
      externalSpecifierMatchesAddedStem(
        specifier,
        languageId,
        stems,
        tsconfigPaths ? tsconfigAliasMappedTails(specifier, tsconfigPaths) : [],
        args.anyLanguageFile ? args.addedFiles : [],
        addedFileLanguageId,
        args.file,
      ),
    )
  ) {
    return true;
  }
  if (!matcher || !args.specifiers.length) return false;
  const matches = (await matcher)(args.file);
  if (!matches) return false;
  // Without manifest edges the specifier list mixes resolved and unresolved bindings. The language's
  // matcher needs to distinguish them even though the ordinary stem check accepts both.
  if (args.cachedModule) {
    return (
      args.cachedModule.imports.some((binding) => matches(binding.from, typeof binding.resolved !== "string")) ||
      args.cachedModule.exports.some((entry) => {
        if (entry.type === "local") return false;
        const specifier = entry.moduleSpecifier ?? entry.fromModule;
        return matches(specifier, entry.fromModule === specifier);
      })
    );
  }
  return args.specifiers.some((specifier) => matches(specifier, args.anyLanguageFile));
}

type AddedResolution = {
  stems: ReadonlySet<string>;
  matcher: Promise<AddedSpecifierMatcher> | undefined;
  linkedTarget: ((file: string) => boolean) | undefined;
};
type AddedResolutionForLanguage = (languageId: string) => AddedResolution;

/** A scan never lists a file symlink. A Git listing can also omit links it did not follow. */
function recordUnlistedSymlinkTargets(
  projectRoot: string,
  listing: LinkedFilesPlan["observed"],
  files?: Iterable<string>,
): Record<string, SymlinkTarget> {
  if (!listing?.links.size) return {};
  const accounted = new Set(listing.symlinkDirectories.map(fileIdentityKey));
  const uncrawled: string[] = [];
  for (const link of listing.links.keys()) {
    const key = fileIdentityKey(link);
    if (accounted.has(key)) continue;
    accounted.add(key);
    uncrawled.push(link);
  }
  if (!uncrawled.length) return {};
  const listed = files ? findListedSpellings(files, uncrawled) : undefined;
  const toRelative = createRootPathMapper(projectRoot).toRelative;
  return Object.fromEntries(
    uncrawled
      .filter((link) => !listed?.has(fileIdentityKey(link)))
      .map((link) => [toRelative(link), listing.links.get(link)!]),
  );
}

function sameSymlinkTarget(before: SymlinkTarget, after: SymlinkTarget): boolean {
  if (!before || !after) return before === after;
  return before.kind === after.kind && fileIdentityKey(before.path) === fileIdentityKey(after.path);
}

/** A link outside the listing can change resolution without changing the indexed source signatures. */
function changedUnlistedResolutionLinks(
  projectRoot: string,
  current: Readonly<Record<string, SymlinkTarget>>,
  observed: ReadonlyMap<string, SymlinkTarget> | undefined,
  previous: IndexManifest | null,
): string[] {
  const stored = previous?.unlistedSymlinkTargets;
  if (!stored) {
    const changed = Object.keys(current);
    if (changed.length) {
      const toAbsolute = createRootPathMapper(projectRoot).toAbsolute;
      for (let index = 0; index < changed.length; index++) changed[index] = toAbsolute(changed[index]!);
    }
    if (previous?.symlinks?.length) {
      // Legacy manifests knew that a path was screened, not what it reached. Recheck their old candidates once.
      const seen = new Set(Array.from(observed?.keys() ?? [], fileIdentityKey));
      for (const link of previous.symlinks) {
        if (!seen.has(fileIdentityKey(link))) changed.push(link);
      }
    }
    return changed;
  }
  const storedEntries = Object.entries(stored);
  const currentEntries = Object.entries(current);
  if (!storedEntries.length && !currentEntries.length) return [];
  const previousByKey = new Map(storedEntries.map(([link, target]) => [fileIdentityKey(link), { link, target }]));
  const changed: string[] = [];
  for (const [link, target] of currentEntries) {
    const key = fileIdentityKey(link);
    const prior = previousByKey.get(key);
    if (!prior || !sameSymlinkTarget(prior.target, target)) {
      changed.push(link);
    }
    previousByKey.delete(key);
  }
  for (const { link } of previousByKey.values()) changed.push(link);
  return changed.length ? changed.map(createRootPathMapper(projectRoot).toAbsolute) : changed;
}

function rechecksDeletedSpecifierPath(file: string, languageExtensions: BuildOptions["languageExtensions"]): boolean {
  const support = supportForFileWithoutHeaderSample(file, languageExtensions);
  return !!(support && IMPORT_RESOLUTION_ROWS[support.id]?.externalSpecifierResolution?.recheckDeletedPaths);
}

/** Stems and additional language-specific import candidates, computed on first use. */
function addedResolutionByLanguage(
  projectRoot: string,
  addedFiles: readonly string[],
  cargoManifests: readonly CargoManifestRead[] = [],
  unlistedLinks: readonly string[] = [],
  removedPaths: readonly string[] = [],
  editedDeclarations: readonly string[] = [],
): AddedResolutionForLanguage {
  const checksByLanguage = new Map<string, AddedResolution>();
  const linkedTarget = unlistedLinks.length ? linkedPathMatcher(unlistedLinks) : undefined;
  const candidatePaths = unlistedLinks.length ? [...addedFiles, ...unlistedLinks] : addedFiles;
  return (languageId) => {
    let check = checksByLanguage.get(languageId);
    if (!check) {
      const policy = IMPORT_RESOLUTION_ROWS[languageId]?.externalSpecifierResolution;
      const matcherPaths =
        removedPaths.length && policy?.recheckDeletedPaths ? [...addedFiles, ...removedPaths] : addedFiles;
      check = {
        stems: addedResolutionStems(
          policy?.recheckDeletedPaths === "matcher-and-stems" && removedPaths.length
            ? [...candidatePaths, ...removedPaths]
            : candidatePaths,
          languageId,
        ),
        matcher: policy?.addedSpecifierMatcher?.(projectRoot, matcherPaths, cargoManifests, editedDeclarations),
        linkedTarget,
      };
      checksByLanguage.set(languageId, check);
    }
    return check;
  };
}

/**
 * Cached importers that an added file can satisfy through a specifier no manifest edge records. The edge check
 * never sees those specifiers, so they are checked like the bindings of a build without a manifest. A specifier
 * that resolved to a file changes only for an added file its stem names: a higher-priority candidate.
 */
async function importersOfAddedFilesWithoutEdges(args: {
  importers: Iterable<readonly [file: string, mod: ModuleIndex, edges: readonly Edge[]]>;
  addedFiles: readonly string[];
  addedResolutionForLanguage: AddedResolutionForLanguage;
  loadTsconfigPaths: (file: string) => Promise<Record<string, readonly string[]> | undefined>;
  languageExtensions: BuildOptions["languageExtensions"];
  concurrency: number;
}): Promise<string[]> {
  const candidates: Array<{ file: string; specifiers: SpecifiersWithoutEdges }> = [];
  for (const [file, mod, edges] of args.importers) {
    const languageId = supportForFileWithoutHeaderSample(file, args.languageExtensions)?.id;
    const ownsImplicitStars =
      !!languageId && !!indexLanguagePolicyFor(languageId).module?.implicitImportersOfAddedFiles;
    const specifiers = specifiersWithoutEdges(mod, edges, ownsImplicitStars);
    if (specifiers.resolved.length || specifiers.unresolved.length) candidates.push({ file, specifiers });
  }
  if (!candidates.length) return [];
  const canSatisfy = (file: string, specifiers: readonly string[], anyLanguageFile: boolean): Promise<boolean> =>
    addedFileCanSatisfy({
      file,
      specifiers,
      addedFiles: args.addedFiles,
      anyLanguageFile,
      addedResolutionForLanguage: args.addedResolutionForLanguage,
      loadTsconfigPaths: args.loadTsconfigPaths,
      languageExtensions: args.languageExtensions,
    });
  const satisfied = await mapLimit(candidates, args.concurrency, async ({ file, specifiers }) => {
    if (specifiers.unresolved.length && (await canSatisfy(file, specifiers.unresolved, true))) return true;
    return !!specifiers.resolved.length && (await canSatisfy(file, specifiers.resolved, false));
  });
  return candidates.filter((_, index) => satisfied[index]).map(({ file }) => file);
}

/** The files `files()` lists in `languageId`, listed only once a caller reads the first one. */
function* filesOfLanguage(
  files: () => Iterable<string>,
  languageId: string,
  languageExtensions: BuildOptions["languageExtensions"],
): Generator<string> {
  for (const file of files()) {
    if (supportForFileWithoutHeaderSample(file, languageExtensions)?.id === languageId) yield file;
  }
}

/**
 * Cached importers that an added file joins without a specifier naming it, from the
 * `implicitImportersOfAddedFiles` hook of each language that has added files.
 */
async function implicitImportersOfAddedFiles(args: {
  projectRoot: string;
  addedFiles: readonly string[];
  importers: () => Iterable<string>;
  languageExtensions: BuildOptions["languageExtensions"];
}): Promise<string[]> {
  const addedByLanguage = new Map<string, string[]>();
  for (const file of args.addedFiles) {
    const languageId = supportForFileWithoutHeaderSample(file, args.languageExtensions)?.id;
    if (!languageId || !indexLanguagePolicyFor(languageId).module?.implicitImportersOfAddedFiles) continue;
    const files = addedByLanguage.get(languageId);
    if (files) files.push(file);
    else addedByLanguage.set(languageId, [file]);
  }
  const importers: string[] = [];
  for (const [languageId, addedFiles] of addedByLanguage) {
    const implicitImporters = indexLanguagePolicyFor(languageId).module?.implicitImportersOfAddedFiles;
    if (!implicitImporters) continue;
    const languageImporters = filesOfLanguage(args.importers, languageId, args.languageExtensions);
    importers.push(...(await implicitImporters(args.projectRoot, addedFiles, languageImporters)));
  }
  return importers;
}

/**
 * Re-resolve only JSON-capable relative imports when their project candidate record is unavailable.
 * Copy changed bindings and exports: a memory-cached module may also belong to an earlier index.
 */
async function refreshCachedJsonResolutions(
  file: string,
  mod: ModuleIndex,
  projectRoot: string,
  workspaceConfig: WorkspaceConfig | undefined,
  graphOptions: GraphBuildOptions,
  fileListRecheck?: FileListRecheck,
): Promise<ModuleIndex> {
  const resolutions = new Map<string, Promise<string | { external: string }>>();
  const resolve = (specifier: string): Promise<string | { external: string }> => {
    let result = resolutions.get(specifier);
    if (!result) {
      result = resolveImportSpecifier(projectRoot, file, specifier, "ts", {
        ...(workspaceConfig ? { workspaceConfig } : {}),
        resolveNodeModules: !!graphOptions.resolveNodeModules,
        ...(graphOptions.resolutionHints ? { resolutionHints: graphOptions.resolutionHints } : {}),
      });
      resolutions.set(specifier, result);
    }
    return result;
  };
  const recheck = mod.syntaxTreeUnavailableReason ? undefined : fileListRecheck;
  let unresolved: Set<string> | undefined;
  let imports: ImportBinding[] | undefined;
  for (let index = 0; index < mod.imports.length; index++) {
    const binding = mod.imports[index]!;
    const previous = binding.resolved;
    let resolved = previous;
    // Component style imports use stylesheet resolution and cannot resolve to JSON.
    if (binding.kind !== "star" && relativeSpecifierCanImportJson(file, binding.from)) {
      resolved = await resolve(binding.from);
      const unchanged =
        typeof resolved === "string"
          ? previous === resolved
          : typeof previous === "object" && previous.external === resolved.external;
      if (!unchanged) {
        imports ??= mod.imports.slice();
        imports[index] = { ...binding, resolved };
      }
    }
    if (recheck && typeof resolved !== "string") (unresolved ??= new Set()).add(binding.from);
  }
  let exports: ModuleIndex["exports"] | undefined;
  for (let index = 0; index < mod.exports.length; index++) {
    const entry = mod.exports[index]!;
    if (entry.type === "local") continue;
    const specifier = entry.moduleSpecifier ?? entry.fromModule;
    let fromModule = entry.fromModule;
    let moduleSpecifier = entry.moduleSpecifier;
    if (relativeSpecifierCanImportJson(file, specifier)) {
      const resolved = await resolve(specifier);
      fromModule = typeof resolved === "string" && isFilePathWithinRoot(projectRoot, resolved) ? resolved : specifier;
      moduleSpecifier = specifier;
      if (entry.fromModule !== fromModule || entry.moduleSpecifier !== moduleSpecifier) {
        exports ??= mod.exports.slice();
        exports[index] = { ...entry, fromModule, moduleSpecifier };
      }
    }
    if (recheck && moduleSpecifier && fromModule === moduleSpecifier) (unresolved ??= new Set()).add(moduleSpecifier);
  }
  const refreshed =
    imports || exports ? { ...mod, ...(imports ? { imports } : {}), ...(exports ? { exports } : {}) } : mod;
  if (unresolved) recheck?.specifiers.set(refreshed, unresolved);
  return refreshed;
}

/** File edges were just read from disk; a reused module cannot keep a target the same specifier lost. */
function cachedLinkedBindingChanged(
  mod: ModuleIndex,
  edges: readonly Edge[],
  linkedTarget: (file: string) => boolean,
): boolean {
  const changed = (specifier: string, target: string): boolean => {
    if (!linkedTarget(target)) return false;
    const previous = fileIdentityKey(target);
    return edges.some(
      (edge) =>
        edgeSpecifier(edge) === specifier && (edge.to.type !== "file" || fileIdentityKey(edge.to.path) !== previous),
    );
  };
  return (
    mod.imports.some((binding) => typeof binding.resolved === "string" && changed(binding.from, binding.resolved)) ||
    mod.exports.some(
      (entry) =>
        entry.type !== "local" &&
        entry.moduleSpecifier !== undefined &&
        changed(entry.moduleSpecifier, entry.fromModule),
    )
  );
}

/**
 * Cached modules with a resolved import or re-export target that no longer exists, and the targets that do not exist.
 */
async function cachedModulesWithMissingTargets(
  cachedModules: ReadonlyMap<string, { mod: ModuleIndex }>,
  concurrency: number,
  recoverJsonFiles: ReadonlySet<string>,
  fileListRecheck?: FileListRecheck,
  knownExistence?: ReadonlyMap<string, boolean>,
): Promise<{ importers: Set<string>; missingTargets: Set<string> }> {
  const targetsByFile = new Map<string, string[]>();
  for (const [file, { mod }] of cachedModules) {
    const targets = cachedModuleTargets(mod, recoverJsonFiles.has(file), fileListRecheck);
    if (targets.length) targetsByFile.set(file, targets);
  }
  const allTargets = [...new Set([...targetsByFile.values()].flat())];
  const goneTargets = await findMissingFiles(allTargets, concurrency, knownExistence);
  const importers = new Set<string>();
  const missingTargets = new Set<string>();
  for (const [file, targets] of targetsByFile) {
    const missing = targets.filter((target) => goneTargets.has(target));
    if (!missing.length) continue;
    // path-identity: spelling -- The importers keep the spelling of the cached module map that they come from.
    importers.add(file);
    for (const target of missing) missingTargets.add(target);
  }
  return { importers, missingTargets };
}

/** An index that was loaded without the modules of the Rust engine, with them in their places. */
function withEngineModules(
  index: ProjectIndex,
  files: readonly string[],
  { rows }: EngineBuild,
  opts: BuildOptions | undefined,
): ProjectIndex {
  const modules = new Map<FileId, ModuleIndex>();
  for (const file of files) {
    const key = fileIdentityKey(file);
    // path-identity: spelling -- The engine lists its files under the spellings it was given.
    const module = rows.get(file)?.module ?? index.byFile.get(key);
    if (module) modules.set(key, module);
  }
  // A JSON file that only an import names is in no listing.
  for (const [key, module] of index.byFile) if (!modules.has(key)) modules.set(key, module);
  expandStarImports(modules, opts);
  return { ...index, byFile: modules, modules, referenceCandidates: buildReferenceCandidateIndex(modules) };
}

/**
 * Resolution probes read one file system snapshot per build: `runWithProbeCache` gives the build its own cache, and
 * `runWithProjectScanDiscovery` gives its project scans its own discovery context.
 */
function buildIndexFromFileListShared(
  projectRoot: string,
  rawFiles: readonly string[],
  opts: BuildOptions | undefined,
  helperOpts: BuildIndexHelperOptions,
): Promise<ProjectIndex> {
  return runWithProbeCache(() =>
    runWithProjectScanDiscovery(helperOpts.discoveryContext, () =>
      buildIndexFromFileListInProbeCache(projectRoot, rawFiles, opts, helperOpts),
    ),
  );
}

async function buildIndexFromFileListInProbeCache(
  projectRoot: string,
  rawFiles: readonly string[],
  opts: BuildOptions | undefined,
  helperOpts: BuildIndexHelperOptions,
): Promise<ProjectIndex> {
  assertNativeRequiredAvailable();
  // An update that comes here has just read the configs itself.
  if (!helperOpts.reconciled) clearResolutionCaches();
  const { discoveryContext } = helperOpts;
  const { paths } = discoveryContext;
  await paths.initializeIdentity(projectRoot);
  const { normalizedProjectRoot, report, timings, totalStart, cacheEnabled, graphOptions } = createIndexBuildRunState(
    projectRoot,
    opts,
  );
  const manifestMode: ManifestMode = helperOpts.manifestMode ?? "off";
  const useManifest = manifestMode !== "off";
  const shouldWriteManifest = manifestMode === "read-write";
  const { graphDelta, projectFiles } = helperOpts;
  const canRetireDeletedFiles = projectFiles !== undefined;
  initManifestReport(report, useManifest, false);
  const confinedRoot = helperOpts.confineReads ? await paths.physical(projectRoot) : undefined;
  const [trustedSources, normalizedFiles] = [
    confinedRoot ? new Map<string, string>() : undefined,
    Array.from(new Set(normalizeIndexedFileInputs(projectRoot, paths, rawFiles ?? [], "Index file"))),
  ] as const;
  setPythonResolutionFiles(normalizedFiles);
  helperOpts.onSourceFiles?.(normalizedFiles, !!helperOpts.symlinks?.length);
  if (!normalizedFiles.length && helperOpts.warnNoFilesMessage) {
    logWithLevel(opts?.logLevel, "warn", helperOpts.warnNoFilesMessage);
  }
  const fileReport = initFileReport(report);
  if (fileReport) fileReport.total = normalizedFiles.length;
  // The Rust engine indexes its files beside the others. It compares contents itself, so no module row, cached edge or
  // worker of this build is about them. Everything after the per-file work is the same for both.
  const engineSelection = selectEngine(normalizedFiles, opts, report);
  // path-identity: spelling -- The selection and every caller use the spellings of the one listing.
  const isEngineFile = (file: string): boolean => !!engineSelection?.languages.has(file);
  const manifestStart = performance.now();
  let publicationManifest = helperOpts.publicationManifest;
  if (useManifest && publicationManifest === undefined) {
    publicationManifest = graphDelta ? (graphDelta.baseline ?? null) : await loadManifest(projectRoot, opts, report);
  }
  const manifest = helperOpts.ignoreExistingManifest ? null : (publicationManifest ?? null);
  const publishedFiles = publicationManifest?.publicationId ? publicationManifest.files : undefined;
  const manifestFiles = sanitizeManifestEntriesForRoot(projectRoot, manifest?.files);
  let rebuildResolvedModules = helperOpts.rebuildResolvedModules;
  if (!rebuildResolvedModules && shouldWriteManifest && manifest) {
    const priorOverrides = manifest.transientFiles;
    const nextOverrides = helperOpts.transientFiles;
    if (priorOverrides?.length || nextOverrides?.length) {
      const previous = new Set(priorOverrides?.map(fileIdentityKey));
      const current = new Set(nextOverrides?.map(fileIdentityKey));
      // The same file can remain indexed but enter or leave the resolver's own discovery.
      const revealed = normalizedFiles.some((file) => {
        const key = fileIdentityKey(file);
        return previous.has(key) && !current.has(key);
      });
      const hidden =
        !revealed &&
        current.size &&
        Object.keys(manifestFiles).some((file) => {
          const key = fileIdentityKey(file);
          return current.has(key) && !previous.has(key);
        });
      rebuildResolvedModules = revealed || !!hidden;
    }
  }
  const manifestOptionDiffs = manifest ? diffBuildOptions(manifest.buildOptions, opts) : [];
  const languageExtensionsChanged = manifestOptionDiffs.includes("languageExtensions");
  const implementationChanged = manifestOptionDiffs.includes("implementation");
  const workspaceConfig = await loadWorkspaceConfig(projectRoot);
  const resolverEnvironment = cacheEnabled
    ? await readResolverEnvironment(projectRoot, normalizedFiles, opts ?? {}, workspaceConfig, discoveryContext)
    : undefined;
  const resolverEnvironmentFingerprint = resolverEnvironment?.fingerprint;
  const resolverConfigInputs = resolverEnvironment?.configInputs;
  const pythonPackagingDigest = resolverEnvironment?.pythonPackagingDigest ?? pythonPackagingInputs(projectRoot).digest;
  const resolverEnvironmentMatchesManifest =
    resolverEnvironmentFingerprint !== null &&
    manifest?.resolverEnvironmentFingerprint === resolverEnvironmentFingerprint;
  const rowsFollowManifest = !!manifest && !shouldWriteManifest;
  // A list with other resolver inputs already collects fresh edges, so its rows can be cached separately.
  const usesFileListRowKeys = rowsFollowManifest && !resolverEnvironmentMatchesManifest;
  const acceptsListRows = opts?.cache === "disk" && !shouldWriteManifest;
  if (timings && useManifest && !graphDelta) {
    timings.manifestMs = Math.round(performance.now() - manifestStart);
  }
  const edgeProbeConcurrency = buildConcurrency(opts);
  const staleCachedEdgeFiles = new Set<string>();
  let knownEdgeTargetExistence: ReadonlyMap<string, boolean> | undefined;
  if (manifest && !rebuildResolvedModules) {
    const edgeTargetPaths: string[] = [];
    for (const [file, entry] of Object.entries(manifestFiles)) {
      if (entry.engine || isEngineFile(file)) continue;
      for (const edge of entry.edges) {
        if (edge.to.type === "file") edgeTargetPaths.push(edge.to.path);
      }
    }
    const edgeTargetExistence = await probePathExistence(edgeTargetPaths, edgeProbeConcurrency);
    knownEdgeTargetExistence = edgeTargetExistence;
    for (const [file, entry] of Object.entries(manifestFiles)) {
      if (entry.edges.some((edge) => edge.to.type === "file" && !edgeTargetExistence.get(edge.to.path))) {
        staleCachedEdgeFiles.add(file);
      }
    }
  }
  const cachedGraphEntries =
    manifest &&
    !rebuildResolvedModules &&
    !languageExtensionsChanged &&
    !implementationChanged &&
    resolverEnvironmentMatchesManifest &&
    graphOptionsEqual(manifest.graphOptions, graphOptions)
      ? new Map<string, ManifestFileEntry>(
          Object.entries(manifestFiles).filter(
            ([file, { engine }]) => !engine && !isEngineFile(file) && !staleCachedEdgeFiles.has(file),
          ),
        )
      : undefined;
  const manifestEntries = shouldWriteManifest ? new Map<string, ManifestFileEntry>() : undefined;
  const publicationId = shouldWriteManifest ? newModulePublicationId() : undefined;
  const rowKeys = manifestEntries ? new Map<string, string>() : undefined;
  if (report?.manifest) {
    report.manifest.reused = !!cachedGraphEntries;
  }
  const manifestEntriesForIndex = useManifest
    ? projectIndexManifestEntries(cachedGraphEntries ?? [])
    : new Map<string, ProjectIndexManifestEntry>();
  const modules = new Map<FileId, ModuleIndex>();
  const moduleCacheAvailable = opts?.cache !== "disk" || diskModuleCacheExists(projectRoot, opts);
  const shouldReportFileCacheCheck = Boolean(helperOpts.reportDiscoveryProgress);
  const reportFileCacheCheck = shouldReportFileCacheCheck
    ? createCountedCheckProgress(opts, "Checking file cache", normalizedFiles.length)
    : () => undefined;
  const cacheProbeStart = performance.now();
  const evictionSerialAtStart = memoryCacheEvictionSerial();
  const gitAvailable = await isGitRepo(projectRoot, discoveryContext.git);
  const needsPersistentSignatures = cacheEnabled || useManifest || !!graphDelta?.baseline;
  const { reconciled } = helperOpts;
  const useGitSignatures = gitAvailable && needsPersistentSignatures && !reconciled;
  // Verification must read the same Git content on rebuild, even when Git reports the file unchanged.
  const hashGitContent = opts?.cacheStrict || (useManifest && opts?.cacheVerify);
  const gitSigMap = useGitSignatures
    ? await getBuildGitBlobHashes(
        projectRoot,
        normalizedFiles,
        {
          gitAvailable,
          ...(opts?.logLevel ? { logLevel: opts.logLevel } : {}),
          ...(hashGitContent ? { strict: true } : {}),
        },
        helperOpts.verifiedGitBlobs,
      )
    : new Map<string, string>();
  const signatureStrict = needsPersistentSignatures ? opts?.cacheStrict : false;
  const conc = edgeProbeConcurrency;
  let storedJsonCandidates: unknown;
  let memoryJsonState: MemoryJsonCandidates | undefined;
  if (manifest) storedJsonCandidates = manifest.jsonCandidates;
  else if (cacheEnabled && (opts?.cache === "memory" || manifestMode !== "read-write")) {
    memoryJsonState = memoryJsonCandidates(projectRoot, opts);
    storedJsonCandidates = memoryJsonState?.records;
  }
  const previousJsonCandidates = cacheEnabled ? validateJsonCandidates(storedJsonCandidates) : undefined;
  const jsonCandidateCheck = previousJsonCandidates
    ? await inspectJsonCandidates(projectRoot, previousJsonCandidates, conc)
    : { signatures: new Map<string, string | null>(), changedImporters: new Set<string>() };
  const changedJsonCandidateFiles = new Set(
    Array.from(jsonCandidateCheck.changedImporters, (file) => fileIdentityKey(file)),
  );
  const languageExtensions = normalizeLanguageExtensions(opts?.languageExtensions);
  const memoryResolutionKey =
    opts?.cache === "memory" && resolverEnvironmentFingerprint !== null
      ? JSON.stringify([resolverEnvironmentFingerprint, graphOptions, languageExtensions])
      : undefined;
  const previousMemoryScope = memoryJsonState?.scopeFiles;
  const sameMemoryScope =
    canRetireDeletedFiles &&
    previousMemoryScope?.size === normalizedFiles.length &&
    normalizedFiles.every((file) => previousMemoryScope.has(fileIdentityKey(file)));
  const canReuseMemoryCandidates =
    !!previousJsonCandidates &&
    !!memoryResolutionKey &&
    memoryJsonState?.resolutionKey === memoryResolutionKey &&
    sameMemoryScope;
  // A changed edge or a newly reached JSON target can expose candidates without a discovery change.
  const previousMemoryJsonTargets = canReuseMemoryCandidates
    ? new Map(
        previousJsonCandidates.map((record) => [
          fileIdentityKey(path.resolve(projectRoot, record.file)),
          new Set(record.importers.map((importer) => fileIdentityKey(path.resolve(projectRoot, importer)))),
        ]),
      )
    : undefined;
  const memoryJsonEdgesAreTracked = (file: string, mod: ModuleIndex, edges: readonly Edge[]): boolean => {
    if (!previousMemoryJsonTargets) return false;
    const importerKey = fileIdentityKey(file);
    const tracksCandidate = (target: string): boolean => {
      return previousMemoryJsonTargets.get(fileIdentityKey(target))?.has(importerKey) ?? false;
    };
    const bindingTargets = new Map<string, string>();
    for (const binding of mod.imports) {
      if (!binding.from.startsWith(".")) continue;
      let target = "";
      if (typeof binding.resolved === "string") target = `file:${fileIdentityKey(binding.resolved)}`;
      else if (binding.resolved) target = `external:${binding.resolved.external}`;
      const previous = bindingTargets.get(binding.from);
      if (previous !== undefined && previous !== target) return false;
      bindingTargets.set(binding.from, target);
    }
    for (const entry of mod.exports) {
      if (entry.type === "local") continue;
      const specifier = entry.moduleSpecifier ?? entry.fromModule;
      if (!specifier.startsWith(".")) continue;
      const target = path.isAbsolute(entry.fromModule)
        ? `file:${fileIdentityKey(entry.fromModule)}`
        : `external:${entry.fromModule}`;
      const previous = bindingTargets.get(specifier);
      if (previous !== undefined && previous !== target) return false;
      bindingTargets.set(specifier, target);
    }
    const matchedBindings = new Set<string>();
    for (const edge of edges) {
      if (!edge.raw.startsWith(".")) continue;
      if (edge.to.type === "file" && edge.to.path.toLowerCase().endsWith(".json")) {
        if (!tracksCandidate(edge.to.path)) return false;
      }
      const bindingTarget = bindingTargets.get(edge.raw);
      if (bindingTarget !== undefined) {
        const edgeTarget =
          edge.to.type === "file" ? `file:${fileIdentityKey(edge.to.path)}` : `external:${edge.to.name}`;
        if (bindingTarget !== edgeTarget) return false;
        matchedBindings.add(edge.raw);
        continue;
      }
      if (!edge.raw.toLowerCase().endsWith(".json")) return false;
      if (!tracksCandidate(path.resolve(path.dirname(file), edge.raw))) return false;
    }
    return matchedBindings.size === bindingTargets.size;
  };
  const sqlFiles = normalizedFiles
    .filter((file) => isSqlFilePath(file, languageExtensions))
    .sort((left, right) => compareStrings(left, right));
  // A module signature records the manifests that govern its file, so they are signed before the first one. A build
  // without a cache computes no module signature.
  const listedManifests = cacheEnabled ? listIndexManifestFiles(normalizedFiles) : undefined;
  const scopeManifestFiles = listedManifests?.scope ?? [];
  const fileSignatures =
    reconciled?.fileSignatures ??
    (await prepareFileSignatures({
      projectRoot,
      files: [...sqlFiles, ...scopeManifestFiles],
      gitSigMap,
      cacheEnabled,
      signatureStrict,
      concurrency: conc,
      ...(confinedRoot ? { confinedRoot, trustedSources } : {}),
    }));
  const sqlCorpusSig = sqlCorpusSignature(sqlFiles, fileSignatures);
  const scopeManifests = createScopeInputs({
    paths,
    listedManifests: () => scopeManifestFiles,
    signatureOf: (file) => fileSignatures.get(file)?.cacheSig,
    languageExtensions: opts?.languageExtensions,
    ...(trustedSources
      ? {
          readManifestSource: (file: string) => {
            // path-identity: spelling -- The confined reads and scope lookups use the same listed spellings.
            return trustedSources.get(file);
          },
        }
      : {}),
  });
  let sqlFactCachePromise: Promise<SqlFactCache> | undefined;
  const getSqlFactCache = (): Promise<SqlFactCache> => {
    sqlFactCachePromise ??= buildSqlFactCache(normalizedFiles, opts?.languageExtensions);
    return sqlFactCachePromise;
  };
  const shouldProvideSqlFactCache = (
    file: string,
    sigInfo: FileSignature,
    cachedEdgesEntry: ManifestFileEntry | undefined,
  ): boolean => {
    if (!isSqlFilePath(file, opts?.languageExtensions)) return false;
    if (!cachedEdgesEntry || !sqlCorpusSig || cachedEdgesEntry.sqlCorpusSig !== sqlCorpusSig) return true;
    const matchesGitSig = !!sigInfo.gitSig && !!cachedEdgesEntry.gitSig && cachedEdgesEntry.gitSig === sigInfo.gitSig;
    return !(matchesGitSig || cachedEdgesEntry.sig === sigInfo.sig);
  };
  type ModuleCacheProbe =
    | {
        sigInfo: FileSignature;
        mod: ModuleIndex | null;
        previouslyCached: boolean;
        staleMod: ModuleIndex | null;
        rowSig: string | null;
        hasProjectRow: boolean;
        /** Only the manifests that govern the file changed since its row was written. */
        scopeManifestsChanged: boolean;
      }
    | { error: unknown };
  const canReuseModuleCache =
    cacheEnabled &&
    !rebuildResolvedModules &&
    (!graphOptions.resolveNodeModules || resolverEnvironmentFingerprint !== null);
  // An update needs nearly every row. Reading them one by one takes several times as long as all at once.
  const storedModules = reconciled && canReuseModuleCache ? loadAllCachedModules(projectRoot, opts) : null;
  const findModule = (file: string, cacheSig: string, rowOwner: string | undefined): ModuleCacheLookup => {
    const stored = storedModules?.get(fileIdentityKey(file));
    if (stored && rowOwner && stored.sig === publishedModuleRowKey(rowOwner, cacheSig)) {
      return { mod: stored.mod, previouslyCached: true, staleMod: null, rowSig: stored.sig };
    }
    if (!canReuseModuleCache) return { mod: null, previouslyCached: false, staleMod: null, rowSig: null };
    return loadModuleFromCache(
      projectRoot,
      file,
      cacheSig,
      opts,
      report,
      moduleCacheAvailable,
      rowOwner ?? null,
      acceptsListRows,
    );
  };
  // Cache lookup determines the work a full build will actually parse. Complete that cheap phase
  // before starting Piscina, so a warm build does not bootstrap workers and partial hits bound
  // the pool to real parse misses rather than the input file list.
  const probed = await mapLimit(
    normalizedFiles,
    conc,
    async (file): Promise<readonly [string, ModuleCacheProbe] | undefined> => {
      try {
        // path-identity: spelling -- Signatures and probes share the spellings of this listing.
        let sigInfo = fileSignatures.get(file);
        if (!sigInfo) {
          const gitSig = gitSigMap.get(file);
          const read = confinedRoot ? await readConfinedUtf8FileWithSize(confinedRoot, projectRoot, file) : undefined;
          if (read !== undefined) {
            trustedSources?.set(file, read.source);
            sigInfo = fileSignatureFromSource(read.source, read.size, gitSig);
          } else {
            sigInfo = await fileSignature(file, signatureStrict, gitSig, {
              forceContentHash: cacheEnabled && !gitSig,
            });
          }
          fileSignatures.set(file, sigInfo);
        }
        manifestEntriesForIndex.set(file, toProjectIndexManifestEntry(sigInfo));
        if (manifestEntries) {
          const initialManifestEntry = toManifestFileEntry({ ...sigInfo, edges: [] });
          if (initialManifestEntry) manifestEntries.set(file, initialManifestEntry);
        }
        if (isEngineFile(file)) return undefined;
        const cacheSig = cacheEnabled
          ? await moduleCacheSignatureForFile(file, sigInfo, opts, resolverEnvironmentFingerprint, scopeManifests)
          : sigInfo.cacheSig;
        // path-identity: spelling -- The SQLite slot and the manifest entry use the file's listed spelling.
        const rowOwner = publishedFiles?.[file]?.rowOwner;
        const { rowSig, ...loaded } = findModule(file, cacheSig, rowOwner);
        const hasListRow = acceptsListRows && rowSig !== null && rowSig.startsWith(FILE_LIST_MODULE_KEY_PREFIX);
        // path-identity: spelling -- Cached edges use the spelling that selected the row.
        if (hasListRow && loaded.mod) cachedGraphEntries?.delete(file);
        const scopeManifestsChanged =
          !!loaded.staleMod && rowSig !== null && differsOnlyInScopeManifests(unownedModuleRowKey(rowSig), cacheSig);
        return [
          file,
          {
            sigInfo,
            ...loaded,
            previouslyCached: loaded.previouslyCached || !!rowOwner,
            rowSig,
            scopeManifestsChanged,
            hasProjectRow: usesFileListRowKeys && rowSig !== null && !hasListRow,
          },
        ] as const;
      } catch (error) {
        return [file, { error }] as const;
      } finally {
        reportFileCacheCheck();
      }
    },
  );
  const cacheProbes = new Map<string, ModuleCacheProbe>(probed.filter((entry) => entry !== undefined));
  if (timings) {
    const cacheProbeMs = Math.round(performance.now() - cacheProbeStart);
    timings.cacheProbeMs = cacheProbeMs;
    recordBuildTimingStep(timings, { name: "cache-probe", ms: cacheProbeMs });
  }
  let buildStartedAt: number | undefined;
  const progressMode = helperOpts.reconciled ? "update" : "build";
  const totalFiles = normalizedFiles.length;
  const ensureBuildProgressStarted = (): void => {
    if (buildStartedAt !== undefined) return;
    buildStartedAt = performance.now();
    emitIndexLifecycleProgress(opts, "start", progressMode, totalFiles);
  };
  const engineBuild = engineSelection
    ? await buildWithEngine({
        selection: engineSelection,
        projectRoot,
        files: normalizedFiles,
        // path-identity: spelling -- The signatures were taken under the spellings of this listing.
        signatureOf: (file) => fileSignatures.get(file),
        // path-identity: spelling -- A confined read stored its text under the listed spelling.
        knownText: (file) => trustedSources?.get(file),
        ...engineReads(projectRoot, confinedRoot),
        opts,
        history:
          helperOpts.engineHistory ??
          (opts?.cache === "memory" ? memoryEngineHistory(projectRoot, helperOpts.confineReads) : undefined),
        workspaceConfig,
        onRead: ensureBuildProgressStarted,
      })
    : undefined;
  engineBuild?.reportFiles(report);
  const tsconfigMatchPathByDirectory = new Map<string, Promise<MatchPathFn | undefined>>();
  const loadMatchPathForFile = (file: string): Promise<MatchPathFn | undefined> => {
    const directory = path.dirname(file);
    let matchPath = tsconfigMatchPathByDirectory.get(directory);
    if (!matchPath) {
      matchPath = loadNearestTsconfigFor(file, projectRoot, opts?.logLevel).then((tsconfig) => tsconfig.matchPath);
      tsconfigMatchPathByDirectory.set(directory, matchPath);
    }
    return matchPath;
  };
  let workerSetup = emptyWorkerPoolSetup();
  try {
    const initialCacheMisses = Array.from(cacheProbes, ([file, probe]) =>
      !("error" in probe) && !probe.mod ? file : null,
    ).filter((file): file is string => file !== null);
    for (const [file, probe] of cacheProbes) {
      if (!("error" in probe) && probe.mod) primeReusedFileFacts(file, probe.mod, opts);
    }
    const earlyFiles = earlyModuleFactFiles(initialCacheMisses, opts?.languageExtensions, (file) => {
      // path-identity: spelling -- The probe was stored under the selected input spelling.
      const probe = cacheProbes.get(file);
      return !!probe && !("error" in probe) && !!probe.staleMod && !probe.scopeManifestsChanged;
    });
    let projectFileExtractions = new Map<string, ProjectFileExtraction>();
    const lateProjectFactMisses: string[] = [];
    let projectExtractionMs = 0;
    let projectExtractionStartedAt: number | undefined;
    if (earlyFiles.length) {
      workerSetup = await setupWorkerPool(
        opts,
        nativeWorkerWork(initialCacheMisses, opts?.languageExtensions, fileSignatures),
      );
      installProjectFileFactsReaders(workerSetup, report);
      projectExtractionStartedAt = performance.now();
      ensureBuildProgressStarted();
      projectFileExtractions = await extractProjectFilesBeforeResolution({
        files: earlyFiles,
        opts,
        report,
        workerSetup,
        concurrency: conc,
        projectRoot,
        ...(confinedRoot ? { confinedRoot, trustedSources } : {}),
      });
      projectExtractionMs = performance.now() - projectExtractionStartedAt;
    }
    const preparePhpFile = installPhpProjectFileReader({
      files: normalizedFiles,
      opts,
      workerSetup: () => workerSetup,
      report,
      projectRoot,
      ...(confinedRoot ? { confinedRoot, trustedSources } : {}),
    });
    let retiredDeletionFiles: string[] = [];
    // The files a build over an explicit file list proved missing with probes it ran anyway.
    let provenMissingFiles: string[] = [];
    const sourceListing = helperOpts.sourceListing;
    let unlistedSymlinkTargets = reconciled?.unlistedSymlinkTargets;
    let unlistedLinks = reconciled?.changedUnlistedLinks ?? [];
    if (!reconciled && cacheEnabled && sourceListing) {
      unlistedSymlinkTargets = recordUnlistedSymlinkTargets(
        projectRoot,
        sourceListing,
        sourceListing.gitCandidates ? normalizedFiles : undefined,
      );
      unlistedLinks = changedUnlistedResolutionLinks(
        projectRoot,
        unlistedSymlinkTargets,
        sourceListing.links,
        manifest,
      );
    }
    const linkedTarget = unlistedLinks.length ? linkedPathMatcher(unlistedLinks) : undefined;
    // Check unresolved bindings against the fresh edges the build collects anyway. A returning target can be
    // outside an explicit file list or reached through a link that whole-project discovery did not list.
    const fileListRecheck: FileListRecheck | undefined =
      cacheEnabled && (!canRetireDeletedFiles || unlistedLinks.length)
        ? {
            specifiers: new Map(),
            languageExtensions: opts?.languageExtensions,
            ...(linkedTarget ? { linkedTarget } : {}),
          }
        : undefined;
    const unvouchedRows = new Set<string>();
    // Set when a stale importer row could not be deleted. The build then keeps its previous disk
    // state (manifest, snapshot, deletion evidence), so the next build finds the same staleness.
    let staleRowRemovalFailed = false;
    const recoveredJsonWrites = new Map<string, PendingModuleCacheWrite>();
    if (cacheEnabled) {
      const cachedModules = new Map<string, { sigInfo: FileSignature; mod: ModuleIndex }>();
      const cacheMissesByState = { changed: [] as string[], added: [] as string[] };
      // The stale rows of changed files hold the previous declarations.
      // Deleted files leave no miss. The build finds their rows separately.
      const previousModules = new Map<string, ModuleIndex>();
      const previousUnavailable: string[] = [];
      for (const [file, probe] of cacheProbes) {
        if ("error" in probe) continue;
        if (probe.mod) cachedModules.set(file, { sigInfo: probe.sigInfo, mod: probe.mod });
        else if (probe.scopeManifestsChanged) {
          // Only the manifests that govern the file changed: it resolves its imports again, and the edges its manifest
          // entry kept are stale. Its declarations are unchanged, so its importers keep theirs.
          cachedGraphEntries?.delete(file);
        } else if (probe.previouslyCached) {
          cacheMissesByState.changed.push(file);
          if (probe.staleMod) previousModules.set(file, probe.staleMod);
          else previousUnavailable.push(file);
        } else cacheMissesByState.added.push(file);
      }
      // With a manifest, the stored entries tell which files are new. Without one, nothing says which files of the Rust
      // engine the cached modules of the others have seen, so all of them can satisfy an unresolved import.
      if (engineSelection && !manifest) pushAll(cacheMissesByState.added, [...engineSelection.languages.keys()]);
      const recoverJsonFiles = new Set<string>();
      for (const [file, { mod }] of cachedModules) {
        const coveredByManifest = !!manifest && Object.hasOwn(manifestFiles, file);
        const coveredByMemory = !!memoryJsonState?.coveredFiles.has(fileIdentityKey(file));
        if (previousJsonCandidates && (coveredByManifest || coveredByMemory)) continue;
        if (!canImportJson(file, opts?.languageExtensions)) continue;
        const moduleMayImportJson = cachedModuleSpecifiers(mod).some((specifier) =>
          relativeSpecifierCanImportJson(file, specifier),
        );
        const edgesMayImportJson = cachedGraphEntries
          ?.get(file)
          ?.edges.some((edge) => relativeSpecifierCanImportJson(file, edge.raw));
        if (moduleMayImportJson || edgesMayImportJson) recoverJsonFiles.add(file);
      }
      const {
        stale: staleCachedModules,
        deletedFiles: retiredDeletions,
        provenMissing,
      } = await collectStaleCachedModules({
        files: normalizedFiles,
        cachedModules,
        cacheMisses: cacheMissesByState,
        previousModules,
        editedDeclarations: editedModuleDeclarations(
          cacheMissesByState.changed,
          projectFileExtractions,
          // path-identity: spelling -- The stale row is keyed by the selected input spelling.
          (file) => previousModules.get(file),
          opts?.languageExtensions,
        ),
        previousUnavailable,
        signatures: new Map(
          normalizedFiles.flatMap((file) => {
            // path-identity: spelling -- Every step of this build uses the spellings of the one listing.
            const probe = cacheProbes.get(file);
            if (probe) return "error" in probe ? [] : [[file, probe.sigInfo] as const];
            // path-identity: spelling -- See above.
            const signature = isEngineFile(file) ? fileSignatures.get(file) : undefined;
            return signature ? [[file, signature] as const] : [];
          }),
        ),
        cargoManifests: resolverEnvironment?.cargoManifests,
        manifestFiles: manifest ? manifestFiles : null,
        cachedGraphEntries,
        edgeTargetExistence: knownEdgeTargetExistence,
        manifest,
        publishedFiles,
        acceptsListRows,
        projectRoot,
        workspaceConfig,
        graphOptions,
        opts,
        loadMatchPathForFile,
        concurrency: conc,
        canRetireDeletedFiles,
        recoverJsonFiles,
        unlistedLinks,
        ...(fileListRecheck ? { fileListRecheck } : {}),
        ...(confinedRoot ? { confinedRoot, trustedSources } : {}),
      });
      if (previousJsonCandidates) {
        for (const file of jsonCandidateCheck.changedImporters) {
          if (cachedModules.has(file)) staleCachedModules.add(file);
        }
      }
      // Graph-only star bindings do not preserve source vs. document resolution. Without candidate
      // records, re-extract instead of guessing which binding can be refreshed.
      for (const file of recoverJsonFiles) {
        const support = supportForFileWithoutHeaderSample(file, opts?.languageExtensions);
        if (support && isGraphOnlyLanguage(support.id)) staleCachedModules.add(file);
      }
      retiredDeletionFiles = retiredDeletions;
      provenMissingFiles = provenMissing;
      const recovered = await mapLimit(
        [...recoverJsonFiles].filter((file) => !staleCachedModules.has(file)),
        conc,
        async (file) => {
          const cached = cachedModules.get(file)!;
          const mod = await refreshCachedJsonResolutions(
            file,
            cached.mod,
            projectRoot,
            workspaceConfig,
            graphOptions,
            fileListRecheck,
          );
          cachedGraphEntries?.delete(file);
          if (mod === cached.mod) return undefined;
          const sig = await moduleCacheSignatureForFile(
            file,
            cached.sigInfo,
            opts,
            resolverEnvironmentFingerprint,
            scopeManifests,
          );
          return { file, sig, mod };
        },
      );
      for (const entry of recovered) {
        if (!entry) continue;
        recoveredJsonWrites.set(entry.file, entry);
        const probe = cacheProbes.get(entry.file);
        if (probe && !("error" in probe)) cacheProbes.set(entry.file, { ...probe, mod: entry.mod });
      }
      // A stale importer's row still matches its source signature.
      // If the rebuild or the cache write fails, a later build would reuse the row. Delete it now.
      staleRowRemovalFailed = !removeModulesFromCache(
        projectRoot,
        [...[...staleCachedModules].filter((file) => cachedModules.has(file)), ...recoveredJsonWrites.keys()],
        opts,
      );
      if (rowsFollowManifest) {
        for (const file of staleCachedModules) if (cachedModules.has(file)) unvouchedRows.add(file);
        for (const file of recoveredJsonWrites.keys()) unvouchedRows.add(file);
      }
      for (const file of staleCachedModules) {
        const probe = cacheProbes.get(file);
        if (probe && !("error" in probe) && probe.mod) {
          if (readsSyntaxTree(supportForFileWithoutHeaderSample(file, opts?.languageExtensions)?.id)) {
            lateProjectFactMisses.push(file);
          }
          cacheProbes.set(file, { ...probe, mod: null });
        }
        cachedGraphEntries?.delete(file);
      }
    }
    const cacheMisses = Array.from(cacheProbes, ([file, probe]) =>
      !("error" in probe) && !probe.mod ? file : null,
    ).filter((file): file is string => file !== null);
    if (!workerSetup.pool) {
      workerSetup = await setupWorkerPool(
        opts,
        nativeWorkerWork(cacheMisses, opts?.languageExtensions, fileSignatures),
      );
    }
    installProjectFileFactsReaders(workerSetup, report);
    if (lateProjectFactMisses.length) {
      const lateExtractionStart = performance.now();
      if (projectExtractionStartedAt === undefined) {
        projectExtractionStartedAt = lateExtractionStart;
        ensureBuildProgressStarted();
      }
      const lateExtractions = await extractProjectFilesBeforeResolution({
        files: lateProjectFactMisses,
        opts,
        report,
        workerSetup,
        concurrency: conc,
        projectRoot,
        ...(confinedRoot ? { confinedRoot, trustedSources } : {}),
      });
      for (const [file, extraction] of lateExtractions) projectFileExtractions.set(file, extraction);
      projectExtractionMs += performance.now() - lateExtractionStart;
    }
    // A worker that builds a file's module record keeps the file's syntax tree. Count only misses that can retain a
    // parsed tree; unsupported and graph-only files cannot use the parsed-file cache.
    let parsedCacheMisses = 0;
    if (opts?.keepParsed) {
      for (const file of cacheMisses) {
        const support = supportForFileWithoutHeaderSample(file, opts.languageExtensions);
        if (support && !isGraphOnlyLanguage(support.id)) parsedCacheMisses += 1;
      }
    }
    const moduleRecords: ModuleRecordPolicy = {
      inWorkers: !opts?.keepParsed || parsedCacheMisses > parsedCacheMaxEntries(opts),
    };
    // Twice the pool's ceiling in flight keeps workers busy while the main thread finishes other files,
    // even when the pool is still sizing itself. An explicit `threads` keeps its own limit.
    const threadsRequested = Number(opts?.threads || 0) > 0;
    const parseConcurrency = workerSetup.pool && !threadsRequested ? 2 * (workerSetup.report?.threads ?? 0) : conc;
    const useBloomFilters = opts?.useBloomFilters ?? true;
    const bloomFilterCache = useBloomFilters
      ? new (await import("../util/bloom-filter.js")).BloomFilterCache()
      : undefined;
    const persistedBloomFilters = bloomFilterCache
      ? await tryLoadPersistedBloomFilters(projectRoot, opts, report)
      : null;
    const restoreReusedBloomFilter = async (
      file: string,
      signature: FileSignature,
      mod: ModuleIndex,
    ): Promise<void> => {
      if (!bloomFilterCache) return;
      let filter = persistedBloomFilters?.get(file, signature);
      if (!filter && opts?.cache === "memory") filter = memoryCachedBloomFilter(projectRoot, file, mod);
      if (!filter) {
        filter = (await buildBloomFilterForFile(file, opts)) ?? undefined;
        if (filter && opts?.cache === "memory") rememberMemoryBloomFilter(projectRoot, file, mod, filter);
      }
      if (filter) bloomFilterCache.set(file, filter);
    };
    const parsedMap = new Map<string, ParsedFileContext>();
    const parseStart = performance.now();
    const graph: Graph = { nodes: new Set(normalizedFiles), edges: [] };
    const onFileEdges = manifestEntries
      ? (file: string, entry: GraphCacheEntry) => {
          const manifestEntry = toManifestFileEntry(entry);
          if (!manifestEntry) return;
          manifestEntries.set(file, manifestEntry);
        }
      : undefined;
    let processedFiles = 0;
    if (cacheMisses.length) ensureBuildProgressStarted();
    const reusableJsonCandidateFiles = new Set<string>();
    const manifestRootMatchesProject =
      !!manifest && fileIdentityKey(manifest.projectRoot) === fileIdentityKey(projectRoot);
    let graphCollectionFailed = false;
    const fileResults = await mapLimit(normalizedFiles, parseConcurrency, async (file) => {
      try {
        // path-identity: spelling -- Probes, engine rows and signatures share the spellings of this listing.
        const cacheProbe = cacheProbes.get(file);
        // path-identity: spelling -- See above.
        const engineRow = cacheProbe ? undefined : engineBuild?.rows.get(file);
        if (engineRow) {
          const { module, edges, failure } = engineRow;
          if (fileReport) {
            // path-identity: spelling -- See above.
            const count = engineBuild!.read.has(file) ? "parsed" : "cached";
            fileReport[count] = (fileReport[count] ?? 0) + 1;
          }
          if (failure) {
            graphCollectionFailed = true;
            logWithLevel(opts?.logLevel, "warn", `Warning: Failed to process file ${file}:`, failure);
          }
          // path-identity: spelling -- See above.
          onFileEdges?.(file, { ...fileSignatures.get(file)!, edges });
          return [file, module, edges, undefined] as const;
        }
        if (!cacheProbe) throw new Error(`Missing module cache probe for ${file}`);
        if ("error" in cacheProbe) throw cacheProbe.error;
        const { sigInfo } = cacheProbe;
        let mod = cacheProbe.mod;
        let reusedModule = !!mod;
        if (mod && fileReport) {
          fileReport.cached = (fileReport.cached ?? 0) + 1;
        }
        const cachedEdgesEntry = cachedGraphEntries?.get(file);
        const edgesCached =
          !!cachedEdgesEntry &&
          ((cachedEdgesEntry.gitSig && cachedEdgesEntry.gitSig === sigInfo.gitSig) ||
            cachedEdgesEntry.sig === sigInfo.sig);
        const sqlFactCache = shouldProvideSqlFactCache(file, sigInfo, cachedEdgesEntry)
          ? await getSqlFactCache()
          : undefined;
        const collectEdges = (
          graphContext?: FileEdgeSource,
          onFileSpecifier?: (specifier: string) => void,
        ): Promise<Edge[]> =>
          collectEdgesForFile(file, projectRoot, workspaceConfig, {
            ...(graphContext ? { parsed: graphContext } : {}),
            resolveNodeModules: !!graphOptions.resolveNodeModules,
            dynamicImportHeuristics: !!graphOptions.dynamicImportHeuristics,
            ...(opts?.languageExtensions ? { languageExtensions: opts.languageExtensions } : {}),
            ...(opts?.logLevel ? { logLevel: opts.logLevel } : {}),
            ...(graphOptions.resolutionHints ? { resolutionHints: graphOptions.resolutionHints } : {}),
            fileSignature: sigInfo,
            ...(sqlCorpusSig ? { sqlCorpusSig } : {}),
            ...(cachedEdgesEntry ? { cachedFileEdges: cachedEdgesEntry } : {}),
            ...(manifest?.projectRoot ? { cachedFileEdgesProjectRoot: manifest.projectRoot } : {}),
            ...(onFileEdges ? { onFileEdges } : {}),
            allFiles: normalizedFiles,
            parsedFiles: parsedMap,
            ...(sqlFactCache ? { sqlFactCache } : {}),
            ...(onFileSpecifier ? { onFileSpecifier } : {}),
          });
        if (mod && edgesCached) {
          const edges = await collectEdges();
          await restoreReusedBloomFilter(file, sigInfo, mod);
          if (
            previousJsonCandidates &&
            manifestRootMatchesProject &&
            Object.hasOwn(manifestFiles, file) &&
            !changedJsonCandidateFiles.has(fileIdentityKey(file)) &&
            canImportJson(file, opts?.languageExtensions)
          ) {
            reusableJsonCandidateFiles.add(fileIdentityKey(file));
          }
          return [file, mod, edges, recoveredJsonWrites.get(file)] as const;
        }
        if (fileReport) fileReport.parsed = (fileReport.parsed ?? 0) + 1;
        const support = supportForFile(file, opts?.languageExtensions);
        if (!support) return [file, unparsedModuleIndex(file), [], undefined] as const;
        ensureBuildProgressStarted();
        let graphContext: FileEdgeSource | undefined;
        let cacheWrite = recoveredJsonWrites.get(file);
        const modulePolicy = indexLanguagePolicyFor(support.id).module;
        const matchPath = modulePolicy?.tsconfigPaths ? await loadMatchPathForFile(file) : undefined;
        let edges: Edge[] | undefined;
        if (mod) {
          await restoreReusedBloomFilter(file, sigInfo, mod);
          // Reuse the failed extraction even if the cached edge entry has to be recomputed.
          if (mod.syntaxTreeUnavailableReason) graphContext = unprojectableEdgeSource(support);
          const unresolved = fileListRecheck?.specifiers.get(mod);
          let bindsUnresolvedImport = false;
          const checkFileSpecifier = unresolved
            ? (specifier: string) => {
                bindsUnresolvedImport ||= unresolved.has(specifier);
              }
            : undefined;
          edges = await collectEdges(graphContext, checkFileSpecifier);
          const linkedTarget = fileListRecheck?.linkedTarget;
          if (bindsUnresolvedImport || (linkedTarget && cachedLinkedBindingChanged(mod, edges, linkedTarget))) {
            mod = null;
            reusedModule = false;
            if (fileReport) fileReport.cached = Math.max(0, (fileReport.cached ?? 0) - 1);
          }
        }
        if (!mod) {
          const extraction = projectFileExtractions.get(file);
          projectFileExtractions.delete(file);
          if (extraction && "error" in extraction) throw extraction.error;
          let preparedFile = extraction && "prepared" in extraction ? extraction.prepared : undefined;
          if (modulePolicy?.prepare) preparedFile = await preparePhpFile(file);
          const built = await buildIndexedModuleForFile({
            file,
            support,
            projectRoot,
            opts,
            report,
            graphOptions,
            ...(workspaceConfig ? { workspaceConfig } : {}),
            ...(matchPath ? { matchPath } : {}),
            workerSetup,
            ...(resolverEnvironmentFingerprint !== undefined ? { resolverEnvironmentFingerprint } : {}),
            scopeManifests,
            parsedMap,
            parsedCacheMaxEntries: parsedCacheMaxEntries(opts),
            bloomFilterCache,
            fileSignatures,
            cacheEnabled,
            ...(confinedRoot ? { confinedRoot, trustedSource: trustedSources?.get(file) } : {}),
            moduleRecords,
            ...(preparedFile ? { preparedFile } : {}),
          });
          mod = built.module;
          graphContext = built.graphContext;
          cacheWrite = built.cacheWrite;
        }
        edges ??= await collectEdges(graphContext);
        if (
          canReuseMemoryCandidates &&
          reusedModule &&
          mod &&
          memoryJsonState?.coveredFiles.has(fileIdentityKey(file)) &&
          !changedJsonCandidateFiles.has(fileIdentityKey(file)) &&
          memoryJsonEdgesAreTracked(file, mod, edges)
        ) {
          reusableJsonCandidateFiles.add(fileIdentityKey(file));
        }
        return [file, mod ?? createEmptyModuleIndex(file), edges, cacheWrite] as const;
      } catch (error) {
        if (isNativeRequiredUnavailableError(error) || isNodeSqliteUnavailableError(error)) throw error;
        if (isConfinedFileReadError(error)) throw error;
        if (isUnsupportedParserInputError(error)) {
          return [file, createEmptyModuleIndex(file), [], undefined] as const;
        }
        graphCollectionFailed = true;
        recordFileFailure(report, file, error);
        logWithLevel(opts?.logLevel, "warn", `Warning: Failed to process file ${file}:`, error);
        return [file, failedModuleIndex(file), []] as const;
      } finally {
        processedFiles += 1;
        if (opts?.onProgress && buildStartedAt !== undefined) {
          opts.onProgress({
            type: "progress",
            phase: "update",
            mode: progressMode,
            message: `Indexed ${file}`,
            current: processedFiles,
            total: totalFiles,
          });
        }
      }
    });
    if (timings) timings.parseMs = Math.round(projectExtractionMs + performance.now() - parseStart);
    const graphStart = performance.now();
    const seenGraphEdges = new Set<string>();
    const appendUniqueGraphEdges = (edges: readonly Edge[]) => {
      if (!edges.length) return;
      for (const edge of edges) {
        const key = graphEdgeKey(edge);
        if (seenGraphEdges.has(key)) continue;
        seenGraphEdges.add(key);
        graph.edges.push(edge);
        if (edge.to.type === "file") graph.nodes.add(edge.to.path);
      }
    };
    const pendingCacheWrites: PendingModuleCacheWrite[] = [];
    let manifestSpellings: Map<string, string> | undefined;
    for (const [file, mod, edges, cacheWrite] of fileResults) {
      const key = fileIdentityKey(file);
      modules.set(key, mod);
      appendUniqueGraphEdges(edges);
      if (!cacheWrite) {
        if (rowKeys) {
          // path-identity: spelling -- The probes and results use the build's own listed spellings.
          const probe = cacheProbes.get(file);
          if (probe && "mod" in probe && probe.mod === mod && probe.rowSig !== null) {
            rowKeys.set(key, probe.rowSig);
          }
        }
        continue;
      }
      // path-identity: spelling -- The set holds the spellings of the build's own file list.
      if (unvouchedRows.has(file)) continue;
      // An unchanged Git content identity belongs to the manifest even when its row is missing or the resolver
      // fingerprint changed: a snapshot can keep older row keys. A confined list uses a different content hash for
      // files without a Git identity, so it cannot replace those whole-project rows under their keys.
      // path-identity: spelling -- Signatures use the spelling of the file list that supplied these results.
      const gitSig = rowsFollowManifest ? fileSignatures.get(file)?.gitSig : undefined;
      if (gitSig) {
        // path-identity: spelling -- Try the listed spelling before comparing file identities.
        let entry = manifestFiles[file];
        if (!entry && paths.caseInsensitive) {
          manifestSpellings ??= findListedSpellings(Object.keys(manifestFiles), normalizedFiles);
          const spelling = manifestSpellings.get(key);
          if (spelling !== undefined) entry = manifestFiles[spelling];
        }
        if (entry?.gitSig === gitSig) {
          if (!usesFileListRowKeys || !canReuseModuleCache) continue;
          // path-identity: spelling -- The cache probes use the spellings of this build's file list.
          const probe = cacheProbes.get(file);
          // A project row may still be published under an older resolver key. Do not replace it with a scoped row.
          if (probe && "hasProjectRow" in probe && probe.hasProjectRow) continue;
        }
      }
      if (publicationId) {
        cacheWrite.sig = publishedModuleRowKey(publicationId, cacheWrite.sig);
        rowKeys?.set(key, cacheWrite.sig);
      } else if (acceptsListRows) {
        cacheWrite.sig = FILE_LIST_MODULE_KEY_PREFIX + cacheWrite.sig;
      }
      pendingCacheWrites.push(cacheWrite);
    }
    const ordinaryEdgeCount = graph.edges.length;
    let jsonCandidates: JsonCandidateRecord[] | undefined;
    if (cacheEnabled && !staleRowRemovalFailed) {
      const candidateInputs = fileResults
        .filter(([file]) => !reusableJsonCandidateFiles.has(fileIdentityKey(file)) && !isEngineFile(file))
        .map(([file, module, edges]) => ({ file, module, edges }));
      const replacedFiles = new Set(candidateInputs.map(({ file }) => file));
      if (canRetireDeletedFiles) {
        for (const record of previousJsonCandidates ?? []) {
          for (const importer of record.importers) {
            const file = path.resolve(projectRoot, importer);
            if (!reusableJsonCandidateFiles.has(fileIdentityKey(file))) replacedFiles.add(file);
          }
        }
      }
      jsonCandidates = await updateJsonCandidates({
        projectRoot,
        previous: previousJsonCandidates ?? [],
        signatures: jsonCandidateCheck.signatures,
        replacedFiles,
        files: candidateInputs,
        languageExtensions: opts?.languageExtensions,
        indexedFiles: modules,
        concurrency: conc,
      });
    }
    let moduleRowsWritten = true;
    if (pendingCacheWrites.length) {
      if (opts?.cache === "disk") {
        moduleRowsWritten = await timeIndexBuildPhase({
          opts,
          timings,
          buildStartedAt,
          stepName: "persist-cache",
          activity: "Writing disk cache",
          current: totalFiles,
          total: totalFiles,
          mode: progressMode,
          fn: () => writeModulesToCache(projectRoot, pendingCacheWrites, opts),
        });
      } else {
        writeModulesToCache(projectRoot, pendingCacheWrites, opts, bloomFilterCache);
      }
    }
    const preserveCacheBaseline = staleRowRemovalFailed || !moduleRowsWritten;
    if (jsonCandidates && (opts?.cache === "memory" || !shouldWriteManifest)) {
      setMemoryJsonCandidates(
        projectRoot,
        opts,
        jsonCandidates,
        memoryJsonState,
        normalizedFiles,
        canRetireDeletedFiles,
        memoryResolutionKey,
      );
    }
    // A full-discovery build re-resolved every importer and wrote its modules back.
    // Clear the eviction state, unless another payload was evicted during the build.
    if (opts?.cache === "memory" && projectFiles !== undefined) {
      settleMemoryCacheEvictions(projectRoot, evictionSerialAtStart);
    }
    // Retire confirmed-deleted rows so restored files count as additions and re-resolve their importers.
    // A declared whole-project scope also covers every importer; arbitrary file lists cannot retire rows.
    if (!manifest && canRetireDeletedFiles && retiredDeletionFiles.length && !preserveCacheBaseline) {
      removeModulesFromCache(projectRoot, retiredDeletionFiles, opts);
    }
    if (!canRetireDeletedFiles && provenMissingFiles.length && !preserveCacheBaseline) {
      if (manifest) retireProvenMissingRows(projectRoot, provenMissingFiles, opts);
      else removeModulesFromCache(projectRoot, provenMissingFiles, opts);
    }
    const workspaceManifestEdges = await timeIndexBuildPhase({
      opts,
      timings,
      buildStartedAt,
      stepName: "workspace-manifests",
      activity: "Resolving workspace manifests",
      current: totalFiles,
      total: totalFiles,
      mode: progressMode,
      fn: () =>
        collectWorkspaceManifestDependencyEdges(
          projectRoot,
          listedManifests?.workspace ?? normalizedFiles.filter((file) => path.basename(file) === "package.json"),
          opts?.discovery,
          opts?.logLevel,
        ),
    });
    appendUniqueGraphEdges(workspaceManifestEdges);
    appendUniqueGraphEdges(
      await collectAngularJsFrameworkEdges(projectRoot, normalizedFiles, workspaceConfig, undefined, modules.values()),
    );
    // Cached rows from a partial build may not describe the graph that build returned.
    const projectEdgesDigest =
      !graphCollectionFailed &&
      (manifestEntries || graphDelta) &&
      (!cachedGraphEntries?.size || isProjectEdgeDigest(manifest?.projectEdgesDigest))
        ? projectEdgeDigest(projectRoot, graph.edges, ordinaryEdgeCount)
        : undefined;
    if (graphDelta) {
      const baseline = graphDelta.baseline;
      const selectedFiles = helperOpts.deltaSelection ?? [];
      const listed =
        selectedFiles.length && paths.caseInsensitive
          ? findListedSpellings(fileSignatures.keys(), selectedFiles)
          : undefined;
      for (const file of selectedFiles) {
        const current = listed?.get(fileIdentityKey(file)) ?? file;
        if (fileSignatures.has(current)) graphDelta.selected.add(current);
        if (baseline?.files[file]) graphDelta.selected.add(file);
      }
      if (graphDelta.selection === "all" && baseline !== undefined) {
        const mappingChanged = baseline && diffBuildOptions(baseline.buildOptions, opts).includes("languageExtensions");
        const previousMappings = baseline?.buildOptions?.languageExtensions;
        for (const [file, signature] of fileSignatures) {
          const old = baseline?.files[file];
          const changedMapping =
            mappingChanged &&
            supportForFileWithoutHeaderSample(file, previousMappings)?.id !==
              supportForFileWithoutHeaderSample(file, opts?.languageExtensions)?.id;
          if (changedMapping || !manifestFileSignatureMatches(old, signature, opts?.cacheStrict)) {
            graphDelta.sourceChanges.add(file);
          }
        }
        for (const file of Object.keys(baseline?.files ?? {})) {
          if (!fileSignatures.has(file)) graphDelta.sourceChanges.add(file);
        }
      }
      if (projectEdgesDigest) {
        graphDelta.publication = {
          kind: "all",
          digest: projectEdgesDigest,
          rows: fileResults,
          signatures: fileSignatures,
        };
      }
    }
    if (timings) timings.graphMs = Math.round(performance.now() - graphStart);
    ensureJsonModules(modules);
    expandStarImports(modules, opts);
    if (manifestEntries) {
      for (const [file, signature] of fileSignatures) {
        if (manifestEntries.has(file)) continue;
        manifestEntries.set(file, {
          sig: signature.sig,
          ...(signature.gitSig ? { gitSig: signature.gitSig } : {}),
          edges: [],
        });
      }
      // The next incremental build reads each file's public surface to decide which importers to extract again.
      for (const [file, entry] of manifestEntries) {
        if (isEngineFile(file)) {
          entry.engine = "rust";
          continue;
        }
        const key = fileIdentityKey(file);
        const mod = modules.get(key);
        const surface = mod ? publicSurfaceSignature(file, mod, projectRoot, opts?.languageExtensions) : undefined;
        const rowKey = rowKeys?.get(key);
        const rowOwner = rowKey === undefined ? undefined : moduleRowOwner(rowKey);
        if (surface !== undefined) entry.surface = surface;
        if (rowOwner !== undefined) entry.rowOwner = rowOwner;
      }
    }
    let manifestWritten = false;
    if (manifestEntries && publicationId && !preserveCacheBaseline) {
      manifestWritten = await timeIndexBuildPhase({
        opts,
        timings,
        buildStartedAt,
        stepName: "index-manifest",
        activity: "Writing index manifest",
        current: totalFiles,
        total: totalFiles,
        mode: progressMode,
        fn: () =>
          writeIndexManifestSnapshot({
            projectRoot,
            opts,
            graphOptions,
            ...(resolverEnvironmentFingerprint ? { resolverEnvironmentFingerprint } : {}),
            files: manifestEntries,
            publicationId,
            projectEdgesDigest,
            timings,
            manifestReport: report?.manifest,
            declaredContainers: declaredContainerIndexFromModules(modules.values()),
            ...(jsonCandidates ? { jsonCandidates } : {}),
            ...(helperOpts.configHash ? { configHash: helperOpts.configHash } : {}),
            discoveryContext,
            ...(helperOpts.transientFiles !== undefined ? { transientFiles: helperOpts.transientFiles } : {}),
            ...(helperOpts.symlinks !== undefined ? { symlinks: helperOpts.symlinks } : {}),
            ...(unlistedSymlinkTargets !== undefined ? { unlistedSymlinkTargets } : {}),
          }),
      });
      if (!manifestWritten && graphDelta && (graphDelta.baseline || manifestEntries.size)) {
        graphDelta.publication = { kind: "unknown" };
      }
    } else if (graphDelta && manifestEntries) {
      graphDelta.publication = { kind: "unknown" };
    }
    const indexManifestEntries = manifestEntries
      ? projectIndexManifestEntries(
          Array.from(manifestEntries, ([file, entry]) => {
            // path-identity: spelling -- Manifest entries and signatures share the spellings of this listing.
            const cacheSig = fileSignatures.get(file)?.cacheSig;
            return [file, { ...entry, ...(cacheSig ? { cacheSig } : {}) }] as const;
          }),
        )
      : manifestEntriesForIndex;
    const inputs =
      cacheEnabled || engineBuild
        ? await collectIndexInputs(projectRoot, {
            configs: resolverConfigInputs,
            jsonCandidates,
            found: [workspaceConfig?.inputs, engineBuild?.inputs],
            goFiles: goFilesAmong(normalizedFiles, opts, isEngineFile),
          })
        : undefined;
    const discoveredInsideFinalize = projectFiles === undefined;
    const finalizeStartedAt = performance.now();
    if (buildStartedAt !== undefined) {
      emitIndexBuildActivity(opts, "Finalizing project graph", totalFiles, totalFiles, progressMode);
    }
    const index = await finalizeProjectIndex({
      projectRoot,
      normalizedProjectRoot,
      opts,
      timings,
      totalStart,
      graph,
      modules,
      parsedMap,
      bloomFilterCache,
      ...(projectFiles !== undefined ? { projectFiles } : {}),
      discoveryContext,
      buildReport: report,
      manifestEntries: indexManifestEntries,
      resolverConfigInputs,
      inputs,
      pythonPackagingDigest,
    });
    if (timings) {
      const elapsed = Math.round(performance.now() - finalizeStartedAt);
      const discoveryMs = discoveredInsideFinalize ? (timings.metadataDiscoveryMs ?? 0) : 0;
      const finalizeMs = discoveredInsideFinalize ? Math.max(0, elapsed - discoveryMs) : elapsed;
      recordBuildTimingStep(timings, { name: "finalize", ms: finalizeMs });
    }
    // A snapshot of a file that the engine could not read would outlive the failure.
    if (manifestEntries && publicationId && manifestWritten && !engineBuild?.isUnsettled) {
      await timeIndexBuildPhase({
        opts,
        timings,
        buildStartedAt,
        stepName: "snapshot-write",
        activity: "Writing project snapshot",
        current: totalFiles,
        total: totalFiles,
        mode: progressMode,
        fn: () => {
          const { filesSignature, unlistedPythonBindings } = signProjectIndexSnapshot(
            index,
            manifestEntries,
            projectRoot,
            resolverConfigInputs?.signature,
          );
          return writeProjectIndexSnapshot(projectRoot, opts, index, filesSignature, unlistedPythonBindings, {
            publicationId,
            resolverEnvironmentFingerprint,
            ...(rowKeys ? { rowKeys } : {}),
            ...(inputs ? { inputs: digestIndexInputs(projectRoot, inputs, engineBuild?.texts) } : {}),
            ...(engineBuild ? { isEngineFile } : {}),
          });
        },
      });
    }
    if (buildStartedAt !== undefined) {
      // Report the whole operation the caller waited on. Discovery runs before the first
      // file is processed - inside this build for full discovery, and in the agent session
      // for lifecycle and agent commands - so timing from `buildStartedAt` alone reported a
      // fraction of the elapsed time and made a slow discovery look free.
      const progressStartedAt = opts?.progressStartedAt ?? buildStartedAt;
      emitIndexLifecycleProgress(
        opts,
        "complete",
        progressMode,
        index.byFile.size,
        performance.now() - progressStartedAt,
      );
    } else {
      helperOpts.reconciled?.completeCheckProgress(totalFiles);
    }
    engineBuild?.publish(index);
    return index;
  } finally {
    setJvmFileFactsReader(undefined);
    setCsharpNamespaceFactsReader(undefined);
    setPhpModuleImportNamesReader(undefined);
    await teardownWorkerPool(workerSetup, report);
  }
}

/** The source listing and the discovery evidence a full build also uses for metadata and cache validation. */
export type IndexSourceListing = {
  files: string[];
  symlinkDirectories: readonly string[];
  links: ReadonlyMap<string, SymlinkTarget>;
  missingLinks: readonly string[];
  watchedLinks: readonly string[];
  gitCandidates?: GitCandidateSet | null;
};

export async function discoverIndexSources(
  projectRoot: string,
  opts: BuildOptions | undefined,
  discoveryContext: ProjectDiscoveryContext | undefined,
  onDiscoveryProgress?: (progress: { activity: string; current: number; total: number }) => void,
  onDiscoveryTiming?: (step: { name: string; ms: number }) => void,
): Promise<IndexSourceListing> {
  let symlinkDirectories: readonly string[] = [];
  let links: ReadonlyMap<string, SymlinkTarget> = new Map();
  let missingLinks: readonly string[] = [];
  let watchedLinks: readonly string[] = [];
  let gitCandidates: GitCandidateSet | null | undefined;
  // A disk build that opts out of Git listing still needs a baseline from before its filesystem scan.
  if (
    discoveryContext &&
    opts?.cache === "disk" &&
    (opts.discovery?.useGitignore === false || opts.discovery?.gitignoreRoot)
  ) {
    await isGitRepo(projectRoot, discoveryContext.git);
  }
  const files = await listProjectFilesWithGitCandidates(projectRoot, projectPatternsForLanguageExtensions(opts), {
    ...opts?.discovery,
    ...(opts?.logLevel ? { logLevel: opts.logLevel } : {}),
    ...(discoveryContext ? { discoveryContext } : {}),
    ...(onDiscoveryProgress ? { onDiscoveryProgress } : {}),
    ...(onDiscoveryTiming ? { onDiscoveryTiming } : {}),
    onSymlinkDirectoriesDiscovered: (directories) => {
      symlinkDirectories = directories;
    },
    onSymlinksDiscovered: (found, missing, watched) => {
      links = found;
      missingLinks = missing;
      watchedLinks = watched;
    },
    onGitCandidatesDiscovered: (candidates) => {
      gitCandidates = candidates;
    },
  });
  return {
    files,
    symlinkDirectories,
    links,
    missingLinks,
    watchedLinks,
    ...(gitCandidates !== undefined ? { gitCandidates } : {}),
  };
}

async function buildProjectIndexWithManifestOptions(
  projectRoot: string,
  opts: FullDiscoveryBuildOptions | undefined,
  helperOpts: FullDiscoveryBuildHelpers,
): Promise<ProjectIndex> {
  assertNativeRequiredAvailable();
  const timings = opts?.report ? (opts.report.timings ??= {}) : undefined;
  const { discoveryContext } = helperOpts;
  await discoveryContext.paths.initializeIdentity(projectRoot);
  try {
    const useDiskCache = (opts?.cache ?? "off") === "disk";
    // A warm disk project is checked quietly, and its manifest records the symlinks of an earlier listing. Strict and
    // verifying builds, and builds without such a manifest, announce discovery.
    const wantsMaxCorrectness = !!opts?.cacheStrict || !!opts?.cacheVerify;
    const warmManifest =
      !helperOpts.ignoreExistingManifest && !wantsMaxCorrectness && useDiskCache
        ? await loadManifest(projectRoot, opts)
        : null;
    if (!helperOpts.sourceListing && !helperOpts.reportDiscoveryProgress && warmManifest?.symlinks === undefined) {
      emitIndexCheckStart(opts, "Discovering source files");
    }
    const onDiscoveryProgress = helperOpts.reportDiscoveryProgress
      ? (progress: { activity: string; current: number; total: number }) =>
          emitIndexCheckActivity(opts, progress.activity, progress.current, progress.total)
      : undefined;
    const onDiscoveryTiming = timings
      ? (step: { name: string; ms: number }) => recordBuildTimingStep(timings, step)
      : undefined;
    // Share the source listing and its symlink screening with metadata discovery and, on a fallback, with the caller
    // that already listed the project in this operation.
    let sourceListing = helperOpts.sourceListing;
    if (!sourceListing) {
      if (helperOpts.reportDiscoveryProgress) emitIndexCheckActivity(opts, "Discovering source files");
      const sourceDiscoveryStart = performance.now();
      sourceListing = await discoverIndexSources(
        projectRoot,
        opts,
        discoveryContext,
        onDiscoveryProgress,
        onDiscoveryTiming,
      );
      if (timings) timings.sourceDiscoveryMs = Math.round(performance.now() - sourceDiscoveryStart);
    }
    const {
      files: discoveredFiles,
      gitCandidates,
      symlinkDirectories,
      links,
      missingLinks,
      watchedLinks,
    } = sourceListing;
    const additionalFileCandidates = await normalizeIndexedFileInputsWithinRoot(
      projectRoot,
      discoveryContext.paths,
      opts?.additionalFiles ?? [],
      "Additional index file",
    );
    const additionalFileExistence = await probePathExistence(additionalFileCandidates, buildConcurrency(opts));
    const additionalFiles = additionalFileCandidates.filter((file) => additionalFileExistence.get(file));
    const discoveredSpellings = findListedSpellings(discoveredFiles, additionalFiles);
    const transientFiles = additionalFiles.filter((file) => !discoveredSpellings.has(fileIdentityKey(file)));
    // Discovery lists files in path order; a file it did not find takes its place in that order.
    const files = transientFiles.length
      ? sortProjectFiles(new Set([...discoveredFiles, ...transientFiles]))
      : discoveredFiles;
    if (helperOpts.reportDiscoveryProgress) emitIndexCheckActivity(opts, "Discovering project metadata");
    const metadataDiscoveryStart = performance.now();
    const projectFiles = await discoverProjectFilesWithGitCandidates(projectRoot, {
      ...(opts?.logLevel ? { logLevel: opts.logLevel } : {}),
      knownSymlinkDirectories: symlinkDirectories,
      ...(gitCandidates !== undefined ? { knownGitCandidates: gitCandidates } : {}),
      ...(onDiscoveryProgress ? { onDiscoveryProgress } : {}),
      ...(onDiscoveryTiming ? { onDiscoveryTiming } : {}),
      discoveryContext,
    });
    if (timings) timings.metadataDiscoveryMs = Math.round(performance.now() - metadataDiscoveryStart);
    // The disk manifest can prove a change in visibility even when all source bytes match. There is no corresponding
    // memory record for caller-only files, so do not read or publish shared resolved rows for that build.
    const indexOptions: BuildOptions | undefined =
      opts?.cache === "memory" && transientFiles.length ? { ...opts, cache: "off" } : opts;
    return await buildIndexFromFileListShared(projectRoot, files, indexOptions, {
      manifestMode: useDiskCache ? "read-write" : "off",
      warnNoFilesMessage: `Warning: No files found in project root: ${projectRoot}. Check codegraph.config.json globs and CLI --include-glob/--ignore-glob filters. Diagnostic: codegraph doctor`,
      ...(helperOpts.ignoreExistingManifest ? { ignoreExistingManifest: true } : {}),
      ...(helperOpts.publicationManifest !== undefined ? { publicationManifest: helperOpts.publicationManifest } : {}),
      ...(helperOpts.verifiedGitBlobs ? { verifiedGitBlobs: helperOpts.verifiedGitBlobs } : {}),
      ...(helperOpts.reportDiscoveryProgress ? { reportDiscoveryProgress: true } : {}),
      ...(helperOpts.configHash ? { configHash: helperOpts.configHash } : {}),
      discoveryContext,
      ...(helperOpts.graphDelta ? { graphDelta: helperOpts.graphDelta } : {}),
      ...(helperOpts.rebuildResolvedModules ? { rebuildResolvedModules: true } : {}),
      ...(helperOpts.onSourceFiles ? { onSourceFiles: helperOpts.onSourceFiles } : {}),
      ...(helperOpts.engineHistory ? { engineHistory: helperOpts.engineHistory } : {}),
      ...(helperOpts.deltaSelection ? { deltaSelection: helperOpts.deltaSelection } : {}),
      projectFiles,
      transientFiles,
      symlinks: [...links.keys(), ...missingLinks, ...watchedLinks],
      sourceListing,
    });
  } finally {
    if ((opts?.cache ?? "off") === "disk") {
      closeDiskCacheDatabase(projectRoot, opts);
      closeDuplicateUnitCacheDatabase(projectRoot, opts);
    }
  }
}

/**
 * Build a complete project index for a repo root.
 *
 * The returned index contains the file dependency graph, per-file module indexes,
 * symbol definitions, imports, exports, and project-file metadata. Build it once
 * and pass it to navigation, review, impact, or agent-tool APIs when composing
 * deterministic packets from the same repo snapshot.
 *
 * Progress `complete` events report elapsed time from the start of this call, including
 * discovery, so a caller rendering progress reports the wait the user observed.
 */
export async function buildProjectIndex(projectRoot: string, opts?: BuildOptions): Promise<ProjectIndex> {
  if (!repositoryAnchorMemoActive()) {
    return runWithRepositoryAnchorMemo(() => buildProjectIndex(projectRoot, opts));
  }
  const progressStartedAt = opts?.progressStartedAt ?? performance.now();
  const timings = opts?.report ? (opts.report.timings ??= {}) : undefined;
  resetTransientBuildTimings(timings);
  return buildProjectIndexWithManifestOptions(
    projectRoot,
    {
      ...opts,
      progressStartedAt,
    },
    { discoveryContext: createProjectDiscoveryContext(projectRoot) },
  );
}

/**
 * Build a project index from an explicit file list.
 *
 * Use this when a caller already has a scoped manifest, sparse checkout, or
 * deterministic pack boundary and does not want Codegraph to discover every file
 * under the project root.
 */
export async function buildProjectIndexFromFiles(
  projectRoot: string,
  inputFiles: string[],
  rawOpts?: BuildOptions,
): Promise<ProjectIndex> {
  if (!repositoryAnchorMemoActive()) {
    return runWithRepositoryAnchorMemo(() => buildProjectIndexFromFiles(projectRoot, inputFiles, rawOpts));
  }
  assertNativeRequiredAvailable();
  // Discovery, manifest loading, and cache checks all precede file processing, so stamp the
  // operation origin here and let the completion event report the caller's whole wait.
  const opts: BuildOptions = { ...rawOpts, progressStartedAt: rawOpts?.progressStartedAt ?? performance.now() };
  // A caller can reuse one BuildReport across repeated calls here, the same way an MCP
  // session reuses `buildOptions.report`, so clear the prior call's transient steps.
  const timings = opts.report ? (opts.report.timings ??= {}) : undefined;
  resetTransientBuildTimings(timings);
  try {
    const useDiskCache = (opts?.cache ?? "off") === "disk";
    const discoveryContext = createProjectDiscoveryContext(projectRoot);
    const normalizedInputFiles = await normalizeIndexedFileInputsWithinRoot(
      projectRoot,
      discoveryContext.paths,
      inputFiles,
      "Index file",
    );

    return await buildIndexFromFileListShared(projectRoot, normalizedInputFiles, opts, {
      manifestMode: useDiskCache ? "read-only" : "off",
      warnNoFilesMessage: `Warning: No files provided for indexing in ${projectRoot}. Check the explicit file list and include/ignore filters. Diagnostic: codegraph doctor`,
      confineReads: true,
      discoveryContext,
    });
  } finally {
    if ((opts?.cache ?? "off") === "disk") {
      closeDiskCacheDatabase(projectRoot, opts);
      closeDuplicateUnitCacheDatabase(projectRoot, opts);
    }
  }
}

/**
 * Build exactly the file list a caller declared as the current project scope.
 *
 * This is an isolated query, including when its scope is empty. Shared module rows and
 * graph entries can depend on files outside the scope, and must not be reused or replaced.
 */
async function buildDeclaredScopeIndex(
  projectRoot: string,
  scopeFiles: readonly string[],
  opts: BuildOptions,
  helperOpts: Pick<BuildIndexHelperOptions, "graphDelta" | "deltaSelection" | "discoveryContext">,
): Promise<ProjectIndex> {
  const { discoveryContext } = helperOpts;
  const files = scopeFiles.length
    ? await normalizeIndexedFileInputsWithinRoot(projectRoot, discoveryContext.paths, scopeFiles, "Index file")
    : scopeFiles;
  // The finalizer needs project metadata. Start its listing before a resolver can list a child root independently.
  await getSharedGitCandidates(discoveryContext, path.resolve(projectRoot), opts.logLevel);
  return await buildIndexFromFileListShared(projectRoot, files, { ...opts, cache: "off" }, helperOpts);
}

/**
 * Build or refresh a project index using the on-disk manifest when available.
 *
 * Incremental options can target explicit files, `changedSince`, or a
 * `gitBase`/`gitHead` range. `gitHead` accepts `WORKTREE`, `STAGED`, and `INDEX`
 * sentinels for review-agent workflows that analyze uncommitted changes.
 */
export function buildProjectIndexIncremental(
  projectRoot: string,
  rawOpts?: IncrementalBuildOptions,
): Promise<ProjectIndex> {
  if (!repositoryAnchorMemoActive()) {
    return runWithRepositoryAnchorMemo(() => buildProjectIndexIncremental(projectRoot, rawOpts));
  }
  return runIncrementalIndexBuild(projectRoot, rawOpts);
}

/** Discovered membership from the same operation as the build, never a caller's exact query scope. */
export type DiscoveredIndexPlan = {
  incrementalPlan?: IncrementalFilePlan;
  sourceListing?: IndexSourceListing;
  onSourceFiles?: BuildIndexHelperOptions["onSourceFiles"];
  /** What the owner of the builds keeps from one to the next. */
  engineHistory?: EngineHistory;
};

export function buildDiscoveredProjectIndex(
  projectRoot: string,
  opts: IncrementalBuildOptions,
  plan: DiscoveredIndexPlan,
): Promise<ProjectIndex> {
  return runWithRepositoryAnchorMemo(() => runIncrementalIndexBuild(projectRoot, opts, undefined, plan));
}

function runIncrementalIndexBuild(
  projectRoot: string,
  rawOpts?: IncrementalBuildOptions,
  graphDelta?: GraphDeltaJournal,
  plan?: DiscoveredIndexPlan,
): Promise<ProjectIndex> {
  const discoveryContext = rawOpts?.discoveryContext ?? createProjectDiscoveryContext(projectRoot);
  return runWithProbeCache(() =>
    runWithProjectScanDiscovery(discoveryContext, () =>
      buildProjectIndexIncrementalInProbeCache(projectRoot, discoveryContext, rawOpts, graphDelta, plan),
    ),
  );
}

async function buildProjectIndexIncrementalInProbeCache(
  projectRoot: string,
  discoveryContext: ProjectDiscoveryContext,
  rawOpts?: IncrementalBuildOptions,
  graphDelta?: GraphDeltaJournal,
  plan?: DiscoveredIndexPlan,
): Promise<ProjectIndex> {
  assertNativeRequiredAvailable();
  const opts: IncrementalBuildOptions = {
    ...rawOpts,
    progressStartedAt: rawOpts?.progressStartedAt ?? performance.now(),
  };
  const discoveryTimings = opts.report ? (opts.report.timings ??= {}) : undefined;
  resetTransientBuildTimings(discoveryTimings);
  if (discoveryTimings && graphDelta?.baselineReadMs !== undefined) {
    discoveryTimings.manifestMs = graphDelta.baselineReadMs;
    recordBuildTimingStep(discoveryTimings, { name: "load-manifest", ms: graphDelta.baselineReadMs });
  }
  const { paths } = discoveryContext;
  await recordTimedBuildStep(discoveryTimings, "file-identity", () => paths.initializeIdentity(projectRoot));
  await recordTimedBuildStep(discoveryTimings, "clear-resolution-caches", () => {
    clearResolutionCaches();
  });
  const graphOptions = normalizeGraphOptions(opts?.graph);
  const { normalizedProjectRoot, report, timings, totalStart, cacheMode, cacheEnabled } = createIndexBuildRunState(
    projectRoot,
    opts,
    graphOptions,
  );
  let checkProgressActive = false;
  const startCheckProgress = (): void => {
    if (checkProgressActive) return;
    checkProgressActive = true;
    opts?.onProgress?.({
      type: "progress",
      phase: "start",
      mode: "check",
      message: "Checking project index",
      current: 0,
      total: 0,
    });
  };
  const completeCheckProgress = (total: number): void => {
    if (!checkProgressActive) return;
    checkProgressActive = false;
    opts?.onProgress?.({
      type: "progress",
      phase: "complete",
      mode: "check",
      message: "Checked project index",
      current: total,
      total,
      elapsedMs: performance.now() - totalStart,
    });
  };
  let worktreeDiff: Promise<void> | undefined;
  try {
    // Keep selection separate from scheduling. A fallback still needs the same names, but it does not need a
    // second discovery or signature pass to guess which files' outgoing edges were replaced.
    const deltaExplicitFiles =
      graphDelta && opts.files?.length
        ? await normalizeIndexedFileInputsWithinRoot(projectRoot, paths, opts.files, "Graph delta file")
        : undefined;
    const deltaGitFiles =
      graphDelta?.selection === "range"
        ? await listChangedFiles(projectRoot, {
            ...buildIncrementalGitDiffOptions(opts),
            discoveryCache: discoveryContext.git,
            includeRenameSources: true,
          })
        : undefined;
    const deltaHelpers = graphDelta
      ? { graphDelta, deltaSelection: [...(deltaExplicitFiles ?? []), ...(deltaGitFiles ?? [])] }
      : undefined;
    if (opts.filesAreProjectScope && opts.files) {
      return await buildDeclaredScopeIndex(projectRoot, opts.files, opts, { discoveryContext, ...deltaHelpers });
    }
    const discoveryHelpers = {
      discoveryContext,
      ...deltaHelpers,
      ...(plan?.sourceListing ? { sourceListing: plan.sourceListing } : {}),
      ...(plan?.onSourceFiles ? { onSourceFiles: plan.onSourceFiles } : {}),
      ...(plan?.engineHistory ? { engineHistory: plan.engineHistory } : {}),
    };
    if (cacheMode !== "disk") {
      return await buildProjectIndexWithManifestOptions(projectRoot, opts, {
        ...discoveryHelpers,
        ignoreExistingManifest: true,
      });
    }
    startCheckProgress();
    const manifestStart = performance.now();
    const manifest = graphDelta
      ? (graphDelta.baseline ?? null)
      : await recordTimedBuildStep(timings, "load-manifest", () => loadManifest(projectRoot, opts, report));
    if (timings && !graphDelta) timings.manifestMs = Math.round(performance.now() - manifestStart);
    const manifestUsed = !!manifest;
    const manifestReport = initManifestReport(report, manifestUsed, false);
    if (manifestReport && !manifestUsed) manifestReport.reason = "missing";
    const optionDiffs = await recordTimedBuildStep(timings, "diff-build-options", () =>
      diffBuildOptions(manifest?.buildOptions, opts),
    );
    const warningOptionDiffs = optionDiffs.filter((diff) => diff !== "cache");
    if (manifest && warningOptionDiffs.length) {
      logWithLevel(
        opts?.logLevel,
        "warn",
        `Warning: Manifest options differ from current build options: ${warningOptionDiffs.join(", ")}`,
      );
    }
    if (manifestReport && optionDiffs.length) {
      manifestReport.optionsMismatch = optionDiffs;
    }
    const requiresFullRebuild = optionDiffs.some(
      (diff) =>
        diff === "discovery" ||
        diff === "native" ||
        diff === "implementation" ||
        diff === "coreAlgorithm" ||
        diff === "languageExtensions",
    );
    const hasExplicitGitRange = !!opts?.gitBase || !!opts?.gitHead;
    // A graph delta's range selects report owners, not the set of worktree changes to validate.
    const diffsWorkingTree = !hasExplicitGitRange || !!graphDelta;
    if (manifest && diffsWorkingTree && !requiresFullRebuild) {
      worktreeDiff = startWorktreeDiff(projectRoot, manifest, discoveryContext);
    }
    const currentConfigHashResult = await recordTimedBuildStep(timings, "config-hash", () =>
      computeConfigHash(projectRoot, opts?.logLevel, discoveryContext, {
        onDiscoveryProgress: (progress) =>
          emitIndexCheckActivity(opts, progress.activity, progress.current, progress.total),
        ...(timings
          ? { onDiscoveryTiming: (step: { name: string; ms: number }) => recordBuildTimingStep(timings, step) }
          : {}),
      }),
    );
    recordConfigHashResult(manifestReport, currentConfigHashResult, opts?.logLevel);
    const configChanged = configHashChanged(manifest, currentConfigHashResult);
    const workspaceConfig = manifest ? await loadWorkspaceConfig(projectRoot) : undefined;
    const resolverEnvironment = manifest
      ? await readResolverEnvironment(projectRoot, Object.keys(manifest.files), opts, workspaceConfig, discoveryContext)
      : undefined;
    const previousFingerprint = resolverEnvironment?.fingerprint;
    const resolverEnvironmentMatchesManifest =
      previousFingerprint !== null && manifest?.resolverEnvironmentFingerprint === previousFingerprint;
    // Snapshot reads validate the previous generation, even when this update changes which configs have readers.
    const manifestConfigSignature = resolverEnvironment?.configInputs?.signature;
    const previousJsonCandidates = validateJsonCandidates(manifest?.jsonCandidates);
    const graphOptionsChanged = !graphOptionsEqual(manifest?.graphOptions, graphOptions);
    // A partial build can keep its ordinary cache rows, but those rows are not proof of the graph it published.
    const needsGraphProof = graphDelta && !isProjectEdgeDigest(manifest?.projectEdgesDigest);
    if (
      !manifest ||
      !resolverEnvironment ||
      !previousJsonCandidates ||
      graphOptionsChanged ||
      configChanged ||
      requiresFullRebuild ||
      !resolverEnvironmentMatchesManifest ||
      needsGraphProof
    ) {
      if (manifest && configChanged) {
        logWithLevel(opts?.logLevel, "warn", "Configuration changed, rebuilding index...");
      }
      if (manifestReport && manifest) {
        let reason: string | undefined;
        if (requiresFullRebuild) {
          reason = "buildOptionsMismatch";
        } else if (configChanged) {
          reason = "configChanged";
        } else if (graphOptionsChanged) {
          reason = "graphOptionsMismatch";
        } else if (!resolverEnvironmentMatchesManifest) {
          reason = "resolverEnvironmentChanged";
        } else if (!previousJsonCandidates) {
          reason = "jsonCandidatesInvalid";
        }
        if (reason) manifestReport.reason = reason;
        manifestReport.reused = false;
      }
      return await buildProjectIndexWithManifestOptions(projectRoot, opts, {
        ...discoveryHelpers,
        ignoreExistingManifest: true,
        publicationManifest: manifest,
        reportDiscoveryProgress: true,
        configHash: currentConfigHashResult,
        ...(configChanged && (manifest?.transientFiles?.length || opts.additionalFiles?.length)
          ? { rebuildResolvedModules: true }
          : {}),
      });
    }
    const gitAvailable = await isGitRepo(projectRoot, discoveryContext.git);
    const gitCoversDiscovery =
      gitAvailable && (await canUseIncrementalDiscoveryFastPath(projectRoot, opts, discoveryContext));
    // Diff against the working tree, not just the last-indexed commit: a file that was
    // `git add`ed but never committed is neither a tracked manifest entry nor reported
    // by `git ls-files --others` (it stops being "untracked" once staged), so comparing
    // only committed history would miss it whenever HEAD has not moved. Diffing against
    // WORKTREE captures staged and unstaged tracked-file changes together, and still
    // covers ordinary new-commit history when the working tree is clean at the new HEAD.
    const diffBase = diffsWorkingTree && gitAvailable ? manifest.lastCommit : undefined;
    const candidatePlan = plan?.incrementalPlan;
    const reconciled =
      gitCoversDiscovery &&
      candidatePlan?.manifestUpdatedAt === manifest.updatedAt &&
      candidatePlan.configHash === currentConfigHashResult.hash
        ? candidatePlan
        : undefined;
    let sourceDiscoveryMs = 0;
    let sourceDiscoveryPerformed = false;
    const measureSourceDiscovery = async <T>(operation: () => Promise<T>): Promise<T> => {
      if (!discoveryTimings || reconciled || plan?.sourceListing) return await operation();
      sourceDiscoveryPerformed = true;
      const start = performance.now();
      try {
        return await operation();
      } finally {
        sourceDiscoveryMs += performance.now() - start;
      }
    };
    const reconciledWorkingTreeDiffFiles = reconciled?.workingTreeDiffFiles;
    let manifestDiffFiles = reconciledWorkingTreeDiffFiles ?? [];
    let changedSubmodules: string[] = [];
    if (diffBase && reconciledWorkingTreeDiffFiles === undefined) {
      try {
        const changed = await measureSourceDiscovery(() =>
          listWorktreeChanges(projectRoot, diffBase, discoveryContext),
        );
        manifestDiffFiles = changed.files;
        changedSubmodules = changed.gitlinks;
      } catch (error) {
        if (!isMissingGitRevisionError(error)) throw error;
        if (manifestReport) {
          manifestReport.reason = "staleGitCommit";
          manifestReport.reused = false;
        }
        logWithLevel(opts?.logLevel, "warn", "Warning: Manifest commit is no longer available; rebuilding full index.");
        const rebuiltIndex = await buildProjectIndexWithManifestOptions(projectRoot, opts, {
          ...discoveryHelpers,
          ignoreExistingManifest: true,
          publicationManifest: manifest,
          reportDiscoveryProgress: true,
          configHash: currentConfigHashResult,
        });
        if (manifestReport) {
          manifestReport.reason = "staleGitCommit";
          manifestReport.reused = false;
        }
        return rebuiltIndex;
      }
    }
    if (manifestReport) manifestReport.reused = true;
    let verifiedGitBlobs: Map<string, string> | undefined;
    if (opts?.cacheVerify) {
      const { mismatches, missing, gitBlobs } = await verifyManifestEntries(projectRoot, manifest, opts, gitAvailable);
      if (gitBlobs.size) verifiedGitBlobs = gitBlobs;
      if (manifestReport) {
        manifestReport.mismatches = mismatches;
        manifestReport.missing = missing;
      }
      if (mismatches || missing) {
        logWithLevel(
          opts?.logLevel,
          "warn",
          `Warning: Manifest verification failed (mismatches: ${mismatches}, missing: ${missing}). Rebuilding full index.`,
        );
        return await buildProjectIndexWithManifestOptions(projectRoot, opts, {
          ...discoveryHelpers,
          ignoreExistingManifest: true,
          publicationManifest: manifest,
          ...(verifiedGitBlobs ? { verifiedGitBlobs } : {}),
          reportDiscoveryProgress: true,
          configHash: currentConfigHashResult,
        });
      }
    }
    const trackedEntries = sanitizeManifestEntriesForRoot(projectRoot, manifest.files);
    const manifestFileKeys = Object.keys(manifest.files);
    const trackedEntryKeys = Object.keys(trackedEntries);
    let manifestRequiresSanitization =
      manifestFileKeys.length !== trackedEntryKeys.length ||
      manifestFileKeys.some((file) => !Object.hasOwn(trackedEntries, file));
    const fileInput = reconciled?.files ?? opts.files ?? [];
    const inputFiles =
      deltaExplicitFiles ?? (await normalizeIndexedFileInputsWithinRoot(projectRoot, paths, fileInput, "Index file"));
    const requestedExplicitFiles = reconciled ? [] : inputFiles;
    const plannedFiles = reconciled ? inputFiles : undefined;
    const requestedAdditionalFiles = await normalizeIndexedFileInputsWithinRoot(
      projectRoot,
      paths,
      opts?.additionalFiles ?? [],
      "Additional index file",
    );
    const previousTransientFiles = sanitizeManifestTransientFilesForRoot(
      projectRoot,
      projectRoot,
      manifest.transientFiles,
    ).filter((file) => Object.hasOwn(trackedEntries, file));
    const previousTransientFileSet = new Set(previousTransientFiles);
    const needsGitScan = !!opts?.gitBase || !!opts?.changedSince;
    let gitFiles: string[] = [];
    if (needsGitScan) {
      gitFiles =
        deltaGitFiles ??
        (await measureSourceDiscovery(() => listChangedFiles(projectRoot, buildIncrementalGitDiffOptions(opts))));
    }
    // New files that were never committed, staged, or passed explicitly have no tracked
    // manifest entry and no working-tree-diff record, so they would otherwise stay
    // invisible to an incremental build until the next full rebuild. Detecting them via
    // `git ls-files --others` is far cheaper than a full recursive directory scan and
    // keeps this path correct without requiring callers to pre-scan the project
    // themselves. A failure here cannot be treated as "no untracked files": that would
    // silently produce an incomplete index, so it falls back to a full rebuild instead,
    // the same way a stale manifest commit does above.
    const conc = buildConcurrency(opts);
    let untrackedFiles: string[] = [];
    let presentMapped = reconciled?.presentMapped;
    let gitManifestCandidates: string[] = [];
    // Tracked files Git cannot compare with the worktree, and Git's spelling of each path.
    let worktreeSignals: GitWorktreeSignals | undefined;
    let sourceListing = plan?.sourceListing;
    let linkedPlan: LinkedFilesPlan;
    if (reconciled) {
      untrackedFiles = reconciled.untrackedFiles;
      linkedPlan = reconciled.linked;
    } else if (gitCoversDiscovery && !sourceListing) {
      try {
        const untracked = await measureSourceDiscovery(() =>
          listUntrackedProjectFiles(
            projectRoot,
            opts.discovery,
            gitAvailable,
            discoveryContext,
            opts.languageExtensions,
            provenMembership(trackedEntries, previousTransientFileSet),
            conc,
          ),
        );
        untrackedFiles = untracked.files;
        presentMapped = untracked.presentMapped;
        worktreeSignals = await measureSourceDiscovery(() =>
          listGitWorktreeSignals(projectRoot, opts.discovery, discoveryContext),
        );
        gitManifestCandidates = await measureSourceDiscovery(() =>
          collectGitManifestChangeCandidates(projectRoot, trackedEntries, discoveryContext, manifest),
        );
        linkedPlan = await measureSourceDiscovery(() =>
          reconcileLinkedFiles({
            projectRoot,
            manifest,
            trackedEntries,
            opts,
            context: discoveryContext,
            untrackedFiles,
            rejectedMapped: untracked.rejectedMapped,
          }),
        );
      } catch (error) {
        if (manifestReport) {
          manifestReport.reason = "gitUntrackedScanFailed";
          manifestReport.reused = false;
        }
        logWithLevel(
          opts?.logLevel,
          "warn",
          "Warning: Failed to reconcile project files via Git; rebuilding full index.",
          error,
        );
        return await buildProjectIndexWithManifestOptions(projectRoot, opts, {
          ...discoveryHelpers,
          ignoreExistingManifest: true,
          publicationManifest: manifest,
          ...(verifiedGitBlobs ? { verifiedGitBlobs } : {}),
          reportDiscoveryProgress: true,
          configHash: currentConfigHashResult,
        });
      }
    } else {
      // Git may still have a commit and tracked diffs when its candidate listing does not cover the scan root.
      // The complete listing then decides membership and every member needs a signature check.
      sourceListing ??= await measureSourceDiscovery(() =>
        discoverIndexSources(
          projectRoot,
          opts,
          discoveryContext,
          undefined,
          discoveryTimings ? (step) => recordBuildTimingStep(discoveryTimings, step) : undefined,
        ),
      );
      const { links, symlinkDirectories, files } = sourceListing;
      let retiredFiles: string[] = [];
      const hasOverrides = requestedExplicitFiles.length || requestedAdditionalFiles.length;
      if (!hasOverrides && links.size > symlinkDirectories.length) {
        // A link the listing did not crawl can lose all of its sources while its old paths still exist.
        // Retire those rows as deletions, not as a visibility change that needs to rebuild resolved rows.
        const crawled = new Set(symlinkDirectories.map(fileIdentityKey));
        const uncrawled = [...links.keys()].filter((link) => !crawled.has(fileIdentityKey(link)));
        retiredFiles = findRetiredLinkedEntries(trackedEntryKeys, uncrawled, files);
      }
      linkedPlan = {
        files: [],
        retiredFiles,
        links: [...links.keys(), ...sourceListing.missingLinks, ...sourceListing.watchedLinks],
      };
    }
    const listedFiles = sourceListing?.files ?? plannedFiles;
    const completeListing = listedFiles ? discoveredListing(listedFiles) : undefined;
    manifestDiffFiles = [...new Set([...manifestDiffFiles, ...gitManifestCandidates])];
    // The plan of this operation has probed the files already.
    const plannedStats = reconciled?.stats;
    const { trackedFiles, deletedTrackedFiles, unsignedFiles } = await partitionTrackedManifestFiles(
      trackedEntries,
      plannedStats,
    );
    // A case-only rename leaves a manifest key under the old spelling, where an existence probe still finds it.
    let retiredTrackedFiles = reconciled?.retiredTrackedFiles ?? [];
    let hiddenChangeFiles = reconciled?.hiddenChangeFiles ?? [];
    if (worktreeSignals) {
      const hidden = await measureSourceDiscovery(() =>
        reconcileGitHiddenChanges({
          projectRoot,
          trackedEntries,
          gitCandidates: [...manifestDiffFiles, ...untrackedFiles],
          changedSubmodules,
          manifest,
          signals: worktreeSignals,
          opts,
          context: discoveryContext,
          concurrency: buildConcurrency(opts),
        }),
      );
      retiredTrackedFiles = hidden.retiredTrackedFiles;
      hiddenChangeFiles = hidden.files;
      manifestDiffFiles = [
        ...new Set([...manifestDiffFiles.filter((file) => !hidden.droppedSpellings.has(file)), ...hidden.files]),
      ];
    } else if (sourceListing?.files.length && completeListing) {
      retiredTrackedFiles = findRespelledTrackedFiles(
        trackedEntries,
        sourceListing.files,
        completeListing.holds,
      ).retiredTrackedFiles;
    }
    // A self-hiding ignore file may leave the config hash unchanged. A previous discovered source that still exists
    // but is no longer listed can affect resolution even when the caller keeps indexing it as an override.
    const respelledFiles = new Set(retiredTrackedFiles);
    const absenceListing = worktreeSignals
      ? gitWorktreeListing(worktreeSignals, projectRoot, opts.discovery, discoveryContext, opts.logLevel)
      : undefined;
    let filesNoLongerListed = false;
    if (sourceListing && completeListing) {
      const retiredLinkKeys = linkedPlan.retiredFiles.length
        ? new Set(linkedPlan.retiredFiles.map(fileIdentityKey))
        : undefined;
      for (const file of trackedFiles) {
        if (previousTransientFileSet.has(file) || respelledFiles.has(file) || completeListing.holds(file)) continue;
        if (retiredLinkKeys?.has(fileIdentityKey(file))) continue;
        filesNoLongerListed = true;
        break;
      }
    } else {
      const missing = await measureSourceDiscovery(() =>
        findIndexedFilesNoLongerListed({
          projectRoot,
          unsignedFiles: respelledFiles.size
            ? unsignedFiles.filter((file) => !respelledFiles.has(file))
            : unsignedFiles,
          listing: absenceListing,
          manifest,
        }),
      );
      filesNoLongerListed = !!missing.length;
    }
    if (filesNoLongerListed) {
      if (manifestReport) {
        manifestReport.reason = "gitListingChanged";
        manifestReport.reused = false;
      }
      return await buildProjectIndexWithManifestOptions(
        projectRoot,
        { ...opts, additionalFiles: [...requestedExplicitFiles, ...requestedAdditionalFiles] },
        {
          ...discoveryHelpers,
          ...(sourceListing ? { sourceListing } : {}),
          ignoreExistingManifest: true,
          publicationManifest: manifest,
          rebuildResolvedModules: true,
          ...(verifiedGitBlobs ? { verifiedGitBlobs } : {}),
          reportDiscoveryProgress: true,
          configHash: currentConfigHashResult,
        },
      );
    }
    const retireTrackedFile = (file: string): void => {
      if (!trackedFiles.delete(file)) return;
      deletedTrackedFiles.add(file);
      delete trackedEntries[file];
      manifestRequiresSanitization = true;
    };
    for (const file of [...retiredTrackedFiles, ...linkedPlan.retiredFiles]) retireTrackedFile(file);
    if (linkedPlan.retiredFiles.length) {
      // path-identity: spelling -- Record the indexed spellings that reconciliation retired.
      const retired = new Set(linkedPlan.retiredFiles);
      // path-identity: spelling -- Each rejection names the indexed spelling, also used by the candidate lists.
      const notRetired = (file: string): boolean => !retired.has(file);
      manifestDiffFiles = manifestDiffFiles.filter(notRetired);
      gitFiles = gitFiles.filter(notRetired);
      untrackedFiles = untrackedFiles.filter(notRetired);
    }
    // A transient file stays a diff candidate only while discovery lists it: Git's diff names an edited one whether a
    // rule still hides it or not.
    const projectCandidates = new Set(
      await filterIncrementalDiscoveryCandidates(
        projectRoot,
        [...manifestDiffFiles, ...gitFiles],
        trackedEntries,
        opts,
        discoveryContext,
        previousTransientFileSet,
      ),
    );
    manifestDiffFiles = manifestDiffFiles.filter((file) => projectCandidates.has(file));
    gitFiles = gitFiles.filter((file) => projectCandidates.has(file));
    if (discoveryTimings && sourceDiscoveryPerformed) {
      discoveryTimings.sourceDiscoveryMs = Math.round(sourceDiscoveryMs);
    }
    // The mapped-file lstat already answered this for regular files. Use a target stat for accepted links.
    const untrackedSignatures = await probePathSignatures(untrackedFiles, conc, presentMapped);
    const candidates = [
      ...requestedExplicitFiles,
      ...requestedAdditionalFiles,
      ...manifestDiffFiles,
      ...gitFiles,
      ...(listedFiles ?? []),
    ].filter((file) => !untrackedSignatures.has(file));
    // path-identity: spelling -- The plan probed its files under the spellings it lists.
    const isPlanned = (file: string): boolean => !!plannedStats?.get(file);
    const candidateExistence = await probePathExistence(
      candidates.filter((file) => !isPlanned(file)),
      conc,
    );
    for (const file of candidates) if (isPlanned(file)) candidateExistence.set(file, true);
    for (const [file, signature] of untrackedSignatures) candidateExistence.set(file, signature !== null);
    // A file the listing reached through a symlink resolved when it was listed.
    for (const file of linkedPlan.files) candidateExistence.set(file, true);
    const existsInCandidateSnapshot = (file: string): boolean => candidateExistence.get(file) ?? false;
    const requestedForSpellings = [...requestedExplicitFiles, ...requestedAdditionalFiles];
    const listedForSpellings = (): string[] => [
      ...gitFiles.filter(existsInCandidateSnapshot),
      ...untrackedFiles.filter(existsInCandidateSnapshot),
      ...(listedFiles?.filter(existsInCandidateSnapshot) ?? []),
      ...linkedPlan.files,
      ...manifestDiffFiles.filter(existsInCandidateSnapshot),
      ...[...trackedFiles].filter((file) => !previousTransientFileSet.has(file)),
    ];
    // A requested file that a listing holds under another spelling is that listed file (`findListedSpellings`).
    const listedSpellings =
      requestedForSpellings.length && paths.caseInsensitive
        ? findListedSpellings(listedForSpellings(), requestedForSpellings)
        : undefined;
    const respellListed = (files: readonly string[]): string[] =>
      files.map((file) => {
        const listed = listedSpellings?.get(fileIdentityKey(file));
        if (listed === undefined) return file;
        candidateExistence.set(listed, true);
        return listed;
      });
    const explicitFiles = respellListed(requestedExplicitFiles);
    const additionalFiles = respellListed(requestedAdditionalFiles);
    const overrides = [...explicitFiles, ...additionalFiles].filter(existsInCandidateSnapshot);
    // path-identity: spelling -- Both collections name the same sanitized manifest entries.
    const indexedTransients = previousTransientFiles.filter((file) => trackedFiles.has(file));
    const visibilityCandidates = [...indexedTransients];
    for (const file of overrides) {
      if (!Object.hasOwn(trackedEntries, file)) visibilityCandidates.push(file);
    }
    let undiscovered: ReadonlySet<string> | undefined;
    if (visibilityCandidates.length) {
      if (completeListing) {
        undiscovered = new Set(visibilityCandidates.filter((file) => !completeListing.holds(file)));
      } else if (absenceListing) {
        undiscovered = await findUndiscoveredFiles({
          projectRoot,
          files: visibilityCandidates,
          listing: absenceListing,
          symlinks: linkedPlan.links,
          opts,
          context: discoveryContext,
        });
      }
    }
    // path-identity: spelling -- The visibility check returns exactly the inputs it received.
    const transientFiles = overrides.filter((file) => undiscovered?.has(file));
    // path-identity: spelling -- Overrides use the listed spelling when it exists, otherwise the supplied spelling.
    const retainedTransients = new Set(transientFiles);
    let revealedTransient = false;
    for (const file of indexedTransients) {
      if (!undiscovered?.has(file)) {
        revealedTransient = true;
        continue;
      }
      if (!retainedTransients.has(file)) retireTrackedFile(file);
    }
    const files = listedFiles
      ? sortProjectFiles([...listedFiles.filter(existsInCandidateSnapshot), ...overrides])
      : sortProjectFiles([
          ...trackedFiles,
          ...overrides,
          ...manifestDiffFiles.filter(existsInCandidateSnapshot),
          ...gitFiles.filter(existsInCandidateSnapshot),
          ...untrackedFiles.filter(existsInCandidateSnapshot),
          ...linkedPlan.files,
        ]);
    // path-identity: spelling -- Reconciliation already selected one spelling per file.
    const allFiles = new Set(files);
    // A changed file is listed once as an entry of the manifest and once as a change.
    const listing = files.length === allFiles.size ? files : [...allFiles];
    const engineSelection = selectEngine(listing, opts, report);
    // path-identity: spelling -- The selection uses the spellings of the one listing.
    const isEngineFile = (file: string): boolean => !!engineSelection?.languages.has(file);
    if (resolverEnvironment.hasPythonSourceLayout) {
      const boundaryChanged =
        files.some((file) => {
          if (path.basename(file) !== PYTHON_MANIFEST) return false;
          // path-identity: spelling -- Check the manifest row under its reconciled listing spelling.
          return !trackedEntries[file];
        }) || [...deletedTrackedFiles].some((file) => path.basename(file) === PYTHON_MANIFEST);
      if (boundaryChanged) {
        return await buildProjectIndexWithManifestOptions(projectRoot, opts, {
          ...discoveryHelpers,
          ...(sourceListing ? { sourceListing } : {}),
          ignoreExistingManifest: true,
          publicationManifest: manifest,
          configHash: currentConfigHashResult,
        });
      }
    }
    setPythonResolutionFiles(allFiles);
    const observedLinks = sourceListing ?? linkedPlan.observed;
    const listedLinkFiles = sourceListing?.gitCandidates ? sourceListing.files : undefined;
    const unlistedSymlinkTargets = recordUnlistedSymlinkTargets(
      projectRoot,
      observedLinks,
      sourceListing ? listedLinkFiles : linkedPlan.files,
    );
    const changedUnlistedLinks = changedUnlistedResolutionLinks(
      projectRoot,
      unlistedSymlinkTargets,
      observedLinks?.links,
      manifest,
    );
    plan?.onSourceFiles?.(listing, !!linkedPlan.links.length);
    const fileReport = initFileReport(report);
    if (graphDelta) {
      for (const file of [...explicitFiles, ...gitFiles]) {
        if (allFiles.has(file) || graphDelta.baseline?.files[file]) graphDelta.selected.add(file);
      }
      // A rename source can have been retired from the reconciliation entries before candidates were filtered.
      for (const file of deltaGitFiles ?? []) {
        if (graphDelta.baseline?.files[file]) graphDelta.selected.add(file);
      }
      if (graphDelta.selection === "all") {
        for (const file of deletedTrackedFiles) {
          if (!allFiles.has(file)) graphDelta.sourceChanges.add(file);
        }
      }
    }
    if (fileReport) fileReport.total = allFiles.size;
    const dependentFilesOfDeletedTracked = collectDeletedTrackedFileDependents(trackedEntries, deletedTrackedFiles);
    if (allFiles.size === 0) {
      const { fingerprint } = deletedTrackedFiles.size
        ? await updateResolverConfigScope(resolverEnvironment, projectRoot, [], deletedTrackedFiles, opts)
        : resolverEnvironment;
      completeCheckProgress(0);
      const manifestWritten = await timeIndexBuildPhase({
        opts,
        timings,
        buildStartedAt: undefined,
        stepName: "index-manifest",
        activity: "Writing index manifest",
        current: 0,
        total: 0,
        fn: () =>
          writeIndexManifestSnapshot({
            projectRoot,
            opts,
            graphOptions,
            ...(fingerprint ? { resolverEnvironmentFingerprint: fingerprint } : {}),
            files: {},
            publicationId: newModulePublicationId(),
            projectEdgesDigest: EMPTY_PROJECT_EDGE_DIGEST,
            timings,
            manifestReport,
            allowEmpty: true,
            transientFiles,
            declaredContainers: new Map(),
            jsonCandidates: [],
            configHash: currentConfigHashResult,
            discoveryContext,
            symlinks: linkedPlan.links,
            unlistedSymlinkTargets,
          }),
      });
      if (graphDelta && manifestWritten) {
        graphDelta.publication = {
          kind: "replacements",
          digest: EMPTY_PROJECT_EDGE_DIGEST,
          retired: deletedTrackedFiles,
          replaced: allFiles,
          rows: new Map(),
        };
      }
      return {
        graph: { nodes: new Set(), edges: [] },
        graphAdjacency: buildGraphAdjacency({ nodes: new Set(), edges: [] }),
        modules: new Map(),
        byFile: new Map(),
        projectRoot: normalizedProjectRoot,
        exportCache: new Map(),
        scopeCache: new Map(),
        parsed: new Map(),
        ...(resolverEnvironment.pythonPackagingDigest
          ? { pythonPackagingDigest: resolverEnvironment.pythonPackagingDigest }
          : {}),
      };
    }
    const changedFiles = new Set<string>();
    // A signature is `${mtimeMs}:${size}`, plus `:${contentHash}` when strict or when no Git identity exists.
    const manifestSignatureStatPrefix = (sig: string): string => sig.split(":", 2).join(":");
    const hasStaleStat = (recordedSig: string, currentSig: string): boolean =>
      manifestSignatureStatPrefix(recordedSig) !== manifestSignatureStatPrefix(currentSig);
    // Submodule and flagged files whose content a Git or content identity proves unchanged, but whose manifest
    // `mtime:size` is out of date. An update compares only these by stat, so a stale one would send every later update
    // through a signature pass: the manifest and snapshot are rewritten with the fresh signature once. A file Git's
    // diff reports is checked whatever its stat says, so a touch there costs a signature pass but no rewrite.
    const staleSignatureFiles = new Set<string>();
    const statVerifiedFiles = new Set(hiddenChangeFiles);
    // Discovery proved a formerly caller-only file is visible now. Its unchanged row is not evidence that
    // importers still bind the same names: independent resolver scans may now find it, or find an ambiguity.
    if (revealedTransient) {
      for (const file of allFiles) changedFiles.add(file);
    }
    const markAsChanged = (file: string): void => {
      if (allFiles.has(file)) changedFiles.add(file);
    };
    const jsonCandidateCheck = await inspectJsonCandidates(projectRoot, previousJsonCandidates, buildConcurrency(opts));
    for (const file of jsonCandidateCheck.changedImporters) markAsChanged(file);
    // Git working-tree diffs are change *candidates*, not proof the indexed bytes are
    // stale. `lastCommit...WORKTREE` stays dirty across warm runs after we index the
    // dirty tree, so force-marking these files caused perpetual "Updated N files"
    // reparses even when signatures already matched the on-disk content. Keep them in
    // `allFiles` above so signature validation can decide; only skip the early snapshot
    // fast-path while candidates exist.
    const gitChangeCandidates = new Set<string>();
    for (const file of manifestDiffFiles) {
      if (existsInCandidateSnapshot(file)) gitChangeCandidates.add(file);
    }
    for (const file of gitFiles) {
      if (existsInCandidateSnapshot(file)) gitChangeCandidates.add(file);
    }
    const explicitFileSet = new Set(explicitFiles);
    const explicitFilesCoverAllFiles =
      explicitFileSet.size === allFiles.size && [...allFiles].every((file) => explicitFileSet.has(file));
    if (explicitFileSet.size && (!explicitFilesCoverAllFiles || opts.report)) {
      explicitFileSet.forEach(markAsChanged);
    }
    dependentFilesOfDeletedTracked.forEach(markAsChanged);
    if (fileReport) fileReport.changed = changedFiles.size;

    const tsconfigMatchPathByDirectory = new Map<string, Promise<MatchPathFn | undefined>>();
    const loadMatchPathForFile = (file: string): Promise<MatchPathFn | undefined> => {
      const directory = path.dirname(file);
      let matchPath = tsconfigMatchPathByDirectory.get(directory);
      if (!matchPath) {
        matchPath = loadNearestTsconfigFor(file, projectRoot, opts?.logLevel).then((tsconfig) => tsconfig.matchPath);
        tsconfigMatchPathByDirectory.set(directory, matchPath);
      }
      return matchPath;
    };
    const loadTsconfigPaths = (importer: string) =>
      loadTsconfigResolutionInputsFor(importer, projectRoot, opts?.logLevel).then((inputs) => inputs?.paths);
    const recheckSpecifierEdges = async (
      addedFiles: readonly string[],
      addedResolutionForLanguage: AddedResolutionForLanguage,
    ): Promise<string[]> => {
      const candidates = Array.from(collectSpecifierEdgeCandidates(trackedEntries, true));
      const stale = await mapLimit(candidates, conc, async (file) => {
        // path-identity: spelling -- A file can reuse edges only under the spelling selected by reconciliation.
        if (!allFiles.has(file)) return false;
        // path-identity: spelling -- Pending work uses the same reconciled spelling.
        if (changedFiles.has(file)) return false;
        // path-identity: spelling -- The candidate came from this manifest entry.
        const entry = trackedEntries[file]!;
        return specifierResolutionChanged(
          file,
          entry,
          projectRoot,
          workspaceConfig,
          graphOptions,
          opts.languageExtensions,
          loadMatchPathForFile,
          addedFiles,
          addedResolutionForLanguage,
          loadTsconfigPaths,
        );
      });
      return candidates.filter((_, index) => stale[index]);
    };

    let inputsChanged = false;
    const reuseUnchangedSnapshot = async (
      signatureOf: EngineBuildInput["signatureOf"],
    ): Promise<ProjectIndex | null> => {
      // Publish new target observations even when no specifier changes, so the next update can skip the recheck.
      if (
        inputsChanged ||
        changedFiles.size ||
        staleSignatureFiles.size ||
        deletedTrackedFiles.size ||
        manifestRequiresSanitization ||
        changedUnlistedLinks.length
      ) {
        return null;
      }
      const snapshotLoad = await tryLoadProjectIndexSnapshot(
        projectRoot,
        opts,
        manifest,
        report,
        manifestConfigSignature,
        previousFingerprint,
        isEngineFile,
      );
      if (!snapshotLoad) return null;

      const engineBuild = engineSelection
        ? await buildWithEngine({
            selection: engineSelection,
            projectRoot,
            files: listing,
            signatureOf,
            ...engineReads(projectRoot),
            opts,
            history: plan?.engineHistory,
            workspaceConfig,
          })
        : undefined;
      const inputs = await collectIndexInputs(projectRoot, {
        configs: resolverEnvironment.configInputs,
        jsonCandidates: previousJsonCandidates,
        found: [workspaceConfig?.inputs, engineBuild?.inputs],
        goFiles: goFilesAmong(listing, opts, isEngineFile),
      });
      // The signatures do not cover all that the index follows: an ignored go.work is in no listing, a text can change
      // after its signature was taken, and a file may be unreadable now.
      inputsChanged = digestIndexInputs(projectRoot, inputs, engineBuild?.texts) !== snapshotLoad.inputs;
      if (inputsChanged) return null;
      const loaded = snapshotLoad.index;
      const snapshot = engineBuild ? withEngineModules(loaded, listing, engineBuild, opts) : loaded;
      const configInputs = resolverEnvironment.configInputs;
      if (configInputs) snapshot.resolverConfigInputs = configInputs;
      snapshot.inputs = inputs;
      if (resolverEnvironment.pythonPackagingDigest)
        snapshot.pythonPackagingDigest = resolverEnvironment.pythonPackagingDigest;
      // The early Git fast path does not stat tracked files. Its persisted mtime:size
      // values can therefore be stale after a byte-identical rewrite; lifecycle must
      // re-stat until the validated path below replaces every signature.
      snapshot.manifestSignaturesFresh = false;
      if (snapshot.projectFiles === undefined) {
        const metadataDiscoveryStart = performance.now();
        snapshot.projectFiles = await discoverProjectFilesWithGitCandidates(projectRoot, {
          ...(opts?.logLevel ? { logLevel: opts.logLevel } : {}),
          ...(sourceListing?.gitCandidates !== undefined ? { knownGitCandidates: sourceListing.gitCandidates } : {}),
          ...(discoveryContext ? { discoveryContext } : {}),
        });
        if (discoveryTimings)
          discoveryTimings.metadataDiscoveryMs = Math.round(performance.now() - metadataDiscoveryStart);
      }
      if (opts?.cache) {
        snapshot.cacheMode = opts.cache;
        snapshot.cacheRootDir = cacheRoot(projectRoot, opts);
      }
      if (fileReport) {
        fileReport.parsed = engineBuild?.read.size ?? 0;
        fileReport.cached = allFiles.size - fileReport.parsed;
      }
      if (timings) timings.graphMs = 0;
      if (report) {
        const backend = snapshotLoad.analysisReport?.backend;
        if (backend) report.backend = engineBuild?.read.size ? structuredClone(backend) : backend;
        if (!report.backend) initNativeBackendReport(report);
        engineBuild?.reportFiles(report);
        snapshot.buildReport = report;
      }
      if (graphDelta) graphDelta.publication = { kind: "unchanged" };
      engineBuild?.publish(snapshot);
      return snapshot;
    };

    // The manifest/blob reconciliation above covers tracked files even when their current bytes match HEAD.
    // Untracked files have no Git content identity, so independently check their manifest metadata.
    // An already indexed untracked file (a build artifact or scratch file, for example) can reuse its snapshot
    // when its stat still matches; an unseen or changed file must pass ordinary signature validation.
    // `entry.sig` starts with `${mtimeMs}:${size}` (`fileStatSignature` in build-cache/module-cache.ts).
    const staleUntrackedFiles = await findStaleOrUnseenManifestFiles(
      untrackedFiles,
      trackedEntries,
      buildConcurrency(opts),
      untrackedSignatures,
    );
    const hasStaleOrUnseenUntrackedFile = !!staleUntrackedFiles.length;
    // Git does not see a file reached through a symlink either: a changed target leaves no Git signal at its link.
    const staleLinkedFiles = await findStaleOrUnseenManifestFiles(
      linkedPlan.files,
      trackedEntries,
      buildConcurrency(opts),
    );
    const hasStaleOrUnseenLinkedFile = !!staleLinkedFiles.length;
    const canSkipFileValidation =
      gitCoversDiscovery &&
      !sourceListing &&
      !hasStaleOrUnseenUntrackedFile &&
      !hasStaleOrUnseenLinkedFile &&
      !additionalFiles.length &&
      !gitChangeCandidates.size;
    if (canSkipFileValidation) {
      // Stat equality suffices for the legacy snapshot, not for restoring facts about untracked text.
      const unsigned = untrackedFiles.filter(isEngineFile).concat(linkedPlan.files.filter(isEngineFile));
      const signatures = unsigned.length
        ? await prepareFileSignatures({
            projectRoot,
            files: unsigned,
            gitSigMap: new Map(),
            cacheEnabled,
            signatureStrict: opts.cacheStrict,
            observedStats: untrackedSignatures,
            concurrency: conc,
          })
        : undefined;
      const snapshot = await reuseUnchangedSnapshot((file) => {
        // path-identity: spelling -- Signatures use the spellings of this listing.
        const signature = signatures?.get(file);
        // path-identity: spelling -- The listing takes the spelling of each entry that it keeps.
        return signature ?? trackedEntries[file];
      });
      if (snapshot) {
        if (timings) timings.totalMs = Math.round(performance.now() - totalStart);
        completeCheckProgress(allFiles.size);
        return snapshot;
      }
    }

    // Created below, once the changed-file set is known. Building it here would spawn a full
    // pool before the signature pass and the unchanged-snapshot early return, so a warm
    // no-change run paid for threads that never received a task.
    let workerSetup = emptyWorkerPoolSetup();
    try {
      const useGitSignatures = gitAvailable;
      const gitSigMap = useGitSignatures
        ? await getBuildGitBlobHashes(
            projectRoot,
            Array.from(allFiles),
            {
              gitAvailable,
              discoveryCache: discoveryContext.git,
              ...(opts?.logLevel ? { logLevel: opts.logLevel } : {}),
              ...(opts?.cacheStrict ? { strict: true } : {}),
            },
            verifiedGitBlobs,
          )
        : new Map<string, string>();
      const fileSignatures = await prepareFileSignatures({
        projectRoot,
        files: Array.from(allFiles),
        gitSigMap,
        cacheEnabled,
        signatureStrict: opts?.cacheStrict,
        observedStats: untrackedSignatures,
        concurrency: conc,
      });
      // Share the existing workspace-manifest pass with scope signing. An unchanged snapshot need not list either.
      let listedManifests: IndexManifestFiles | undefined;
      const getListedManifests = () => (listedManifests ??= listIndexManifestFiles(allFiles));
      const scopeManifests = createScopeInputs({
        paths,
        listedManifests: () => getListedManifests().scope,
        signatureOf: (file) => fileSignatures.get(file)?.cacheSig,
        languageExtensions: opts?.languageExtensions,
      });
      const modules = new Map<FileId, ModuleIndex>();
      const parsedMap = new Map<string, ParsedFileContext>();
      const useBloomFilters = opts?.useBloomFilters ?? true;
      const bloomFilterCache = useBloomFilters
        ? new (await import("../util/bloom-filter.js")).BloomFilterCache()
        : undefined;
      const addedFiles: string[] = [];
      // Scope manifests decide how other files resolve (`ModuleIndexHooks.scopeManifests`).
      const scopeManifestChanges: ScopeManifestChange[] = [];
      for (const file of allFiles) {
        const sigInfo = fileSignatures.get(file);
        if (!sigInfo) continue;
        const entry = trackedEntries[file];
        const hasMatchingSignature = manifestFileSignatureMatches(entry, sigInfo, opts?.cacheStrict);
        if (!entry) addedFiles.push(file);
        if (!entry || !hasMatchingSignature) {
          changedFiles.add(file);
          if (graphDelta?.selection === "all") {
            const previous = graphDelta.baseline?.files[file];
            if (!manifestFileSignatureMatches(previous, sigInfo, opts?.cacheStrict)) graphDelta.sourceChanges.add(file);
          }
          if (isScopeManifest(file)) scopeManifestChanges.push({ file, presenceChanged: !entry });
        } else if (statVerifiedFiles.has(file) && hasStaleStat(entry.sig, sigInfo.sig)) {
          staleSignatureFiles.add(file);
        }
      }
      for (const file of deletedTrackedFiles) {
        if (isScopeManifest(file)) scopeManifestChanges.push({ file, presenceChanged: true });
      }
      // Publish the fingerprint and read set for the accepted listing, not the previous manifest's listing.
      const { fingerprint: resolverEnvironmentFingerprint, configInputs: resolverConfigInputs } =
        addedFiles.length || deletedTrackedFiles.size
          ? await updateResolverConfigScope(resolverEnvironment, projectRoot, addedFiles, deletedTrackedFiles, opts)
          : resolverEnvironment;
      const reverseDeps = buildTrackedFileReverseDependencies(trackedEntries);
      // Dependents rebuilt only because a file they depend on changed: their own source may be unchanged.
      const dependentsToPrime = new Set<string>();
      // Loaded modules dropped for a rebuild: their public surface stands in for a manifest that recorded none.
      const retiredModules = new Map<string, ModuleIndex>();
      const rebuildDependent = (file: string): void => {
        const key = fileIdentityKey(file);
        const loaded = modules.get(key);
        if (loaded) {
          retiredModules.set(key, loaded);
          modules.delete(key);
          if (fileReport) {
            fileReport.cached = Math.max(0, (fileReport.cached ?? 0) - 1);
          }
        } else if (!changedFiles.has(file)) {
          dependentsToPrime.add(file);
        }
        markAsChanged(file);
      };
      // A changed file with a content surface (see public-surface.ts) can move what its importers resolved from its
      // declarations, so every transitive importer extracts again. Any other file rebuilds its importers only when its
      // public surface changed, which is known once it is extracted: see the extraction waves below.
      // Files extracted again only because a manifest that governs them changed (see below). Their declarations stand,
      // so they move no importer, even where a changed file's content surface would move every transitive importer.
      const scopeManifestRebuilds = new Set<string>();
      const invalidateCachedDependents = () => {
        const contentSurfaceFiles = new Set<string>();
        for (const file of changedFiles) {
          if (scopeManifestRebuilds.has(file)) continue;
          if (publicSurfaceKind(file, opts?.languageExtensions) === "content") contentSurfaceFiles.add(file);
        }
        for (const file of collectTrackedFileDependents(trackedEntries, contentSurfaceFiles, reverseDeps)) {
          rebuildDependent(file);
        }
      };
      // A changed scope manifest can move bindings in unchanged source files. Their snapshot modules skip the
      // signature that records the manifest, so queue those sources before reusing the modules.
      if (scopeManifestChanges.length) {
        for (const file of scopeManifests.governedFiles(scopeManifestChanges, allFiles)) {
          if (changedFiles.has(file)) continue;
          scopeManifestRebuilds.add(file);
          rebuildDependent(file);
        }
      }
      invalidateCachedDependents();
      if (fileReport) fileReport.changed = changedFiles.size;
      // path-identity: spelling -- The signatures were taken under the spellings of this listing.
      const unchangedSnapshot = await reuseUnchangedSnapshot((file) => fileSignatures.get(file));
      if (unchangedSnapshot) {
        unchangedSnapshot.manifestEntries = new Map(
          Array.from(fileSignatures, ([file, signature]) => [file, toProjectIndexManifestEntry(signature)]),
        );
        unchangedSnapshot.manifestSignaturesFresh = true;
        if (timings) timings.totalMs = Math.round(performance.now() - totalStart);
        completeCheckProgress(allFiles.size);
        return unchangedSnapshot;
      }
      // What follows updates module rows, which the files of the Rust engine do not have.
      if (engineSelection) {
        const metadataStart = performance.now();
        const projectFiles = await discoverProjectFilesWithGitCandidates(projectRoot, {
          ...(opts?.logLevel ? { logLevel: opts.logLevel } : {}),
          ...(sourceListing?.gitCandidates !== undefined ? { knownGitCandidates: sourceListing.gitCandidates } : {}),
          discoveryContext,
        });
        if (discoveryTimings) {
          const ms = Math.round(performance.now() - metadataStart);
          discoveryTimings.metadataDiscoveryMs = ms;
          recordBuildTimingStep(discoveryTimings, { name: "metadata-discovery", ms });
        }
        return await buildIndexFromFileListShared(projectRoot, listing, opts, {
          manifestMode: "read-write",
          publicationManifest: manifest,
          configHash: currentConfigHashResult,
          discoveryContext,
          ...deltaHelpers,
          ...(plan?.engineHistory ? { engineHistory: plan.engineHistory } : {}),
          projectFiles,
          transientFiles,
          symlinks: linkedPlan.links,
          reconciled: { fileSignatures, unlistedSymlinkTargets, changedUnlistedLinks, completeCheckProgress },
        });
      }
      const publicationId = newModulePublicationId();
      const rowKeys = new Map<string, string>();
      const snapshotModules = await tryLoadProjectSnapshotModules(
        projectRoot,
        opts,
        manifest,
        fileSignatures,
        report,
        previousFingerprint,
      );
      const bindsUnlistedPython = unlistedPythonBindingCheck(fileSignatures);
      const persistedBloomFilters = bloomFilterCache
        ? await tryLoadPersistedBloomFilters(projectRoot, opts, report)
        : null;
      const publishedFiles = manifest.publicationId ? manifest.files : undefined;
      for (const file of allFiles) {
        if (changedFiles.has(file)) {
          const dependentLanguage = dependentsToPrime.has(file)
            ? supportForFileWithoutHeaderSample(file, opts?.languageExtensions)?.id
            : undefined;
          if (readsSyntaxTree(dependentLanguage)) {
            const key = fileIdentityKey(file);
            const sigInfo = fileSignatures.get(file)!;
            const reusable =
              snapshotModules?.modules.get(key) ??
              (cacheEnabled
                ? loadModuleFromCache(
                    projectRoot,
                    file,
                    await moduleCacheSignatureForFile(
                      file,
                      sigInfo,
                      opts,
                      resolverEnvironmentFingerprint,
                      scopeManifests,
                    ),
                    opts,
                    undefined,
                    true,
                    publishedFiles?.[file]?.rowOwner ?? null,
                  ).mod
                : null);
            if (reusable) primeReusedFileFacts(file, reusable, opts);
          }
          continue;
        }
        const sigInfo = fileSignatures.get(file)!;
        const key = fileIdentityKey(file);
        const snapshotMod = snapshotModules?.modules.get(key);
        let cached: ModuleIndex | null | undefined = snapshotMod;
        let rowKey = snapshotModules?.rowKeyOf?.(key);
        if (!cached && cacheEnabled) {
          const cacheSig = await moduleCacheSignatureForFile(
            file,
            sigInfo,
            opts,
            resolverEnvironmentFingerprint,
            scopeManifests,
          );
          const lookup = loadModuleFromCache(
            projectRoot,
            file,
            cacheSig,
            opts,
            report,
            true,
            publishedFiles?.[file]?.rowOwner ?? null,
          );
          cached = lookup.mod;
          if (cached) rowKey = lookup.rowSig ?? undefined;
        }
        const unprovedPythonBinding = cached && !snapshotMod && bindsUnlistedPython(cached);
        if (cached && (cached.importLookupIncomplete || unprovedPythonBinding)) {
          // Its own facts still match the source. Bindings without proof must be collected again.
          primeReusedFileFacts(file, cached, opts);
          changedFiles.add(file);
        } else if (cached) {
          if (fileReport) fileReport.cached = (fileReport.cached ?? 0) + 1;
          modules.set(key, cached);
          if (rowKey !== undefined) rowKeys.set(key, rowKey);
          primeReusedFileFacts(file, cached, opts);
          if (bloomFilterCache) {
            const persistedFilter = persistedBloomFilters?.get(file, sigInfo);
            if (persistedFilter) {
              bloomFilterCache.set(file, persistedFilter);
            } else {
              const filter = await buildBloomFilterForFile(file, opts);
              if (filter) bloomFilterCache.set(file, filter);
            }
          }
        } else {
          changedFiles.add(file);
        }
      }
      invalidateCachedDependents();
      let projectFileExtractions = new Map<string, ProjectFileExtraction>();
      let projectExtractionMs = 0;
      let updateStartedAt: number | undefined;
      const initialChangedFiles = Array.from(changedFiles);
      // Preserve changed declarers before their fresh rows replace the cached name surface.
      for (const file of initialChangedFiles) {
        if (!trackedEntries[file]) continue;
        const support = supportForFileWithoutHeaderSample(file, opts?.languageExtensions);
        if (!support || !DECLARATION_RESOLVED_IMPORT_LANGUAGES.has(support.id)) continue;
        const key = fileIdentityKey(file);
        if (retiredModules.has(key)) continue;
        // path-identity: spelling -- Declarations must belong to the manifest that selected this file.
        const previous = peekCachedModule(projectRoot, file, opts, publishedFiles?.[file]?.rowOwner ?? null);
        if (previous) retiredModules.set(key, previous.mod);
      }
      // A deleted declarer leaves no fresh module. Its last cached module names what its importers can no longer
      // find there, so a binding left ambiguous by it can resolve.
      const deletedDeclarationNames = new Map<string, DeclarationNameChanges>();
      for (const file of deletedTrackedFiles) {
        const support = supportForFileWithoutHeaderSample(file, opts?.languageExtensions);
        if (!support || !DECLARATION_RESOLVED_IMPORT_LANGUAGES.has(support.id)) continue;
        // Read the deleted entry from the original, unpruned manifest.
        const previous = peekCachedModule(projectRoot, file, opts, publishedFiles?.[file]?.rowOwner ?? null);
        recordDeclarationNameChanges(
          deletedDeclarationNames,
          support,
          deletedDeclarationNameChanges(previous?.mod, support),
        );
      }
      const earlyFiles = earlyModuleFactFiles(initialChangedFiles, opts?.languageExtensions, (file) => {
        if (!Object.hasOwn(trackedEntries, file)) return false;
        const key = fileIdentityKey(file);
        if (retiredModules.has(key)) return true;
        // path-identity: spelling -- The manifest owner vouches for this exact cache slot.
        const rowOwner = publishedFiles?.[file]?.rowOwner ?? null;
        const previous = snapshotModules?.modules.get(key) ?? peekCachedModule(projectRoot, file, opts, rowOwner)?.mod;
        if (!previous) return false;
        retiredModules.set(key, previous);
        return true;
      });
      if (earlyFiles.length) {
        workerSetup = await setupWorkerPool(
          opts,
          nativeWorkerWork(initialChangedFiles, opts?.languageExtensions, fileSignatures),
        );
        installProjectFileFactsReaders(workerSetup, report);
        updateStartedAt = performance.now();
        emitIndexLifecycleProgress(opts, "start", "update", initialChangedFiles.length);
        projectFileExtractions = await extractProjectFilesBeforeResolution({
          files: earlyFiles,
          opts,
          report,
          workerSetup,
          concurrency: conc,
          projectRoot,
        });
        projectExtractionMs = performance.now() - updateStartedAt;
      }
      const preparePhpFile = installPhpProjectFileReader({
        files: allFiles,
        opts,
        workerSetup: () => workerSetup,
        report,
        projectRoot,
      });
      const reparseCachedFile = (candidate: string): void => {
        const key = fileIdentityKey(candidate);
        const loaded = modules.get(key);
        if (loaded) {
          retiredModules.set(key, loaded);
          modules.delete(key);
          if (fileReport) {
            fileReport.cached = Math.max(0, (fileReport.cached ?? 0) - 1);
          }
        }
        markAsChanged(candidate);
      };
      // A loaded module can target a deleted file that no manifest edge names, so `dependentFilesOfDeletedTracked`
      // misses its importer: the submodule a Python `from pkg import name` bound, or a namespace package directory
      // (`deletedImportTargetKeys`).
      if (deletedTrackedFiles.size) {
        const deletedKeys = deletedImportTargetKeys(deletedTrackedFiles);
        for (const file of allFiles) {
          if (changedFiles.has(file)) continue;
          const mod = modules.get(fileIdentityKey(file));
          if (!mod) continue;
          if (cachedModuleTargets(mod).some((target) => deletedKeys.has(fileIdentityKey(target)))) {
            reparseCachedFile(file);
          }
        }
      }
      // A changed path can move a specifier's target even when the importer did not change.
      const removedPaths = [...deletedTrackedFiles].filter((file) =>
        rechecksDeletedSpecifierPath(file, opts.languageExtensions),
      );
      const editedDeclarations = editedModuleDeclarations(
        initialChangedFiles.filter((file) => Object.hasOwn(trackedEntries, file)),
        projectFileExtractions,
        (file) => retiredModules.get(fileIdentityKey(file)),
        opts.languageExtensions,
      );
      const addedResolutionForLanguage =
        addedFiles.length || changedUnlistedLinks.length || removedPaths.length || editedDeclarations.length
          ? addedResolutionByLanguage(
              projectRoot,
              addedFiles,
              resolverEnvironment.cargoManifests,
              changedUnlistedLinks,
              removedPaths,
              editedDeclarations,
            )
          : undefined;
      if (addedResolutionForLanguage) {
        for (const importer of await recheckSpecifierEdges(addedFiles, addedResolutionForLanguage)) {
          reparseCachedFile(importer);
        }
      }
      if (addedResolutionForLanguage && (addedFiles.length || removedPaths.length || editedDeclarations.length)) {
        for (const importer of collectPythonPackageImporters(trackedEntries, addedFiles)) {
          if (allFiles.has(importer) && !changedFiles.has(importer)) reparseCachedFile(importer);
        }
        const loadedImporters: Array<readonly [string, ModuleIndex, readonly Edge[]]> = [];
        for (const [file, entry] of Object.entries(trackedEntries)) {
          if (!allFiles.has(file) || changedFiles.has(file)) continue;
          const mod = modules.get(fileIdentityKey(file));
          if (mod) loadedImporters.push([file, mod, entry.edges]);
        }
        const importersWithoutEdges = await importersOfAddedFilesWithoutEdges({
          importers: loadedImporters,
          addedFiles,
          addedResolutionForLanguage,
          loadTsconfigPaths,
          languageExtensions: opts?.languageExtensions,
          concurrency: conc,
        });
        for (const importer of importersWithoutEdges) reparseCachedFile(importer);
        if (addedFiles.length) {
          const implicitImporters = await implicitImportersOfAddedFiles({
            projectRoot,
            addedFiles,
            importers: () => loadedImporters.map(([file]) => file),
            languageExtensions: opts?.languageExtensions,
          });
          for (const importer of implicitImporters) {
            if (!changedFiles.has(importer)) reparseCachedFile(importer);
          }
        }
      }
      // Declaration imports resolve through the files that declare their names. A body edit changes no names and
      // never visits a cached importer. An edited, added, or deleted declarer rechecks only the bindings that name
      // what it started or stopped declaring (see `declarationImportRecheck`).
      const collectRecheckedDeclarationImporters = async (
        changesByLanguage: ReadonlyMap<string, DeclarationNameChanges>,
      ): Promise<string[]> => {
        if (!changesByLanguage.size) return [];
        const cppSupport = changesByLanguage.has("cpp") ? supportById("cpp") : undefined;
        const extensions = cppSupport ? normalizeLanguageExtensions(opts?.languageExtensions) : undefined;
        const candidates = Array.from(collectSpecifierEdgeCandidates(trackedEntries, true));
        const rechecked = await mapLimit(candidates, conc, async (candidate) => {
          if (!allFiles.has(candidate) || changedFiles.has(candidate)) return false;
          const entry = trackedEntries[candidate]!;
          // An unmapped header defaults to C without a source sample. A named module edge without an include form
          // proves that this header was indexed as C++, so use its declaration policy without opening the file.
          const hasNamedCppImport =
            cppSupport &&
            isUnmappedCHeader(candidate, extensions) &&
            entry.edges.some((edge) => !edge.includeForm && isCppNamedModuleSpecifier(edge.raw));
          const support = hasNamedCppImport
            ? cppSupport
            : supportForFileWithoutHeaderSample(candidate, opts?.languageExtensions);
          if (!support) return false;
          const changes = changesByLanguage.get(declarationLanguageGroup(support.id));
          if (!changes) return false;
          const declarationSpecifiers = entry.declarationSpecifiers;
          if (declarationSpecifiers && graphDeclarationSpecifiersChanged(declarationSpecifiers, support, changes)) {
            return true;
          }
          const mod = modules.get(fileIdentityKey(candidate));
          if (!mod) return false;
          const targetPolicy = specifierTargetPolicyFor(support.id);
          for (const binding of mod.imports) {
            const recheck = declarationImportRecheck(binding, support, changes);
            if (recheck === "none") continue;
            if (recheck === "reextract") return true;
            const packageWildcard = binding.kind === "star" && !!binding.jvmTypeWildcardName;
            const targets = await resolveSpecifierTargets(
              candidate,
              binding.from,
              support.id,
              {
                projectRoot,
                resolveNodeModules: !!graphOptions.resolveNodeModules,
                ...(graphOptions.resolutionHints ? { resolutionHints: graphOptions.resolutionHints } : {}),
                ...(opts?.languageExtensions ? { languageExtensions: opts.languageExtensions } : {}),
                ...(packageWildcard ? { jvmPackageWildcard: true } : {}),
                ...(binding.kind === "named" && binding.phpImportType ? { phpImportType: binding.phpImportType } : {}),
              },
              targetPolicy,
            );
            if (targets.files.length) return true;
          }
          return false;
        });
        return candidates.filter((_, index) => rechecked[index]);
      };
      const changedList = Array.from(changedFiles);
      // Sized by the work that remains rather than the size of the project: an incremental build
      // touching a handful of files gets a handful of threads, or none.
      if (!workerSetup.pool) {
        workerSetup = await setupWorkerPool(
          opts,
          nativeWorkerWork(changedList, opts?.languageExtensions, fileSignatures),
        );
      }
      installProjectFileFactsReaders(workerSetup, report);
      if (updateStartedAt === undefined && (changedList.length || deletedTrackedFiles.size)) {
        updateStartedAt = performance.now();
        emitIndexLifecycleProgress(opts, "start", "update", changedList.length);
      }
      if (fileReport) fileReport.changed = changedList.length;
      // Public surfaces of the files extracted in this build, by identity key. Content-surface files have none.
      const extractedFiles = new Map<string, string>();
      const freshSurfaces = new Map<string, string>();
      let processedFiles = 0;
      let plannedFiles = changedList.length;
      let parseMs = projectExtractionMs;
      // Importers that must extract again because a file in `extractedFiles` changed what an importer can cache from it:
      // its public surface differs from the one the previous build recorded in the manifest (a dropped loaded module
      // supplies it when the manifest has none), or neither is known. A file that re-exports from such a file exposes
      // different names itself, so its importers count too. Content-surface files rebuilt their importers above.
      const collectSurfaceDependents = (): string[] => {
        const surfaceChanged = new Set<string>();
        for (const [key, file] of extractedFiles) {
          const surface = freshSurfaces.get(key);
          if (surface === undefined) continue;
          const retired = retiredModules.get(key);
          const previous =
            trackedEntries[file]?.surface ??
            (retired ? publicSurfaceSignature(file, retired, projectRoot, opts?.languageExtensions) : undefined);
          if (previous !== surface) surfaceChanged.add(key);
        }
        if (!surfaceChanged.size) return [];
        propagateReexportSurfaceChanges(modules, surfaceChanged);
        return Array.from(collectDirectDependents(reverseDeps, surfaceChanged)).filter(
          (file) => allFiles.has(file) && !changedFiles.has(file),
        );
      };
      let wave = changedList;
      // A deleted declarer needs no extraction to name what it stopped declaring, so the first recheck reads it and a
      // build that only deletes files still resolves the imports that file left ambiguous.
      let pendingNameChanges = deletedDeclarationNames;
      let moduleCollectionFailed = false;
      let moduleRowsWritten = true;
      while (wave.length || pendingNameChanges.size) {
        const parseStart = performance.now();
        const unpreparedProjectFiles = wave.filter(
          (file) =>
            !projectFileExtractions.has(file) &&
            readsSyntaxTree(supportForFileWithoutHeaderSample(file, opts?.languageExtensions)?.id),
        );
        const nextExtractions = await extractProjectFilesBeforeResolution({
          files: unpreparedProjectFiles,
          opts,
          report,
          workerSetup,
          concurrency: conc,
          projectRoot,
        });
        for (const [file, extraction] of nextExtractions) projectFileExtractions.set(file, extraction);
        const fileResults = await mapLimit(wave, conc, async (file) => {
          try {
            if (fileReport) fileReport.parsed = (fileReport.parsed ?? 0) + 1;
            const support = supportForFile(file, opts?.languageExtensions);
            if (!support) return [file, unparsedModuleIndex(file)] as const;
            const modulePolicy = indexLanguagePolicyFor(support.id).module;
            const matchPath = modulePolicy?.tsconfigPaths ? await loadMatchPathForFile(file) : undefined;
            const extraction = projectFileExtractions.get(file);
            projectFileExtractions.delete(file);
            if (extraction && "error" in extraction) throw extraction.error;
            let preparedFile = extraction && "prepared" in extraction ? extraction.prepared : undefined;
            if (modulePolicy?.prepare) preparedFile = await preparePhpFile(file);
            const built = await buildIndexedModuleForFile({
              file,
              support,
              projectRoot,
              opts,
              report,
              graphOptions,
              ...(workspaceConfig ? { workspaceConfig } : {}),
              ...(matchPath ? { matchPath } : {}),
              workerSetup,
              parsedMap,
              parsedCacheMaxEntries: parsedCacheMaxEntries(opts),
              bloomFilterCache,
              fileSignatures,
              cacheEnabled,
              ...(resolverEnvironmentFingerprint !== undefined ? { resolverEnvironmentFingerprint } : {}),
              scopeManifests,
              ...(preparedFile ? { preparedFile } : {}),
            });
            return [file, built.module, built.cacheWrite] as const;
          } catch (error) {
            if (isNativeRequiredUnavailableError(error) || isNodeSqliteUnavailableError(error)) throw error;
            if (isUnsupportedParserInputError(error)) {
              return [file, createEmptyModuleIndex(file)] as const;
            }
            moduleCollectionFailed = true;
            recordFileFailure(report, file, error);
            logWithLevel(opts?.logLevel, "warn", `Warning: Failed to process file ${file}:`, error);
            return [file, failedModuleIndex(file), undefined] as const;
          } finally {
            if (opts?.onProgress) {
              opts.onProgress({
                type: "progress",
                phase: "update",
                mode: "update",
                message: `Indexed ${file}`,
                current: ++processedFiles,
                total: plannedFiles,
              });
            }
          }
        });
        const pendingIncrementalCacheWrites: PendingModuleCacheWrite[] = [];
        const nameChanges = pendingNameChanges;
        pendingNameChanges = new Map<string, DeclarationNameChanges>();
        for (const [file, mod, cacheWrite] of fileResults) {
          const key = fileIdentityKey(file);
          modules.set(key, mod);
          extractedFiles.set(key, file);
          const surface = publicSurfaceSignature(file, mod, projectRoot, opts?.languageExtensions);
          if (surface !== undefined) freshSurfaces.set(key, surface);
          const support = supportForFileWithoutHeaderSample(file, opts?.languageExtensions);
          if (support && DECLARATION_RESOLVED_IMPORT_LANGUAGES.has(support.id)) {
            const previous = retiredModules.get(key);
            // path-identity: spelling -- A replacement of a listed file may also remove old declarations.
            if (!previous && manifest.files[file]) {
              recordDeclarationNameChanges(nameChanges, support, deletedDeclarationNameChanges(undefined, support));
            }
            const changes = declarationNameChanges(previous, mod, support, projectRoot);
            if (changes) recordDeclarationNameChanges(nameChanges, support, changes);
          }
          if (cacheWrite) {
            cacheWrite.sig = publishedModuleRowKey(publicationId, cacheWrite.sig);
            rowKeys.set(key, cacheWrite.sig);
            pendingIncrementalCacheWrites.push(cacheWrite);
          } else {
            rowKeys.delete(key);
          }
        }
        if (moduleRowsWritten && pendingIncrementalCacheWrites.length) {
          moduleRowsWritten = writeModulesToCache(projectRoot, pendingIncrementalCacheWrites, opts);
        }
        parseMs += performance.now() - parseStart;
        const recheckedImporters = await collectRecheckedDeclarationImporters(nameChanges);
        wave = collectSurfaceDependents();
        if (recheckedImporters.length) wave = [...new Set([...wave, ...recheckedImporters])];
        if (!wave.length) break;
        for (const file of wave) rebuildDependent(file);
        plannedFiles += wave.length;
        if (fileReport) fileReport.changed = changedFiles.size;
        if (!workerSetup.pool) {
          const work = nativeWorkerWork(wave, opts?.languageExtensions, fileSignatures);
          if (shouldEnableNativeWorkers(opts, work.fileCount)) workerSetup = await setupWorkerPool(opts, work);
        }
      }
      if (timings && changedList.length) timings.parseMs = Math.round(parseMs);
      orderModulesByFiles(modules, allFiles);
      ensureJsonModules(modules);
      expandStarImports(modules, opts);
      // The declared-container index is rebuilt from modules already in memory, so this costs no
      // extra file reads. A container whose declaring-file set changed invalidates the consumers
      // whose cached edges name it: their content is unchanged, so signature matching alone leaves
      // them resolved against a declaration that moved, disappeared, appeared, or became ambiguous.
      const declaredContainers = declaredContainerIndexFromModules(modules.values());
      const declaredContainerConsumers = collectDeclaredContainerConsumers(
        trackedEntries,
        declaredContainerNamesChanged(manifestDeclaredContainerIndex(manifest), declaredContainers),
      );
      for (const file of declaredContainerConsumers) markAsChanged(file);
      const retainedTrackedEntries = Object.entries(trackedEntries).filter(([file]) => !deletedTrackedFiles.has(file));
      const cachedGraphEntries = resolverEnvironmentMatchesManifest
        ? new Map<string, ManifestFileEntry>(retainedTrackedEntries)
        : new Map<string, ManifestFileEntry>();
      const manifestEntries = new Map<string, ManifestFileEntry>(cachedGraphEntries);
      const baseGraph: Graph | undefined =
        cachedGraphEntries.size > 0 ? { nodes: new Set<string>(), edges: [] } : undefined;
      if (baseGraph) {
        const baseGraphEdgeTargets: string[] = [];
        for (const entry of cachedGraphEntries.values()) {
          for (const edge of entry.edges) {
            if (edge.to.type === "file") baseGraphEdgeTargets.push(edge.to.path);
          }
        }
        const baseGraphEdgeExistence = await probePathExistence(baseGraphEdgeTargets, conc);
        for (const [file, entry] of cachedGraphEntries) {
          baseGraph.nodes.add(file);
          for (const edge of entry.edges) {
            baseGraph.edges.push(edge);
            if (edge.to.type === "file" && baseGraphEdgeExistence.get(edge.to.path)) {
              baseGraph.nodes.add(edge.to.path);
            }
          }
        }
      }
      const filesList = Array.from(changedFiles);
      let edgeSources: Map<string, FileEdgeSource> | undefined;
      for (const file of filesList) {
        const key = fileIdentityKey(file);
        if (!modules.get(key)?.syntaxTreeUnavailableReason) continue;
        const support = supportForFile(file, opts?.languageExtensions);
        if (!support) continue;
        edgeSources ??= new Map();
        edgeSources.set(key, unprojectableEdgeSource(support));
      }
      const allFilesList = Array.from(allFiles);
      const workspaceManifestFiles = getListedManifests().workspace;
      const workspaceManifestsChanged = [...changedFiles, ...deletedTrackedFiles].some(
        (file) => path.basename(file) === "package.json",
      );
      const previousWorkspaceEdges =
        workspaceManifestFiles.length && snapshotModules && !workspaceManifestsChanged && !manifestRequiresSanitization
          ? await tryLoadWorkspaceManifestEdgesFromSnapshot(
              projectRoot,
              opts,
              manifest,
              report,
              manifestConfigSignature,
            )
          : null;
      const workspaceManifestEdges =
        previousWorkspaceEdges ??
        (workspaceManifestFiles.length
          ? await collectWorkspaceManifestDependencyEdges(
              projectRoot,
              workspaceManifestFiles,
              opts?.discovery,
              opts?.logLevel,
            )
          : []);
      const graphStart = performance.now();
      let writtenProjectDigest: string | undefined;
      const graph = await collectGraph(projectRoot, filesList, {
        parsed: parsedMap,
        ...(edgeSources ? { edgeSources } : {}),
        resolveNodeModules: !!graphOptions.resolveNodeModules,
        dynamicImportHeuristics: !!graphOptions.dynamicImportHeuristics,
        ...(opts?.languageExtensions ? { languageExtensions: opts.languageExtensions } : {}),
        threads: conc,
        ...(opts?.logLevel ? { logLevel: opts.logLevel } : {}),
        ...(graphOptions.resolutionHints ? { resolutionHints: graphOptions.resolutionHints } : {}),
        allFiles: allFilesList,
        fileSignatures,
        ...(workspaceManifestEdges.length ? { additionalEdges: workspaceManifestEdges } : {}),
        cachedFileEdges: cachedGraphEntries,
        ...(baseGraph ? { baseGraph } : {}),
        replaceFiles: new Set<string>(changedFiles),
        angularJsModules: modules.values(),
        onFileEdges: (file, entry) => {
          const manifestEntry = toManifestFileEntry(entry);
          if (!manifestEntry) return;
          manifestEntries.set(file, manifestEntry);
        },
        onGraphEdges: (replaced, digest) => {
          if (moduleCollectionFailed || !digest || !isProjectEdgeDigest(manifest.projectEdgesDigest)) return;
          writtenProjectDigest = digest;
          if (graphDelta) {
            graphDelta.publication = {
              kind: "replacements",
              digest,
              replaced,
              retired: deletedTrackedFiles,
              rows: manifestEntries,
            };
          }
        },
      });
      if (timings) timings.graphMs = Math.round(performance.now() - graphStart);
      for (const file of new Set([...changedFiles, ...transientFiles])) {
        const signature = fileSignatures.get(file);
        if (!signature || manifestEntries.has(file)) continue;
        manifestEntries.set(file, {
          sig: signature.sig,
          ...(signature.gitSig ? { gitSig: signature.gitSig } : {}),
          edges: [],
        });
      }
      // A Git blob match proves source bytes, not mtime. Refresh every retained
      // entry from the stat signatures computed above before declaring lifecycle
      // signatures fresh. The next build reads each entry's public surface to decide which importers to extract again:
      // an extracted file takes its new one, and a file that never recorded one gets it from its loaded module.
      let deferSnapshot = false;
      const checkRetainedScopes = snapshotModules?.sameStatScopeChange;
      for (const [file, entry] of manifestEntries) {
        const signature = fileSignatures.get(file);
        if (!signature) continue;
        const {
          gitSig: _previousGitSig,
          surface: retainedSurface,
          rowOwner: _previousOwner,
          ...entryWithoutGitSig
        } = entry;
        const key = fileIdentityKey(file);
        const rowKey = rowKeys.get(key);
        const rowOwner = rowKey === undefined ? undefined : moduleRowOwner(rowKey);
        if (checkRetainedScopes && !deferSnapshot && rowKey !== undefined && rowOwner !== publicationId) {
          deferSnapshot = scopeManifestIdentityOf(rowKey) !== scopeManifests.identity(file);
        }
        let surface = freshSurfaces.get(key);
        if (surface === undefined && publicSurfaceKind(file, opts?.languageExtensions) === "api") {
          const loaded = modules.get(key);
          surface =
            retainedSurface ??
            (loaded ? publicSurfaceSignature(file, loaded, projectRoot, opts?.languageExtensions) : undefined);
        }
        // path-identity: spelling -- The manifest keeps the build listing's spelling.
        manifestEntries.set(file, {
          ...entryWithoutGitSig,
          sig: signature.sig,
          ...(signature.gitSig ? { gitSig: signature.gitSig } : {}),
          ...(surface !== undefined ? { surface } : {}),
          ...(rowOwner !== undefined ? { rowOwner } : {}),
        });
      }
      let manifestWritten = false;
      let currentJsonCandidates: JsonCandidateRecord[] | undefined;
      if (moduleRowsWritten) {
        const jsonFiles: Array<{ file: string; module: ModuleIndex; edges: readonly Edge[] }> = [];
        for (const file of filesList) {
          const module = modules.get(fileIdentityKey(file));
          if (module) jsonFiles.push({ file, module, edges: manifestEntries.get(file)?.edges ?? [] });
        }
        const jsonCandidates = await updateJsonCandidates({
          projectRoot,
          previous: previousJsonCandidates,
          signatures: jsonCandidateCheck.signatures,
          replacedFiles: new Set([...filesList, ...deletedTrackedFiles]),
          files: jsonFiles,
          languageExtensions: opts?.languageExtensions,
          indexedFiles: modules,
          concurrency: conc,
        });
        currentJsonCandidates = jsonCandidates;
        manifestWritten = await timeIndexBuildPhase({
          opts,
          timings,
          buildStartedAt: updateStartedAt,
          stepName: "index-manifest",
          activity: "Writing index manifest",
          current: allFiles.size,
          total: allFiles.size,
          mode: "update",
          fn: () =>
            writeIndexManifestSnapshot({
              projectRoot,
              opts,
              graphOptions,
              ...(resolverEnvironmentFingerprint ? { resolverEnvironmentFingerprint } : {}),
              files: manifestEntries,
              publicationId,
              projectEdgesDigest: writtenProjectDigest,
              timings,
              manifestReport,
              transientFiles,
              declaredContainers,
              jsonCandidates,
              configHash: currentConfigHashResult,
              discoveryContext,
              symlinks: linkedPlan.links,
              unlistedSymlinkTargets,
            }),
        });
      }
      if (graphDelta && !manifestWritten) graphDelta.publication = { kind: "unknown" };
      const inputs = await collectIndexInputs(projectRoot, {
        configs: resolverConfigInputs,
        jsonCandidates: currentJsonCandidates,
        found: [workspaceConfig?.inputs],
        goFiles: goFilesAmong([...allFiles], opts, isEngineFile),
      });
      const index = await finalizeProjectIndex({
        projectRoot,
        normalizedProjectRoot,
        opts,
        timings,
        totalStart,
        graph,
        modules,
        parsedMap,
        bloomFilterCache,
        ...(sourceListing?.gitCandidates !== undefined ? { knownGitCandidates: sourceListing.gitCandidates } : {}),
        ...(discoveryContext ? { discoveryContext } : {}),
        manifestEntries: projectIndexManifestEntries(
          // `manifestEntries` (a `ManifestFileEntry`) never carries `cacheSig` -- that field
          // only lives on `FileSignature`. Overlay each entry with the `cacheSig` this build
          // actually computed (content-hash-derived for non-git files, since caching is enabled
          // whenever this path runs) so incremental writes preserve the same strong identity a
          // cold build produces, instead of leaving snapshot/bloom reuse to fall back to the
          // weak `mtime:size` `sig`.
          Array.from(manifestEntries, ([file, entry]) => {
            const cacheSig = fileSignatures.get(file)?.cacheSig;
            return [file, { ...entry, ...(cacheSig ? { cacheSig } : {}) }] as const;
          }),
        ),
        buildReport: report,
        resolverConfigInputs,
        inputs,
        pythonPackagingDigest: resolverEnvironment.pythonPackagingDigest,
      });
      // A non-strict update can retain rows from before a same-stat scope edit. Do not publish a snapshot of those
      // rows: the next build will check their ordinary keys against the current scope.
      if (manifestWritten && !deferSnapshot) {
        await timeIndexBuildPhase({
          opts,
          timings,
          buildStartedAt: updateStartedAt,
          stepName: "snapshot-write",
          activity: "Writing project snapshot",
          current: allFiles.size,
          total: allFiles.size,
          mode: "update",
          fn: () => {
            const { filesSignature, unlistedPythonBindings } = signProjectIndexSnapshot(
              index,
              manifestEntries,
              projectRoot,
              resolverConfigInputs?.signature,
            );
            return writeProjectIndexSnapshot(projectRoot, opts, index, filesSignature, unlistedPythonBindings, {
              publicationId,
              rowKeys,
              resolverEnvironmentFingerprint,
              inputs: digestIndexInputs(projectRoot, inputs),
            });
          },
        });
      }
      if (updateStartedAt !== undefined) {
        emitIndexLifecycleProgress(opts, "complete", "update", index.byFile.size, performance.now() - updateStartedAt);
      } else {
        completeCheckProgress(allFiles.size);
      }
      return index;
    } finally {
      setJvmFileFactsReader(undefined);
      setCsharpNamespaceFactsReader(undefined);
      setPhpModuleImportNamesReader(undefined);
      await teardownWorkerPool(workerSetup, report);
    }
  } finally {
    // A rebuild that never read the diff must not leave its Git process holding the project directory open.
    await worktreeDiff;
    if (cacheMode === "disk") {
      closeDiskCacheDatabase(projectRoot, opts);
      closeDuplicateUnitCacheDatabase(projectRoot, opts);
    }
  }
}

export async function buildGraphDelta(projectRoot: string, opts?: IncrementalBuildOptions): Promise<GraphDeltaReport> {
  if (!repositoryAnchorMemoActive()) {
    return runWithRepositoryAnchorMemo(() => buildGraphDelta(projectRoot, opts));
  }
  assertNativeRequiredAvailable();
  await initializeFileIdentityCaseSensitivity(projectRoot);
  let invalid = false;
  const manifestStart = opts?.report ? performance.now() : undefined;
  const manifest = await loadManifest(projectRoot, opts, opts?.report, () => {
    invalid = true;
  });
  const manifestMs = manifestStart === undefined ? undefined : Math.round(performance.now() - manifestStart);
  let selection: GraphDeltaJournal["selection"] = "all";
  if (opts?.gitBase || opts?.changedSince) selection = "range";
  else if (opts?.files !== undefined && !opts.filesAreProjectScope) selection = "files";
  const journal = new GraphDeltaJournal(invalid ? undefined : manifest, selection, manifestMs);
  const index = await runIncrementalIndexBuild(projectRoot, opts, journal);
  return journal.report(projectRoot, index.graph);
}
