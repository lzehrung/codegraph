import { MAX_GRAPH_DEPTH } from "../query/limits.js";
import fs from "node:fs/promises";
import { type AnalysisBackend, type AnalysisMode, type AnalysisSummary } from "../analysis-summary.js";
import { engineFileOf } from "../engine/view.js";
import { isSqlFilePath } from "../languages/sql/classify-sql-file.js";
import { SymbolKind, type BuildOptions, type SymbolDef } from "../indexer/types.js";
import type { Range } from "../types.js";
import { type SymbolNode } from "../graphs/symbol-graph.js";
import { definitionWithId } from "./symbol-lookup.js";
import {
  AGENT_SEARCH_EVIDENCE_PER_RESULT_LIMIT,
  AGENT_SEARCH_FOLLOWUPS_PER_RESULT_LIMIT,
  AGENT_SEARCH_FORMAT_REASON_LIMIT,
  AGENT_SEARCH_NEIGHBORS_PER_RESULT_LIMIT,
  AGENT_SEARCH_RANK_REASONS_PER_RESULT_LIMIT,
  AGENT_SEARCH_RESULT_LIMIT,
} from "../presentation/bounds.js";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import { normalizePath } from "../util/paths.js";
import { mapLimit } from "../util/concurrency.js";
import { errorMessage } from "../util/errors.js";
import { boundAgentList, defaultAgentLimit } from "./bounds.js";
import { compareCodeUnits } from "../util/collections.js";
import { compareStrings } from "../util/strings.js";
import {
  formatAgentChunkHandle,
  formatAgentFileHandle,
  formatAgentGraphHandle,
  formatAgentSqlHandle,
  parseAgentChunkHandle,
  parseAgentFileHandle,
  parseAgentGraphHandle,
  parseAgentSqlHandle,
  parseAgentSymbolHandle,
} from "./handles.js";
import {
  collectDefinitionFollowUps,
  collectFileFollowUps as collectCommonFileFollowUps,
  type AgentFileSnapshot,
  normalizeAgentFilePath,
  resolveAgentSnapshotFile,
} from "./normalize.js";
import {
  checkSessionFreshness,
  withRequestSession,
  type AgentFreshnessResult,
  type AgentProjectSnapshot,
  type AgentSession,
} from "./session.js";
import { formatAgentFollowUpAsCli, type AgentFollowUp, toolFollowUp } from "./follow-ups.js";
import {
  buildQueryTextChunks,
  detectQueryIndexSurface,
  normalizeQuerySearchText,
  QUERY_INDEX_NORMALIZER_VERSION,
  type QueryTextChunk,
} from "./query-index/content.js";
import {
  findQueryIndexChunkCandidates,
  firstMatchingLine,
  QUERY_INDEX_CANDIDATE_VERSION,
  type QueryIndexCandidate,
  type QueryIndexCandidateResult,
} from "./query-index/candidates.js";
import { QUERY_INDEX_CANDIDATE_ROW_LIMIT, type QueryIndexStore } from "./query-index/store.js";
import { registerSessionInvalidationHook } from "./session-lifecycle.js";
import type { QueryIndexHandle } from "./query-index/update.js";
import {
  emptyTokenMatch,
  matchTokenScore,
  matchTokenScoreFromNormalized,
  type SearchQueryTerms,
  type TokenMatch,
} from "./search-scoring.js";
import {
  collectFileCandidates,
  collectSymbolCandidates,
  getSearchFileTable,
  getSymbolSearchIndex,
  selectTopCandidates,
  selectTopFileCandidates,
  selectTopSymbolCandidates,
  symbolHandleAt,
  symbolScoreTieBreak,
  type FileCandidates,
} from "./search-index.js";

export type AgentSearchMode = "hybrid" | "symbol" | "path" | "text" | "graph" | "sql";

export type AgentSearchRequest = {
  root: string;
  query: string;
  mode?: AgentSearchMode;
  buildOptions?: BuildOptions;
  from?: string;
  depth?: number;
  limit?: number;
  includeSnippets?: boolean;
};

export type AgentSearchResultKind = "file" | "symbol" | "chunk" | "sql_object" | "graph_node";

export type AgentSearchEvidence = {
  source: "path" | "symbol" | "chunk" | "graph" | "sql";
  label: string;
  file?: string;
  line?: number;
  snippet?: string;
};

export type AgentSearchResult = {
  handle: string;
  kind: AgentSearchResultKind;
  label: string;
  file: string;
  range?: Range;
  score: number;
  provenance: {
    surface: "code" | "docs" | "config";
    capability: "semantic" | "graph" | "text";
    analysisMode: AnalysisMode;
    backend: AnalysisBackend;
    confidence: "high" | "medium";
  };
  rankReasons: string[];
  evidence: AgentSearchEvidence[];
  neighbors: Array<{ relation: string; target: string; file?: string }>;
  followUps: AgentFollowUp[];
  omittedCounts: {
    rankReasons: number;
    evidence: number;
    neighbors: number;
    followUps: number;
  };
};

export type AgentSearchResponse = {
  schemaVersion: 1;
  query: string;
  mode: AgentSearchMode;
  root: string;
  analysis: AnalysisSummary;
  freshness: AgentFreshnessResult;
  limits: {
    results: number;
    indexedTextChunks: number;
    rankReasonsPerResult: number;
    evidencePerResult: number;
    neighborsPerResult: number;
    followUpsPerResult: number;
  };
  resultCount: number;
  totalCandidates: number;
  candidateCounts: {
    indexedTextChunks: number;
    indexedTextChunksLowerBound: boolean;
  };
  omittedCounts: {
    results: number;
    indexedTextChunks: number;
  };
  results: AgentSearchResult[];
};

type MutableSearchResult = Omit<
  AgentSearchResult,
  "rankReasons" | "evidence" | "neighbors" | "followUps" | "omittedCounts"
> & {
  rankReasons: Set<string>;
  evidence: AgentSearchEvidence[];
  neighbors: Map<string, { relation: string; target: string; file?: string }>;
  followUps: Map<string, AgentFollowUp>;
  matchedRankTerms: Set<string>;
  symbolTieBreak?: number;
};

type SymbolNeighbor = {
  key: string;
  relation: string;
  target: SymbolNode;
};

type FileNeighbor = {
  relation: "imports" | "imported_by";
  file: string;
};

type SearchResultBase = {
  handle: string;
  kind: AgentSearchResultKind;
  label: string;
  file: string;
  range?: Range;
  provenance: AgentSearchResult["provenance"];
};

type ReachableFile = {
  file: string;
  distance: number;
  relation: string;
};

type SearchTextChunk = QueryTextChunk;

type SearchCache = {
  fileText: Map<string, Promise<string | null>>;
  normalizedText: Map<string, Promise<string | null>>;
  textChunks: Map<string, Promise<SearchTextChunk[]>>;
  filesBySymbolName?: Map<string, Set<string>>;
  symbolNeighbors?: Map<string, SymbolNeighbor[]>;
  fileNeighbors?: Map<string, FileNeighbor[]>;
  /** Project-relative display paths by source path, so neighbors do not resolve one path many times. */
  relativePaths: Map<string, string>;
};

