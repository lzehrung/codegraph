import { performance } from "node:perf_hooks";
import fs from "node:fs";
import path from "node:path";
import { findDuplicates, type DuplicateConfidence, type DuplicateGroup } from "../duplicates.js";
import { findDetailedCycles, getUnresolvedImports } from "../graphs/queries.js";
import { getHotspots } from "../graphs/hotspots.js";
import type { GraphBuildOptions } from "../graphs/types.js";
import { buildDiscoveredProjectIndex } from "../indexer/build-index.js";
import { loadCurrentProjectIndex } from "../indexer/load-current-index.js";
import type { BuildOptions, CacheLocation } from "../indexer/types.js";
import {
  getNativeTreeSitterLoadError,
  getNativeTreeSitterSupportedLanguageIds,
  isNativeTreeSitterAvailable,
} from "../native/tree-sitter-native.js";
import { cacheRoot } from "../indexer/build-cache/location.js";
import { restrictGraphToIncludeRoots } from "../util/include-roots.js";
import { supportForFile } from "../languages.js";
import type { LanguageExtensionMap } from "../languages.js";
import { normalizePath, toProjectDisplayPath } from "../util/paths.js";
import {
  createProjectDiscoveryContext,
  type ProjectDiscoveryContext,
  type ProjectFileDiscoveryOptions,
} from "../util/project-files.js";
import { parseCliCacheOptions, parsePositiveIntegerOption } from "./options.js";
import { writeCliOutput } from "./pretty.js";
import type { CommandReport } from "./context.js";
import { compareStrings } from "../util/strings.js";

const INSPECT_DUPLICATE_MIN_TOKENS = 60;
const INSPECT_DUPLICATE_MAX_PAIRS = 20_000;

type IndexCacheMetadata = {
  manifestPath: string;
  updatedAt?: number;
  lastCommit?: string;
};

type InspectReport = {
  root: string;
  includeRoots: string[];
  indexCache?: IndexCacheMetadata;
  backend: {
    native: {
      available: boolean;
      loadError?: string;
      supportedLanguageIds: string[];
    };
  };
  files: {
    total: number;
    byLanguage: Record<string, number>;
  };
  hotspots: Array<{
    file: string;
    fanIn: number;
    fanOut: number;
    score: number;
  }>;
  unresolved: {
    total: number;
    top: Array<{ name: string; importerCount: number }>;
  };
  cycles: {
    total: number;
    top: Array<{
      files: string[];
      priorityScore: number;
      size: number;
    }>;
  };
  duplicates:
    | { enabled: false }
    | {
        enabled: true;
        total: number;
        omitted: number;
        minConfidence: DuplicateConfidence;
        top: DuplicateOpportunitySummary[];
      };
  recommendedCommands: string[];
};

type DuplicateOpportunitySummary = {
  confidence: DuplicateConfidence;
  cloneType: DuplicateGroup["cloneType"];
  score: number;
  left: DuplicateOpportunitySide;
  right: DuplicateOpportunitySide;
  rawPairCount: number;
  reasons: string[];
};

type DuplicateOpportunitySide = {
  file: string;
  startLine: number;
  endLine: number;
  tokenCount: number;
  name?: string;
};

export type InspectCommandContext = {
  projectRootFs: string;
  includeRootsAbs: string[];
  discoveryOptions: ProjectFileDiscoveryOptions;
  languageExtensions: LanguageExtensionMap | undefined;
  graphOptions: GraphBuildOptions | undefined;
  workerOpts: { useNativeWorkers: true } | Record<string, never>;
  progressHandler: BuildOptions["onProgress"];
  cacheLocation: CacheLocation | undefined;
  getOpt: (name: string) => string | undefined;
  hasFlag: (name: string) => boolean;
  resolveFilesFromRoots: (discoveryContext?: ProjectDiscoveryContext) => Promise<string[]>;
  writeJSONLine: (value: unknown) => void;
  writeStdoutLine: (message: string) => void;
  writeStderrLine: (message: string) => void;
  reportFile?: string | undefined;
  commandReport?: CommandReport | undefined;
  writeCommandReport?: (report: CommandReport, reportFile: string | undefined) => Promise<void>;
};

function defaultCacheIndexPath(
  projectRoot: string,
  cacheDir: string | undefined,
  cacheLocation: CacheLocation | undefined,
): string {
  return cacheRoot(projectRoot, {
    cache: "disk",
    ...(cacheDir ? { cacheDir } : {}),
    ...(cacheLocation ? { cacheLocation } : {}),
  });
}

