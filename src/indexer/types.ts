import type { GraphAdjacencyIndex } from "../graphs/adjacency.js";
import type { GraphBuildOptions } from "../graphs/types.js";
import type { LogLevel } from "../logging.js";
import type { NativeFallbackReason } from "../native/contracts.js";
import type { ScopeIndex } from "./scope-types.js";
import type { ReferenceCandidateIndex } from "./reference-candidate-types.js";
import type { ParsedFileContext } from "./parse-context.js";
import type { Edge, FileId, Graph, ProgressUpdate, Range } from "../types.js";
import type { ProjectDiscoveryContext, ProjectFileDiscoveryOptions, ProjectFileInfo } from "../util/project-files.js";
import type { ImportBinding } from "./import-types.js";
import type { CallableIdentity } from "../languages/callable-arity.js";
import type { CsharpNamespaceFacts } from "../util/csharp-tree.js";
import type { CsharpProjectUsingFacts } from "../util/csharp-project-usings.js";
import type { JvmFileFacts } from "../util/jvm-tree.js";
import type { AngularJsFileFacts } from "../frameworks/angularjs.js";

export type { ImportBinding } from "./import-types.js";

export enum SymbolKind {
  Function = "function",
  Class = "class",
  Variable = "variable",
  Interface = "interface",
  TypeAlias = "type",
  Default = "default",
  Table = "table",
  View = "view",
  Index = "index",
  Constraint = "constraint",
  Routine = "routine",
  Resource = "resource",
  DataSource = "data",
  Module = "module",
  Output = "output",
}

export type SymbolDef = {
  file: FileId;
  localName: string;
  kind: SymbolKind;
  range: Range;
  /** Indexed callable facts; absent for symbols that are not callable. */
  callable?: CallableIdentity;
  isMember?: boolean;
  /** C# nominal type's own generic parameter count; absent for a non-generic type. */
  csharpGenericArity?: number;
  /** Direct JVM type owner for nested classifiers and Java members. */
  jvmTypeOwnerStartIndex?: number;
  /** Java member with static syntax, or an implicitly static nested classifier. */
  jvmStaticMember?: boolean;
  /** Non-public Java type or member; static imports remain package-restricted. */
  javaPackagePrivate?: boolean;
  /** A protected member remains inherited across Java packages. */
  javaProtectedMember?: boolean;
  /** C tag identity; a reference can introduce an incomplete tag if no visible tag exists. */
  cTag?: "declaration" | "forward" | "reference";
  /**
   * Swift `extension` header. It groups the extension's members under a type declared elsewhere and declares
   * no type itself, so symbol listings and handle lookups skip it while the graph keeps it as the member owner.
   */
  swiftExtensionOwner?: boolean;
  /** Generic type parameter (`<T>`, `[T any]`): it names a type variable and declares no members. */
  typeParameter?: boolean;
  docstring?: string;
  lineSpan?: number;
  complexity?: number;
};

export type ParseErrorRange = {
  startIndex: number;
  endIndex: number;
};

export type ExportEntry =
  | {
      type: "local";
      exportedAs: string;
      target: SymbolDef;
      /** Proven direct module-value assignment, distinct from an ES default export. */
      mechanism?: "cjs-module-value" | "ts-export-assignment";
    }
  | {
      type: "reexport";
      exportedAs: string;
      fromModule: string;
      moduleSpecifier?: string;
      sourceSpecifier: string;
      typeOnly?: boolean;
      /**
       * Published from an import of this module (`import { X } from "./x"; export { X }`), not by an
       * `export ... from` statement. The export clause names the import, so its token is an ordinary reference of it.
       */
      forwardsImportBinding?: boolean;
    }
  | {
      type: "namespaceReexport";
      exportedAs: string;
      fromModule: string;
      moduleSpecifier?: string;
      typeOnly?: boolean;
      /** Published from a namespace import of this module (`import * as ns from "./x"; export { ns }`). */
      forwardsImportBinding?: boolean;
    }
  | {
      type: "exportStar";
      fromModule: string;
      moduleSpecifier?: string;
      sourceSpecifier: string;
      typeOnly?: boolean;
    };