const DEFAULT_LIMIT = 20;
const MAX_TEXT_BYTES = 300_000;
export { MAX_GRAPH_DEPTH } from "../query/limits.js";
const DOCS_EXACT_PHRASE_BOOST = 18;
const DOCS_PROXIMITY_BOOST = 6;
const NATURAL_LANGUAGE_SYNTAX_TERMS = new Set([
  "a",
  "an",
  "are",
  "can",
  "did",
  "do",
  "does",
  "how",
  "is",
  "the",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "or",
]);
const SEARCH_CACHES = new WeakMap<AgentProjectSnapshot, SearchCache>();
// A fixed ceiling prevents client-supplied query keys retaining an unbounded session heap.
const SESSION_SEARCH_CACHE_MAX_ENTRIES = 100;
const SEARCH_RESULT_CACHES = new WeakMap<AgentSession, Map<string, Promise<AgentSearchResponse>>>();
const SEARCH_RANKING_VERSION = 2;

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function hasSameFreshness(left: AgentFreshnessResult, right: AgentFreshnessResult): boolean {
  if (left.state !== right.state) return false;
  if (left.state === "fresh") return true;
  if (left.state === "refreshed") {
    return right.state === "refreshed" && sameStringList(left.changedFiles, right.changedFiles);
  }
  if (left.state === "unchecked") {
    return right.state === "unchecked" && left.reason === right.reason;
  }
  return (
    right.state === "stale" &&
    left.changedFileCount === right.changedFileCount &&
    left.omittedChangedFileCount === right.omittedChangedFileCount &&
    left.reason === right.reason &&
    sameStringList(left.changedFiles, right.changedFiles)
  );
}

export async function searchCodegraph(request: AgentSearchRequest): Promise<AgentSearchResponse> {
  return await withRequestSession(request, (session) => searchCodegraphWithSession(session, request));
}

export async function searchCodegraphWithSession(
  session: AgentSession,
  request: AgentSearchRequest,
): Promise<AgentSearchResponse> {
  const freshness = await checkSessionFreshness(session);
  if (canUsePathFastPath(request) && session.listFiles && session.root) {
    const files = await session.listFiles();
    return searchPathOnly(session.root, files, request, freshness);
  }

  const snapshot = await session.loadProject({
    // Hybrid/symbol/graph need symbol nodes, but not the detailed sidecar.
    symbolGraph: searchNeedsSymbolGraph(request) ? "basic" : "skip",
  });
  const resultCache = getSessionSearchResultCache(session);
  const cacheKey = searchResultCacheKey(snapshot, request);
  const existing = resultCache.get(cacheKey);
  if (existing) {
    promoteSessionSearchResult(resultCache, cacheKey, existing);
    const response = await existing;
    let freshResponse = response;
    if (!hasSameFreshness(response.freshness, freshness)) freshResponse = { ...response, freshness };
    if (freshResponse.query === request.query) return freshResponse;
    return { ...freshResponse, query: request.query };
  }
  let queryIndex: QueryIndexHandle | undefined;
  if (searchUsesQueryIndex(request)) {
    const { ensureSessionQueryIndex } = await import("./query-index/session-store.js");
    queryIndex = await ensureSessionQueryIndex(session, snapshot);
  }
  const search = searchSnapshot(snapshot, request, freshness, queryIndex);
  promoteSessionSearchResult(resultCache, cacheKey, search);
  search.catch(() => {
    if (resultCache.get(cacheKey) === search) resultCache.delete(cacheKey);
  });
  return await search;
}

export function formatAgentSearchResponse(response: AgentSearchResponse): string {
  if (!response.results.length) {
    return `No matches for "${response.query}"\nAnalysis: ${response.analysis.label}`;
  }
  const lines = [`Analysis: ${response.analysis.label}`];
  for (const [index, result] of response.results.entries()) {
    // A chunk is a line range with column 0, and columns start at 1: name its line only.
    const start = result.range?.start;
    const column = start?.column ? `:${start.column}` : "";
    const location = start ? `${result.file}:${start.line}${column}` : result.file;
    const reasons = result.rankReasons.slice(0, AGENT_SEARCH_FORMAT_REASON_LIMIT).join("; ");
    lines.push(
      `${index + 1}. ${result.label} [${result.kind}] ${location} score=${result.score} (${result.provenance.surface}, ${result.provenance.capability})`,
    );
    lines.push(`   ${reasons}`);
    for (const followUp of result.followUps) {
      lines.push(`   follow-up: ${formatAgentFollowUpAsCli(followUp)}`);
    }
  }
  return lines.join("\n");
}

async function searchSnapshot(
  snapshot: AgentProjectSnapshot,
  request: AgentSearchRequest,
  freshness: AgentFreshnessResult,
  queryIndex?: QueryIndexHandle,
): Promise<AgentSearchResponse> {
  const mode = request.mode ?? "hybrid";
  const query = buildQueryTerms(request.query, snapshot);
  const resultMap = new Map<string, MutableSearchResult>();
  const limit = defaultAgentLimit(request.limit, DEFAULT_LIMIT, AGENT_SEARCH_RESULT_LIMIT);
  let indexedTextCandidateResult: QueryIndexCandidateResult | undefined;
  // Candidates are ranked one source at a time and only the best `limit` of each become results, because the final
  // top `limit` lies within them. The graph neighborhood re-scores every result, so it needs them all.
  const rankedLimit = request.from !== undefined && (mode === "hybrid" || mode === "graph") ? undefined : limit;
  let unmaterializedCandidates = 0;

  if (query.rankTokens.length) {
    if (mode === "sql") {
      addSqlResults(snapshot, resultMap, getFileNeighborIndex(snapshot), query);
    } else if (mode === "hybrid" || mode === "symbol" || mode === "graph") {
      unmaterializedCandidates += addSymbolResults(snapshot, resultMap, query, mode, rankedLimit);
    }
    if (mode === "hybrid" || mode === "path" || mode === "graph") {
      unmaterializedCandidates += addPathResults(snapshot, resultMap, query, rankedLimit);
    }
    if (mode === "hybrid" || mode === "text") {
      const textResults = await addTextResults(
        snapshot,
        resultMap,
        query,
        request.includeSnippets ?? true,
        mode,
        rankedLimit,
        queryIndex,
      );
      indexedTextCandidateResult = textResults.candidateResult;
      unmaterializedCandidates += textResults.unmaterializedCandidates;
    }
  }
  if (request.from !== undefined && (mode === "hybrid" || mode === "graph")) {
    applyGraphNeighborhood(
      snapshot,
      resultMap,
      getFileNeighborIndex(snapshot),
      getFilesBySymbolName(snapshot),
      query,
      request.from,
      normalizeDepth(request.depth),
    );
  }

  const selectedResults = selectTopResults(resultMap, limit, unmaterializedCandidates);
  const results = selectedResults.items.map(finalizeResult);

  return {
    schemaVersion: 1,
    query: request.query,
    mode,
    root: snapshot.root,
    analysis: snapshot.analysis,
    freshness,
    limits: {
      results: limit,
      indexedTextChunks: QUERY_INDEX_CANDIDATE_ROW_LIMIT,
      rankReasonsPerResult: AGENT_SEARCH_RANK_REASONS_PER_RESULT_LIMIT,
      evidencePerResult: AGENT_SEARCH_EVIDENCE_PER_RESULT_LIMIT,
      neighborsPerResult: AGENT_SEARCH_NEIGHBORS_PER_RESULT_LIMIT,
      followUpsPerResult: AGENT_SEARCH_FOLLOWUPS_PER_RESULT_LIMIT,
    },
    resultCount: results.length,
    totalCandidates: selectedResults.totalCandidates,
    candidateCounts: {
      indexedTextChunks: indexedTextCandidateResult?.totalCandidates ?? 0,
      indexedTextChunksLowerBound: indexedTextCandidateResult?.totalCandidatesLowerBound ?? false,
    },
    omittedCounts: {
      results: selectedResults.omitted,
      indexedTextChunks: indexedTextCandidateResult?.omittedCandidates ?? 0,
    },
    results,
  };
}

