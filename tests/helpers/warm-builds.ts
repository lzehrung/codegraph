import fsp from "node:fs/promises";
import path from "node:path";
import { expect } from "vitest";
import { previewRenameInSnapshot } from "../../src/agent/rename-preview.js";
import type { AgentProjectSnapshot } from "../../src/agent/session.js";
import { summarizeAnalysis } from "../../src/analysis-summary.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  symbolId,
  type BuildReport,
  type ImportBinding,
  type ProjectIndex,
} from "../../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import type { BuildOptions } from "../../src/indexer/types.js";
import type { Range } from "../../src/types.js";
import { normalizePath } from "../../src/util/paths.js";
import { columnOf } from "../languages/callable-consumer-fixtures.js";

const SETTINGS = { threads: 1, logLevel: "silent" } as const;

export type WarmBuild = {
  name: string;
  build: (root: string, report: BuildReport) => Promise<ProjectIndex>;
};

/**
 * The builds that reuse cached modules, each with `options` added. Each checks added and deleted files through its own
 * invalidation path.
 */
export function warmBuildsWith(options: BuildOptions = {}): readonly WarmBuild[] {
  return [
    {
      name: "memory update",
      build: (root, report) => buildProjectIndexIncremental(root, { ...SETTINGS, ...options, cache: "memory", report }),
    },
    {
      name: "memory-cache full build",
      build: (root, report) => buildProjectIndex(root, { ...SETTINGS, ...options, cache: "memory", report }),
    },
    {
      name: "disk update",
      build: (root, report) => buildProjectIndexIncremental(root, { ...SETTINGS, ...options, cache: "disk", report }),
    },
    {
      name: "disk-cache full build",
      build: (root, report) => buildProjectIndex(root, { ...SETTINGS, ...options, cache: "disk", report }),
    },
  ];
}

/** The builds that reuse cached modules. Each checks added and deleted files through its own invalidation path. */
export const WARM_BUILDS: readonly WarmBuild[] = warmBuildsWith();

/** A build that finds nothing but what the last one stored on the disk. */
export const REOPENED: WarmBuild = {
  name: "disk update after closing",
  build: async (root, report) => {
    closeDiskCacheDatabase(root);
    clearMemoryCache();
    return await buildProjectIndexIncremental(root, { ...SETTINGS, cache: "disk", report });
  },
};

export async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, text, "utf8");
  }
}

/** Moves `from` to `to`, creating the directory of `to`. */
export async function moveFile(root: string, from: string, to: string): Promise<void> {
  await fsp.mkdir(path.dirname(path.join(root, to)), { recursive: true });
  await fsp.rename(path.join(root, from), path.join(root, to));
}

function localName(binding: ImportBinding): string {
  if (binding.kind === "namespace") return binding.localNS;
  if (binding.kind === "star") return "*";
  return binding.local;
}

/** Each module's import bindings in order, as `kind local <- from -> target` with project-relative targets. */
export function bindings(index: ProjectIndex, root: string): Record<string, string[]> {
  const relative = (file: string): string => normalizePath(path.relative(root, file));
  const byFile: Record<string, string[]> = {};
  for (const mod of index.byFile.values()) {
    byFile[relative(mod.file)] = mod.imports.map((binding) => {
      const target =
        typeof binding.resolved === "string" ? relative(binding.resolved) : `external:${binding.resolved?.external}`;
      return `${binding.kind} ${localName(binding)} <- ${binding.from} -> ${target}`;
    });
  }
  return byFile;
}

/** The file graph's edges as `from -> target`, with project-relative paths. */
export function edges(index: ProjectIndex, root: string): string[] {
  const relative = (file: string): string => normalizePath(path.relative(root, file));
  return index.graph.edges
    .map((edge) => {
      const target = edge.to.type === "file" ? relative(edge.to.path) : `external:${edge.to.name}`;
      return `${relative(edge.from)} -> ${target}`;
    })
    .sort();
}

export type CheckedBuild = { index: ProjectIndex; cold: ProjectIndex; extracted: number };

