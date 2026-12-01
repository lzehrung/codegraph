import fsp from "node:fs/promises";
import path from "node:path";
import { expect } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
  goToDefinition,
  type BuildReport,
  type ImportBinding,
  type ProjectIndex,
} from "../../src/index.js";
import { normalizePath } from "../../src/util/paths.js";
import { columnOf } from "../languages/callable-consumer-fixtures.js";

const SETTINGS = { threads: 1, logLevel: "silent" } as const;

export type WarmBuild = {
  name: string;
  build: (root: string, report: BuildReport) => Promise<ProjectIndex>;
};

/** The builds that reuse cached modules. Each checks added and deleted files through its own invalidation path. */
export const WARM_BUILDS: readonly WarmBuild[] = [
  {
    name: "memory update",
    build: (root, report) => buildProjectIndexIncremental(root, { ...SETTINGS, cache: "memory", report }),
  },
  {
    name: "memory-cache full build",
    build: (root, report) => buildProjectIndex(root, { ...SETTINGS, cache: "memory", report }),
  },
  {
    name: "disk update",
    build: (root, report) => buildProjectIndexIncremental(root, { ...SETTINGS, cache: "disk", report }),
  },
  {
    name: "disk-cache full build",
    build: (root, report) => buildProjectIndex(root, { ...SETTINGS, cache: "disk", report }),
  },
];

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

export type Site = { file: string; line: number; token: string };

async function requestAt(root: string, site: Site): Promise<{ file: string; line: number; column: number }> {
  const lines = (await fsp.readFile(path.join(root, site.file), "utf8")).split("\n");
  return { file: path.join(root, site.file), line: site.line, column: columnOf(lines, site.line, site.token) };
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
