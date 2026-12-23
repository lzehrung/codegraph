import pm from "picomatch";
import { loadCurrentProjectIndex } from "../indexer/load-current-index.js";
import type { BuildOptions, ProjectIndex } from "../indexer/types.js";
import { getReverseNeighbors, graphAdjacencyFor } from "../graphs/adjacency.js";
import { createGraphFileResolver, normalizeImpactFileChange } from "../impact/path.js";
import { getDiff } from "../impact/providers/base.js";
import { compileTestPatterns, createIndexTestFileMatcher, isTestFilePath } from "../impact/test-patterns.js";
import { deletedPathsForChange } from "../review/changes.js";
import { listDirectDeletedFileImporters } from "../review/deleted.js";
import type { FileId } from "../types.js";
import { fileIdentityKey, normalizePath, resolveFilePathWithinRoot, toProjectDisplayPath } from "../util/paths.js";
import { pushAll } from "../util/collections.js";
import { compareStrings } from "../util/strings.js";
import { exitWithError } from "./context.js";
import { getCliCommandUsage, parseNonNegativeIntegerOption } from "./options.js";

export type AffectedTestEntry = {
  file: string;
  reasons: string[];
  depth: number;
};

export type AffectedOmittedCounts = {
  changedFiles: number;
  filteredTests: number;
};

export type AffectedTestsReport = {
  schemaVersion: 1;
  root: string;
  changedFiles: string[];
  affectedTests: AffectedTestEntry[];
  omittedCounts: AffectedOmittedCounts;
};

export type AffectedCommandContext = {
  projectRootFs: string;
  buildOptions: BuildOptions;
  positionals: readonly string[];
  getOpt: (name: string) => string | undefined;
  hasFlag: (name: string) => boolean;
  parsedOptions: ReadonlyMap<string, readonly string[]>;
  readStdin: () => Promise<string>;
  writeJSONLine: (value: unknown) => void;
  writeStdoutLine: (message: string) => void;
  writeStderrLine: (message: string) => void;
  exit: (code: number) => never;
};

type AffectedTestAccumulator = {
  file: string;
  reasons: Set<string>;
  depth: number;
};

type ChangedFileInputs = {
  files: string[];
  deletedFiles: string[];
};

type AffectedTraversalState = {
  index: ProjectIndex;
  projectRoot: string;
  /** Include roots that resolve angle includes; a deleted header matches only through them. */
  resolutionHints?: readonly string[];
  maxDepth: number;
  matchesTestFile: (file: FileId) => boolean;
  passesFilter: (file: string) => boolean;
};

