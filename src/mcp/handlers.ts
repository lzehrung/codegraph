import fs from "node:fs/promises";
import path from "node:path";
import { buildCodegraphArtifactWithSession } from "../agent/artifact.js";
import type { CodegraphArtifactBuildResult } from "../agent/artifact.js";
import { explainTargetReferencesWithSession, resolveCodegraphTargetWithSession } from "../agent/explain.js";
import type {
  AgentExplanation,
  AgentExplanationReference,
  AgentExplanationReferenceCoverage,
} from "../agent/explain.js";
import { getCodegraphFileViewWithSession, type AgentFileViewResponse } from "../agent/file-view.js";
import { exploreCodegraphWithSession, type AgentExploreResponse } from "../agent/explore.js";
import { orientCodegraphWithSession, type AgentOrientBudget, type AgentOrientResponse } from "../agent/orient.js";
import { getCodegraphPacketWithSession, type AgentPacketResponse } from "../agent/packet.js";
import { searchCodegraphWithSession } from "../agent/search.js";
import type { AgentSearchMode, AgentSearchResponse } from "../agent/search.js";
import { workspaceSymbolsWithSession, type WorkspaceSymbolsResponse } from "../agent/workspace-symbols.js";
import {
  findImplementationsWithSession,
  findSubtypesWithSession,
  findSupertypesWithSession,
  type ImplementationsResponse,
  type TypeHierarchyResponse,
} from "../agent/type-hierarchy.js";
import { findCalleesWithSession, findCallersWithSession, type CallHierarchyResponse } from "../agent/call-hierarchy.js";
import { previewRenameWithSession, type RenamePreviewResponse } from "../agent/rename-preview.js";
import { buildRefactorPlanWithSession, type RefactorPlanResponse } from "../agent/refactor-plan.js";
import { parseAgentSymbolHandle } from "../agent/handles.js";
import { requireSemanticSymbol, resolveSemanticSymbol } from "../agent/semantic-symbols.js";
import { getDependencies, getReverseDependencies, getShortestPath, type DependencyNode } from "../graphs/queries.js";
import { findReferences, goToDefinition } from "../indexer/navigation.js";
import { parseQualifiedSymbolPath } from "../indexer/symbols.js";
import { resolveProjectCacheLocation } from "../indexer/build-cache/location.js";
import { analyzeImpactFromDiff, type CompactImpactReport } from "../impact/index.js";
import { DEFAULT_BOUNDED_IMPACT_BUDGETS } from "../impact/budgets.js";
import { buildReviewReport, type ReviewDepth } from "../review.js";
import { collectReviewChanges } from "../review/changes.js";
import { boundReviewReportForTransport, type ReviewOptions, type ReviewReportForTransport } from "../review/types.js";
import { SQLITE_ARTIFACT_FILE_SIGNATURES_METADATA_KEY, queryGraphSqliteRaw, type RawSqlResult } from "../sqlite.js";
import type { SqliteArtifactFileSignature } from "../sqlite/types.js";
import { boundList, countOmitted } from "../presentation/bounds.js";
import { isPlainRecord } from "../util/guards.js";
import { fileIdentityKey, isOutsideRelativePath, toProjectDisplayPath } from "../util/paths.js";
import { isMissingPathError } from "../util/errors.js";
import {
  assertNoPrebuiltSessionWithBuildOptions,
  checkSessionFreshness,
  createAgentSession,
  listAgentSessionFiles,
  withRefreshListing,
} from "../agent/session.js";
import { mapLimit } from "../util/concurrency.js";
import { assertRealPathCandidateWithinRoot, resolveProjectFile } from "../util/confined-file.js";
import type { AgentFreshnessResult, AgentProjectSnapshot, AgentSession } from "../agent/session.js";
import { runWithScannedFreshness, runWithWatchedFreshness } from "../agent/watched-freshness.js";
import { SymbolKind } from "../indexer/types.js";
import { DEFAULT_WORKSPACE_SYMBOL_LIMIT, MAX_WORKSPACE_SYMBOL_LIMIT } from "../indexer/workspace-symbols.js";
import type { BuildOptions, FindReferencesResult, GoToResult } from "../indexer/types.js";
import { mapReferenceCoverageFiles } from "../indexer/reference-context.js";
import {
  assertMcpSqliteQueryResourceBounded,
  DEFAULT_SQLITE_BYTE_LIMIT,
  normalizeSqliteRowLimit,
} from "./sqlite-guard.js";
import {
  DEFAULT_CALL_HIERARCHY_LIMIT,
  MAX_CALL_HIERARCHY_LIMIT,
  DEFAULT_MCP_COLLECTION_LIMIT,
  DEFAULT_MCP_DEPENDENCY_DEPTH,
  DEFAULT_TYPE_HIERARCHY_LIMIT,
  MAX_TYPE_HIERARCHY_LIMIT,
  MAX_MCP_COLLECTION_LIMIT,
} from "./tools.js";
import { type CodegraphRuntimeIdentity } from "../runtime-identity.js";
import { assertWritableDirectoryRealPathWithinRoot, resolveArtifactSqlitePathCandidate } from "./security.js";
import { assertMcpWatchMs, createWatchController } from "./project-watcher.js";
import {
  assertMcpIndexWait,
  createMcpBuildProgress,
  createMcpIndexReadiness,
  DEFAULT_MCP_INDEX_WAIT_MS,
  exploreNeeds,
  McpIndexBuildingError,
  searchNeeds,
  type McpBuildProgress,
  type McpFollowUpNeeds,
  type McpIndexNeed,
  type McpIndexReadiness,
} from "./index-readiness.js";

/** `"off"` skips warmup, leaving the first tool call to pay for discovery and building. */
export type CodegraphMcpWarmupMode = "off" | "base" | "symbols";

export type CodegraphMcpHandlerOptions = {
  root: string;
  artifactPath?: string;
  readOnly?: boolean;
  session?: AgentSession;
  buildOptions?: BuildOptions;
  /** Load project/user configuration when creating a session. Defaults to true; ignored with a supplied session. */
  useConfig?: boolean;
};

export type CodegraphMcpServerOptions = CodegraphMcpHandlerOptions & {
  /**
   * Defaults to `"base"` when Codegraph creates the session itself; defaults to `"off"`
   * when `session` is supplied explicitly. Pass `"off"` to always start lazily. `"base"` builds the project
   * index, the symbol graph, and the search index in the background, `"symbols"` also the detailed symbol graph.
   * The server answers `initialize` and `tools/list` at once, whichever mode runs.
   */
  warmup?: CodegraphMcpWarmupMode;
  /**
   * Watches the project for file changes and refreshes the index in the background. Defaults to `true` when
   * Codegraph creates the session itself; has no effect when `session` is supplied. Pass `false` to leave
   * freshness to the check that every tool call runs.
   */
  watch?: boolean;
  /** Milliseconds of quiet after the last file event before a background refresh starts. Defaults to 500. */
  watchDebounceMs?: number;
  /** Minimum milliseconds between background refresh starts. Defaults to 5 seconds. */
  watchMinRefreshIntervalMs?: number;
  /**
   * Pauses the watcher after this many milliseconds without a tool call; the next call resumes it. Use 0 to
   * never pause. Defaults to 30 minutes.
   */
  watchIdleMs?: number;
  host?: string;
  port?: number;
  /** Stdio-only idle exit timeout in ms. Use 0 to disable. Defaults to 30 minutes. */
  idleTimeoutMs?: number;
  /** HTTP session idle eviction timeout in ms. Use 0 to disable. Defaults to 30 minutes. */
  httpSessionIdleMs?: number;
  /** Maximum concurrent legacy HTTP MCP sessions. Defaults to 32. */
  httpSessionMaxCount?: number;
  /** How often to scan for idle HTTP sessions in ms. Defaults to 60 seconds. */
  httpSessionEvictionIntervalMs?: number;
  /** Maximum concurrent tool calls per MCP protocol session. Defaults to 4. */
  mcpToolConcurrency?: number;
  /** Maximum time to receive an HTTP MCP request body in ms. Defaults to 30 seconds. */
  httpBodyTimeoutMs?: number;
  /** Maximum time to execute one MCP tool call in ms. Use 0 to disable. Defaults to 5 minutes. */
  mcpToolTimeoutMs?: number;
  /**
   * Longest time in ms that `search`, `explore`, `orient`, `get_file` with `includeGraphContext`, `review`, `packet_get`,
   * `workspace_symbols`, and `impact` wait for an index build that is running. Past it, the call answers `{ "status": "index_building" }`
   * with the build's progress and a retry hint instead of blocking until the client gives up; the build continues,
   * and a retry waits for what is left of it. Every other tool waits without a limit. Use 0 to wait without a limit
   * in these eight as well. Defaults to 15 seconds, well below the 30 seconds that MCP clients commonly allow for a
   * request, because a call also runs its own work once its builds end.
   */
  mcpIndexWaitMs?: number;
  onHttpListen?: ((info: CodegraphMcpHttpServerInfo) => void) | undefined;
  runtimeIdentity?: CodegraphRuntimeIdentity;
};