export type ModuleIndex = {
  file: FileId;
  exports: ExportEntry[];
  imports: ImportBinding[];
  locals: SymbolDef[];
  /** Own-file AngularJS registrations and references; project-wide targets are derived at graph assembly time. */
  angularJsFacts?: AngularJsFileFacts;
  /** Set only when a syntax tree and supported docstring syntax checked this module. */
  docstringsChecked?: boolean;
  /**
   * Names of containers this file declares for project-wide import resolution (currently the
   * C++20 `export module foo;` names). Cached with the module so an incremental build can
   * rebuild the declared-container index without rereading unchanged files, and invalidate the
   * consumers whose imports name a container this build changed.
   */
  declaredContainers?: string[];
  /**
   * C# only: the namespace regions and declared types of this file alone, read from its own syntax tree
   * when it is indexed. Every lookup that needs them reads them here instead of parsing the file, and a
   * lookup that depends on other files' declarations aggregates these over the index when it runs, so a
   * cached module never holds another file's declarations. Absent when the file's tree was unavailable.
   */
  csharpNamespaceFacts?: CsharpNamespaceFacts;
  /**
   * Java and Kotlin only: the package and top-level declared names of this file alone. Package lookups
   * read them here instead of parsing the file, and project-wide lookups combine them across files.
   * `incomplete` marks a tree with unread declarations or a bounded package-head parse when the whole
   * file could not be projected. Absent when neither produced facts.
   */
  jvmFacts?: JvmFileFacts;
  /** PHP only: own-file qualified declarations and namespace prefixes, plus an identity marking incomplete facts. */
  phpDeclarationNames?: string[];
  /** Outermost Tree-sitter ERROR/MISSING ranges. */
  parseErrorRanges?: ParseErrorRange[];
  /**
   * How native tree-sitter handled this file when it was indexed: `used` when native query results produced the
   * module, `skipped` when native fell back (for example `sourceTooLarge`). Absent for files native does not parse,
   * such as graph-only languages. Cached with the module so the analysis summary describes every indexed file,
   * not only the files the current build parsed.
   */
  nativeOutcome?: "used" | "skipped";
  /**
   * Set only when part of this file was not indexed: its syntax tree could not be built, the imports of its source or of
   * an embedded block (a Vue or Svelte style or template block) could not be extracted, a lookup over other project files
   * could not read one of them (`importLookupIncomplete`), or processing the file failed.
   * The module then came from the extractions that worked, or is empty. Cached with the module, like `nativeOutcome`, so
   * the analysis summary keeps counting the file as parser-degraded after a build reuses it from the module cache or
   * the project snapshot, when that build's report no longer records the degradation.
   */
  parserDegraded?: boolean;
  /**
   * Set when this file's syntax tree cannot be projected because it exceeds the native node or depth limit.
   * The value is that native message, with no path. A later query or warm build reuses it for the same content
   * instead of projecting the file again. Absent when the tree was projected or the failure was not this limit.
   */
  syntaxTreeUnavailableReason?: string;
  /**
   * SHA-256 of the raw UTF-8 source the projection-limit fact was recorded for, including the non-script
   * parts of Vue and Svelte files.
   */
  syntaxTreeUnavailableFingerprint?: string;
  /**
   * Set, together with `parserDegraded`, when a lookup over other project files could not read one of them, so an
   * import of this file may have stayed unresolved only because of it (a C# alias or static using whose type lookup
   * found a C# file of the project unreadable, or a Java or Kotlin named import that a package file with no usable
   * syntax tree may declare). That file can read again without this file changing, and no signature or manifest edge
   * tracks it when no module covers it, such as a file that discovery ignores. A build therefore extracts this module
   * again instead of reusing it.
   */
  importLookupIncomplete?: boolean;
};

export type ResolvedExport = { kind: "resolved"; def: SymbolDef } | { kind: "namespace"; file: FileId };

