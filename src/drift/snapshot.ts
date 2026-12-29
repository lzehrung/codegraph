import path from "node:path";
import { findDuplicates, type DuplicateGroup, type DuplicateUnitRef } from "../duplicates.js";
import { getHotspots } from "../graphs/hotspots.js";
import { findDetailedCycles, getUnresolvedImports, sortDetailedCycles } from "../graphs/queries.js";
import { buildProjectIndex, buildProjectIndexFromFiles } from "../indexer/build-index.js";
import { getApiSurface } from "../indexer/symbols.js";
import type { Edge } from "../types.js";
import { DEFAULT_PROJECT_PATTERNS, listProjectFiles } from "../util/project-files.js";
import { isPathUnderIncludeRoots, normalizeIncludeRootsAbsolute } from "../util/include-roots.js";
import { normalizePath, toProjectDisplayPath } from "../util/paths.js";
import { countFilesByLanguage } from "./languages.js";
import {
  ARCHITECTURE_SNAPSHOT_SCHEMA_VERSION,
  type ArchitectureCycle,
  type ArchitectureDuplicateSummary,
  type ArchitectureGraphEdge,
  type ArchitectureHotspot,
  type ArchitecturePublicApiSymbol,
  type ArchitectureSnapshot,
  type ArchitectureSnapshotOptions,
  type ArchitectureUnresolvedImport,
} from "./types.js";
import { toArchitectureGraphEdges } from "./graph-edges.js";
import { compareStrings } from "../util/strings.js";

const DEFAULT_DUPLICATE_LIMIT = 50;

function normalizeRoot(root: string): string {
  return normalizePath(path.resolve(root));
}

async function listFilesForSnapshot(root: string, options: ArchitectureSnapshotOptions): Promise<string[] | undefined> {
  if (!options.includeRoots?.length) return undefined;
  const roots = normalizeIncludeRootsAbsolute(root, options.includeRoots);
  const files = await listProjectFiles(root, DEFAULT_PROJECT_PATTERNS, options.discovery);
  return files.filter((file) => isPathUnderIncludeRoots(normalizePath(file), roots)).sort();
}

function cycleKey(files: readonly string[]): string {
  return [...files].sort().join("\0");
}

function toSnapshotCycles(root: string, cycles: ReturnType<typeof findDetailedCycles>): ArchitectureCycle[] {
  return sortDetailedCycles(cycles, "priority")
    .map((cycle) => {
      const files = cycle.files.map((file) => toProjectDisplayPath(root, file)).sort();
      return {
        key: cycleKey(files),
        files,
        priorityScore: cycle.priorityScore,
        size: cycle.fileCount,
      };
    })
    .sort((left, right) => compareStrings(left.key, right.key));
}

function toSnapshotHotspots(root: string, hotspots: ReturnType<typeof getHotspots>): ArchitectureHotspot[] {
  return hotspots
    .map((entry) => ({
      file: toProjectDisplayPath(root, entry.file),
      fanIn: entry.fanIn,
      fanOut: entry.fanOut,
      score: entry.score,
    }))
    .sort((left, right) => compareStrings(left.file, right.file));
}

function toSnapshotUnresolved(
  root: string,
  graph: Parameters<typeof getUnresolvedImports>[0],
): { total: number; imports: ArchitectureUnresolvedImport[] } {
  const unresolved: ArchitectureUnresolvedImport[] = [];
  for (const item of getUnresolvedImports(graph, { projectRoot: root })) {
    for (const importer of item.importers) {
      const file = toProjectDisplayPath(root, importer.file);
      unresolved.push({
        key: `${file}\0${importer.raw}`,
        file,
        specifier: importer.raw,
      });
    }
  }
  return {
    total: unresolved.length,
    imports: unresolved.sort((left, right) => compareStrings(left.key, right.key)),
  };
}

