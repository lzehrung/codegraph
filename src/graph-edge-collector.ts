import { prepareSourceInput, type PreparedSFCEmbeddedBlock } from "./languages/file-prep.js";
import type { LanguageExtensionMap, LanguageSupport } from "./languages.js";
import type { Edge } from "./types.js";
import { loadNearestTsconfigFor } from "./util/resolution.js";
import type { WorkspaceConfig } from "./util/workspace.js";
import type { ModuleSpecifier } from "./util/specifiers.js";
import { fileIdentityKey } from "./util/paths.js";
import { edgeKey } from "./util/graph-edges.js";
import { parseSyntaxTree, readsSyntaxTree } from "./util/syntax-tree.js";
import type { LogLevel } from "./logging.js";
import {
  graphOnlyLanguageSupportsImportAliases,
  graphOnlySpecifierNeedsResolutionConfig,
  isGraphOnlyLanguage,
} from "./document-links.js";
import { getCompactImportsExecution } from "./native/tree-sitter-native.js";
import type { CompactQueryResults, NativeQueryResults } from "./native/tree-sitter-native.js";
import { recordNativeExecutionOutcome, recordParserBackendDegradation } from "./native/native-backend-report.js";
import { DEFAULT_NATIVE_SOURCE_MAX_BYTES } from "./native/source-limits.js";
import { collectEdgeModuleSpecifiers } from "./graphs/specifiers.js";
import { resolveModuleSpecifierEdges } from "./graphs/edge-resolution.js";
import type { GraphCacheEntry } from "./graphs/types.js";
import type { BuildReport } from "./indexer/types.js";
import type { ParsedFileContext } from "./indexer/parse-context.js";
import type { SyntaxTreeLike } from "./languages/types.js";
import { isSqlFilePath } from "./languages/sql/classify-sql-file.js";
import { specifierExtractionPolicyFor } from "./graphs/specifiers/language-specifiers.js";
import type { SqlFactCache } from "./languages/sql/source-graph.js";
import { IMPORT_RESOLUTION_ROWS } from "./indexer/import-resolution-tables.js";
import { specifierTargetPolicyFor } from "./util/resolution/language-specifiers.js";
import type { SpecifierTargetPolicy } from "./util/resolution/language-policy-types.js";

const cloneEdge = (edge: Edge): Edge => ({
  ...edge,
  to: edge.to.type === "file" ? { type: "file", path: edge.to.path } : { type: "external", name: edge.to.name },
});

/**
 * Collapses duplicate edges.
 *
 * File-dependency edges identify on the resolved target: several import bindings that
 * resolve to one file express a single dependency, and counting them separately would
 * inflate fan-in, hotspots, and drift totals.
 *
 * C/C++ angle and quoted includes stay distinct even when they resolve to the same file:
 * their form controls whether an added header can satisfy them.
 *
 * SQL fact edges are the opposite. They deliberately reuse one file pair to express
 * distinct relationships (`sql:reads_from:...` vs `sql:writes_to:...`), so `raw` is part
 * of their identity and collapsing on it would discard real graph semantics.
 */
export function deduplicateEdges(edges: Edge[], rawIsIdentity = false): Edge[] {
  const deduplicated = new Map<string, Edge>();
  for (const edge of edges) {
    const key = edgeKey(edge, rawIsIdentity, fileIdentityKey);
    const previous = deduplicated.get(key);
    if (!previous || hasBetterProvenance(edge, previous)) deduplicated.set(key, edge);
  }
  return [...deduplicated.values()];
}

export function hasBetterProvenance(candidate: Edge, previous: Edge): boolean {
  // A whole-file edge also carries load information that a name-only edge cannot replace.
  if (candidate.nameOnly !== previous.nameOnly) return !candidate.nameOnly;
  let candidateResolutionRank = 0;
  if (candidate.resolved === "precise") candidateResolutionRank = 2;
  else if (candidate.resolved === "heuristic") candidateResolutionRank = 1;
  let previousResolutionRank = 0;
  if (previous.resolved === "precise") previousResolutionRank = 2;
  else if (previous.resolved === "heuristic") previousResolutionRank = 1;
  if (candidateResolutionRank !== previousResolutionRank) {
    return candidateResolutionRank > previousResolutionRank;
  }
  const candidateConfidence = candidate.confidence;
  const previousConfidence = previous.confidence;
  if (candidateConfidence === undefined || previousConfidence === undefined) {
    return candidateConfidence !== undefined && previousConfidence === undefined;
  }
  return candidateConfidence > previousConfidence;
}