/**
 * In-memory structural model for one project snapshot.
 *
 * Build this once with `buildProjectIndex()` or an incremental variant, then
 * reuse it across graph, navigation, review, impact, and agent-tool calls that
 * should agree on the same repo state.
 */
export type ProjectIndexManifestEntry = {
  sig: string;
  gitSig?: string;
  /**
   * Content-identity signature (`FileSignature.cacheSig`), when it was available at signature
   * computation time. Stronger than `sig` alone: unlike the cheap `mtime:size` fast path used
   * when `cacheStrict` is off, this is git- or content-hash-derived and does not falsely match
   * a changed file whose mtime and size happen to be restored to their prior values.
   */
  cacheSig?: string;
};

export type SqlNavigationCache = {
  sourceByFile: Map<FileId, string>;
  factsByFile: Map<FileId, import("../sql/types.js").SqlStatementFact[]>;
  definitionLookup?: {
    exact: Map<string, SymbolDef[]>;
    basename: Map<string, SymbolDef[]>;
  };
};
export type CachedAnalysisSummary = {
  mode: "semantic";
  backend: "native" | "unknown";
  parserDegradedFiles: number;
  nativeFilesUsed: number;
  nativeFilesFellBack: number;
  label: string;
};

/**
 * The TypeScript config files a cached build's resolution read or looked for, as absolute paths in `normalizePath`
 * spelling: each governing config, every file it extends, and the `extends` targets that did not exist. A session that
 * cannot recompute the resolver environment (`computeResolverEnvironmentFingerprint`) compares these files' signatures
 * to learn that an edit to any of them, whatever it extends, changed what the index resolved. `signature` digests the
 * read set (each read file's project-relative path and content, each absent file's path) so that a project snapshot is
 * signed by the configs it was resolved with; it is empty until the read set is recorded.
 */
export type ResolverConfigInputs = { readFiles: string[]; absentFiles: string[]; signature: string };

export type ProjectIndex = {
  graph: Graph;
  graphAdjacency?: GraphAdjacencyIndex;
  modules: Map<FileId, ModuleIndex>;
  byFile: Map<FileId, ModuleIndex>;
  projectRoot?: string;
  languageExtensions?: LanguageExtensionMap;
  /**
   * `resolveExport` results: uncut, non-ambiguous answers can be reused by any walk; cycle-dependent
   * and ambiguous root answers are reused only for the same top-level lookup. Keys are internal,
   * and the cache is emptied between lookups once it holds a fixed number of entries.
   */
  exportCache: Map<string, ResolvedExport | null>;
  scopeCache: Map<string, ScopeIndex>;
  parsed?: Map<string, ParsedFileContext> | undefined;
  bloomFilters?: import("../util/bloom-filter.js").BloomFilterCache;
  projectFiles?: ProjectFileInfo[];
  /** Literal global Using items declared by individual project/props files, never resolved across files here. */
  csharpProjectUsings?: CsharpProjectUsingFacts[];
  referenceCandidates?: ReferenceCandidateIndex;
  sqlNavigation?: SqlNavigationCache;
  manifestEntries?: Map<FileId, ProjectIndexManifestEntry>;
  /** True only when manifest signatures were observed during the current index build. */
  manifestSignaturesFresh?: boolean;
  cacheMode?: BuildOptions["cache"];
  buildReport?: BuildReport;
  analysis?: CachedAnalysisSummary;
  cacheRootDir?: string;
  /** Internal identity for disk artifacts derived from this exact reusable snapshot. */
  projectSnapshotIdentity?: string;
  /** Internal: the config files the resolver environment read, set by builds that cache (see `ResolverConfigInputs`). */
  resolverConfigInputs?: ResolverConfigInputs;
};

/**
 * Options for full index construction.
 *
 * For deterministic agent packs, the most common choices are optional `discovery` globs
 * and a `report` object when the caller wants timings/backend diagnostics alongside the
 * resulting index.
 */
export type LanguageExtensionMap = import("../languages.js").LanguageExtensionMap;

export type CacheLocation = string;

