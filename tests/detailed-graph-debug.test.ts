import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProjectIndex, buildSymbolGraphDetailed } from "../src/index.js";
import { takeDetailedGraphDebugRecords, type DetailedGraphBuildRecord } from "../src/graphs/detailed-graph-debug.js";
import type { DetailedSymbolGraph } from "../src/graphs/symbol-graph-detailed.js";
import { exportCutObserver } from "../src/indexer/export-cut-observer.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

const FLAGS = ["CODEGRAPH_DEBUG_DETAILED_GRAPH_TIMINGS", "CODEGRAPH_DEBUG_EXPORT_CUTS"] as const;

// `a.ts` and `b.ts` re-export each other. Looking `missing` up through `./a` walks a, b, and a again; the repeated
// visit is a cut walk. The call in `c.ts` repeats that lookup with its argument count while the file's passes run.
const FIXTURE: Readonly<Record<string, string>> = {
  "a.ts": 'export * from "./b";\nexport function fromA(): number {\n  return 1;\n}\n',
  "b.ts": 'export * from "./a";\nexport function fromB(): number {\n  return 2;\n}\n',
  "c.ts":
    'import { fromB, missing } from "./a";\nexport function useBoth(): number {\n  return fromB() + missing(1);\n}\n',
};

const STAGES = [
  "setup",
  "base",
  "files",
  "kotlinProperties",
  "pythonReceivers",
  "typeScriptOverloads",
  "memberIdentities",
  "inheritedSignatures",
  "receiverEdges",
  "aliasReconciliation",
  "implementations",
];

const temps = createTempRootRegistry();

afterEach(async () => {
  for (const flag of FLAGS) delete process.env[flag];
  takeDetailedGraphDebugRecords();
  await temps.cleanup();
});

async function fixtureRoot(): Promise<string> {
  const root = await temps.create("codegraph-detailed-debug-");
  for (const [file, text] of Object.entries(FIXTURE)) await fsp.writeFile(path.join(root, file), text);
  return root;
}

/** Each build gets a fresh index, so one build's export cache cannot answer the next build's lookups. */
async function buildGraph(root: string): Promise<DetailedSymbolGraph> {
  const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
  return await buildSymbolGraphDetailed(index);
}

function serialized(graph: DetailedSymbolGraph): string {
  return JSON.stringify({ nodes: [...graph.nodes.values()], edges: graph.edges });
}

describe("detailed graph debug measurements", () => {
  it("record nothing and leave no cut observer without their flags", async () => {
    const root = await fixtureRoot();
    takeDetailedGraphDebugRecords();
    await buildGraph(root);
    expect(takeDetailedGraphDebugRecords()).toEqual([]);
    expect(exportCutObserver).toBeUndefined();
  });

  it("measure stages, passes, files, and cut walks without changing the graph", async () => {
    useTypeScriptEngine("detailed graph units");
    const root = await fixtureRoot();
    const plain = serialized(await buildGraph(root));
    for (const flag of FLAGS) process.env[flag] = "1";
    const measured = serialized(await buildGraph(root));

    expect(measured).toBe(plain);
    expect(exportCutObserver).toBeUndefined();
    const records = takeDetailedGraphDebugRecords();
    expect(records.map((record) => record.kind)).toEqual(["build"]);
    const build = records[0] as DetailedGraphBuildRecord;
    expect(Object.keys(build.stages ?? {})).toEqual(STAGES);
    expect(build.passes?.functionBodies).toBeGreaterThanOrEqual(0);
    const fileNames = (files: Iterable<string>): string[] => [...files].map((file) => path.basename(file)).sort();
    expect(fileNames(Object.keys(build.fileWallMs ?? {}))).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(build.files).toBe(3);
    expect(build.exportCuts?.events).toBeGreaterThan(0);
    expect(fileNames(build.exportCuts?.files ?? [])).toContain("c.ts");
  });
});