/**
 * What a file's edges are collected from: its parse, its module record's specifiers (dynamic import heuristics
 * included), or a failed native extraction. The `nativeQueries: null` failure shape prepares the source without
 * retrying native imports, so independently prepared embedded blocks remain available.
 */
export type FileEdgeSource =
  | {
      source: string;
      tree?: SyntaxTreeLike;
      sup: LanguageSupport;
      nativeQueries?: NativeQueryResults | null;
      embeddedBlocks?: PreparedSFCEmbeddedBlock[];
      specifiers?: undefined;
    }
  | { sup: LanguageSupport; specifiers: readonly ModuleSpecifier[] }
  | {
      sup: LanguageSupport;
      nativeQueries: null;
      source?: undefined;
      tree?: undefined;
      embeddedBlocks?: undefined;
      specifiers?: undefined;
    };

type CollectEdgesOptions = {
  parsed?: FileEdgeSource;
  resolveNodeModules?: boolean;
  dynamicImportHeuristics?: boolean;
  resolutionHints?: string[];
  fileSignature?: { sig: string; gitSig?: string; cacheSig?: string };
  sqlCorpusSig?: string;
  cachedFileEdges?: GraphCacheEntry;
  /** Root stored with the manifest that supplied `cachedFileEdges`. */
  cachedFileEdgesProjectRoot?: string;
  languageExtensions?: LanguageExtensionMap;
  onFileEdges?: (file: string, entry: GraphCacheEntry) => void;
  /** Reports each fresh file resolution before edges with the same target are collapsed. */
  onFileSpecifier?: (specifier: string) => void;
  parsedFiles?: ReadonlyMap<string, ParsedFileContext>;
  report?: BuildReport;
  logLevel?: LogLevel;
  allFiles?: readonly string[];
  sqlFactCache?: SqlFactCache;
};