/** One warm build checked against a cold build of the same tree, with the number of files it extracted again. */
export async function warmMatchingCold(warm: WarmBuild, root: string): Promise<CheckedBuild> {
  const report: BuildReport = { timings: {} };
  const index = await warm.build(root, report);
  const cold = await buildProjectIndex(root, { ...SETTINGS, cache: "off" });
  expect(bindings(index, root)).toEqual(bindings(cold, root));
  expect(edges(index, root)).toEqual(edges(cold, root));
  return { index, cold, extracted: (report.files?.total ?? 0) - (report.files?.cached ?? 0) };
}

/** A token on a line of a file. `occurrence` (1-based, default the first) picks one of several on the line. */
export type Site = { file: string; line: number; token: string; occurrence?: number };

export async function requestAt(root: string, site: Site): Promise<{ file: string; line: number; column: number }> {
  const lines = (await fsp.readFile(path.join(root, site.file), "utf8")).split("\n");
  const file = path.join(root, site.file);
  if (!site.occurrence || site.occurrence === 1) {
    return { file, line: site.line, column: columnOf(lines, site.line, site.token) };
  }
  const text = lines[site.line - 1] ?? "";
  let offset = -1;
  for (let seen = 0; seen < site.occurrence; seen += 1) offset = text.indexOf(site.token, offset + 1);
  if (offset < 0) throw new Error(`${site.file}:${site.line} has no occurrence ${site.occurrence} of ${site.token}`);
  return { file, line: site.line, column: offset + 1 };
}

/** The `file:line` of the declaration go-to-definition answers for `site`, equal in the warm and cold index. */
export async function definitionLocation(checked: CheckedBuild, root: string, site: Site): Promise<string | undefined> {
  const request = await requestAt(root, site);
  const answer = await goToDefinition(checked.index, request);
  expect(answer, `${site.file}:${site.line} ${site.token}`).toEqual(await goToDefinition(checked.cold, request));
  if (answer.status !== "ok") return undefined;
  return `${normalizePath(path.relative(root, answer.definition.file))}:${answer.definition.range.start.line}`;
}

export type ReferenceSummary = { coverage: string; files: string[] };

/**
 * The coverage state and the sorted, distinct files holding a reference to the declaration at `site`, equal in the
 * warm and cold index. Undefined when no declaration is there.
 */
export async function referenceSummary(
  checked: CheckedBuild,
  root: string,
  site: Site,
): Promise<ReferenceSummary | undefined> {
  const request = await requestAt(root, site);
  const summarize = async (index: ProjectIndex): Promise<ReferenceSummary | undefined> => {
    const result = await findReferences(index, request);
    if (result.status !== "ok") return undefined;
    const files = result.references.map((reference) => normalizePath(path.relative(root, reference.file)));
    return { coverage: result.referenceCoverage.state, files: [...new Set(files)].sort() };
  };
  const warm = await summarize(checked.index);
  expect(warm, `${site.file}:${site.line} ${site.token}`).toEqual(await summarize(checked.cold));
  return warm;
}

/** What every consumer answers about a set of sites in a snapshot, as plain values that are equal across builds. */
export type ProbedAnswers = {
  /** Where go-to-definition lands from each use site, or the status it reports. */
  gotos: string[];
  /** The coverage state and every reference site of each declaration, as `file:line:column`. */
  references: Array<{ coverage: string; sites: string[]; unaccountedOccurrence?: string } | string>;
  /** Each detailed call edge, as `caller -> callee @site`. */
  calls: string[];
  /**
   * What renaming each declaration edits, where the language runs the preview. With `detail`, also the sites the preview
   * warns about, as `reason:file:line:column`.
   */
  renames: Array<{ safe: boolean; sites: string[]; warnings?: string[] } | string>;
  /** Each detailed `uses` edge, as `user -> used @site`. Recorded with `detail`. */
  uses?: string[];
};