function toSnapshotPublicApi(
  root: string,
  index: Parameters<typeof getApiSurface>[0],
): Pick<ArchitectureSnapshot, "publicApi" | "partialPublicApiFiles"> {
  const symbols: ArchitecturePublicApiSymbol[] = [];
  const partial: string[] = [];
  for (const item of getApiSurface(index)) {
    const file = toProjectDisplayPath(root, item.file);
    if (item.coverage === "partial") partial.push(file);
    const forwarded = item.starNames && !item.coverage ? new Set(item.starNames) : undefined;
    for (const exp of item.exports) {
      if (forwarded && exp.kind === "exportStar") continue;
      forwarded?.delete(exp.exportedAs);
      symbols.push({
        id: `${file}#${exp.exportedAs}:${exp.kind}`,
        file,
        name: exp.exportedAs,
        kind: exp.kind,
      });
    }
    if (forwarded) {
      for (const name of forwarded) symbols.push({ id: `${file}#${name}:reexport`, file, name, kind: "reexport" });
    }
  }
  return {
    publicApi: symbols.sort((left, right) => compareStrings(left.id, right.id)),
    ...(partial.length ? { partialPublicApiFiles: partial.sort(compareStrings) } : {}),
  };
}

/**
 * Identifies a duplicate unit without line positions so that inserting or
 * removing lines above an unchanged clone does not rewrite its group key.
 */
function duplicateUnitIdentity(unit: DuplicateUnitRef): string {
  const span = Math.max(1, unit.endLine - unit.startLine + 1);
  return [
    unit.file,
    unit.languageId,
    unit.kind,
    unit.name ?? "",
    unit.symbolKind ?? "",
    String(unit.tokenCount),
    String(span),
  ].join("\0");
}

function duplicateGroupKey(group: Pick<DuplicateGroup, "primaryLeft" | "primaryRight">): string {
  const left = duplicateUnitIdentity(group.primaryLeft);
  const right = duplicateUnitIdentity(group.primaryRight);
  return left < right ? `${left}<->${right}` : `${right}<->${left}`;
}

async function duplicateSummary(
  index: Parameters<typeof findDuplicates>[0],
  limit: number,
): Promise<ArchitectureDuplicateSummary> {
  const duplicateOptions = {
    limit,
    minConfidence: "medium" as const,
    ...(index.projectRoot ? { projectRoot: index.projectRoot } : {}),
  };
  const result = await findDuplicates(index, duplicateOptions);
  const topGroupKeys = result.groups.map(duplicateGroupKey).sort();
  return {
    groups: { total: result.groups.length + result.omittedCounts.groups },
    topGroupKeys,
  };
}

function toSnapshotEdges(root: string, edges: readonly Edge[]): ArchitectureGraphEdge[] {
  return toArchitectureGraphEdges(edges, (file) => toProjectDisplayPath(root, file));
}

export async function buildArchitectureSnapshot(
  rootInput: string,
  options: ArchitectureSnapshotOptions = {},
): Promise<ArchitectureSnapshot> {
  const root = normalizeRoot(rootInput);
  const files = await listFilesForSnapshot(root, options);
  const indexOptions = {
    ...options.index,
    ...(options.discovery !== undefined ? { discovery: options.discovery } : {}),
    ...(options.graph !== undefined ? { graph: options.graph } : {}),
  };
  const index = files
    ? await buildProjectIndexFromFiles(root, files, indexOptions)
    : await buildProjectIndex(root, indexOptions);
  const includeRoots = options.includeRoots ? normalizeIncludeRootsAbsolute(root, options.includeRoots) : [];
  const indexedFiles = Array.from(index.byFile.values(), (module) => module.file).sort();

  return {
    schemaVersion: ARCHITECTURE_SNAPSHOT_SCHEMA_VERSION,
    root,
    files: {
      total: indexedFiles.length,
      byLanguage: countFilesByLanguage(indexedFiles),
    },
    hotspots: toSnapshotHotspots(root, getHotspots(index.graph, { includeRoots })),
    cycles: toSnapshotCycles(root, findDetailedCycles(index.graph)),
    unresolved: toSnapshotUnresolved(root, index.graph),
    ...toSnapshotPublicApi(root, index),
    duplicates: await duplicateSummary(index, options.duplicateLimit ?? DEFAULT_DUPLICATE_LIMIT),
    graphEdges: toSnapshotEdges(root, index.graph.edges),
  };
}