/** A path search without `from` lists the session's files and reads no index. */
export function canUsePathFastPath(request: {
  mode?: AgentSearchMode | undefined;
  from?: string | undefined;
}): boolean {
  return (request.mode ?? "hybrid") === "path" && request.from === undefined;
}

function getSessionSearchResultCache(session: AgentSession): Map<string, Promise<AgentSearchResponse>> {
  const existing = SEARCH_RESULT_CACHES.get(session);
  if (existing) return existing;
  const created = new Map<string, Promise<AgentSearchResponse>>();
  SEARCH_RESULT_CACHES.set(session, created);
  registerSessionInvalidationHook(session, () => SEARCH_RESULT_CACHES.delete(session));
  return created;
}

function promoteSessionSearchResult(
  cache: Map<string, Promise<AgentSearchResponse>>,
  key: string,
  result: Promise<AgentSearchResponse>,
): void {
  cache.delete(key);
  cache.set(key, result);
  while (cache.size > SESSION_SEARCH_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) return;
    cache.delete(oldest);
  }
}

function searchResultCacheKey(snapshot: AgentProjectSnapshot, request: AgentSearchRequest): string {
  const { rankTokens, normalizedRankPhrase, identifierLike } = buildQueryTerms(request.query, snapshot);
  return JSON.stringify({
    projectSnapshotIdentity: snapshot.index.projectSnapshotIdentity ?? "",
    query: { rankTokens, normalizedRankPhrase, identifierLike },
    mode: request.mode ?? "hybrid",
    limit: defaultAgentLimit(request.limit, DEFAULT_LIMIT, AGENT_SEARCH_RESULT_LIMIT),
    depth: normalizeDepth(request.depth),
    from: request.from ?? "",
    includeSnippets: request.includeSnippets ?? true,
    normalizerVersion: QUERY_INDEX_NORMALIZER_VERSION,
    rankingVersion: SEARCH_RANKING_VERSION,
    candidateVersion: QUERY_INDEX_CANDIDATE_VERSION,
  });
}
function searchPathOnly(
  root: string,
  files: readonly string[],
  request: AgentSearchRequest,
  freshness: AgentFreshnessResult,
): AgentSearchResponse {
  const query = buildQueryTerms(request.query, { root, files });
  const resultMap = new Map<string, MutableSearchResult>();
  const limit = defaultAgentLimit(request.limit, DEFAULT_LIMIT, AGENT_SEARCH_RESULT_LIMIT);
  let unmaterializedCandidates = 0;

  if (query.tokens.length) {
    const candidates = collectFileCandidates(getSearchFileTable(root, files), query);
    const selected = rankFileCandidates(candidates, limit);
    unmaterializedCandidates = candidates.slots.length - selected.length;
    for (const position of selected) {
      const relFile = candidates.table.relative[candidates.slots[position]!]!;
      const pathMatch = candidates.matches[position]!;

      const result = upsertResult(resultMap, {
        handle: formatAgentFileHandle({ file: relFile }),
        kind: "file",
        label: relFile,
        file: relFile,
        provenance: createSearchProvenance(relFile, "text", "high", {
          mode: "semantic",
          backend: "unknown",
        }),
      });
      result.score += pathMatch.score * 2;
      addMatchedRankTerms(result, pathMatch);
      addReason(result, `path token match: ${pathMatch.matched.join(", ")}`);
      addEvidence(result, { source: "path", label: relFile, file: relFile });
      addFileFollowUps(result, relFile);
    }
  }

  const selectedResults = selectTopResults(resultMap, limit, unmaterializedCandidates);
  const results = selectedResults.items.map(finalizeResult);

  return {
    schemaVersion: 1,
    query: request.query,
    mode: "path",
    root,
    analysis: {
      mode: "semantic",
      backend: "unknown",
      parserDegradedFiles: 0,
      nativeFilesUsed: 0,
      nativeFilesFellBack: 0,
      label: "path-only",
    },
    freshness,
    limits: {
      results: limit,
      indexedTextChunks: QUERY_INDEX_CANDIDATE_ROW_LIMIT,
      rankReasonsPerResult: AGENT_SEARCH_RANK_REASONS_PER_RESULT_LIMIT,
      evidencePerResult: AGENT_SEARCH_EVIDENCE_PER_RESULT_LIMIT,
      neighborsPerResult: AGENT_SEARCH_NEIGHBORS_PER_RESULT_LIMIT,
      followUpsPerResult: AGENT_SEARCH_FOLLOWUPS_PER_RESULT_LIMIT,
    },
    resultCount: results.length,
    totalCandidates: selectedResults.totalCandidates,
    candidateCounts: {
      indexedTextChunks: 0,
      indexedTextChunksLowerBound: false,
    },
    omittedCounts: {
      results: selectedResults.omitted,
      indexedTextChunks: 0,
    },
    results,
  };
}

function normalizeDepth(depth: number | undefined): number {
  if (typeof depth !== "number" || !Number.isFinite(depth)) return 1;
  return Math.min(MAX_GRAPH_DEPTH, Math.max(0, Math.floor(depth)));
}

/** Hybrid, symbol, and graph searches read the symbol graph; the other modes read the project index alone. */
export function searchNeedsSymbolGraph(request: { mode?: AgentSearchMode | undefined }): boolean {
  const mode = request.mode ?? "hybrid";
  return mode !== "path" && mode !== "text" && mode !== "sql";
}

/** Hybrid and text searches read the session's query index. */
export function searchUsesQueryIndex(request: { mode?: AgentSearchMode | undefined }): boolean {
  const mode = request.mode ?? "hybrid";
  return mode === "hybrid" || mode === "text";
}

function buildQueryTerms(input: string, snapshot: AgentFileSnapshot): SearchQueryTerms {
  const normalized = normalizeSearchText(input);
  const tokenSequence = normalized.split(/\s+/).filter((token) => token.length);
  const tokens = Array.from(new Set(tokenSequence));
  const identifierLike = isIdentifierLikeQuery(input);
  const pathLike = isExplicitPathQuery(input, snapshot);
  const filterNaturalLanguageSyntax = !identifierLike && !pathLike;
  const filteredRankTokenSequence = filterNaturalLanguageSyntax
    ? tokenSequence.filter((token) => !NATURAL_LANGUAGE_SYNTAX_TERMS.has(token))
    : tokenSequence;
  const rankTokenSequence = filteredRankTokenSequence.length ? filteredRankTokenSequence : tokenSequence;
  return {
    tokens,
    rankTokens: Array.from(new Set(rankTokenSequence)),
    normalizedRankPhrase: rankTokenSequence.join(" "),
    identifierLike,
  };
}

function isExplicitPathQuery(input: string, snapshot: AgentFileSnapshot): boolean {
  const trimmed = input.trim();
  const slashIndex = trimmed.search(/[\\/]/);
  if (slashIndex < 0) return false;
  if (!/\s/.test(trimmed)) return true;
  return resolveAgentSnapshotFile(snapshot, trimmed) !== null;
}

function normalizeSearchText(input: string): string {
  return normalizeQuerySearchText(input);
}