export type CodegraphMcpHttpServerInfo = {
  host: string;
  port: number;
  url: string;
};

export type CodegraphMcpFreshResult<T extends object> = T & { freshness: AgentFreshnessResult };

type McpToolExecutionOptions = {
  signal?: AbortSignal | undefined;
};

/**
 * Truncation metadata for a capped collection response, per finding #44:
 * lets a machine caller tell a complete result apart from a capped prefix.
 */
export type McpTruncationMeta = {
  limit: number;
  totalSeen: number;
  truncated: boolean;
  omitted: number;
};

type McpDependenciesResponse = CodegraphMcpFreshResult<
  McpTruncationMeta & { dependencies: Array<{ file: string; depth: number }> }
>;
type McpReverseDependenciesResponse = CodegraphMcpFreshResult<
  McpTruncationMeta & { reverseDependencies: Array<{ file: string; depth: number }> }
>;
type CodegraphMcpHandlerDefinitions = {
  search: (request: {
    query: string;
    mode?: AgentSearchMode | undefined;
    from?: string | undefined;
    depth?: number | undefined;
    limit?: number | undefined;
  }) => Promise<CodegraphMcpFreshResult<AgentSearchResponse>>;
  workspace_symbols: (request: {
    query: string;
    kinds?: SymbolKind[] | undefined;
    exportedOnly?: boolean | undefined;
    includeImports?: boolean | undefined;
    fileGlob?: string | undefined;
    limit?: number | undefined;
  }) => Promise<WorkspaceSymbolsResponse>;
  rename_preview: (request: {
    handle: string;
    newName: string;
    includeComments?: boolean | undefined;
    includeStrings?: boolean | undefined;
    includeFilenames?: boolean | undefined;
    maxEdits?: number | undefined;
  }) => Promise<RenamePreviewResponse>;
  refactor_plan: (request: {
    handle: string;
    renameTo?: string | undefined;
    maxReferences?: number | undefined;
    maxCallers?: number | undefined;
    maxHierarchy?: number | undefined;
    includeSource?: boolean | undefined;
  }) => Promise<RefactorPlanResponse>;
  calls: (request: {
    direction: "callers" | "callees";
    handle: string;
    depth?: number | undefined;
    limit?: number | undefined;
    includeHeuristic?: boolean | undefined;
    includeCallerContexts?: boolean | undefined;
  }) => Promise<CallHierarchyResponse>;
  type_hierarchy: (request: {
    direction: "supertypes" | "subtypes";
    handle: string;
    depth?: number | undefined;
    limit?: number | undefined;
  }) => Promise<TypeHierarchyResponse>;
  file_deps: (request: {
    direction: "deps" | "rdeps";
    file: string;
    depth?: number | undefined;
    limit?: number | undefined;
  }) => Promise<
    CodegraphMcpFreshResult<
      McpTruncationMeta & {
        dependencies?: Array<{ file: string; depth: number }>;
        reverseDependencies?: Array<{ file: string; depth: number }>;
      }
    >
  >;
  callers: (request: {
    handle: string;
    depth?: number | undefined;
    limit?: number | undefined;
    includeHeuristic?: boolean | undefined;
    includeCallerContexts?: boolean | undefined;
  }) => Promise<CallHierarchyResponse>;
  callees: (request: {
    handle: string;
    depth?: number | undefined;
    limit?: number | undefined;
    includeHeuristic?: boolean | undefined;
  }) => Promise<CallHierarchyResponse>;
  supertypes: (request: {
    handle: string;
    depth?: number | undefined;
    limit?: number | undefined;
  }) => Promise<TypeHierarchyResponse>;
  subtypes: (request: {
    handle: string;
    depth?: number | undefined;
    limit?: number | undefined;
  }) => Promise<TypeHierarchyResponse>;
  implementations: (request: { handle: string; limit?: number | undefined }) => Promise<ImplementationsResponse>;
  explore: (request: {
    query: string;
    limit?: number | undefined;
    maxPackets?: number | undefined;
    maxPaths?: number | undefined;
    includeSource?: boolean | undefined;
  }) => Promise<CodegraphMcpFreshResult<AgentExploreResponse>>;
  orient: (request: {
    includeRoots?: string[] | undefined;
    budget?: AgentOrientBudget | undefined;
  }) => Promise<CodegraphMcpFreshResult<AgentOrientResponse>>;
  packet_get: (request: {
    target: string;
    maxSymbols?: number | undefined;
    maxSnippets?: number | undefined;
    maxDuplicates?: number | undefined;
  }) => Promise<CodegraphMcpFreshResult<AgentPacketResponse>>;
  get_file: (request: {
    file: string;
    offset?: number | undefined;
    limit?: number | undefined;
    maxBytes?: number | undefined;
    includeGraphContext?: boolean | undefined;
    allowSensitive?: boolean | undefined;
  }) => Promise<CodegraphMcpFreshResult<AgentFileViewResponse>>;
  get_symbol: (request: { handle: string }) => Promise<CodegraphMcpFreshResult<AgentExplanation["target"]>>;
  goto: (
    request: { handle: string } | { file: string; line: number; column: number },
  ) => Promise<CodegraphMcpFreshResult<GoToResult>>;
  refs: (
    request:
      | { handle: string; limit?: number | undefined }
      | { file: string; line: number; column: number; limit?: number | undefined },
  ) => Promise<
    CodegraphMcpFreshResult<
      McpTruncationMeta & {
        references: AgentExplanationReference[];
        referenceCoverage?: AgentExplanationReferenceCoverage;
      }
    >
  >;
  deps: (request: {
    file: string;
    depth?: number | undefined;
    limit?: number | undefined;
  }) => Promise<McpDependenciesResponse>;
  rdeps: (request: {
    file: string;
    depth?: number | undefined;
    limit?: number | undefined;
  }) => Promise<McpReverseDependenciesResponse>;
  path: (request: { from: string; to: string }) => Promise<CodegraphMcpFreshResult<{ path: string[] | null }>>;
  impact: (request: { base: string; head: string }) => Promise<CodegraphMcpFreshResult<CompactImpactReport>>;
  review: (request: {
    base: string;
    head: string;
    reviewDepth?: ReviewDepth | undefined;
  }) => Promise<CodegraphMcpFreshResult<ReviewReportForTransport>>;
  refresh_index: (request: { warmup?: CodegraphMcpWarmupMode | undefined }) => Promise<{
    refreshed: true;
    warmup: CodegraphMcpWarmupMode;
  }>;
  query_sqlite: (
    request: {
      query: string;
      params?: Array<string | number | null> | undefined;
      limit?: number | undefined;
    },
    options?: McpToolExecutionOptions,
  ) => Promise<CodegraphMcpFreshResult<RawSqlResult>>;
  artifact_build: (request: {
    outDir?: string | undefined;
    sqlite?: boolean | undefined;
    graphJson?: boolean | undefined;
    report?: boolean | undefined;
    questions?: boolean | undefined;
    force?: boolean | undefined;
  }) => Promise<CodegraphMcpFreshResult<CodegraphArtifactBuildResult>>;
};