export async function collectEdgesForFile(
  file: string,
  projectRoot: string,
  workspaceConfig: WorkspaceConfig | undefined,
  opts: CollectEdgesOptions,
): Promise<Edge[]> {
  const normalizedFile = file.replace(/\\/g, "/");
  const sigEntry = opts.fileSignature;
  const sig = sigEntry?.sig;
  const gitSig = sigEntry?.gitSig;
  const sqlFile = isSqlFilePath(normalizedFile, opts.languageExtensions);
  const emitCacheEntry = (edges: Edge[], declarationSpecifiers?: readonly string[]) => {
    if (!sig || !opts.onFileEdges) return;
    opts.onFileEdges(normalizedFile, {
      sig,
      ...(gitSig ? { gitSig } : {}),
      ...(sqlFile && opts.sqlCorpusSig ? { sqlCorpusSig: opts.sqlCorpusSig } : {}),
      ...(declarationSpecifiers ? { declarationSpecifiers } : {}),
      edges: edges.map(cloneEdge),
    });
  };

  const sqlCacheIsValid = sqlFile && !!opts.sqlCorpusSig && opts.cachedFileEdges?.sqlCorpusSig === opts.sqlCorpusSig;
  const cacheRootMatchesProject =
    opts.cachedFileEdgesProjectRoot === undefined ||
    fileIdentityKey(opts.cachedFileEdgesProjectRoot) === fileIdentityKey(projectRoot);
  const canReadCache = !sqlFile || sqlCacheIsValid;
  const cached = canReadCache && cacheRootMatchesProject && (sig || gitSig) ? opts.cachedFileEdges : undefined;
  const matchesGitSig = !!gitSig && !!cached?.gitSig && cached.gitSig === gitSig;
  const matchesSig = !!sig && !!cached && cached.sig === sig;

  if (cached && (matchesGitSig || matchesSig)) {
    const cloned = deduplicateEdges(cached.edges.map(cloneEdge), sqlFile);
    emitCacheEntry(cloned, cached.declarationSpecifiers);
    return cloned;
  }

  const parsed = opts.parsed;
  if (parsed?.specifiers) {
    const recordSupport = parsed.sup;
    const targetPolicy = specifierTargetPolicyFor(recordSupport.id);
    const specSources = parsed.specifiers.map((entry) => ({ entry, support: recordSupport, targetPolicy }));
    return resolveSpecifierEdges(file, projectRoot, workspaceConfig, opts, recordSupport, specSources, emitCacheEntry);
  }
  let sup = parsed?.sup;
  let src = parsed?.source;
  let embeddedBlocks = parsed?.embeddedBlocks ?? [];
  let compactNativeImports: CompactQueryResults | null = null;
  let tree = parsed?.tree;
  let graphOnlyLanguage = sup ? isGraphOnlyLanguage(sup.id) : false;
  if (!sup || src === undefined) {
    const prep = await prepareSourceInput(file, { languageExtensions: opts.languageExtensions });
    sup = prep.sup;
    src = prep.source;
    embeddedBlocks = prep.embeddedBlocks ?? [];
    graphOnlyLanguage = isGraphOnlyLanguage(sup.id);
  }
  if (!graphOnlyLanguage && Buffer.byteLength(src, "utf8") > DEFAULT_NATIVE_SOURCE_MAX_BYTES) {
    if (!parsed) {
      recordNativeExecutionOutcome(opts.report, {
        file: normalizedFile,
        support: sup,
        results: null,
        fallbackReason: "sourceTooLarge",
      });
    }
    emitCacheEntry([]);
    return [];
  }
  // C# and the JVM languages read their directives from one syntax tree, so the imports query would parse the file a
  // second time.
  const readsTree = readsSyntaxTree(sup.id);
  const queriesImports = !parsed && !graphOnlyLanguage && !readsTree;
  if (queriesImports) {
    const compactExecution = getCompactImportsExecution(src, sup);
    compactNativeImports = compactExecution.results;
    recordNativeExecutionOutcome(opts.report, {
      file: normalizedFile,
      support: sup,
      results: compactExecution.results,
      ...(compactExecution.fallbackReason ? { fallbackReason: compactExecution.fallbackReason } : {}),
      ...(compactExecution.error ? { error: compactExecution.error } : {}),
    });
  }
  // A tree-bound file collected without a parsed context has not been accounted for, so its one tree parse is
  // recorded here.
  if (!parsed && readsTree) {
    const outcome = parseSyntaxTree(src, sup);
    recordNativeExecutionOutcome(opts.report, {
      file: normalizedFile,
      support: sup,
      results: outcome.tree,
      ...(outcome.fallbackReason ? { fallbackReason: outcome.fallbackReason } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
    });
    if (!outcome.tree) {
      // Reading the directives would parse the file again, so the failed parse is recorded once and ends collection.
      recordParserBackendDegradation(opts.report, {
        file: normalizedFile,
        languageId: sup.id,
        ...(outcome.fallbackReason ? { nativeFallbackReason: outcome.fallbackReason } : {}),
        ...(outcome.error ? { nativeError: outcome.error } : {}),
      });
      emitCacheEntry([]);
      return [];
    }
    tree = outcome.tree;
  }
  const collection = specifierExtractionPolicyFor(sup.id).collect;
  if (collection?.fileEdges) {
    const allFiles = opts.allFiles ?? [normalizedFile];
    const sqlEdges = deduplicateEdges(
      await collection.fileEdges(normalizedFile, allFiles, opts.sqlFactCache, opts.languageExtensions),
      collection.rawEdgeIdentity,
    );
    emitCacheEntry(sqlEdges);
    return sqlEdges;
  }

  const dynamicImportHeuristics = !!opts.dynamicImportHeuristics;
  const fileSupport = sup;
  const targetPolicy = specifierTargetPolicyFor(fileSupport.id);
  const specSources = collectEdgeModuleSpecifiers(fileSupport, src, {
    ...(tree ? { tree } : {}),
    ...(parsed && parsed.nativeQueries !== undefined ? { nativeQueries: parsed.nativeQueries } : {}),
    ...(queriesImports ? { compactNativeImports } : {}),
    file: normalizedFile,
    ...(opts.logLevel ? { logLevel: opts.logLevel } : {}),
    ...(opts.report ? { report: opts.report } : {}),
    projectRoot,
    dynamicImportHeuristics,
  }).map((entry) => ({ entry, support: fileSupport, targetPolicy }));
  for (const block of embeddedBlocks) {
    const blockSpecs = collectEdgeModuleSpecifiers(block.sup, block.source, {
      file: normalizedFile,
      ...(opts.logLevel ? { logLevel: opts.logLevel } : {}),
      ...(opts.report ? { report: opts.report } : {}),
      projectRoot,
      dynamicImportHeuristics,
    });
    const blockTargetPolicy = specifierTargetPolicyFor(block.sup.id);
    for (const entry of blockSpecs) {
      specSources.push({ entry, support: block.sup, targetPolicy: blockTargetPolicy });
    }
  }

  return resolveSpecifierEdges(file, projectRoot, workspaceConfig, opts, fileSupport, specSources, emitCacheEntry);
}

/** Resolves the specifiers of a file, each with the language support that read it, to its deduplicated edges. */
export async function resolveSpecifierEdges(
  file: string,
  projectRoot: string,
  workspaceConfig: WorkspaceConfig | undefined,
  opts: CollectEdgesOptions,
  sup: LanguageSupport,
  specSources: ReadonlyArray<{ entry: ModuleSpecifier; support: LanguageSupport; targetPolicy: SpecifierTargetPolicy }>,
  emitCacheEntry: (edges: Edge[], declarationSpecifiers?: readonly string[]) => void,
): Promise<Edge[]> {
  const normalizedFile = file.replace(/\\/g, "/");
  const graphOnlyAliasLanguage = isGraphOnlyLanguage(sup.id) && graphOnlyLanguageSupportsImportAliases(sup.id);
  const needsGraphOnlyResolutionConfig =
    graphOnlyAliasLanguage && specSources.some(({ entry }) => graphOnlySpecifierNeedsResolutionConfig(entry.spec));
  const { matchPath } =
    IMPORT_RESOLUTION_ROWS[sup.id]?.resolutionConfig || needsGraphOnlyResolutionConfig
      ? await loadNearestTsconfigFor(file, projectRoot, opts.logLevel)
      : { matchPath: undefined };
  const edges: Edge[] = [];
  const recordSpecifiers = opts.fileSignature && opts.onFileEdges;
  let declarationSpecifiers: string[] | undefined;
  const edgeResolutionTasks = specSources.map(async ({ entry, support, targetPolicy }) => {
    if (recordSpecifiers && entry.nameOnly) (declarationSpecifiers ??= []).push(entry.spec);
    return await resolveModuleSpecifierEdges(
      entry,
      {
        support,
        file,
        projectRoot,
        workspaceConfig,
        matchPath,
        resolveNodeModules: !!opts.resolveNodeModules,
        ...(opts.resolutionHints ? { resolutionHints: opts.resolutionHints } : {}),
        ...(opts.languageExtensions ? { languageExtensions: opts.languageExtensions } : {}),
        ...(opts.report ? { report: opts.report } : {}),
        ...(opts.parsedFiles ? { parsedFiles: opts.parsedFiles } : {}),
      },
      targetPolicy,
    );
  });
  const { onFileSpecifier } = opts;

  for (const resolvedEdge of await Promise.all(edgeResolutionTasks)) {
    if (!resolvedEdge) continue;
    for (const edgeEntry of resolvedEdge) {
      const { to, spec, raw, typeOnly, resolved, confidence, includeForm, nameOnly } = edgeEntry;
      const spelling = raw ?? spec;
      if (onFileSpecifier && to.type === "file") onFileSpecifier(spelling);
      edges.push({
        from: normalizedFile,
        to,
        raw: spelling,
        ...(typeOnly !== undefined && { typeOnly }),
        ...(resolved !== undefined && { resolved }),
        ...(confidence !== undefined && { confidence }),
        ...(includeForm ? { includeForm } : {}),
        ...(nameOnly ? { nameOnly: true } : {}),
      });
    }
  }

  const deduplicated = deduplicateEdges(edges);
  emitCacheEntry(deduplicated, declarationSpecifiers);
  return deduplicated;
}