export type ProbeSites = {
  uses: Site[];
  declarations: Site[];
  /** Whether the rename preview runs for each declaration. */
  rename: boolean;
  /** The name the preview renames to; `surfaceArea` unless the language needs another form. */
  newName?: string;
  /** Also record the detailed `uses` edges and the sites each rename warns about. */
  detail?: boolean;
};

export function siteOf(root: string, file: string, range: Range): string {
  return `${normalizePath(path.relative(root, file))}:${range.start.line}:${range.start.column}`;
}

/** What every consumer answers about the sites of `probe` in `snapshot`. */
export async function probeAnswers(
  root: string,
  snapshot: AgentProjectSnapshot,
  probe: ProbeSites,
): Promise<ProbedAnswers> {
  const { index, symbolGraph } = snapshot;
  const gotos: string[] = [];
  for (const use of probe.uses) {
    const answer = await goToDefinition(index, await requestAt(root, use));
    gotos.push(answer.status === "ok" ? siteOf(root, answer.definition.file, answer.definition.range) : answer.status);
  }
  const references: ProbedAnswers["references"] = [];
  const renames: ProbedAnswers["renames"] = [];
  for (const declaration of probe.declarations) {
    const result = await findReferences(index, await requestAt(root, declaration));
    if (result.status !== "ok") {
      references.push(result.status);
      renames.push(result.status);
      continue;
    }
    const occurrence = result.referenceCoverage.unaccountedOccurrence;
    references.push({
      coverage: result.referenceCoverage.state,
      sites: result.references.map((reference) => siteOf(root, reference.file, reference.range)).sort(),
      ...(occurrence ? { unaccountedOccurrence: siteOf(root, occurrence.file, occurrence.range) } : {}),
    });
    if (!probe.rename) continue;
    const preview = await previewRenameInSnapshot(snapshot, {
      root,
      handle: symbolId(result.definition),
      newName: probe.newName ?? "surfaceArea",
    });
    const warnings = preview.unsafeSites.map(
      (site) => `${site.reason}:${siteOf(root, path.resolve(root, site.location.file), site.location.range)}`,
    );
    renames.push({
      safe: preview.safe,
      sites: preview.edits.map((edit) => siteOf(root, path.resolve(root, edit.file), edit.range)).sort(),
      ...(probe.detail ? { warnings: warnings.sort() } : {}),
    });
  }
  return {
    gotos,
    references,
    calls: detailedEdges(root, symbolGraph, "calls"),
    renames: probe.rename ? renames : [],
    ...(probe.detail ? { uses: detailedEdges(root, symbolGraph, "uses") } : {}),
  };
}

/** The detailed edges that carry `label`, as `from -> to @site`, sorted. */
export function detailedEdges(root: string, symbolGraph: AgentProjectSnapshot["symbolGraph"], label: string): string[] {
  return symbolGraph.edges
    .filter((edge) => edge.label === label)
    .map((edge) => {
      const from = symbolGraph.nodes.get(edge.from);
      const to = symbolGraph.nodes.get(edge.to);
      const site = edge.site ? siteOf(root, edge.site.file, edge.site.range) : "";
      return `${normalizePath(path.relative(root, from?.file ?? ""))}:${from?.name} -> ${normalizePath(path.relative(root, to?.file ?? ""))}:${to?.name} @${site}`;
    })
    .sort();
}

/** The snapshot of `index`, with the detailed call graph a session builds. */
export async function snapshotOf(root: string, index: ProjectIndex): Promise<AgentProjectSnapshot> {
  return {
    root,
    files: [...index.byFile.values()].map((module) => module.file),
    index,
    fileGraph: index.graph,
    symbolGraph: await buildSymbolGraphDetailed(index, { logLevel: "silent" }),
    analysis: summarizeAnalysis({ index }),
  };
}

/** The snapshot of a cold build of the tree as it is, with the same extension mapping and strictness as `options`. */
export async function coldSnapshot(root: string, options: BuildOptions = {}): Promise<AgentProjectSnapshot> {
  return await snapshotOf(root, await buildProjectIndex(root, { ...SETTINGS, ...options, cache: "off" }));
}