type WithAbortSignal<T extends { query_sqlite: unknown }> = {
  [K in Exclude<keyof T, "query_sqlite">]: T[K] extends (request: infer Request) => Promise<infer Result>
    ? (request: Request, signal?: AbortSignal) => Promise<Result>
    : never;
} & Pick<T, "query_sqlite">;

export type CodegraphMcpHandlers = WithAbortSignal<CodegraphMcpHandlerDefinitions> & {
  dispose(): void;
};

type McpHandlerFamily<Keys extends keyof CodegraphMcpHandlers> = Pick<CodegraphMcpHandlers, Keys>;

type McpDependencyRequest = {
  file: string;
  depth?: number | undefined;
  limit?: number | undefined;
};

type McpDependencyEntry = {
  file: string;
  depth: number;
};

type McpDependencyCollection = McpTruncationMeta & {
  entries: McpDependencyEntry[];
};

const MAX_MCP_FRESHNESS_CHANGED_FILES = 25;
const MAX_MCP_FRESHNESS_RETRIES = 3;
const SQLITE_ARTIFACT_STAT_CONCURRENCY = 64;

function assertMcpSessionOptions(options: CodegraphMcpHandlerOptions): void {
  assertNoPrebuiltSessionWithBuildOptions(options, "MCP server options");
}

function createCodegraphMcpSession(
  options: CodegraphMcpHandlerOptions,
  root: string,
  buildProgress?: McpBuildProgress,
): AgentSession {
  assertMcpSessionOptions(options);
  if (options.session) return options.session;
  // A session that Codegraph creates reports its builds to `buildProgress` as well as to the caller's own callback, so
  // that a tool call that outwaits its budget can say what the build is doing.
  const onProgress = options.buildOptions?.onProgress;
  const buildOptions: BuildOptions | undefined = buildProgress
    ? {
        ...options.buildOptions,
        onProgress: (update) => {
          buildProgress.record(update);
          onProgress?.(update);
        },
      }
    : options.buildOptions;
  return createAgentSession({
    root,
    ...(options.useConfig !== undefined ? { useConfig: options.useConfig } : {}),
    ...(buildOptions ? { buildOptions } : {}),
    freshness: { policy: "auto" },
  });
}

/**
 * Where sessions with either engine write their disk cache, for the watcher to ignore. A setting that cannot be resolved
 * fails the session's own first use of the cache with the same error, so the watcher has nothing to ignore until then.
 */
function resolveWatchedCacheDirectory(root: string, buildOptions: BuildOptions | undefined): string | undefined {
  try {
    return resolveProjectCacheLocation(root, buildOptions).path;
  } catch {
    return undefined;
  }
}

function resolveStartupWarmupMode(
  warmup: CodegraphMcpWarmupMode | undefined,
  sessionProvidedExplicitly: boolean,
): CodegraphMcpWarmupMode {
  // An explicitly supplied session signals the caller already manages its lifecycle (tests,
  // multi-server sharing); only warm it when they ask. A session Codegraph creates itself -
  // the plain `codegraph mcp serve` / library-default path - warms by default so the first
  // real tool call is not the one paying for cold discovery and building.
  return warmup ?? (sessionProvidedExplicitly ? "off" : "base");
}

/** What `refresh_index` rebuilds before it answers: nothing, the project index, or also the detailed symbol graph. */
function rebuildSession(
  session: AgentSession,
  mode: CodegraphMcpWarmupMode,
): Promise<AgentProjectSnapshot> | undefined {
  if (mode === "off") return undefined;
  if (mode === "symbols") return session.loadProject();
  return session.loadProject({ symbolGraph: "skip" });
}

/**
 * What the startup warmup loads in the background: the project index, the symbol graph that hybrid searches read, and
 * the search index; `"symbols"` also the detailed symbol graph.
 */
function warmupNeeds(mode: CodegraphMcpWarmupMode): McpIndexNeed[] {
  if (mode === "off") return [];
  if (mode === "symbols") return ["symbolGraph", "queryIndex", "detailedGraph"];
  return ["symbolGraph", "queryIndex"];
}

/**
 * Makes `search`, `explore`, `orient`, `workspace_symbols`, `impact`, `get_file` with `includeGraphContext`, and
 * `packet_get` wait for the session loads they read, within the server's budget, before their handler runs. `review`
 * waits in its own handler, which asks git first. Every other handler is left as it is and waits for the index without
 * a limit.
 */
function withIndexBudget(
  handlers: CodegraphMcpHandlers,
  readiness: Pick<McpIndexReadiness, "waitFor">,
  session: AgentSession,
): CodegraphMcpHandlers {
  const budgeted =
    <Request, Result>(
      tool: string,
      handler: (request: Request, signal?: AbortSignal) => Promise<Result>,
      needsOf: (request: Request) => readonly McpIndexNeed[] | undefined,
      followUpOf?: (request: Request) => McpFollowUpNeeds | undefined,
    ) =>
    async (request: Request, signal?: AbortSignal): Promise<Result> => {
      const needs = needsOf(request);
      if (needs) await readiness.waitFor(tool, needs, signal, followUpOf?.(request));
      return await handler(request, signal);
    };
  return {
    ...handlers,
    search: budgeted("search", handlers.search, searchNeeds),
    explore: budgeted("explore", handlers.explore, exploreNeeds),
    orient: budgeted("orient", handlers.orient, () => ["index"]),
    workspace_symbols: budgeted("workspace_symbols", handlers.workspace_symbols, () => ["index"]),
    impact: budgeted("impact", handlers.impact, () => ["index"]),
    // Only a graph context reads the index; the bytes of a file come from disk.
    get_file: budgeted("get_file", handlers.get_file, (request) =>
      request.includeGraphContext ? ["index"] : undefined,
    ),
    // A `review:` target builds its own report from git and reads no session build. Any other target reads the detailed
    // symbol graph, and also the duplicate analysis of its duplicate context, except a SQL object, which has none, and
    // a target that does not resolve, which fails at once. What the target resolves to is known once the detailed
    // symbol graph is loaded, so that decision follows it.
    packet_get: budgeted(
      "packet_get",
      handlers.packet_get,
      (request) => (request.target.startsWith("review:") ? [] : ["detailedGraph"]),
      (request) =>
        request.target.startsWith("review:")
          ? undefined
          : async () => {
              const { kind } = await resolveCodegraphTargetWithSession(session, { target: request.target });
              return kind === "sql_object" || kind === "not_found" ? [] : ["duplicates"];
            },
    ),
  };
}

