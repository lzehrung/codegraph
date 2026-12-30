import path from "node:path";
import { readWithEngine, type EngineBuild } from "./engine/build.js";
import { selectEngine } from "./engine/selection.js";
import { collectWorkspaceManifestDependencyEdges } from "./indexer/build-cache/manifest.js";
import { normalizeGraphOptions } from "./indexer/build-cache/options.js";
import { isUnsupportedParserInputError } from "./languages/file-prep.js";
import type { Edge, Graph } from "./types.js";
import { listProjectFiles } from "./util/project-files.js";
import { loadWorkspaceConfig } from "./util/workspace.js";
import { fileIdentityKey, normalizePath, normalizeResolutionHints } from "./util/paths.js";
import { currentProbeCache, runWithProbeCache } from "./util/fs-probe-cache.js";
import { setPythonResolutionFiles } from "./util/resolution/python.js";
import { mapLimit } from "./util/concurrency.js";
import { appendToArrayMap, pushAll } from "./util/collections.js";
import { logWithLevel } from "./logging.js";
import type { LogLevel } from "./logging.js";
import { assertNativeRequiredAvailable, isNativeRequiredUnavailableError } from "./native/tree-sitter-native.js";
import { initNativeBackendReport } from "./native/native-backend-report.js";
import { collectAngularJsFrameworkEdges } from "./graphs/angularjs.js";
import type { GraphCacheEntry } from "./graphs/types.js";
import type { LanguageExtensionMap } from "./languages.js";
import type { BuildOptions, BuildReport, ModuleIndex } from "./indexer/types.js";
import type { ParsedFileContext } from "./indexer/parse-context.js";
import { collectEdgesForFile, hasBetterProvenance, type FileEdgeSource } from "./graph-edge-collector.js";
import { edgeKey } from "./util/graph-edges.js";
import { projectEdgeDigest } from "./graphs/project-edge-digest.js";
import { isSqlFilePath } from "./languages/sql/classify-sql-file.js";
import { buildSqlFactCache, sqlCorpusSignature } from "./languages/sql/source-graph.js";
import { compareStrings } from "./util/strings.js";

type GraphFileSignature = { sig: string; gitSig?: string; cacheSig?: string };

function canReuseSqlEdgeCache(
  file: string,
  sqlCorpusSig: string | undefined,
  fileSignatures: Map<string, GraphFileSignature> | undefined,
  cachedFileEdges: Map<string, GraphCacheEntry> | undefined,
): boolean {
  if (!sqlCorpusSig || !fileSignatures || !cachedFileEdges) return false;
  const signature = fileSignatures.get(file);
  const cached = cachedFileEdges.get(file);
  if (!signature || !cached || cached.sqlCorpusSig !== sqlCorpusSig) return false;
  const matchesGitSig = !!signature.gitSig && !!cached.gitSig && cached.gitSig === signature.gitSig;
  return matchesGitSig || cached.sig === signature.sig;
}

/**
 * The edges of each file in turn, in the order of `files`: the order a full build lists them in. Edges of a file that
 * `files` does not list follow, and the edges of one file keep their order.
 */
function edgesInFileOrder(files: readonly string[], edgeGroups: ReadonlyArray<readonly Edge[]>): Edge[] {
  const edgesBySource = new Map<string, Edge[]>();
  for (const group of edgeGroups) {
    for (const edge of group) appendToArrayMap(edgesBySource, fileIdentityKey(edge.from), edge);
  }
  const ordered: Edge[] = [];
  for (const file of files) {
    const source = fileIdentityKey(file);
    const edges = edgesBySource.get(source);
    if (!edges) continue;
    pushAll(ordered, edges);
    edgesBySource.delete(source);
  }
  for (const edges of edgesBySource.values()) pushAll(ordered, edges);
  return ordered;
}

type CollectGraphOptions = {
  parsed?: Map<string, ParsedFileContext>;
  edgeSources?: ReadonlyMap<string, FileEdgeSource>;
  threads?: number;
  resolveNodeModules?: boolean;
  dynamicImportHeuristics?: boolean;
  resolutionHints?: string[];
  fileSignatures?: Map<string, GraphFileSignature>;
  cachedFileEdges?: Map<string, GraphCacheEntry>;
  onFileEdges?: (file: string, entry: GraphCacheEntry) => void;
  /** @internal The final write set (including widened SQL rows) and proof of the project-edge contribution. */
  onGraphEdges?: (replaced: ReadonlySet<string>, digest: string | undefined) => void;
  report?: BuildReport;
  baseGraph?: Graph;
  additionalEdges?: readonly Edge[];
  replaceFiles?: Set<string>;
  logLevel?: LogLevel;
  /** Every project file in listing order: the graph lists its nodes, and the edges of each file, in this order. */
  allFiles?: string[];
  languageExtensions?: LanguageExtensionMap;
  angularJsModules?: Iterable<Pick<ModuleIndex, "file" | "angularJsFacts">>;
};