function defaultCacheManifestPath(
  projectRoot: string,
  cacheDir: string | undefined,
  cacheLocation: CacheLocation | undefined,
): string {
  return path.join(defaultCacheIndexPath(projectRoot, cacheDir, cacheLocation), "manifest.json");
}

function readIndexCacheMetadata(
  projectRoot: string,
  cacheDir: string | undefined,
  cacheLocation: CacheLocation | undefined,
): IndexCacheMetadata | null {
  const manifestPath = defaultCacheManifestPath(projectRoot, cacheDir, cacheLocation);
  try {
    const raw = fs.readFileSync(manifestPath, "utf8");
    const parsed = JSON.parse(raw) as {
      updatedAt?: number;
      lastCommit?: string;
    };
    return {
      manifestPath: normalizePath(manifestPath),
      ...(typeof parsed.updatedAt === "number" ? { updatedAt: parsed.updatedAt } : {}),
      ...(typeof parsed.lastCommit === "string" && parsed.lastCommit ? { lastCommit: parsed.lastCommit } : {}),
    };
  } catch {
    return null;
  }
}

function formatIndexCacheMetadata(metadata: IndexCacheMetadata): string {
  const updatedAt = metadata.updatedAt !== undefined ? new Date(metadata.updatedAt).toISOString() : "unknown";
  const lastCommit = metadata.lastCommit ?? "unknown";
  return `Index cache: manifest=${metadata.manifestPath} updatedAt=${updatedAt} lastCommit=${lastCommit}`;
}

function inspectBuildOptions(context: InspectCommandContext): BuildOptions {
  return {
    ...parseCliCacheOptions(context),
    ...(context.cacheLocation ? { cacheLocation: context.cacheLocation } : {}),
    discovery: context.discoveryOptions,
    ...(context.languageExtensions ? { languageExtensions: context.languageExtensions } : {}),
    ...(context.progressHandler ? { onProgress: context.progressHandler } : {}),
    ...context.workerOpts,
    ...(context.graphOptions ? { graph: context.graphOptions } : {}),
    ...(context.commandReport?.index ? { report: context.commandReport.index } : {}),
  };
}

async function loadReportIndex(context: InspectCommandContext, options: BuildOptions) {
  const { projectRootFs: projectRoot, includeRootsAbs } = context;

  // Positional roots and one-off CLI globs narrow the source list, not just the output graph.
  const hasScanGlobs = context.getOpt("--include-glob") !== undefined || context.getOpt("--ignore-glob") !== undefined;
  if (includeRootsAbs.length || hasScanGlobs) {
    const resolveStart = performance.now();
    const discoveryContext = createProjectDiscoveryContext(projectRoot);
    const files = await context.resolveFilesFromRoots(discoveryContext);
    if (context.commandReport) {
      context.commandReport.timings.resolveFilesMs = Math.round(performance.now() - resolveStart);
    }
    const index = await loadCurrentProjectIndex({
      root: projectRoot,
      scope: { kind: "resolved-files", files },
      options: { ...options, discoveryContext },
    });
    return { index, indexCache: null, files };
  }

  // Whole-project reports can reuse the project index. Use the build's accepted membership, not a second listing.
  const useDiskCache = (options.cache ?? "disk") === "disk";
  const indexCache = useDiskCache ? readIndexCacheMetadata(projectRoot, options.cacheDir, options.cacheLocation) : null;
  if (indexCache) context.writeStderrLine(formatIndexCacheMetadata(indexCache));
  let files: string[] = [];
  const index = await buildDiscoveredProjectIndex(
    projectRoot,
    { ...options, cache: options.cache ?? "disk" },
    {
      onSourceFiles: (accepted) => {
        files = accepted;
      },
    },
  );
  return { index, indexCache, files };
}

function summarizeDuplicateSide(side: DuplicateGroup["primaryLeft"]): DuplicateOpportunitySide {
  return {
    file: side.file,
    startLine: side.startLine,
    endLine: side.endLine,
    tokenCount: side.tokenCount,
    ...(side.name ? { name: side.name } : {}),
  };
}

function summarizeDuplicateGroup(group: DuplicateGroup): DuplicateOpportunitySummary {
  return {
    confidence: group.confidence,
    cloneType: group.cloneType,
    score: group.score,
    left: summarizeDuplicateSide(group.primaryLeft),
    right: summarizeDuplicateSide(group.primaryRight),
    rawPairCount: group.rawPairCount,
    reasons: group.reasons,
  };
}

function countFilesByLanguage(
  files: Iterable<string>,
  languageExtensions?: LanguageExtensionMap,
): Record<string, number> {
  const byLanguage: Record<string, number> = {};
  for (const file of files) {
    const languageId = supportForFile(file, languageExtensions)?.id ?? "other";
    byLanguage[languageId] = (byLanguage[languageId] ?? 0) + 1;
  }
  return byLanguage;
}