function parseStdinFiles(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function normalizeChangedFileInput(projectRoot: string, input: string): string {
  const resolved = resolveFilePathWithinRoot(projectRoot, input, "Changed file");
  if (resolved.status === "error") {
    throw new Error(resolved.error);
  }
  return normalizePath(resolved.file);
}

function createTestFilter(projectRoot: string, filters: readonly string[]): (file: string) => boolean {
  if (!filters.length) {
    return () => true;
  }
  const matchers = filters.map((filter) => pm(filter, { dot: true }));
  return (file: string): boolean => {
    const displayPath = toProjectDisplayPath(projectRoot, file);
    return matchers.some((matcher) => matcher(displayPath));
  };
}

function addAffectedTest(
  affected: Map<string, AffectedTestAccumulator>,
  file: string,
  reason: string,
  depth: number,
): void {
  const existing = affected.get(file);
  if (existing) {
    existing.reasons.add(reason);
    existing.depth = Math.min(existing.depth, depth);
    return;
  }
  affected.set(file, { file, reasons: new Set([reason]), depth });
}

function maybeAddTest(
  affected: Map<string, AffectedTestAccumulator>,
  state: AffectedTraversalState,
  file: string,
  reason: string,
  depth: number,
  filteredTests: Set<string>,
): void {
  if (!state.matchesTestFile(file)) return;
  if (!state.passesFilter(file)) {
    filteredTests.add(fileIdentityKey(file));
    return;
  }
  addAffectedTest(affected, file, reason, depth);
}

async function addDeletedImporterTests(
  affected: Map<string, AffectedTestAccumulator>,
  state: AffectedTraversalState,
  deletedFiles: readonly string[],
  filteredTests: Set<string>,
): Promise<void> {
  if (!state.maxDepth) return;

  const adjacency = state.index.graphAdjacency ?? graphAdjacencyFor(state.index.graph);
  for (const deletedFile of deletedFiles) {
    const reasonSource = toProjectDisplayPath(state.projectRoot, deletedFile);
    const directImporters = await listDirectDeletedFileImporters(
      state.index,
      [deletedFile],
      state.projectRoot,
      state.resolutionHints,
    );
    const visited = new Set<string>();
    const queue: Array<{ file: string; depth: number }> = [];
    for (const importer of directImporters) {
      if (visited.has(importer.file)) continue;
      visited.add(importer.file);
      queue.push({ file: importer.file, depth: 1 });
    }

    let queueIndex = 0;
    while (queueIndex < queue.length) {
      const current = queue[queueIndex]!;
      queueIndex += 1;
      maybeAddTest(
        affected,
        state,
        current.file,
        `deleted import from ${reasonSource}, depth ${current.depth}`,
        current.depth,
        filteredTests,
      );
      if (current.depth >= state.maxDepth) continue;
      const nextDepth = current.depth + 1;
      for (const neighbor of getReverseNeighbors(adjacency, current.file)) {
        if (visited.has(neighbor)) continue;
        visited.add(neighbor);
        queue.push({ file: neighbor, depth: nextDepth });
      }
    }
  }
}

async function collectAffectedTests(
  changedFiles: readonly string[],
  deletedFiles: readonly string[],
  state: AffectedTraversalState,
): Promise<{ affected: Map<string, AffectedTestAccumulator>; omittedCounts: AffectedOmittedCounts }> {
  const affected = new Map<string, AffectedTestAccumulator>();
  const filteredTests = new Set<string>();
  let omittedChangedFiles = 0;
  const resolver = createGraphFileResolver(state.index.graph.nodes);
  const graphNodeKeys = new Set(Array.from(state.index.graph.nodes, fileIdentityKey));
  const adjacency = state.index.graphAdjacency ?? graphAdjacencyFor(state.index.graph);
  const pathPatterns = compileTestPatterns(undefined);

  for (const changedFile of changedFiles) {
    const changedDisplayPath = toProjectDisplayPath(state.projectRoot, changedFile);
    const changedLooksLikeTest = isTestFilePath(changedDisplayPath, pathPatterns);
    if (changedLooksLikeTest) {
      maybeAddTest(affected, state, changedFile, "changed test file", 0, filteredTests);
    }

    if (!state.maxDepth) continue;

    const startFile = resolver(changedFile);
    if (!graphNodeKeys.has(fileIdentityKey(startFile))) {
      omittedChangedFiles += 1;
      continue;
    }

    const visited = new Set<string>([fileIdentityKey(startFile)]);
    const queue: Array<{ file: string; depth: number }> = [{ file: startFile, depth: 0 }];
    let queueIndex = 0;
    while (queueIndex < queue.length) {
      const current = queue[queueIndex]!;
      queueIndex += 1;
      if (current.depth >= state.maxDepth) continue;
      const nextDepth = current.depth + 1;
      for (const neighbor of getReverseNeighbors(adjacency, current.file)) {
        const neighborKey = fileIdentityKey(neighbor);
        if (visited.has(neighborKey)) continue;
        visited.add(neighborKey);
        queue.push({ file: neighbor, depth: nextDepth });
        maybeAddTest(
          affected,
          state,
          neighbor,
          `reverse dependency from ${changedDisplayPath}, depth ${nextDepth}`,
          nextDepth,
          filteredTests,
        );
      }
    }
  }

  await addDeletedImporterTests(affected, state, deletedFiles, filteredTests);
  return {
    affected,
    omittedCounts: {
      changedFiles: omittedChangedFiles,
      filteredTests: filteredTests.size,
    },
  };
}

function formatAffectedEntry(projectRoot: string, entry: AffectedTestAccumulator): AffectedTestEntry {
  return {
    file: toProjectDisplayPath(projectRoot, entry.file),
    reasons: Array.from(entry.reasons).sort(),
    depth: entry.depth,
  };
}

function buildAffectedReport(
  projectRoot: string,
  changedFiles: readonly string[],
  affected: Map<string, AffectedTestAccumulator>,
  omittedCounts: AffectedOmittedCounts,
): AffectedTestsReport {
  const affectedTests = Array.from(affected.values())
    .map((entry) => formatAffectedEntry(projectRoot, entry))
    .sort((left, right) => compareStrings(left.file, right.file));
  return {
    schemaVersion: 1,
    root: normalizePath(projectRoot),
    changedFiles: changedFiles.map((file) => toProjectDisplayPath(projectRoot, file)).sort(),
    affectedTests,
    omittedCounts,
  };
}

function formatPrettyReport(report: AffectedTestsReport, depth: number): string {
  const lines = ["Affected tests"];
  if (!report.affectedTests.length) {
    lines.push(`- None detected at depth ${depth}. Try a higher --depth, for example --depth ${depth + 1}.`);
    return lines.join("\n");
  }
  for (const entry of report.affectedTests) {
    lines.push(`- ${entry.file} (${entry.reasons.join("; ")})`);
  }
  return lines.join("\n");
}

async function collectChangedFileInputs(context: AffectedCommandContext): Promise<ChangedFileInputs> {
  const inputs: string[] = [...context.positionals];
  const deletedFiles: string[] = [];
  if (context.hasFlag("--stdin")) {
    pushAll(inputs, parseStdinFiles(await context.readStdin()));
  }

  const base = context.getOpt("--base");
  const head = context.getOpt("--head");
  if ((base && !head) || (head && !base)) {
    throw new Error("--base and --head must be provided together for affected git diff input.");
  }
  if (base && head) {
    const diff = await getDiff({ provider: "git", base, head, cwd: context.projectRootFs });
    for (const change of diff.files) {
      const normalizedChange = normalizeImpactFileChange(context.projectRootFs, change);
      inputs.push(normalizedChange.path);
      for (const deletedFile of deletedPathsForChange(normalizedChange)) {
        deletedFiles.push(deletedFile);
      }
    }
  }

  return { files: inputs, deletedFiles };
}

async function buildAffectedReportFromContext(
  context: AffectedCommandContext,
): Promise<{ report: AffectedTestsReport; depth: number }> {
  const inputs = await collectChangedFileInputs(context);
  if (!inputs.files.length) {
    throw new Error(getCliCommandUsage("affected"));
  }

  const normalizedChangedFiles = Array.from(
    new Set(inputs.files.map((input) => normalizeChangedFileInput(context.projectRootFs, input))),
  ).sort();
  const normalizedDeletedFiles = Array.from(
    new Set(inputs.deletedFiles.map((input) => normalizeChangedFileInput(context.projectRootFs, input))),
  ).sort();
  const depth = parseNonNegativeIntegerOption(context.getOpt("--depth"), "--depth", 1);
  const index = await loadCurrentProjectIndex({
    root: context.projectRootFs,
    scope: { kind: "project" },
    options: context.buildOptions,
  });
  const testPatterns = compileTestPatterns(undefined);
  const matchesTestFile = createIndexTestFileMatcher(
    index,
    testPatterns,
    context.projectRootFs,
    normalizedChangedFiles,
  );
  const passesFilter = createTestFilter(context.projectRootFs, context.parsedOptions.get("--filter") ?? []);
  const { affected, omittedCounts } = await collectAffectedTests(normalizedChangedFiles, normalizedDeletedFiles, {
    index,
    projectRoot: context.projectRootFs,
    ...(context.buildOptions.graph?.resolutionHints
      ? { resolutionHints: context.buildOptions.graph.resolutionHints }
      : {}),
    maxDepth: depth,
    matchesTestFile,
    passesFilter,
  });
  return { report: buildAffectedReport(context.projectRootFs, normalizedChangedFiles, affected, omittedCounts), depth };
}

export async function handleAffectedCommand(context: AffectedCommandContext): Promise<void> {
  try {
    if (context.hasFlag("--json") && context.hasFlag("--quiet")) {
      throw new Error("Use either --json or --quiet for affected output, not both.");
    }
    const { report, depth } = await buildAffectedReportFromContext(context);
    if (context.hasFlag("--json")) {
      context.writeJSONLine(report);
      return;
    }
    if (context.hasFlag("--quiet")) {
      for (const entry of report.affectedTests) {
        context.writeStdoutLine(entry.file);
      }
      return;
    }
    context.writeStdoutLine(formatPrettyReport(report, depth));
  } catch (error) {
    exitWithError(context, error, 2);
  }
}