function isIdentifierLikeQuery(input: string): boolean {
  const trimmed = input.trim();
  return /^[A-Za-z_$][A-Za-z0-9_$]*(?:[.#:][A-Za-z_$][A-Za-z0-9_$]*)*$/.test(trimmed);
}

/** Adds the best symbol results; returns how many scoring symbols were left unmaterialized below them. */
function addSymbolResults(
  snapshot: AgentProjectSnapshot,
  resultMap: Map<string, MutableSearchResult>,
  query: SearchQueryTerms,
  mode: AgentSearchMode,
  limit: number | undefined,
): number {
  const index = getSymbolSearchIndex(snapshot);
  const candidates = collectSymbolCandidates(index, query, mode !== "symbol");
  // Symbols that share a handle merge into one result, which only materializing every candidate reproduces.
  const selected =
    limit === undefined || index.handleCollisions
      ? candidates.slots.map((_, position) => position)
      : selectTopSymbolCandidates(candidates, limit);
  const neighborsBySymbolId = selected.length ? getSymbolNeighborIndex(snapshot) : undefined;

  for (const position of selected) {
    const slot = candidates.slots[position]!;
    const node = index.nodes[slot]!;
    const def = definitionWithId(snapshot, node.id)!;
    const sqlObject = index.sqlObject[slot] === 1;
    const fileId = index.fileIds[slot]!;
    const docId = index.docIds[slot]!;
    const relFile = index.relativeFiles[fileId]!;
    const nameMatch = candidates.nameMatches[index.nameIds[slot]!] ?? emptyTokenMatch();
    const fileMatch = candidates.fileMatches[fileId] ?? emptyTokenMatch();
    const docMatch = (docId >= 0 ? candidates.docMatches[docId] : undefined) ?? emptyTokenMatch();

    const result = upsertResult(resultMap, {
      handle: symbolHandleAt(index, slot),
      kind: sqlObject ? "sql_object" : "symbol",
      label: node.name,
      file: relFile,
      range: def.range,
      provenance: createSearchProvenance(relFile, "semantic", "high", snapshot.analysis),
    });
    result.score += candidates.scores[position]!;
    const tieBreak = symbolScoreTieBreak(candidates, position);
    if (tieBreak) result.symbolTieBreak = Math.max(result.symbolTieBreak ?? tieBreak, tieBreak);
    addMatchedRankTerms(result, nameMatch, fileMatch, docMatch);
    if (nameMatch.matched.length) {
      addReason(result, `${sqlObject ? "SQL object" : "symbol"} token match: ${nameMatch.matched.join(", ")}`);
      addEvidence(result, {
        source: sqlObject ? "sql" : "symbol",
        label: node.name,
        file: relFile,
        line: def.range.start.line,
      });
    }
    if (fileMatch.matched.length) {
      addReason(result, `path token match: ${fileMatch.matched.join(", ")}`);
    }
    if (docMatch.matched.length) {
      addReason(result, `docstring token match: ${docMatch.matched.join(", ")}`);
    }
    addPhraseReasons(result, nameMatch, "symbol name");
    addPhraseReasons(result, docMatch, "docstring");
    addSymbolNeighbors(snapshot, result, neighborsBySymbolId?.get(node.id) ?? []);
    addSymbolFollowUps(result, relFile, def);
  }
  return candidates.slots.length - selected.length;
}

function addSqlResults(
  snapshot: AgentProjectSnapshot,
  resultMap: Map<string, MutableSearchResult>,
  fileNeighborIndex: Map<string, FileNeighbor[]>,
  query: SearchQueryTerms,
): void {
  for (const moduleIndex of snapshot.index.byFile.values()) {
    if (!isSqlFilePath(moduleIndex.file, snapshot.index.languageExtensions)) continue;
    for (const local of moduleIndex.locals) {
      if (!isSqlObjectSymbol(local)) continue;
      const nameMatch = matchTokenScore(local.localName, query);
      const relFile = normalizeAgentFilePath(snapshot.root, local.file);
      const fileMatch = matchTokenScore(relFile, query);
      const docMatch = local.docstring ? matchTokenScore(local.docstring, query) : emptyTokenMatch();
      const score = nameMatch.score * 4 + fileMatch.score + docMatch.score;
      if (score <= 0) continue;

      const result = upsertResult(resultMap, {
        handle: formatAgentSqlHandle({ name: local.localName, file: relFile, line: local.range.start.line }),
        kind: "sql_object",
        label: local.localName,
        file: relFile,
        range: local.range,
        provenance: createSearchProvenance(relFile, "semantic", "high", snapshot.analysis),
      });
      result.score += score;
      addMatchedRankTerms(result, nameMatch, fileMatch, docMatch);
      if (nameMatch.matched.length) {
        addReason(result, `SQL object token match: ${nameMatch.matched.join(", ")}`);
        addEvidence(result, {
          source: "sql",
          label: local.localName,
          file: relFile,
          line: local.range.start.line,
        });
      }
      if (fileMatch.matched.length) {
        addReason(result, `path token match: ${fileMatch.matched.join(", ")}`);
      }
      if (docMatch.matched.length) {
        addReason(result, `docstring token match: ${docMatch.matched.join(", ")}`);
      }
      addPhraseReasons(result, nameMatch, "SQL object name");
      addPhraseReasons(result, docMatch, "docstring");
      addFileNeighbors(snapshot, result, fileNeighborIndex.get(normalizePath(local.file)) ?? []);
      addSymbolFollowUps(result, relFile, local);
    }
  }
}

function isSqlObjectSymbol(symbol: SymbolDef): boolean {
  return (
    symbol.kind === SymbolKind.Table ||
    symbol.kind === SymbolKind.View ||
    symbol.kind === SymbolKind.Index ||
    symbol.kind === SymbolKind.Routine
  );
}

/** Candidate positions to turn into results: every one when the caller needs them all, else the best `limit`. */
function rankFileCandidates(candidates: FileCandidates, limit: number | undefined): number[] {
  // Files that share a relative path merge into one result, which only materializing every candidate reproduces.
  if (limit === undefined || !candidates.table.uniqueRelative) return candidates.slots.map((_, position) => position);
  return selectTopFileCandidates(candidates, limit);
}

/** Adds the best file results; returns how many scoring files were left unmaterialized below them. */
function addPathResults(
  snapshot: AgentProjectSnapshot,
  resultMap: Map<string, MutableSearchResult>,
  query: SearchQueryTerms,
  limit: number | undefined,
): number {
  const candidates = collectFileCandidates(getSearchFileTable(snapshot.root, snapshot.files), query);
  const selected = rankFileCandidates(candidates, limit);
  const fileNeighborIndex = selected.length ? getFileNeighborIndex(snapshot) : undefined;

  for (const position of selected) {
    const slot = candidates.slots[position]!;
    const file = candidates.table.files[slot]!;
    const relFile = candidates.table.relative[slot]!;
    const pathMatch = candidates.matches[position]!;

    const result = upsertResult(resultMap, {
      handle: formatAgentFileHandle({ file: relFile }),
      kind: "file",
      label: relFile,
      file: relFile,
      provenance: createSearchProvenance(relFile, "graph", "high", snapshot.analysis),
    });
    result.score += pathMatch.score * 2;
    addMatchedRankTerms(result, pathMatch);
    addReason(result, `path token match: ${pathMatch.matched.join(", ")}`);
    addEvidence(result, { source: "path", label: relFile, file: relFile });
    addFileNeighbors(snapshot, result, fileNeighborIndex?.get(normalizePath(file)) ?? []);
    addFileFollowUps(result, relFile);
  }
  return candidates.slots.length - selected.length;
}

function mergeSearchResults(
  targetMap: Map<string, MutableSearchResult>,
  sourceMap: ReadonlyMap<string, MutableSearchResult>,
): void {
  for (const source of sourceMap.values()) {
    const target = upsertResult(targetMap, source);
    target.score += source.score;
    for (const term of source.matchedRankTerms) target.matchedRankTerms.add(term);
    for (const reason of source.rankReasons) target.rankReasons.add(reason);
    for (const evidence of source.evidence) addEvidence(target, evidence);
    for (const [key, neighbor] of source.neighbors) target.neighbors.set(key, neighbor);
    for (const [key, followUp] of source.followUps) target.followUps.set(key, followUp);
  }
}

type TextResultsOutcome = {
  candidateResult: QueryIndexCandidateResult | undefined;
  /** Scoring indexed candidates left unmaterialized below the best `limit`. */
  unmaterializedCandidates: number;
};

async function addTextResults(
  snapshot: AgentProjectSnapshot,
  resultMap: Map<string, MutableSearchResult>,
  query: SearchQueryTerms,
  includeSnippets: boolean,
  mode: AgentSearchMode,
  limit: number | undefined,
  queryIndex?: QueryIndexHandle,
): Promise<TextResultsOutcome> {
  const projectSnapshotIdentity = snapshot.index.projectSnapshotIdentity;
  const store = queryIndex?.store;
  const diagnostics = queryIndex?.diagnostics;
  if (store && diagnostics && projectSnapshotIdentity) {
    const candidateResultMap = new Map<string, MutableSearchResult>();
    try {
      let unmaterializedCandidates = 0;
      const candidateResult = store.withReadSnapshot(projectSnapshotIdentity, () => {
        const candidateStarted = performance.now();
        const candidateSearch = findQueryIndexChunkCandidates(store, query.rankTokens, query.normalizedRankPhrase);
        const candidateChunks = candidateSearch.candidates;
        diagnostics.candidateMs += performance.now() - candidateStarted;
        diagnostics.fileCandidates += new Set(candidateChunks.map((chunk) => chunk.path)).size;
        diagnostics.chunkCandidates += candidateChunks.length;
        const allowedPaths = getSearchFileTable(snapshot.root, snapshot.files).relativeSet;
        for (const candidate of candidateChunks) {
          if (!allowedPaths.has(candidate.path)) {
            throw new Error(`Query index returned an out-of-snapshot path: ${candidate.path}`);
          }
        }
        const scoringStarted = performance.now();
        const selected = rankTextCandidates(candidateChunks, query, mode, limit);
        unmaterializedCandidates = candidateChunks.length - selected.length;
        const snippetChunks = new Map<AgentSearchEvidence, QueryIndexCandidate>();
        for (const position of selected) {
          const candidate = candidateChunks[position]!;
          const evidence = addTextChunkResult(
            snapshot,
            candidateResultMap,
            query,
            mode,
            candidate.path,
            candidate,
            candidate.score,
          );
          if (evidence && includeSnippets) snippetChunks.set(evidence, candidate);
        }
        if (includeSnippets) fillIndexedSnippets(store, candidateResultMap, snippetChunks, query, limit);
        diagnostics.scoringMs += performance.now() - scoringStarted;
        return candidateSearch;
      });
      mergeSearchResults(resultMap, candidateResultMap);
      return { candidateResult, unmaterializedCandidates };
    } catch (error) {
      diagnostics.sidecarState = "unavailable";
      diagnostics.fallbackReason = errorMessage(error);
    }
  }

  const cache = getSearchCache(snapshot);
  const fallbackResults = await mapLimit(
    snapshot.files,
    Math.min(16, Math.max(1, snapshot.files.length)),
    async (file) => {
      const normalizedText = await getCachedNormalizedText(cache, file);
      if (!normalizedText || !textCouldMatchNormalized(normalizedText, query.rankTokens)) return null;
      const relFile = normalizeAgentFilePath(snapshot.root, file);
      const chunks = await getCachedTextChunks(cache, file);
      return { relFile, chunks };
    },
  );
  for (const fallback of fallbackResults) {
    if (!fallback) continue;
    addTextFileResults(snapshot, resultMap, query, includeSnippets, mode, fallback.relFile, fallback.chunks);
  }
  return { candidateResult: undefined, unmaterializedCandidates: 0 };
}

function textChunkLabel(relFile: string, chunk: { name?: string | undefined; startLine: number }): string {
  return chunk.name ? `${chunk.name} (${relFile})` : `${relFile}:${chunk.startLine}`;
}

/** Candidate positions to turn into results: every one when the caller needs them all, else the best `limit`. */
function rankTextCandidates(
  candidates: readonly QueryIndexCandidate[],
  query: SearchQueryTerms,
  mode: AgentSearchMode,
  limit: number | undefined,
): number[] {
  const every = candidates.map((_, position) => position);
  if (limit === undefined) return every;
  // Chunks that start on one line share a handle and merge into one result, which only building every candidate
  // reproduces.
  const starts = new Set<string>();
  for (const candidate of candidates) {
    const start = `${candidate.path}\0${candidate.startLine}`;
    if (starts.has(start)) return every;
    starts.add(start);
  }
  const scores = candidates.map(
    (candidate) =>
      candidate.score.score + textResultBoost(candidate.score, isDocumentationFile(candidate.path), query, mode),
  );
  return selectTopCandidates(candidates.length, limit, (left, right) => {
    const leftCandidate = candidates[left]!;
    const rightCandidate = candidates[right]!;
    const scoreDelta = scores[right]! - scores[left]!;
    if (scoreDelta !== 0) return scoreDelta;
    const coverageDelta = rightCandidate.score.matched.length - leftCandidate.score.matched.length;
    if (coverageDelta !== 0) return coverageDelta;
    const labelDelta = compareCodeUnits(
      textChunkLabel(leftCandidate.path, leftCandidate),
      textChunkLabel(rightCandidate.path, rightCandidate),
    );
    if (labelDelta !== 0) return labelDelta;
    const fileDelta = compareCodeUnits(leftCandidate.path, rightCandidate.path);
    if (fileDelta !== 0) return fileDelta;
    return compareCodeUnits(
      formatAgentChunkHandle({ file: leftCandidate.path, line: leftCandidate.startLine }),
      formatAgentChunkHandle({ file: rightCandidate.path, line: rightCandidate.startLine }),
    );
  });
}

function addTextFileResults(
  snapshot: AgentProjectSnapshot,
  resultMap: Map<string, MutableSearchResult>,
  query: SearchQueryTerms,
  includeSnippets: boolean,
  mode: AgentSearchMode,
  relFile: string,
  chunks: readonly SearchTextChunk[],
): void {
  for (const chunk of chunks) {
    const match = matchTokenScoreFromNormalized(chunk.normalizedText, query);
    const evidence = addTextChunkResult(snapshot, resultMap, query, mode, relFile, chunk, match);
    if (evidence && includeSnippets) evidence.snippet = makeSnippet(chunk.text, query);
  }
}

/** Adds a scoring text chunk to its result; returns the evidence it added, or nothing when it adds none. */
function addTextChunkResult(
  snapshot: AgentProjectSnapshot,
  resultMap: Map<string, MutableSearchResult>,
  query: SearchQueryTerms,
  mode: AgentSearchMode,
  relFile: string,
  chunk: Pick<SearchTextChunk, "name" | "startLine" | "endLine">,
  match: TokenMatch,
): AgentSearchEvidence | undefined {
  if (match.score <= 0) return undefined;
  const documentationFile = isDocumentationFile(relFile);
  const handle = formatAgentChunkHandle({ file: relFile, line: chunk.startLine });

  const result = upsertResult(resultMap, {
    handle,
    kind: "chunk",
    label: textChunkLabel(relFile, chunk),
    file: relFile,
    range: {
      start: { line: chunk.startLine, column: 0 },
      end: { line: chunk.endLine, column: 0 },
    },
    provenance: createSearchProvenance(relFile, "text", documentationFile ? "medium" : "high", snapshot.analysis),
  });
  if (chunk.name && result.label === `${relFile}:${chunk.startLine}`) {
    result.label = `${chunk.name} (${relFile})`;
    result.range = {
      start: { line: chunk.startLine, column: 0 },
      end: { line: chunk.endLine, column: 0 },
    };
  }
  result.score += match.score + textResultBoost(match, documentationFile, query, mode);
  addMatchedRankTerms(result, match);
  addReason(result, `text token match: ${match.matched.join(", ")}`);
  addPhraseReasons(result, match, documentationFile ? "docs text" : "text");
  const evidence: AgentSearchEvidence = {
    source: "chunk",
    label: result.label,
    file: relFile,
    line: chunk.startLine,
  };
  const added = addEvidence(result, evidence);
  addFileFollowUps(result, relFile);
  return added ? evidence : undefined;
}

/**
 * Sets the snippets of the indexed chunk evidence that a response can return, reading the text of those chunks only.
 * Text results never share a handle with another source, so without a graph neighborhood, which re-scores every result
 * and comes with no `limit`, the returned text results are among the best `limit` of these by the final order.
 */
function fillIndexedSnippets(
  store: QueryIndexStore,
  resultMap: Map<string, MutableSearchResult>,
  chunksByEvidence: ReadonlyMap<AgentSearchEvidence, QueryIndexCandidate>,
  query: SearchQueryTerms,
  limit: number | undefined,
): void {
  const returnable = limit === undefined ? [...resultMap.values()] : selectTopResults(resultMap, limit, 0).items;
  const evidence: AgentSearchEvidence[] = [];
  const chunks: QueryIndexCandidate[] = [];
  for (const result of returnable) {
    for (const entry of result.evidence) {
      const chunk = chunksByEvidence.get(entry);
      if (!chunk) continue;
      evidence.push(entry);
      chunks.push(chunk);
    }
  }
  const texts = store.chunkTexts(chunks);
  for (const [index, entry] of evidence.entries()) {
    const text = texts[index]!;
    // The first line that scores sits in the snippet.
    entry.snippet = makeSnippet(text, query, firstMatchingLine(text, query.rankTokens, query.normalizedRankPhrase));
  }
}

function textResultBoost(
  match: TokenMatch,
  documentationFile: boolean,
  query: SearchQueryTerms,
  mode: AgentSearchMode,
): number {
  if (!documentationFile || query.identifierLike) return 0;
  if (mode !== "text" && mode !== "hybrid") return 0;
  if (match.exactPhrase) return DOCS_EXACT_PHRASE_BOOST;
  if (match.proximity) return DOCS_PROXIMITY_BOOST;
  return 0;
}

function isDocumentationFile(relFile: string): boolean {
  const lower = relFile.toLowerCase();
  return (
    lower === "readme.md" ||
    lower.startsWith("docs/") ||
    lower.endsWith(".md") ||
    lower.endsWith(".mdx") ||
    lower.endsWith(".rst") ||
    lower.endsWith(".adoc") ||
    lower.endsWith(".txt")
  );
}

function addPhraseReasons(result: MutableSearchResult, match: TokenMatch, label: string): void {
  if (match.exactPhrase) {
    addReason(result, `exact phrase match in ${label}`);
    return;
  }
  if (match.proximity) {
    addReason(result, `nearby token match in ${label}`);
  }
}

function textCouldMatchNormalized(normalizedText: string, tokens: string[]): boolean {
  return tokens.some((token) => normalizedText.includes(token));
}

function getSearchCache(snapshot: AgentProjectSnapshot): SearchCache {
  const existing = SEARCH_CACHES.get(snapshot);
  if (existing) return existing;
  const created: SearchCache = {
    fileText: new Map(),
    normalizedText: new Map(),
    textChunks: new Map(),
    relativePaths: new Map(),
  };
  SEARCH_CACHES.set(snapshot, created);
  return created;
}

function getSymbolNeighborIndex(snapshot: AgentProjectSnapshot): Map<string, SymbolNeighbor[]> {
  const cache = getSearchCache(snapshot);
  cache.symbolNeighbors ??= buildSymbolNeighborIndex(snapshot);
  return cache.symbolNeighbors;
}

function getFileNeighborIndex(snapshot: AgentProjectSnapshot): Map<string, FileNeighbor[]> {
  const cache = getSearchCache(snapshot);
  cache.fileNeighbors ??= buildFileNeighborIndex(snapshot);
  return cache.fileNeighbors;
}

function relativeSearchPath(snapshot: AgentProjectSnapshot, file: string): string {
  const { relativePaths } = getSearchCache(snapshot);
  let relFile = relativePaths.get(file);
  if (relFile === undefined) {
    relFile = normalizeAgentFilePath(snapshot.root, file);
    relativePaths.set(file, relFile);
  }
  return relFile;
}

function getFilesBySymbolName(snapshot: AgentProjectSnapshot): Map<string, Set<string>> {
  const cache = getSearchCache(snapshot);
  if (cache.filesBySymbolName) return cache.filesBySymbolName;

  const filesBySymbolName = new Map<string, Set<string>>();
  for (const node of snapshot.symbolGraph.nodes.values()) {
    const files = filesBySymbolName.get(node.name) ?? new Set<string>();
    files.add(normalizePath(node.file));
    filesBySymbolName.set(node.name, files);
  }
  for (const id of snapshot.symbolGraph.nodeAliases?.keys() ?? []) {
    const def = definitionWithId(snapshot, id);
    if (def && engineFileOf(snapshot.index, def.file)) {
      filesBySymbolName.get(def.localName)?.add(normalizePath(def.file));
    }
  }
  cache.filesBySymbolName = filesBySymbolName;
  return filesBySymbolName;
}

async function getCachedFileText(cache: SearchCache, file: string): Promise<string | null> {
  const cached = cache.fileText.get(file);
  if (cached) return await cached;
  const loadPromise = readSearchableFile(file);
  cache.fileText.set(file, loadPromise);
  loadPromise.catch(() => {
    if (cache.fileText.get(file) === loadPromise) cache.fileText.delete(file);
  });
  return await loadPromise;
}

async function getCachedNormalizedText(cache: SearchCache, file: string): Promise<string | null> {
  const cached = cache.normalizedText.get(file);
  if (cached) return await cached;
  const loadPromise = getCachedFileText(cache, file).then((text) => (text ? normalizeSearchText(text) : null));
  cache.normalizedText.set(file, loadPromise);
  loadPromise.catch(() => {
    if (cache.normalizedText.get(file) === loadPromise) cache.normalizedText.delete(file);
  });
  return await loadPromise;
}

async function getCachedTextChunks(cache: SearchCache, file: string): Promise<SearchTextChunk[]> {
  const cached = cache.textChunks.get(file);
  if (cached) return await cached;
  const loadPromise = getCachedFileText(cache, file).then((text) => (text ? buildTextChunks(file, text) : []));
  cache.textChunks.set(file, loadPromise);
  loadPromise.catch(() => {
    if (cache.textChunks.get(file) === loadPromise) cache.textChunks.delete(file);
  });
  return await loadPromise;
}

function applyGraphNeighborhood(
  snapshot: AgentProjectSnapshot,
  resultMap: Map<string, MutableSearchResult>,
  fileNeighborIndex: Map<string, FileNeighbor[]>,
  filesBySymbolName: Map<string, Set<string>>,
  query: SearchQueryTerms,
  from: string,
  depth: number,
): void {
  const anchorFiles = resolveAnchorFiles(snapshot, filesBySymbolName, from);
  if (anchorFiles.size === 0) return;

  const reachable = collectReachableFiles(fileNeighborIndex, anchorFiles, depth);
  const resultsByFile = new Map<string, MutableSearchResult[]>();
  for (const result of resultMap.values()) {
    const results = resultsByFile.get(result.file) ?? [];
    results.push(result);
    resultsByFile.set(result.file, results);
  }
  for (const entry of reachable.values()) {
    const relFile = normalizeAgentFilePath(snapshot.root, entry.file);
    const existingResults = resultsByFile.get(relFile) ?? [];
    const fileMatch = matchTokenScore(relFile, query);
    if (fileMatch.score > 0) {
      const graphResult = upsertResult(resultMap, {
        handle: formatAgentGraphHandle({ file: relFile }),
        kind: "graph_node",
        label: relFile,
        file: relFile,
        provenance: createSearchProvenance(relFile, "graph", "medium", snapshot.analysis),
      });
      graphResult.score += fileMatch.score + graphBoost(entry.distance);
      addGraphEvidence(graphResult, relFile, entry);
      addMatchedRankTerms(graphResult, fileMatch);
      addFileFollowUps(graphResult, relFile);
    }

    for (const result of existingResults) {
      result.score += graphBoost(entry.distance);
      addGraphEvidence(result, relFile, entry);
    }
  }
}

function addGraphEvidence(result: MutableSearchResult, relFile: string, entry: ReachableFile): void {
  addReason(result, `graph neighborhood match at depth ${entry.distance}`);
  addEvidence(result, {
    source: "graph",
    label: entry.relation,
    file: relFile,
  });
}

function graphBoost(distance: number): number {
  return Math.max(2, 14 - distance * 3);
}
function resolveAnchorFiles(
  snapshot: AgentProjectSnapshot,
  filesBySymbolName: Map<string, Set<string>>,
  from: string,
): Set<string> {
  const anchor = new Set<string>();
  const directFile = resolveAgentSnapshotFile(snapshot, from);
  if (directFile) anchor.add(directFile);

  const fileLikeHandle = parseAgentFileHandle(from) ?? parseAgentChunkHandle(from) ?? parseAgentGraphHandle(from);
  if (fileLikeHandle) {
    const handleFile = resolveAgentSnapshotFile(snapshot, fileLikeHandle.file);
    if (handleFile) anchor.add(handleFile);
  }

  if (from.startsWith("symbol:")) {
    const symbolHandle = parseAgentSymbolHandle(from);
    const symbolFile = symbolHandle ? resolveAgentSnapshotFile(snapshot, symbolHandle.file) : null;
    if (symbolFile) {
      anchor.add(symbolFile);
    } else {
      const symbol = snapshot.symbolGraph.nodes.get(from.slice("symbol:".length));
      if (symbol) anchor.add(normalizePath(symbol.file));
    }
  }

  if (from.startsWith("sql:")) {
    const sqlHandle = parseAgentSqlHandle(from);
    if (sqlHandle) {
      const file = resolveAgentSnapshotFile(snapshot, sqlHandle.file);
      if (file) anchor.add(file);
    }
  }

  for (const file of filesBySymbolName.get(from) ?? []) {
    anchor.add(file);
  }

  return anchor;
}

function collectReachableFiles(
  fileNeighborIndex: Map<string, FileNeighbor[]>,
  anchorFiles: Set<string>,
  depth: number,
): Map<string, ReachableFile> {
  const reachable = new Map<string, ReachableFile>();
  const queue: ReachableFile[] = [...anchorFiles].map((file) => ({
    file,
    distance: 0,
    relation: "anchor",
  }));

  let queueHead = 0;
  while (queueHead < queue.length) {
    const current = queue[queueHead++];
    if (!current) continue;
    const existing = reachable.get(current.file);
    if (existing && existing.distance <= current.distance) continue;
    reachable.set(current.file, current);
    if (current.distance >= depth) continue;

    for (const neighbor of fileNeighborIndex.get(current.file) ?? []) {
      queue.push({
        file: neighbor.file,
        distance: current.distance + 1,
        relation: neighbor.relation,
      });
    }
  }

  return reachable;
}

async function readSearchableFile(file: string): Promise<string | null> {
  try {
    if (supportForFileWithoutHeaderSample(file)?.isTextHidden) return null;
    const stat = await fs.stat(file);
    if (stat.size > MAX_TEXT_BYTES) return null;
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

function buildTextChunks(file: string, text: string): SearchTextChunk[] {
  return buildQueryTextChunks(file, text);
}

function makeSnippet(text: string, query: SearchQueryTerms, matchedLine?: number): string {
  const lines = text.split(/\r?\n/);
  const matchIndex = matchedLine ?? lines.findIndex((line) => matchTokenScore(line, query).score > 0);
  const index = matchIndex >= 0 ? matchIndex : 0;
  return lines
    .slice(Math.max(0, index - 1), Math.min(lines.length, index + 2))
    .join("\n")
    .trim();
}

function upsertResult(resultMap: Map<string, MutableSearchResult>, base: SearchResultBase): MutableSearchResult {
  const existing = resultMap.get(base.handle);
  if (existing) return existing;
  const result: MutableSearchResult = {
    handle: base.handle,
    kind: base.kind,
    label: base.label,
    file: base.file,
    ...(base.range ? { range: base.range } : {}),
    provenance: base.provenance,
    score: 0,
    rankReasons: new Set(),
    evidence: [],
    neighbors: new Map(),
    followUps: new Map(),
    matchedRankTerms: new Set(),
  };
  resultMap.set(base.handle, result);
  return result;
}

function addMatchedRankTerms(result: MutableSearchResult, ...matches: readonly TokenMatch[]): void {
  for (const match of matches) {
    for (const term of match.matched) result.matchedRankTerms.add(term);
  }
}

function addReason(result: MutableSearchResult, reason: string): void {
  if (reason.trim()) result.rankReasons.add(reason);
}

/** Adds evidence unless the result already has evidence from the same source, label, file, and line. */
function addEvidence(result: MutableSearchResult, evidence: AgentSearchEvidence): boolean {
  if (
    result.evidence.some(
      (entry) =>
        entry.source === evidence.source &&
        entry.label === evidence.label &&
        entry.file === evidence.file &&
        entry.line === evidence.line,
    )
  ) {
    return false;
  }
  result.evidence.push(evidence);
  return true;
}

function buildSymbolNeighborIndex(snapshot: AgentProjectSnapshot): Map<string, SymbolNeighbor[]> {
  const neighborsBySymbolId = new Map<string, SymbolNeighbor[]>();
  const addNeighbor = (sourceId: string, neighbor: SymbolNeighbor): void => {
    const neighbors = neighborsBySymbolId.get(sourceId);
    if (neighbors) {
      neighbors.push(neighbor);
      return;
    }
    neighborsBySymbolId.set(sourceId, [neighbor]);
  };

  for (const edge of snapshot.symbolGraph.edges) {
    const from = snapshot.symbolGraph.nodes.get(edge.from);
    const to = snapshot.symbolGraph.nodes.get(edge.to);
    if (!from || !to) continue;
    const forwardRelation = edge.label ?? "uses";
    addNeighbor(from.id, { key: "uses", relation: forwardRelation, target: to });
    addNeighbor(to.id, {
      key: "referenced_by",
      relation: `incoming:${forwardRelation}`,
      target: from,
    });
  }
  return neighborsBySymbolId;
}

function buildFileNeighborIndex(snapshot: AgentProjectSnapshot): Map<string, FileNeighbor[]> {
  const neighborsByFile = new Map<string, FileNeighbor[]>();
  const addNeighbor = (file: string, neighbor: FileNeighbor): void => {
    const normalizedFile = normalizePath(file);
    const neighbors = neighborsByFile.get(normalizedFile);
    if (neighbors) {
      neighbors.push(neighbor);
      return;
    }
    neighborsByFile.set(normalizedFile, [neighbor]);
  };

  for (const edge of snapshot.fileGraph.edges) {
    if (edge.to.type !== "file") continue;
    const from = normalizePath(edge.from);
    const to = normalizePath(edge.to.path);
    addNeighbor(from, { relation: "imports", file: to });
    addNeighbor(to, { relation: "imported_by", file: from });
  }

  return neighborsByFile;
}

function addSymbolNeighbors(
  snapshot: AgentProjectSnapshot,
  result: MutableSearchResult,
  neighbors: readonly SymbolNeighbor[],
): void {
  for (const neighbor of neighbors) {
    const relFile = relativeSearchPath(snapshot, neighbor.target.file);
    const key = `${neighbor.key}:${neighbor.target.id}`;
    result.neighbors.set(key, {
      relation: neighbor.relation,
      target: neighbor.target.name,
      file: relFile,
    });
  }
}

function addFileNeighbors(
  snapshot: AgentProjectSnapshot,
  result: MutableSearchResult,
  neighbors: readonly FileNeighbor[],
): void {
  for (const neighbor of neighbors) {
    const relFile = relativeSearchPath(snapshot, neighbor.file);
    result.neighbors.set(`${neighbor.relation}:${relFile}`, {
      relation: neighbor.relation,
      target: relFile,
      file: relFile,
    });
  }
}

function addSymbolFollowUps(result: MutableSearchResult, relFile: string, def: SymbolDef | undefined): void {
  addFollowUp(result, toolFollowUp("get_symbol", { handle: result.handle }));
  if (def) {
    for (const followUp of collectDefinitionFollowUps(relFile, def.range.start.line, def.range.start.column)) {
      addFollowUp(result, followUp);
    }
  }
  addFileFollowUps(result, relFile);
}

function addFileFollowUps(result: MutableSearchResult, relFile: string): void {
  for (const followUp of collectCommonFileFollowUps(relFile)) {
    addFollowUp(result, followUp);
  }
}

function addFollowUp(result: MutableSearchResult, followUp: AgentFollowUp): void {
  result.followUps.set(JSON.stringify(followUp), followUp);
}

function compareResults(left: MutableSearchResult, right: MutableSearchResult): number {
  const scoreDelta = right.score - left.score;
  if (scoreDelta !== 0) return scoreDelta;
  const capabilityDelta = capabilityRank(left.provenance.capability) - capabilityRank(right.provenance.capability);
  if (capabilityDelta !== 0) return capabilityDelta;
  const coverageDelta = right.matchedRankTerms.size - left.matchedRankTerms.size;
  if (coverageDelta !== 0) return coverageDelta;
  const tieBreak = (right.symbolTieBreak ?? 0) - (left.symbolTieBreak ?? 0);
  if (tieBreak) return tieBreak;
  const labelDelta = compareCodeUnits(left.label, right.label);
  if (labelDelta !== 0) return labelDelta;
  const fileDelta = compareCodeUnits(left.file, right.file);
  if (fileDelta !== 0) return fileDelta;
  return compareCodeUnits(left.handle, right.handle);
}

function capabilityRank(capability: AgentSearchResult["provenance"]["capability"]): number {
  if (capability === "semantic") return 0;
  if (capability === "graph") return 1;
  return 2;
}

/** Ranks the materialized results; `unmaterializedCandidates` counts scoring candidates ranked below them. */
function selectTopResults(
  resultMap: Map<string, MutableSearchResult>,
  limit: number,
  unmaterializedCandidates: number,
): { items: MutableSearchResult[]; totalCandidates: number; omitted: number } {
  const top: MutableSearchResult[] = [];
  let totalCandidates = unmaterializedCandidates;

  for (const result of resultMap.values()) {
    if (result.score <= 0) continue;
    totalCandidates += 1;
    insertTopResult(top, result, limit);
  }

  return {
    items: top,
    totalCandidates,
    omitted: Math.max(0, totalCandidates - top.length),
  };
}

function insertTopResult(top: MutableSearchResult[], result: MutableSearchResult, limit: number): void {
  if (limit <= 0) return;
  let insertIndex = top.length;
  while (insertIndex > 0 && compareResults(result, top[insertIndex - 1]!) < 0) {
    insertIndex -= 1;
  }
  if (insertIndex >= limit) return;
  top.splice(insertIndex, 0, result);
  if (top.length > limit) top.pop();
}

function finalizeResult(result: MutableSearchResult): AgentSearchResult {
  const rankReasons = [...result.rankReasons].sort();
  const evidence = result.evidence.sort((left, right) => {
    const sourceDelta = compareStrings(left.source, right.source);
    if (sourceDelta !== 0) return sourceDelta;
    return compareStrings(left.label, right.label);
  });
  const neighbors = [...result.neighbors.values()].sort((left, right) => {
    const relationDelta = compareStrings(left.relation, right.relation);
    if (relationDelta !== 0) return relationDelta;
    return compareStrings(left.target, right.target);
  });
  const followUps = [...result.followUps.values()].sort((left, right) =>
    compareStrings(formatAgentFollowUpAsCli(left), formatAgentFollowUpAsCli(right)),
  );
  const boundedRankReasons = boundAgentList(rankReasons, AGENT_SEARCH_RANK_REASONS_PER_RESULT_LIMIT);
  const boundedEvidence = boundAgentList(evidence, AGENT_SEARCH_EVIDENCE_PER_RESULT_LIMIT);
  const boundedNeighbors = boundAgentList(neighbors, AGENT_SEARCH_NEIGHBORS_PER_RESULT_LIMIT);
  const boundedFollowUps = boundAgentList(followUps, AGENT_SEARCH_FOLLOWUPS_PER_RESULT_LIMIT);

  return {
    handle: result.handle,
    kind: result.kind,
    label: result.label,
    file: result.file,
    ...(result.range ? { range: result.range } : {}),
    score: Number(result.score.toFixed(3)),
    provenance: result.provenance,
    rankReasons: boundedRankReasons.items,
    evidence: boundedEvidence.items,
    neighbors: boundedNeighbors.items,
    followUps: boundedFollowUps.items,
    omittedCounts: {
      rankReasons: boundedRankReasons.omitted,
      evidence: boundedEvidence.omitted,
      neighbors: boundedNeighbors.omitted,
      followUps: boundedFollowUps.omitted,
    },
  };
}

function createSearchProvenance(
  relFile: string,
  capability: "semantic" | "graph" | "text",
  confidence: "high" | "medium",
  analysis: Pick<AnalysisSummary, "mode" | "backend">,
): AgentSearchResult["provenance"] {
  return {
    surface: detectSearchSurface(relFile),
    capability,
    analysisMode: analysis.mode,
    backend: analysis.backend,
    confidence,
  };
}

function detectSearchSurface(relFile: string): "code" | "docs" | "config" {
  return detectQueryIndexSurface(relFile);
}