/** The part of a graph that starts in some of its files. */
export function partOfGraph({ edges, nodes }: Graph, files: readonly string[]): Graph {
  const own = new Set(files.map((file) => fileIdentityKey(file)));
  const part = edges.filter(({ from }) => own.has(fileIdentityKey(from)));
  const targets = new Set(part.flatMap(({ to }) => (to.type === "file" ? [to.path] : [])));
  return {
    edges: part,
    nodes: new Set([...nodes].filter((node) => targets.has(node) || own.has(fileIdentityKey(node)))),
  };
}

/**
 * The dependencies of some files, the same that an index of the project has. Names lead to files that the caller need not
 * have listed, so the whole project is read unless `allFiles` lists it. No cache is read or written.
 */
export async function collectGraph(projectRoot: string, files: string[], opts?: CollectGraphOptions): Promise<Graph> {
  if (!currentProbeCache()) return runWithProbeCache(() => collectGraph(projectRoot, files, opts));
  assertNativeRequiredAvailable();
  const project = opts?.allFiles ?? (await listProjectFiles(projectRoot));
  // The caller can spell a path in another way than the listing, and its spelling stands in the graph.
  const spellings = new Map([...project, ...files].map((file) => [fileIdentityKey(file), normalizePath(file)]));
  const listed = Array.from(spellings.values());
  const { threads, logLevel, languageExtensions, report } = opts ?? {};
  const buildOptions: BuildOptions = {
    graph: normalizeGraphOptions(opts),
    ...(threads ? { threads } : {}),
    ...(logLevel ? { logLevel } : {}),
    ...(languageExtensions ? { languageExtensions } : {}),
    ...(report ? { report } : {}),
  };
  initNativeBackendReport(report);
  const selection = selectEngine(listed, buildOptions, report);
  const engineBuild = selection && (await readWithEngine(selection, projectRoot, listed, { opts: buildOptions }));
  engineBuild?.reportFiles(report);
  const packages = files.map(normalizePath).filter((file) => path.basename(file) === "package.json");
  const packageEdges = await collectWorkspaceManifestDependencyEdges(projectRoot, packages, undefined, logLevel);
  return await assembleGraph(
    projectRoot,
    files,
    { ...opts, additionalEdges: [...packageEdges, ...(opts?.additionalEdges ?? [])] },
    engineBuild?.rows,
  );
}