function buildRecommendedInspectCommands(
  projectRoot: string,
  includeRoots: string[],
  hasCycles: boolean,
  hasUnresolvedImports: boolean,
  cacheDir: string | undefined,
  cacheLocation: CacheLocation | undefined,
): string[] {
  const rootFlag = `--root "${normalizePath(projectRoot)}"`;
  const targetSuffix = includeRoots.length
    ? ` ${includeRoots.map((root) => `"${normalizePath(root)}"`).join(" ")}`
    : "";
  const commands = [
    `codegraph hotspots ${rootFlag}${targetSuffix} --limit 20 --json`,
    `codegraph graph ${rootFlag}${targetSuffix} --json --symbols-detailed`,
    `codegraph duplicates ${rootFlag}${targetSuffix} --json --min-confidence medium --limit 20 --include-same-file`,
  ];
  if (hasUnresolvedImports) {
    commands.push(`codegraph unresolved ${rootFlag}${targetSuffix} --json`);
  }
  if (hasCycles) {
    commands.push(`codegraph cycles ${rootFlag}${targetSuffix} --sort priority --json`);
  }
  commands.push(`codegraph doctor "${normalizePath(defaultCacheIndexPath(projectRoot, cacheDir, cacheLocation))}"`);
  return commands;
}
function formatInspectLanguageCounts(byLanguage: Record<string, number>): string {
  const entries = Object.entries(byLanguage).sort(
    (left, right) => right[1] - left[1] || compareStrings(left[0], right[0]),
  );
  if (!entries.length) {
    return "(none)";
  }
  return entries.map(([languageId, count]) => `${languageId} ${count}`).join(", ");
}

function formatDuplicateSide(side: DuplicateOpportunitySide): string {
  const lineRange = side.startLine === side.endLine ? `${side.startLine}` : `${side.startLine}-${side.endLine}`;
  let label = `${side.file}:${lineRange}`;
  if (side.name) {
    label += ` ${side.name}`;
  }
  return `${label} (${side.tokenCount} tokens)`;
}

function formatInspectReport(report: InspectReport): string {
  const lines = [
    `Root: ${report.root}`,
    `Include roots: ${report.includeRoots.length ? report.includeRoots.join(", ") : "(whole project)"}`,
    `Files: ${report.files.total} total (${formatInspectLanguageCounts(report.files.byLanguage)})`,
    `Native parser: ${report.backend.native.available ? "available" : "unavailable"}`,
  ];
  if (report.indexCache) {
    lines.push(`Index cache: ${report.indexCache.manifestPath}`);
  }
  if (report.backend.native.loadError) {
    lines.push(`Native load error: ${report.backend.native.loadError}`);
  }

  lines.push("Hotspots:");
  if (!report.hotspots.length) {
    lines.push("- (none)");
  } else {
    for (const hotspot of report.hotspots) {
      lines.push(
        `- ${hotspot.file} (fan-in ${hotspot.fanIn}, fan-out ${hotspot.fanOut}, score ${hotspot.score.toFixed(1)})`,
      );
    }
  }

  lines.push(`Unresolved imports: ${report.unresolved.total}`);
  if (!report.unresolved.top.length) {
    lines.push("- (none)");
  } else {
    for (const entry of report.unresolved.top) {
      lines.push(`- ${entry.name} (${entry.importerCount} importer${entry.importerCount === 1 ? "" : "s"})`);
    }
  }

  lines.push(`Cycles: ${report.cycles.total}`);
  if (!report.cycles.top.length) {
    lines.push("- (none)");
  } else {
    for (const cycle of report.cycles.top) {
      lines.push(`- ${cycle.size} file(s), priority ${cycle.priorityScore.toFixed(1)}: ${cycle.files.join(" -> ")}`);
    }
  }

  if (!report.duplicates.enabled) {
    lines.push("Duplicates: disabled");
  } else {
    lines.push(
      `Duplicates: ${report.duplicates.total} group(s), min confidence ${report.duplicates.minConfidence}, omitted ${report.duplicates.omitted}`,
    );
    if (!report.duplicates.top.length) {
      lines.push("- (none)");
    } else {
      for (const duplicate of report.duplicates.top) {
        lines.push(
          `- ${duplicate.confidence}/${duplicate.cloneType} score ${duplicate.score.toFixed(2)}: ${formatDuplicateSide(duplicate.left)} <-> ${formatDuplicateSide(duplicate.right)}`,
        );
      }
    }
  }

  lines.push("Recommended commands:");
  if (!report.recommendedCommands.length) {
    lines.push("- (none)");
  } else {
    for (const command of report.recommendedCommands) {
      lines.push(`- ${command}`);
    }
  }
  return lines.join("\n");
}