export type BuildOptions = {
  onProgress?: ((progress: ProgressUpdate) => void) | undefined;
  threads?: number;
  cache?: "off" | "memory" | "disk";
  /**
   * Highest-precedence disk-cache anchor; also settable via `CODEGRAPH_CACHE_DIR`. Like an
   * absolute `cacheLocation`, this is an anchor, not the final cache directory: the resolved
   * cache lives in a namespaced subdirectory underneath it.
   */
  cacheDir?: string;
  /**
   * Disk-cache anchor when `cacheDir`/`CODEGRAPH_CACHE_DIR` are unset: `"project"` anchors at
   * `projectRoot`, `"user"` anchors at the platform user cache directory, `"repo"` (or omitted)
   * searches ancestor directories for repository metadata and falls back to `projectRoot`. Any
   * other value is treated as an absolute anchor directory (like `cacheDir`), not a final cache
   * path: the resolved cache lives in a namespaced subdirectory under the anchor.
   */
  cacheLocation?: CacheLocation;
  /** @internal Resolve repository metadata as if this build's lifecycle manifest already existed. */
  cachePendingManifest?: boolean;
  cacheStrict?: boolean;
  useBloomFilters?: boolean;
  graph?: GraphBuildOptions;
  cacheVerify?: boolean;
  report?: BuildReport;
  parsedCacheMaxEntries?: number;
  logLevel?: LogLevel;
  keepParsed?: boolean;
  /** Force native worker pool on/off. When unset, workers auto-enable at NATIVE_WORKER_AUTO_FILE_THRESHOLD. */
  useNativeWorkers?: boolean;
  /** Override native extraction worker count. Automatic sizing uses parse work and reserves CPU capacity. */
  nativeThreads?: number;
  discovery?: ProjectFileDiscoveryOptions;
  /**
   * @internal Origin, from `performance.now()`, for progress elapsed reporting. Callers that
   * discover files before the build set it so the completion event measures the whole
   * operation the user waited on rather than file processing alone.
   */
  progressStartedAt?: number;
  languageExtensions?: LanguageExtensionMap;
};

/**
 * Options for manifest-backed incremental indexing.
 *
 * `gitHead` accepts normal revisions plus the `WORKTREE`, `STAGED`, and `INDEX`
 * sentinels used by review agents analyzing uncommitted changes.
 */
export type IncrementalBuildOptions = BuildOptions & {
  files?: string[];
  /** @internal Union these files into full discovery without treating them as caller-selected changes. */
  additionalFiles?: string[];
  /** @internal Treat `files` as the current project scope, not as caller-selected changed files. */
  filesAreProjectScope?: boolean;
  /** @internal Share facts with file planning in the same operation; never retain across calls. */
  discoveryContext?: ProjectDiscoveryContext;
  /**
   * @internal Called when the update changes the project in a way that no signature, Git diff or caller names. It
   * discovered the project again instead of trusting the manifest's file list, because the discovery configuration
   * changed (an ignore file, a Git exclude file, or a root project manifest such as `package.json`) or Git no longer
   * lists an indexed file; it dropped a file that an earlier update indexed because a caller named it although
   * discovery does not list it; or it extracted again files below a manifest that decides how they resolve
   * (`composer.json`, `go.mod`, `go.work`, a Maven or Gradle build file) because that manifest changed, and neither
   * their own change nor the caller names them. A caller that reports what the update changed cannot list the edges
   * that moved.
   */
  onUnnamedChange?: () => void;
  /** @internal Manifest identity associated with precomputed reconciliation. */
  reconciledManifestUpdatedAt?: number;
  /** @internal Reuse working-tree reconciliation already performed for `files`. */
  reconciledWorkingTreeDiffFiles?: string[];
  /** @internal Reuse untracked-file reconciliation already performed for `files`. */
  reconciledUntrackedFiles?: string[];
  /** @internal Reuse the manifest paths retired for a case-only rename during reconciliation of `files`. */
  reconciledRetiredTrackedFiles?: string[];
  /** @internal Reuse the submodule and flagged files, verified by stat, that reconciliation of `files` found. */
  reconciledHiddenChangeFiles?: string[];
  changedSince?: string;
  gitBase?: string;
  gitHead?: string;
};