/** Collects the edges of every file that `engineRows` does not have, and puts all of them in order. */
export async function assembleGraph(
  projectRoot: string,
  files: string[],
  opts?: CollectGraphOptions,
  engineRows?: EngineBuild["rows"],
): Promise<Graph> {
  if (!currentProbeCache()) return runWithProbeCache(() => assembleGraph(projectRoot, files, opts, engineRows));
  assertNativeRequiredAvailable();
  const normalizedFiles = files.map(normalizePath);
  const normalizedAllFiles = opts?.allFiles ? opts.allFiles.map(normalizePath) : normalizedFiles;
  setPythonResolutionFiles(normalizedAllFiles);
  const isSqlFile = (file: string): boolean => isSqlFilePath(file, opts?.languageExtensions);
  const hasExplicitReplace = !!opts?.replaceFiles;
  const requestedReplaceSet = hasExplicitReplace
    ? new Set(Array.from(opts.replaceFiles ?? [], (file) => normalizePath(file)))
    : new Set<string>(normalizedFiles);
  const sqlFiles = Array.from(new Set(normalizedAllFiles.filter(isSqlFile))).sort((left, right) =>
    compareStrings(left, right),
  );
  const sqlFactsMayHaveChanged = normalizedFiles.some(isSqlFile) || Array.from(requestedReplaceSet).some(isSqlFile);
  const filesToCollect = sqlFactsMayHaveChanged
    ? Array.from(new Set([...normalizedFiles, ...sqlFiles]))
    : normalizedFiles;
  const replaceSet = sqlFactsMayHaveChanged
    ? new Set([...Array.from(requestedReplaceSet), ...sqlFiles])
    : requestedReplaceSet;
  const baseGraph = opts?.baseGraph;
  const graph: Graph = baseGraph
    ? {
        nodes: new Set(baseGraph.nodes),
        edges: baseGraph.edges.filter((edge) => !replaceSet.has(edge.from)),
      }
    : { nodes: new Set(filesToCollect), edges: [] };
  for (const file of filesToCollect) graph.nodes.add(file);
  const workspaceConfig = await loadWorkspaceConfig(projectRoot);
  const resolutionHints = normalizeResolutionHints(opts?.resolutionHints);
  initNativeBackendReport(opts?.report);
  const sqlCorpusSig = sqlCorpusSignature(sqlFiles, opts?.fileSignatures);
  const sqlFactCacheNeeded =
    !!sqlFiles.length &&
    filesToCollect.some((file) => {
      if (!isSqlFile(file)) return false;
      const shouldReplace = hasExplicitReplace && replaceSet.has(file);
      return shouldReplace || !canReuseSqlEdgeCache(file, sqlCorpusSig, opts?.fileSignatures, opts?.cachedFileEdges);
    });
  const sqlFactCache = sqlFactCacheNeeded
    ? await buildSqlFactCache(normalizedAllFiles, opts?.languageExtensions)
    : undefined;

  const conc = Math.max(1, Math.min(Number(opts?.threads || 0) || 32, 128));

  const addEdgeTargetsToGraph = (edges: Edge[]) => {
    for (const edge of edges) {
      if (edge.to.type === "file") graph.nodes.add(edge.to.path);
    }
  };

  const uniqueEdges = new Map<string, Edge>();
  const mergeEdges = (edges: readonly Edge[]): void => {
    for (const edge of edges) {
      // Runtime and type-only imports, and angle and quoted C/C++ includes, are distinct edges.
      const key = edgeKey(edge);
      const previous = uniqueEdges.get(key);
      if (!previous || hasBetterProvenance(edge, previous)) uniqueEdges.set(key, edge);
    }
  };

  if (graph.edges.length) {
    addEdgeTargetsToGraph(graph.edges);
  }

  let collectionFailed = false;
  const filePromises = await mapLimit(filesToCollect, conc, async (file) => {
    const sigEntry = opts?.fileSignatures?.get(file);
    if (opts?.onGraphEdges && !sigEntry?.sig) collectionFailed = true;
    const row = engineRows?.get(file);
    if (row) {
      if (row.failure) logWithLevel(opts?.logLevel, "warn", `Warning: Failed to process file ${file}:`, row.failure);
      if (sigEntry) opts?.onFileEdges?.(file, { ...sigEntry, edges: row.edges });
      return row.edges;
    }
    try {
      const shouldReplace = hasExplicitReplace && replaceSet.has(file);
      const cachedFileEdges = !shouldReplace ? opts?.cachedFileEdges?.get(file) : undefined;
      const key = fileIdentityKey(file);
      const parsedEntry = opts?.edgeSources?.get(key) ?? opts?.parsed?.get(key);
      const edges = await collectEdgesForFile(file, projectRoot, workspaceConfig, {
        ...(parsedEntry ? { parsed: parsedEntry } : {}),
        ...(opts?.parsed ? { parsedFiles: opts.parsed } : {}),
        resolveNodeModules: !!opts?.resolveNodeModules,
        dynamicImportHeuristics: !!opts?.dynamicImportHeuristics,
        resolutionHints,
        ...(sigEntry ? { fileSignature: sigEntry } : {}),
        ...(sqlCorpusSig ? { sqlCorpusSig } : {}),
        ...(cachedFileEdges ? { cachedFileEdges } : {}),
        ...(opts?.onFileEdges ? { onFileEdges: opts.onFileEdges } : {}),
        ...(opts?.report ? { report: opts.report } : {}),
        allFiles: normalizedAllFiles,
        ...(sqlFactCache ? { sqlFactCache } : {}),
        ...(opts?.languageExtensions ? { languageExtensions: opts.languageExtensions } : {}),
      });
      addEdgeTargetsToGraph(edges);
      return edges;
    } catch (error) {
      if (isNativeRequiredUnavailableError(error)) throw error;
      if (isUnsupportedParserInputError(error)) {
        if (opts?.onFileEdges && sigEntry?.sig) {
          opts.onFileEdges(file, {
            sig: sigEntry.sig,
            ...(sigEntry.gitSig ? { gitSig: sigEntry.gitSig } : {}),
            edges: [],
          });
        }
        return [] as Edge[];
      }
      collectionFailed = true;
      logWithLevel(opts?.logLevel, "warn", `Warning: Failed to process file ${file} for graph:`, error);
      return [] as Edge[];
    }
  });

  const allEdges = filePromises;
  const newEdges = allEdges.flat();
  const angularJsEdges = await collectAngularJsFrameworkEdges(
    projectRoot,
    filesToCollect,
    workspaceConfig,
    opts?.parsed,
    opts?.angularJsModules ?? (engineRows && filesToCollect.flatMap((file) => engineRows.get(file)?.module ?? [])),
  );
  addEdgeTargetsToGraph(angularJsEdges);
  // A full build lists each file's edges in turn, then the workspace manifests' edges, then the AngularJS edges. The
  // retained edges of a cached graph and the recollected ones interleave in that order by source file.
  const fileEdges = edgesInFileOrder(normalizedAllFiles, [graph.edges, newEdges]);
  mergeEdges(fileEdges);
  const ordinaryCount = uniqueEdges.size;
  mergeEdges(opts?.additionalEdges ?? []);
  mergeEdges(angularJsEdges);
  graph.edges = [...uniqueEdges.values()];
  graph.nodes = new Set(normalizedAllFiles);
  addEdgeTargetsToGraph(graph.edges);
  if (opts?.onGraphEdges) {
    const digest = collectionFailed ? undefined : projectEdgeDigest(projectRoot, graph.edges, ordinaryCount);
    opts.onGraphEdges(replaceSet, digest);
  }
  return graph;
}