/**
 * Reports every tool call to the watcher, so its idle timer counts calls and a paused watcher resumes on the
 * next one. This wraps the handler set instead of `checkMcpFreshness` because tools such as `workspace_symbols`,
 * `calls`, and `get_file` reach the session's freshness check through their own `*WithSession` helpers. For the same
 * reason the wrapper runs every tool that reads the index under `runWithWatchedFreshness`: a change that the watcher
 * reports during a call that it answered without a scan runs the call once more, with the scan. `artifact_build`
 * writes and runs once, so its check always scans; `refresh_index` rebuilds without a check.
 */
function withToolActivity(
  handlers: CodegraphMcpHandlers,
  noteActivity: () => void,
  session: AgentSession,
): CodegraphMcpHandlers {
  return new Proxy(handlers, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function" || property === "dispose") return value;
      if (property === "refresh_index") {
        return (...args: unknown[]): unknown => {
          noteActivity();
          return Reflect.apply(value, target, args);
        };
      }
      return async (...args: unknown[]): Promise<unknown> => {
        noteActivity();
        const run = async (): Promise<unknown> => {
          const result: unknown = Reflect.apply(value, target, args);
          return await result;
        };
        if (property === "artifact_build") return await runWithScannedFreshness(session, run);
        return await runWithWatchedFreshness(session, run, {
          signal: abortSignalOf(args),
          // Past `mcpIndexWaitMs` the call answers `index_building`; running it again would only wait as long again.
          rerunAfterError: (error) => !(error instanceof McpIndexBuildingError),
        });
      };
    },
  });
}

/** A tool call's abort signal: the second argument of most handlers, or the `signal` of `query_sqlite`'s options. */
function abortSignalOf(args: readonly unknown[]): AbortSignal | undefined {
  for (const arg of args) {
    if (arg instanceof AbortSignal) return arg;
    if (isPlainRecord(arg) && arg.signal instanceof AbortSignal) return arg.signal;
  }
  return undefined;
}

export type CodegraphMcpResources = {
  canRetireEarly: () => boolean;
  handlers: CodegraphMcpHandlers;
  session: AgentSession;
  /**
   * Stops the file watcher and cancels its timers. Safe to call twice; does nothing without a watcher. The promise
   * settles once a background refresh that was running, and every read of the file list that had started, have ended.
   * Await it before `session.invalidate()`: until then they keep writing the cache and the session's file signatures.
   */
  closeWatcher: () => Promise<void>;
  /**
   * Starts the startup warmup in the background, once. A server calls it when its transport is ready to serve, so that
   * a failed listen or start never begins a build. Without a call, the first tool call that needs the index starts the
   * build instead.
   */
  startWarmup: () => void;
  /**
   * Settles when no load that the server started runs, at once when none was started, and never rejects: a warmup
   * failure is logged. That covers the loads of the startup warmup and of the wait of every budgeted call, including a
   * call that stopped waiting and a load that ran beside one that failed. Await it, with `closeWatcher`, before
   * `session.invalidate()`: the loads keep writing the cache until they end.
   */
  buildsSettled: () => Promise<void>;
};

type CodegraphMcpHandlerSet = {
  canRetireEarly: () => boolean;
  handlers: CodegraphMcpHandlers;
  /** Runs `operation` in its turn of the lock that `refresh_index`, `artifact_build`, and the SQLite rebuild take. */
  runExclusive: <T>(operation: () => Promise<T>) => Promise<T>;
};

/**
 * Creates the session, its handlers, and the file watcher. It builds nothing: the index builds in the background once
 * `startWarmup` runs, or at the first tool call that needs it. `search`, `explore`, `orient`, `get_file` with
 * `includeGraphContext`, `review`, `packet_get`, `workspace_symbols`, and `impact` wait for the loads they read within
 * `mcpIndexWaitMs`; see `index-readiness.ts`. Every other handler waits for the index without a limit.
 */
export function createCodegraphMcpResources(
  options: CodegraphMcpServerOptions,
  track?: (work: Promise<unknown>) => void,
): CodegraphMcpResources {
  const root = path.resolve(options.root);
  const sessionProvidedExplicitly = options.session !== undefined;
  const {
    warmup,
    host,
    port,
    onHttpListen,
    watch,
    watchDebounceMs,
    watchMinRefreshIntervalMs,
    watchIdleMs,
    mcpIndexWaitMs,
    ...handlerOptions
  } = options;
  void host;
  void port;
  void onHttpListen;
  assertMcpWatchMs("watchDebounceMs", watchDebounceMs);
  assertMcpWatchMs("watchMinRefreshIntervalMs", watchMinRefreshIntervalMs);
  assertMcpWatchMs("watchIdleMs", watchIdleMs);
  const indexWaitMs = assertMcpIndexWait(mcpIndexWaitMs ?? DEFAULT_MCP_INDEX_WAIT_MS);
  const buildProgress = createMcpBuildProgress();
  const session = createCodegraphMcpSession(options, root, buildProgress);
  const readiness = createMcpIndexReadiness(session, {
    waitMs: indexWaitMs,
    warmup: warmupNeeds(resolveStartupWarmupMode(warmup, sessionProvidedExplicitly)),
    progress: buildProgress,
    track,
  });
  const { handlers, runExclusive, canRetireEarly } = createCodegraphMcpHandlersForSession(
    { ...handlerOptions, root },
    session,
    readiness,
  );
  // Only a session that Codegraph created is watched; a caller that passes its own session manages freshness.
  // Lazy startup (`warmup: "off"`) stays lazy: the watches open on the first tool call.
  const watcher =
    sessionProvidedExplicitly || watch === false
      ? undefined
      : createWatchController(session, {
          root,
          runExclusive(operation) {
            const refresh = runExclusive(operation);
            track?.(refresh);
            return refresh;
          },
          cacheDirectory: resolveWatchedCacheDirectory(root, options.buildOptions),
          debounceMs: watchDebounceMs,
          minRefreshIntervalMs: watchMinRefreshIntervalMs,
          idleMs: watchIdleMs,
          startPaused: warmup === "off",
        });
  return {
    handlers: watcher ? withToolActivity(handlers, watcher.noteActivity, session) : handlers,
    session,
    closeWatcher: () => watcher?.close() ?? Promise.resolve(),
    startWarmup: () => {
      readiness.startWarmup();
      // A busy startup is not an idle session. Keep watching edits until all warmup loads have settled.
      if (watcher && warmup !== "off") void watcher.deferIdleUntil(readiness.buildsSettled());
    },
    buildsSettled: readiness.buildsSettled,
    canRetireEarly,
  };
}

export function createCodegraphMcpHandlers(options: CodegraphMcpHandlerOptions): CodegraphMcpHandlers {
  const root = path.resolve(options.root);
  const session = createCodegraphMcpSession(options, root);
  return createCodegraphMcpHandlersForSession(options, session).handlers;
}