export type CacheReport = {
  mode: "off" | "memory" | "disk";
  hits: number;
  misses: number;
};

export type BuildTimingStep = {
  name: string;
  ms: number;
};

export type BuildTimingReport = {
  totalMs?: number;
  manifestMs?: number;
  sourceDiscoveryMs?: number;
  metadataDiscoveryMs?: number;
  /** Git candidate listing; absent when discovery did not ask Git. */
  gitListMs?: number;
  /** Filesystem glob scan used when Git listing is unavailable. */
  filesystemScanMs?: number;
  /** Git signatures plus per-file cache probes before parse. */
  cacheProbeMs?: number;
  parseMs?: number;
  graphMs?: number;
  writeManifestMs?: number;
  /**
   * Named step durations for diagnosis. Coarse fields above remain the stable summary.
   * Manifest writes keep `index-manifest` as the overall total and also emit `git-head`,
   * `config-hash`, `manifest-transform`, `manifest-write`, and `cache-prune`.
   * Incremental preambles emit `file-identity`, `clear-resolution-caches`, `load-manifest`,
   * and `diff-build-options` so work before a delegated rebuild is attributable.
   * Metadata discovery emits `metadata-discovery` when finalize has to discover project
   * files itself; that step is recorded beside, not inside, `finalize`.
   */
  steps?: BuildTimingStep[];
};

export type BuildFileReport = {
  total: number;
  changed?: number;
  cached?: number;
  parsed?: number;
  failed?: number;
  errors?: Array<{ file: string; message: string }>;
};

export type ManifestReport = {
  used: boolean;
  reused: boolean;
  reason?: string;
  mismatches?: number;
  missing?: number;
  optionsMismatch?: string[];
  configHashError?: string;
  corruptions?: Array<{ artifact: string; reason: string }>;
};

export type NativeBackendFallbackReason = NativeFallbackReason;

export type NativeBackendLanguageReport = {
  filesSeen: number;
  filesUsed: number;
  filesFellBack: number;
  fallbackReasons: Record<NativeBackendFallbackReason, number>;
  normalizedQueryKinds?: string[];
  skippedQueryKinds?: string[];
};

export type NativeBackendReport = {
  available: boolean;
  enabled: boolean;
  supportedLanguageIds: string[];
  filesUsed: number;
  filesFellBack: number;
  fallbackReasons: Record<NativeBackendFallbackReason, number>;
  byLanguage: Record<string, NativeBackendLanguageReport>;
  errors: Array<{
    file: string;
    languageId: string;
    reason: NativeBackendFallbackReason;
    message: string;
  }>;
  loadError?: string;
};

export type ParserBackendDegradationReport = {
  total: number;
  byLanguage: Record<string, number>;
  files: Array<{
    file: string;
    languageId: string;
    nativeFallbackReason?: NativeBackendFallbackReason;
    nativeError?: string;
    jsError?: string;
  }>;
};

export type BackendReport = {
  native: NativeBackendReport;
  parser?: ParserBackendDegradationReport;
};

export type WorkerPoolReport = {
  enabled: boolean;
  threads: number;
  tasksSubmitted: number;
  tasksFailed: number;
  /** Files whose JavaScript or TypeScript module record the workers built, so the main thread only finished it. */
  moduleRecords?: number;
  startupError?: string;
  errors?: Array<{ file: string; message: string }>;
  totalWorkerMs?: number;
  wallClockMs?: number;
};

export type QueryIndexDiagnostics = {
  sidecarState: "hit" | "created" | "updated" | "rebuilt" | "unavailable" | "writer-busy" | "rebuilt-corrupt";
  filesRead: number;
  filesAdded: number;
  filesUpdated: number;
  filesDeleted: number;
  fileCandidates: number;
  chunkCandidates: number;
  openMs: number;
  updateMs: number;
  candidateMs: number;
  scoringMs: number;
  /** Files dropped from an otherwise successful preparation batch; see workerPool preparation. */
  filesSkipped?: number;
  fallbackReason?: string;
};

