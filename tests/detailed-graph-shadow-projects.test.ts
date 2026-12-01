import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyTextEdit } from "../scripts/benchmarks/detailed-graph-shadow-lib.mjs";
import { createAgentSession } from "../src/agent/session.js";
import { takeDetailedGraphDebugRecords } from "../src/graphs/detailed-graph-debug.js";
import { DETAILED_GRAPH_SHADOW_COMPARE_FLAG } from "../src/graphs/detailed-graph-shadow.js";
import type { DetailedGraphShadowRecord } from "../src/graphs/detailed-graph-shadow-record.js";
import type { ProjectIndex } from "../src/indexer/types.js";
import { supportForFileWithoutHeaderSample } from "../src/languages.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";

/**
 * Shadow compare of the incremental detailed graph over every `tests/samples` project and every `tests/edge-corpus`
 * scenario (docs/plans/2026-11-28-incremental-detailed-graph.md, section 5f): one edit per project, two lines inserted at
 * the top of its most imported file, so every declaration of that file moves and its readers are rebuilt while the
 * other units are reused. The session serves the incremental graph only where every file is in a language served
 * incrementally. The corpus mutation matrix and the seeded sequences run in
 * `scripts/benchmarks/detailed-graph-shadow-matrix.mjs`.
 */
const temps = createTempRootRegistry();

afterEach(async () => {
  delete process.env[DETAILED_GRAPH_SHADOW_COMPARE_FLAG];
  takeDetailedGraphDebugRecords();
  await temps.cleanup();
});

function listDirectories(directory: string): string[] {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

const SAMPLES = "tests/samples";
const EDGE_CORPUS = "tests/edge-corpus";
const projects = [
  ...listDirectories(SAMPLES).map((name) => path.join(SAMPLES, name)),
  ...listDirectories(EDGE_CORPUS).flatMap((language) =>
    listDirectories(path.join(EDGE_CORPUS, language)).map((scenario) => path.join(EDGE_CORPUS, language, scenario)),
  ),
];

/**
 * The indexed file with the most importers (path order breaks ties), else the first indexed file. Project manifests
 * are left out: a manifest edit changes the base identity, which rebuilds every unit.
 */
function mostImportedFile(index: ProjectIndex): string | undefined {
  const importers = new Map<string, number>();
  for (const edge of index.graph.edges) {
    if (edge.to.type !== "file" || fileIdentityKey(edge.from) === fileIdentityKey(edge.to.path)) continue;
    const key = fileIdentityKey(edge.to.path);
    importers.set(key, (importers.get(key) ?? 0) + 1);
  }
  const manifests = new Set((index.projectFiles ?? []).map((entry) => fileIdentityKey(entry.path)));
  let best: { file: string; count: number } | undefined;
  for (const module of index.byFile.values()) {
    const key = fileIdentityKey(module.file);
    if (manifests.has(key)) continue;
    const count = importers.get(key) ?? 0;
    if (!best || count > best.count) best = { file: module.file, count };
  }
  return best?.file;
}

/** The languages whose units an incremental build serves; files of a language the detailed passes skip do not count. */
const SERVED_LANGUAGES: Readonly<Record<string, true>> = {
  js: true,
  ts: true,
  tsx: true,
  vue: true,
  svelte: true,
  python: true,
};
const SINGLE_FILE_COMPONENT_EXTENSIONS: Readonly<Record<string, true>> = { ".vue": true, ".svelte": true };

/** Whether every indexed file of `index` is in a served language or runs no detailed passes. */
function servedIncrementally(index: ProjectIndex): boolean {
  for (const module of index.byFile.values()) {
    const support = supportForFileWithoutHeaderSample(module.file, index.languageExtensions);
    if (!support || SERVED_LANGUAGES[support.id]) continue;
    const component = !!SINGLE_FILE_COMPONENT_EXTENSIONS[path.extname(module.file).toLowerCase()];
    if (support.supportsCrossModuleSymbols || component) return false;
  }
  return true;
}

describe("detailed graph shadow compare over the sample and edge-corpus projects", () => {
  it.each(projects)("%s: the incremental graph equals the full graph after an edit", async (project) => {
    const root = await temps.create("codegraph-shadow-project-");
    fs.cpSync(path.resolve(project), root, { recursive: true });
    process.env[DETAILED_GRAPH_SHADOW_COMPARE_FLAG] = "1";
    const session = createAgentSession({
      root,
      buildOptions: { cache: "memory", threads: 1 },
      freshness: { policy: "manual" },
    });
    const { index } = await session.loadProject();
    takeDetailedGraphDebugRecords();
    const file = mostImportedFile(index);
    expect(file).toBeDefined();
    const language = supportForFileWithoutHeaderSample(file!, index.languageExtensions)?.id ?? "";
    fs.writeFileSync(file!, applyTextEdit("shift", language, fs.readFileSync(file!, "utf8")));
    session.invalidate();
    await session.loadProject();
    const records = takeDetailedGraphDebugRecords().filter(
      (record): record is DetailedGraphShadowRecord => record.kind === "shadow-compare",
    );
    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record).toMatchObject({ match: true, unitMismatches: 0, keySetMismatches: 0 });
    // No project falls back, not even for a doubt: a fallback compares nothing, so it would pass without a check.
    expect(record).toMatchObject({ mode: "incremental" });
    if (servedIncrementally(index)) {
      expect(record).toMatchObject({ served: "incremental" });
    } else {
      expect(record).toMatchObject({ served: "full", servedReason: "disabled-language" });
    }
  });
});