function createCodegraphMcpHandlersForSession(
  options: CodegraphMcpHandlerOptions,
  session: AgentSession,
  // The budget of the eight tools that wait within `mcpIndexWaitMs`. Without it the handlers build what they need
  // themselves and wait for as long as that takes.
  readiness?: Pick<McpIndexReadiness, "waitFor">,
): CodegraphMcpHandlerSet {
  const root = path.resolve(options.root);
  const readOnly = options.readOnly ?? true;
  const realRoot = fs.realpath(root);
  const configuredSqlitePath = options.artifactPath
    ? resolveArtifactSqlitePathCandidate(root, options.artifactPath)
    : undefined;
  const configuredSqliteOutDir = configuredSqlitePath ? path.dirname(configuredSqlitePath) : undefined;
  const configuredSqliteCanRefresh = options.artifactPath ? !/\.(sqlite|db)$/i.test(options.artifactPath) : false;
  let sqlitePath = configuredSqlitePath;
  let sqliteOutDir = configuredSqliteOutDir;
  let sqliteCanRefresh = configuredSqliteCanRefresh;
  let refreshPromise: Promise<void> | undefined;
  let refreshEpoch = 0;

  // One turn at a time for everything that rebuilds the session's index or writes artifacts: `refresh_index`,
  // `artifact_build`, the SQLite rebuild for `query_sqlite`, and the watcher's background refresh. Two of them in
  // flight would leave the file signatures of whichever build ended last, whatever snapshot the session serves.
  let artifactWritePromise: Promise<void> | undefined;
  const withArtifactWriteLock = async <T>(operation: () => Promise<T>): Promise<T> => {
    const previous = artifactWritePromise;
    const complete = Promise.withResolvers<void>();
    artifactWritePromise = complete.promise;
    try {
      if (previous) await previous.catch(() => undefined);
      return await operation();
    } finally {
      complete.resolve();
      if (artifactWritePromise === complete.promise) artifactWritePromise = undefined;
    }
  };
  const relative = (file: string): string => toProjectDisplayPath(root, file);
  const boundedLimit = (limit: number | undefined, fallback: number, max: number): number => {
    if (typeof limit !== "number" || !Number.isFinite(limit)) return fallback;
    return Math.min(max, Math.max(0, Math.floor(limit)));
  };
  const staleFreshness = (files: readonly string[], reason: string): AgentFreshnessResult => {
    const changedFiles = [...files].sort();
    const boundedChangedFiles = changedFiles.slice(0, MAX_MCP_FRESHNESS_CHANGED_FILES);
    return {
      state: "stale",
      changedFiles: boundedChangedFiles,
      changedFileCount: changedFiles.length,
      omittedChangedFileCount: countOmitted(changedFiles.length, boundedChangedFiles.length),
      reason,
    };
  };
  const withFreshness = async <T extends object>(
    run: () => Promise<T>,
  ): Promise<T & { freshness: AgentFreshnessResult }> => {
    for (let attempt = 0; attempt < MAX_MCP_FRESHNESS_RETRIES; attempt += 1) {
      if (refreshPromise) await refreshPromise;
      const epoch = refreshEpoch;
      const result = await withRefreshListing(session, async () => {
        const freshness = await checkSessionFreshness(session);
        return { ...(await run()), freshness };
      });
      if (epoch === refreshEpoch && !refreshPromise) return result;
    }
    throw new Error("Workspace refresh changed repeatedly while serving the request; retry after refresh completes.");
  };
  const formatSqliteFreshnessError = (freshness: AgentFreshnessResult): string => {
    if (freshness.state === "fresh") return "SQLite artifact freshness check unexpectedly failed.";
    let action = "run artifact_build";
    if (readOnly) {
      action = "rebuild the artifact with write access enabled";
    }
    if (freshness.state === "unchecked") {
      // A manual session records no file signatures, so it can neither prove the artifact is
      // current nor build a SQLite artifact that carries freshness metadata.
      return `SQLite artifact may be stale, and this session cannot check or rebuild it: ${freshness.reason}. Rebuild the artifact from a session whose freshness policy is "check" or "auto" (for example \`codegraph artifact --sqlite\`), then query again.`;
    }
    const reason = freshness.state === "stale" ? freshness.reason : "workspace changed after artifact build";
    const changed = freshness.changedFiles.length ? ` Changed files: ${freshness.changedFiles.join(", ")}.` : "";
    const omitted =
      freshness.state === "stale" && freshness.omittedChangedFileCount
        ? ` Omitted changed files: ${freshness.omittedChangedFileCount}.`
        : "";
    if (freshness.state === "stale") {
      action = `run refresh_index, then ${action}`;
    }
    return `SQLite artifact is stale; ${action} before query_sqlite. ${reason}.${changed}${omitted}`;
  };
  const canRefreshSqliteArtifact = (): boolean => {
    if (!sqlitePath || !sqliteOutDir || readOnly || !sqliteCanRefresh) return false;
    return path.basename(sqlitePath) === "codegraph.sqlite";
  };
  const rebuildSqliteArtifactForQuery = async (): Promise<void> =>
    await withArtifactWriteLock(async () => {
      if (!sqliteOutDir) throw new Error("SQLite artifact output directory is unavailable.");
      const outDir = await assertWritableDirectoryRealPathWithinRoot(
        await realRoot,
        root,
        sqliteOutDir,
        "Artifact output directory",
      );
      const result = await buildCodegraphArtifactWithSession(session, {
        root,
        outDir,
        filterOutDir: outDir,
        sqlite: true,
        force: true,
      });
      const sqliteArtifact = result.artifacts.sqlite;
      if (!sqliteArtifact) throw new Error("SQLite artifact refresh did not produce a SQLite file.");
      sqlitePath = path.join(result.outDir, sqliteArtifact);
      sqliteOutDir = result.outDir;
    });
  const refreshSqliteArtifactForQuery = async (
    freshness: AgentFreshnessResult,
    refreshOptions?: { allowStaleRebuild?: boolean },
  ): Promise<AgentFreshnessResult> => {
    if (freshness.state === "fresh") return freshness;
    if ((freshness.state === "stale" || freshness.state === "unchecked") && !refreshOptions?.allowStaleRebuild) {
      throw new Error(formatSqliteFreshnessError(freshness));
    }
    if (!canRefreshSqliteArtifact()) throw new Error(formatSqliteFreshnessError(freshness));
    await rebuildSqliteArtifactForQuery();
    return { state: "refreshed", changedFiles: freshness.state === "unchecked" ? [] : freshness.changedFiles };
  };
  const readSqliteArtifactSignatures = async (
    realSqlitePath: string,
  ): Promise<SqliteArtifactFileSignature[] | null> => {
    const result = await queryGraphSqliteRaw(
      realSqlitePath,
      "SELECT value FROM graph_metadata WHERE key = ?;",
      [SQLITE_ARTIFACT_FILE_SIGNATURES_METADATA_KEY],
      { maxRows: 1 },
    );
    const rawValue = result.rows[0]?.[0];
    if (typeof rawValue !== "string") return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawValue);
    } catch {
      return null;
    }
    if (!Array.isArray(parsed)) return null;
    const signatures: SqliteArtifactFileSignature[] = [];
    for (const value of parsed) {
      if (!isPlainRecord(value)) continue;
      if (typeof value.path !== "string") continue;
      if (typeof value.size !== "number" || typeof value.mtimeMs !== "number") continue;
      signatures.push({ path: value.path, size: value.size, mtimeMs: value.mtimeMs });
    }
    return signatures;
  };
  const isFileInsideDirectory = (file: string, directory: string): boolean => {
    const relativeFile = path.relative(directory, file);
    if (!relativeFile) return true;
    return !isOutsideRelativePath(relativeFile);
  };
  const collectCurrentSqliteArtifactSignatures = async (): Promise<Map<string, SqliteArtifactFileSignature>> => {
    const outputDirectories: string[] = [];
    if (sqliteOutDir) {
      outputDirectories.push(sqliteOutDir);
      const lexicalOutDir = path.resolve(root, path.relative(await realRoot, sqliteOutDir));
      outputDirectories.push(lexicalOutDir);
    }
    let discoveredFiles: string[];
    if (session.discoverFiles) {
      discoveredFiles = await session.discoverFiles();
    } else if (options.session) {
      throw new Error("MCP session does not expose live file discovery for SQLite freshness.");
    } else {
      discoveredFiles = await listAgentSessionFiles({
        root,
        ...(options.buildOptions ? { buildOptions: options.buildOptions } : {}),
      });
    }
    const currentFiles = discoveredFiles.filter(
      (file) => !outputDirectories.some((directory) => isFileInsideDirectory(file, directory)),
    );
    const signatures = new Map<string, SqliteArtifactFileSignature>();
    await mapLimit(currentFiles, SQLITE_ARTIFACT_STAT_CONCURRENCY, async (file) => {
      try {
        const stat = await fs.stat(file);
        if (!stat.isFile()) return;
        signatures.set(relative(file), { path: file, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch (error) {
        if (isMissingPathError(error)) {
          return;
        }
        throw error;
      }
    });
    return signatures;
  };
  const checkSqliteArtifactFreshness = async (realSqlitePath: string): Promise<AgentFreshnessResult> => {
    const storedSignatures = await readSqliteArtifactSignatures(realSqlitePath);
    if (!storedSignatures) return staleFreshness([], "SQLite artifact has no freshness baseline");
    const storedByFile = new Map<string, SqliteArtifactFileSignature>();
    for (const signature of storedSignatures) {
      storedByFile.set(relative(signature.path), signature);
    }
    const currentByFile = await collectCurrentSqliteArtifactSignatures();
    const changedFiles: string[] = [];
    for (const [file, currentSignature] of currentByFile.entries()) {
      const storedSignature = storedByFile.get(file);
      if (!storedSignature) {
        changedFiles.push(file);
        continue;
      }
      if (storedSignature.size !== currentSignature.size || storedSignature.mtimeMs !== currentSignature.mtimeMs) {
        changedFiles.push(file);
      }
    }
    for (const file of storedByFile.keys()) {
      if (currentByFile.has(file)) continue;
      changedFiles.push(file);
    }
    if (!changedFiles.length) return { state: "fresh" };
    return staleFreshness(changedFiles, "SQLite artifact is older than files on disk");
  };

  const collectMcpDependencyEntries = async (
    request: McpDependencyRequest,
    collectEntries: (
      graph: AgentProjectSnapshot["fileGraph"],
      file: string,
      options: { depth?: number; limit: number },
    ) => DependencyNode[],
  ): Promise<McpDependencyCollection> => {
    const snapshot = await session.loadProject({ symbolGraph: "skip" });
    const limit = boundedLimit(request.limit, DEFAULT_MCP_COLLECTION_LIMIT, MAX_MCP_COLLECTION_LIMIT);
    const queryOptions = {
      depth: request.depth ?? DEFAULT_MCP_DEPENDENCY_DEPTH,
      // Probe one entry past the display limit so `truncated` is exact
      // rather than a `results.length === limit` heuristic (which cannot
      // tell "exactly limit reachable files" apart from "more exist"),
      // without re-walking the whole reachable graph for an exact total -
      // see finding #44.
      limit: limit + 1,
    };
    const resolvedSymbol = resolveSemanticSymbol(snapshot, request.file);
    let targetFile: string;
    if (resolvedSymbol) {
      targetFile = resolvedSymbol.def.file;
    } else if (parseAgentSymbolHandle(request.file) || parseQualifiedSymbolPath(request.file)) {
      targetFile = requireSemanticSymbol(snapshot, request.file).def.file;
    } else {
      targetFile = await resolveProjectFile(await realRoot, root, request.file);
    }
    const collected = collectEntries(snapshot.fileGraph, targetFile, queryOptions);
    const { items, omitted } = boundList(collected, limit);
    const entries = items.map((dependency) => ({
      file: relative(dependency.file),
      depth: dependency.depth,
    }));
    return {
      entries,
      limit,
      totalSeen: collected.length,
      truncated: Boolean(omitted),
      omitted,
    };
  };
  const calls = async (request: {
    direction: "callers" | "callees";
    handle: string;
    depth?: number | undefined;
    limit?: number | undefined;
    includeHeuristic?: boolean | undefined;
    includeCallerContexts?: boolean | undefined;
  }): Promise<CallHierarchyResponse> => {
    const findCalls = request.direction === "callers" ? findCallersWithSession : findCalleesWithSession;
    return await findCalls(session, {
      root,
      handle: request.handle,
      ...(request.depth !== undefined ? { depth: request.depth } : {}),
      limit: boundedLimit(request.limit, DEFAULT_CALL_HIERARCHY_LIMIT, MAX_CALL_HIERARCHY_LIMIT),
      ...(request.includeHeuristic !== undefined ? { includeHeuristic: request.includeHeuristic } : {}),
      ...(request.includeCallerContexts !== undefined ? { includeCallerContexts: request.includeCallerContexts } : {}),
    });
  };
  const typeHierarchy = async (request: {
    direction: "supertypes" | "subtypes";
    handle: string;
    depth?: number | undefined;
    limit?: number | undefined;
  }): Promise<TypeHierarchyResponse> => {
    const findTypes = request.direction === "supertypes" ? findSupertypesWithSession : findSubtypesWithSession;
    return await findTypes(session, {
      root,
      handle: request.handle,
      ...(request.depth !== undefined ? { depth: request.depth } : {}),
      limit: boundedLimit(request.limit, DEFAULT_TYPE_HIERARCHY_LIMIT, MAX_TYPE_HIERARCHY_LIMIT),
    });
  };
  const boundedReferencesFromResult = (
    result: FindReferencesResult,
    limit: number,
  ): McpTruncationMeta & {
    references: AgentExplanationReference[];
    referenceCoverage?: AgentExplanationReferenceCoverage;
  } => {
    if (result.status !== "ok") {
      return { references: [], limit, totalSeen: 0, truncated: false, omitted: 0 };
    }
    const { items, omitted } = boundList(result.references, limit);
    const references = items.map((reference) => ({
      file: relative(reference.file),
      range: reference.range,
      ...(reference.via?.importBinding ? { importBinding: reference.via.importBinding } : {}),
    }));
    const referenceCoverage = result.referenceCoverage
      ? mapReferenceCoverageFiles(result.referenceCoverage, relative)
      : undefined;
    return {
      references,
      limit,
      totalSeen: result.references.length,
      truncated: Boolean(omitted),
      omitted,
      ...(referenceCoverage ? { referenceCoverage } : {}),
    };
  };
  const fileDeps = async (request: {
    direction: "deps" | "rdeps";
    file: string;
    depth?: number | undefined;
    limit?: number | undefined;
  }) =>
    await withFreshness(async () => {
      const { entries, ...meta } = await collectMcpDependencyEntries(
        request,
        request.direction === "deps" ? getDependencies : getReverseDependencies,
      );
      return request.direction === "deps"
        ? { dependencies: entries, ...meta }
        : { reverseDependencies: entries, ...meta };
    });

  const searchHandlers: McpHandlerFamily<
    | "search"
    | "workspace_symbols"
    | "rename_preview"
    | "refactor_plan"
    | "calls"
    | "type_hierarchy"
    | "file_deps"
    | "callers"
    | "callees"
    | "supertypes"
    | "subtypes"
    | "implementations"
  > = {
    search: async (request) =>
      await withFreshness(
        async () =>
          await searchCodegraphWithSession(session, {
            root,
            query: request.query,
            ...(request.mode !== undefined ? { mode: request.mode } : {}),
            ...(request.from !== undefined ? { from: request.from } : {}),
            ...(request.depth !== undefined ? { depth: request.depth } : {}),
            ...(request.limit !== undefined ? { limit: request.limit } : {}),
          }),
      ),

    workspace_symbols: async (request) =>
      await workspaceSymbolsWithSession(session, {
        root,
        query: request.query,
        ...(request.kinds !== undefined ? { kinds: request.kinds } : {}),
        ...(request.exportedOnly !== undefined ? { exportedOnly: request.exportedOnly } : {}),
        ...(request.includeImports !== undefined ? { includeImports: request.includeImports } : {}),
        ...(request.fileGlob !== undefined ? { fileGlob: request.fileGlob } : {}),
        limit: boundedLimit(request.limit, DEFAULT_WORKSPACE_SYMBOL_LIMIT, MAX_WORKSPACE_SYMBOL_LIMIT),
      }),

    rename_preview: async (request) =>
      await previewRenameWithSession(session, {
        root,
        handle: request.handle,
        newName: request.newName,
        ...(request.includeComments !== undefined ? { includeComments: request.includeComments } : {}),
        ...(request.includeStrings !== undefined ? { includeStrings: request.includeStrings } : {}),
        ...(request.includeFilenames !== undefined ? { includeFilenames: request.includeFilenames } : {}),
        ...(request.maxEdits !== undefined ? { maxEdits: request.maxEdits } : {}),
      }),

    refactor_plan: async (request) =>
      await buildRefactorPlanWithSession(session, {
        root,
        handle: request.handle,
        ...(request.renameTo !== undefined ? { renameTo: request.renameTo } : {}),
        ...(request.maxReferences !== undefined ? { maxReferences: request.maxReferences } : {}),
        ...(request.maxCallers !== undefined ? { maxCallers: request.maxCallers } : {}),
        ...(request.maxHierarchy !== undefined ? { maxHierarchy: request.maxHierarchy } : {}),
        ...(request.includeSource !== undefined ? { includeSource: request.includeSource } : {}),
      }),

    calls,

    type_hierarchy: typeHierarchy,

    file_deps: fileDeps,

    callers: async (request) => await calls({ direction: "callers", ...request }),

    callees: async (request) => await calls({ direction: "callees", ...request }),

    supertypes: async (request) => await typeHierarchy({ direction: "supertypes", ...request }),

    subtypes: async (request) => await typeHierarchy({ direction: "subtypes", ...request }),

    implementations: async (request) =>
      await findImplementationsWithSession(session, {
        root,
        handle: request.handle,
        limit: boundedLimit(request.limit, DEFAULT_TYPE_HIERARCHY_LIMIT, MAX_TYPE_HIERARCHY_LIMIT),
      }),
  };

  const navigationHandlers: McpHandlerFamily<
    "explore" | "orient" | "packet_get" | "get_file" | "get_symbol" | "goto" | "refs" | "deps" | "rdeps" | "path"
  > = {
    explore: async (request) =>
      await withFreshness(
        async () =>
          await exploreCodegraphWithSession(session, {
            root,
            query: request.query,
            ...(request.limit !== undefined ? { limit: request.limit } : {}),
            ...(request.maxPackets !== undefined ? { maxPackets: request.maxPackets } : {}),
            ...(request.maxPaths !== undefined ? { maxPaths: request.maxPaths } : {}),
            includeSource: request.includeSource ?? false,
          }),
      ),

    orient: async (request) =>
      await withFreshness(
        async () =>
          await orientCodegraphWithSession(session, {
            root,
            ...(request.includeRoots !== undefined ? { includeRoots: request.includeRoots } : {}),
            ...(request.budget !== undefined ? { budget: request.budget } : {}),
          }),
      ),

    packet_get: async (request) =>
      await withFreshness(
        async () =>
          await getCodegraphPacketWithSession(session, {
            root,
            target: request.target,
            ...(request.maxSymbols !== undefined ? { maxSymbols: request.maxSymbols } : {}),
            ...(request.maxSnippets !== undefined ? { maxSnippets: request.maxSnippets } : {}),
            ...(request.maxDuplicates !== undefined ? { maxDuplicates: request.maxDuplicates } : {}),
          }),
      ),

    get_file: async (request) =>
      await getCodegraphFileViewWithSession(session, {
        root,
        file: request.file,
        ...(request.offset !== undefined ? { offset: request.offset } : {}),
        ...(request.limit !== undefined ? { limit: request.limit } : {}),
        ...(request.maxBytes !== undefined ? { maxBytes: request.maxBytes } : {}),
        ...(request.includeGraphContext !== undefined ? { includeGraphContext: request.includeGraphContext } : {}),
        ...(request.allowSensitive !== undefined ? { allowSensitive: request.allowSensitive } : {}),
        ...(options.buildOptions ? { buildOptions: options.buildOptions } : {}),
      }),

    get_symbol: async (request) =>
      await withFreshness(async () => await resolveCodegraphTargetWithSession(session, { target: request.handle })),

    goto: async (request) =>
      await withFreshness(async () => {
        const snapshot = await session.loadProject({ symbolGraph: "skip" });
        if ("handle" in request) {
          const resolved = requireSemanticSymbol(snapshot, request.handle);
          return { status: "ok", definition: resolved.def };
        }
        return await goToDefinition(snapshot.index, {
          file: await resolveProjectFile(await realRoot, root, request.file),
          line: request.line,
          column: request.column,
        });
      }),

    refs: async (request) =>
      await withFreshness(async () => {
        const handle = "handle" in request ? request.handle : undefined;
        const file = "file" in request ? request.file : undefined;
        const line = "line" in request ? request.line : undefined;
        const column = "column" in request ? request.column : undefined;
        const hasAnyPosition = file !== undefined || line !== undefined || column !== undefined;
        const hasCompletePosition = file !== undefined && line !== undefined && column !== undefined;
        if (handle !== undefined && hasAnyPosition) {
          throw new Error("refs requires either handle or file, line, and column.");
        }
        if (handle === undefined && !hasCompletePosition) {
          throw new Error("refs requires either handle or file, line, and column.");
        }

        const limit = boundedLimit(request.limit, DEFAULT_MCP_COLLECTION_LIMIT, MAX_MCP_COLLECTION_LIMIT);

        if (handle !== undefined) {
          if (parseQualifiedSymbolPath(handle)) {
            const snapshot = await session.loadProject({ symbolGraph: "skip" });
            const resolved = requireSemanticSymbol(snapshot, handle);
            // Probe one reference past the display limit so `truncated` is exact - see
            // `collectMcpDependencyEntries` for the rationale (finding #44).
            const result = await findReferences(snapshot.index, { def: resolved.def }, { maxReferences: limit + 1 });
            return boundedReferencesFromResult(result, limit);
          }
          const explanation = await explainTargetReferencesWithSession(session, {
            root,
            target: handle,
            maxReferences: limit,
          });
          return {
            references: explanation.references,
            limit: explanation.limit,
            totalSeen: explanation.references.length + explanation.omitted,
            truncated: explanation.omitted > 0,
            omitted: explanation.omitted,
            ...(explanation.referenceCoverage ? { referenceCoverage: explanation.referenceCoverage } : {}),
          };
        }
        if (file === undefined || line === undefined || column === undefined) {
          throw new Error("refs requires either handle or file, line, and column.");
        }

        const snapshot = await session.loadProject({ symbolGraph: "skip" });
        const result = await findReferences(
          snapshot.index,
          {
            file: await resolveProjectFile(await realRoot, root, file),
            line,
            column,
          },
          { maxReferences: limit + 1 },
        );
        return boundedReferencesFromResult(result, limit);
      }),

    deps: async (request) =>
      await withFreshness(async () => {
        const { entries, ...meta } = await collectMcpDependencyEntries(request, getDependencies);
        return { dependencies: entries, ...meta };
      }),

    rdeps: async (request) =>
      await withFreshness(async () => {
        const { entries, ...meta } = await collectMcpDependencyEntries(request, getReverseDependencies);
        return { reverseDependencies: entries, ...meta };
      }),

    path: async (request) =>
      await withFreshness(async () => {
        const snapshot = await session.loadProject({ symbolGraph: "skip" });
        const result = getShortestPath(
          snapshot.fileGraph,
          await resolveProjectFile(await realRoot, root, request.from),
          await resolveProjectFile(await realRoot, root, request.to),
        );
        return {
          path: result ? result.map(relative) : null,
        };
      }),
  };

  const reviewHandlers: McpHandlerFamily<"impact" | "review"> = {
    impact: async (request) =>
      await withFreshness(async () => {
        const snapshot = await session.loadProject({ symbolGraph: "skip" });
        return (await analyzeImpactFromDiff(root, snapshot.index, {
          ...options.buildOptions,
          provider: "git",
          base: request.base,
          head: request.head,
          cwd: root,
          compact: true,
          depth: 2,
          maxRefs: 200,
          ...DEFAULT_BOUNDED_IMPACT_BUDGETS,
        })) as CompactImpactReport;
      }),

    review: async (request, signal) => {
      const reviewOptions: ReviewOptions = {
        ...options.buildOptions,
        gitBase: request.base,
        gitHead: request.head,
        ...(request.reviewDepth !== undefined ? { reviewDepth: request.reviewDepth } : {}),
      };
      // The one diff of this call: the report below is built from it. A range without a changed file reads no index,
      // so git alone answers it, without waiting for a build that runs.
      const changes = await collectReviewChanges(root, reviewOptions);
      if (!changes.changedFiles.size) {
        const report = await buildReviewReport(root, reviewOptions, { changes });
        return { ...boundReviewReportForTransport(report), freshness: { state: "fresh" } };
      }
      await readiness?.waitFor("review", ["index", "duplicates"], signal);
      return await withFreshness(async () => {
        const report = await buildReviewReport(root, reviewOptions, {
          changes,
          ...(session.loadProject
            ? {
                loadIndex: async () => (await session.loadProject({ symbolGraph: "skip" })).index,
              }
            : {}),
          ...(session.loadDuplicateAnalysis ? { loadDuplicateAnalysis: session.loadDuplicateAnalysis } : {}),
        });
        // MCP is a bounded transport (finding #45); library callers that need the
        // complete, unbounded report should call `buildReviewReport` directly.
        return boundReviewReportForTransport(report);
      });
    },
  };

  const artifactHandlers: McpHandlerFamily<"query_sqlite" | "refresh_index" | "artifact_build" | "dispose"> = {
    query_sqlite: async (request, executionOptions) => {
      if (!sqlitePath) {
        throw new Error("No SQLite artifact is available. Run artifact_build first or pass artifactPath.");
      }
      assertMcpSqliteQueryResourceBounded(request.query);
      // The artifact's own baseline decides whether the query can be served; session freshness
      // only decides whether an automatic rebuild is safe. A fresh artifact is served even when
      // the in-memory session snapshot is stale, and an unsafe session refresh burst blocks the
      // automatic rebuild instead of silently rebuilding from stale in-memory state.
      let realSqlitePath = await assertRealPathCandidateWithinRoot(await realRoot, sqlitePath, "SQLite artifact");
      let artifactFreshness = await checkSqliteArtifactFreshness(realSqlitePath);
      if (artifactFreshness.state !== "fresh") {
        const sessionFreshness = await checkSessionFreshness(session);
        // An unchecked (manual) session cannot prove its snapshot matches disk, so rebuilding
        // the artifact from it is as unsafe as rebuilding from a known-stale one.
        if (sessionFreshness.state === "stale" || sessionFreshness.state === "unchecked") {
          throw new Error(formatSqliteFreshnessError(sessionFreshness));
        }
        artifactFreshness = await refreshSqliteArtifactForQuery(artifactFreshness, { allowStaleRebuild: true });
        realSqlitePath = await assertRealPathCandidateWithinRoot(await realRoot, sqlitePath, "SQLite artifact");
      }
      const result = await queryGraphSqliteRaw(realSqlitePath, request.query, request.params ?? [], {
        maxRows: normalizeSqliteRowLimit(request.limit),
        maxBytes: DEFAULT_SQLITE_BYTE_LIMIT,
        ...(executionOptions?.signal ? { signal: executionOptions.signal } : {}),
      });
      return { ...result, truncated: Boolean(result.truncated), freshness: artifactFreshness };
    },

    refresh_index: async (request) =>
      await withArtifactWriteLock(async () => {
        const warmup = request.warmup ?? "off";
        const previousRefresh = refreshPromise;
        const refresh = (async () => {
          if (previousRefresh) await previousRefresh.catch(() => undefined);
          ++refreshEpoch;
          session.invalidate();
          sqlitePath = configuredSqlitePath;
          sqliteOutDir = configuredSqliteOutDir;
          sqliteCanRefresh = configuredSqliteCanRefresh;
          await rebuildSession(session, warmup);
        })();
        refreshPromise = refresh;
        try {
          await refresh;
        } finally {
          if (refreshPromise === refresh) refreshPromise = undefined;
        }
        return { refreshed: true, warmup };
      }),

    artifact_build: async (request) =>
      await withArtifactWriteLock(async () => {
        if (readOnly) {
          throw new Error("artifact_build is disabled in read-only MCP mode.");
        }
        const freshness = await checkSessionFreshness(session);
        if (freshness.state === "stale") {
          const changed = freshness.changedFiles.length ? ` Changed files: ${freshness.changedFiles.join(", ")}.` : "";
          const omitted = freshness.omittedChangedFileCount
            ? ` Omitted changed files: ${freshness.omittedChangedFileCount}.`
            : "";
          throw new Error(
            `Cannot build artifacts from a stale MCP index; run refresh_index first. ${freshness.reason}.${changed}${omitted}`,
          );
        }
        const outDir =
          request.outDir !== undefined
            ? await assertWritableDirectoryRealPathWithinRoot(
                await realRoot,
                root,
                request.outDir,
                "Artifact output directory",
              )
            : undefined;
        const result = await buildCodegraphArtifactWithSession(session, {
          root,
          ...(outDir !== undefined ? { outDir } : {}),
          ...(request.outDir !== undefined ? { filterOutDir: request.outDir } : {}),
          ...(request.sqlite !== undefined ? { sqlite: request.sqlite } : {}),
          ...(request.graphJson !== undefined ? { graphJson: request.graphJson } : {}),
          ...(request.report !== undefined ? { report: request.report } : {}),
          ...(request.questions !== undefined ? { questions: request.questions } : {}),
          ...(request.force !== undefined ? { force: request.force } : {}),
        });
        const sqliteArtifact = result.artifacts.sqlite;
        if (sqliteArtifact) {
          sqlitePath = path.join(result.outDir, sqliteArtifact);
          sqliteOutDir = result.outDir;
          sqliteCanRefresh = true;
        }
        return { ...result, freshness };
      }),

    dispose: () => {
      if (!options.session) session.invalidate();
    },
  };

  const handlers: CodegraphMcpHandlers = {
    ...searchHandlers,
    ...navigationHandlers,
    ...reviewHandlers,
    ...artifactHandlers,
  };
  return {
    handlers: readiness ? withIndexBudget(handlers, readiness, session) : handlers,
    runExclusive: withArtifactWriteLock,
    canRetireEarly: () =>
      (options.buildOptions?.cache ?? "disk") === "disk" &&
      (!sqlitePath ||
        (!!configuredSqlitePath &&
          // A build lets the session also refresh a file that the options only name.
          sqliteCanRefresh === configuredSqliteCanRefresh &&
          fileIdentityKey(sqlitePath) === fileIdentityKey(configuredSqlitePath))),
  };
}