export type BuildReport = {
  timings: BuildTimingReport;
  cache?: CacheReport;
  files?: BuildFileReport;
  manifest?: ManifestReport;
  backend?: BackendReport;
  workerPool?: WorkerPoolReport;
  queryIndex?: QueryIndexDiagnostics;
};

export type GraphDeltaReport = {
  changedFiles: string[];
  added: Edge[];
  removed: Edge[];
  /**
   * Present, and `true`, when this delta cannot be applied incrementally; reload the full graph. The update that built
   * it discovered the project again (the discovery configuration changed, as when an ignore file, a Git exclude file or
   * a root project manifest such as `package.json` changed, or Git stopped listing an indexed file), dropped a file
   * that an earlier update indexed because a caller named it although discovery does not list it, or resolved again
   * files it does not name because a nested `composer.json`, `go.mod`, `go.work`, or Maven or Gradle build file changed.
   * Edges of files outside `changedFiles` may differ, and no list of added and removed edges can say which, so `added`
   * and `removed` are empty and `changedFiles` holds only the files the update named. Every other delta omits the field.
   */
  requiresFullGraph?: true;
};

/** Stable symbol handle suitable for storing in review packets and resolving later. */
export type SymbolHandle = string;

/** Lightweight symbol listing item returned by `listSymbols()`. */
export type SymbolListItem = {
  id: SymbolHandle;
  file: FileId;
  name: string;
  kind: SymbolKind | "import" | "namespaceImport";
  range?: Range;
  docstring?: string;
};

/** Export-oriented view of the indexed public API surface. */
export type ApiSurface = Array<{
  file: FileId;
  exports: Array<{
    name: string;
    kind: string;
    exportedAs: string;
    target?: { file: FileId; name: string };
  }>;
}>;

/** Local exports with no captured declaration docstring. Re-exports have no local declaration. */
export type UndocumentedApiSymbol = {
  file: FileId;
  name: string;
  exportedAs: string;
  kind: SymbolKind;
  range: Range;
};

/** Only declarations whose documentation could be checked are listed in symbols. */
export type UndocumentedApiSurface = {
  symbols: UndocumentedApiSymbol[];
  coverage: { state: "complete" | "partial"; uncheckedFiles?: FileId[] };
};

export type GoToRequest = { file: FileId; line: number; column: number };

export type ResolutionProvenance = {
  backend?: "native" | "heuristic";
  resolution?: "exact" | "import" | "import-star" | "namespace" | "reexport" | "php-qualified" | "member-access";
  confidence?: "high" | "medium" | "low";
};

export type GoToResult =
  | {
      status: "ok";
      definition: SymbolDef;
      via?: {
        importedFrom?: string | undefined;
        exportedName?: string | undefined;
      };
      provenance?: ResolutionProvenance;
    }
  | { status: "not_found"; reason: string };

export type ImportBindingRole = "imported" | "local";

export type ReferenceCoverageReason =
  | "parser_degraded"
  | "unresolved_import"
  | "strategy_unavailable"
  | "name_equivalence_unavailable"
  | "unindexed_trait"
  | "parse_error"
  | "truncated";

export type ReferenceCoverage = {
  scope: "indexed_candidates";
  state: "complete" | "partial";
  reasons?: ReferenceCoverageReason[];
  affectedFiles?: FileId[];
};

export type Reference = {
  file: FileId;
  range: Range;
  context?: string;
  via?: {
    import?: ImportBinding;
    namespaceMember?: string;
    reexport?: true;
    importBinding?: ImportBindingRole;
  };
  /**
   * Resolution provenance for this specific reference, populated only when the
   * reference was verified through a goto-style lookup (e.g. member-access
   * receiver resolution) rather than an exact scope/import binding. Absent
   * means the reference came from an exact scope or import-binding match.
   */
  provenance?: ResolutionProvenance;
};

export type FindReferencesResult =
  | {
      status: "ok";
      definition: SymbolDef;
      references: Reference[];
      provenance?: ResolutionProvenance;
      referenceCoverage: ReferenceCoverage;
    }
  | { status: "not_found"; reason: string };