async function buildInspectReport(
  context: InspectCommandContext,
  options: BuildOptions,
  limit: number,
  includeDuplicates: boolean,
): Promise<InspectReport> {
  const { projectRootFs: projectRoot, includeRootsAbs: includeRoots } = context;
  const { index, indexCache, files } = await loadReportIndex(context, options);
  const graph = restrictGraphToIncludeRoots(index.graph, includeRoots, normalizePath);
  const hotspots = getHotspots(graph, { limit });
  const unresolved = getUnresolvedImports(graph, { projectRoot });
  const cycles = findDetailedCycles(graph);
  let duplicates: InspectReport["duplicates"] = { enabled: false };
  if (includeDuplicates) {
    const minConfidence: DuplicateConfidence = "high";
    const duplicateResult = await findDuplicates(index, {
      projectRoot,
      files,
      includeSameFile: true,
      minConfidence,
      minTokens: INSPECT_DUPLICATE_MIN_TOKENS,
      maxPairs: INSPECT_DUPLICATE_MAX_PAIRS,
      limit,
    });
    duplicates = {
      enabled: true,
      total:
        duplicateResult.groups.length +
        duplicateResult.omittedCounts.groups +
        duplicateResult.omittedCounts.candidatePairs,
      omitted: duplicateResult.omittedCounts.groups + duplicateResult.omittedCounts.candidatePairs,
      minConfidence,
      top: duplicateResult.groups.map(summarizeDuplicateGroup),
    };
  }
  const loadError = getNativeTreeSitterLoadError();
  return {
    root: normalizePath(projectRoot),
    includeRoots: includeRoots.map(normalizePath),
    ...(indexCache ? { indexCache } : {}),
    backend: {
      native: {
        available: isNativeTreeSitterAvailable(),
        ...(loadError ? { loadError: String(loadError) } : {}),
        supportedLanguageIds: getNativeTreeSitterSupportedLanguageIds(),
      },
    },
    files: {
      total: files.length,
      byLanguage: countFilesByLanguage(files, options.languageExtensions),
    },
    hotspots,
    unresolved: {
      total: unresolved.length,
      top: unresolved.slice(0, limit).map((entry) => ({
        name: entry.name,
        importerCount: entry.importers.length,
      })),
    },
    cycles: {
      total: cycles.length,
      top: cycles.slice(0, limit).map((cycle) => ({
        files: cycle.files.map(normalizePath),
        priorityScore: cycle.priorityScore,
        size: cycle.files.length,
      })),
    },
    duplicates,
    recommendedCommands: buildRecommendedInspectCommands(
      projectRoot,
      includeRoots,
      !!cycles.length,
      !!unresolved.length,
      options.cacheDir,
      options.cacheLocation,
    ),
  };
}

export async function handleInspectCommand(context: InspectCommandContext): Promise<void> {
  const commandStart = performance.now();
  const options = inspectBuildOptions(context);
  const limit = parsePositiveIntegerOption(context.getOpt("--limit"), "--limit", 20);
  const report = await buildInspectReport(context, options, limit, context.hasFlag("--duplicates"));
  writeCliOutput(context, report, formatInspectReport);
  if (context.commandReport && context.writeCommandReport) {
    context.commandReport.timings.commandMs = Math.round(performance.now() - commandStart);
    context.commandReport.timings.totalMs = context.commandReport.timings.commandMs;
    await context.writeCommandReport(context.commandReport, context.reportFile);
  }
}

export async function handleHotspotsCommand(context: InspectCommandContext): Promise<void> {
  const json = context.hasFlag("--json");
  const options = inspectBuildOptions(context);
  const limit = parsePositiveIntegerOption(context.getOpt("--limit"), "--limit", 20);
  const { index } = await loadReportIndex(context, options);
  const graph = restrictGraphToIncludeRoots(index.graph, context.includeRootsAbs, normalizePath);
  const hotspots = getHotspots(graph, { limit });

  if (json) {
    context.writeJSONLine(hotspots);
    return;
  }
  context.writeStdoutLine("Top hotspots (files with high fan-in/out):");
  for (const item of hotspots) {
    context.writeStdoutLine(
      `- ${toProjectDisplayPath(context.projectRootFs, item.file)} (fan-in: ${item.fanIn}, fan-out: ${item.fanOut}, score: ${item.score.toFixed(1)})`,
    );
  }
}
