import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import { buildProjectIndex, buildSymbolGraphDetailed } from "../src/index.js";
import { takeDetailedGraphDebugRecords } from "../src/graphs/detailed-graph-debug.js";
import { DETAILED_GRAPH_SHADOW_COMPARE_FLAG, detailedGraphRecords } from "../src/graphs/detailed-graph-shadow.js";
import type { DetailedGraphShadowRecord } from "../src/graphs/detailed-graph-shadow-record.js";
import { dependencyRecording } from "../src/indexer/dependency-recorder.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

const temps = createTempRootRegistry();

afterEach(async () => {
  delete process.env[DETAILED_GRAPH_SHADOW_COMPARE_FLAG];
  takeDetailedGraphDebugRecords();
  await temps.cleanup();
});

function shadowRecords(): DetailedGraphShadowRecord[] {
  return takeDetailedGraphDebugRecords().filter(
    (record): record is DetailedGraphShadowRecord => record.kind === "shadow-compare",
  );
}

describe("detailed graph dependency recording", () => {
  it("records nothing while no session enabled recording: a build without the debug option calls no recorder", async () => {
    const root = await temps.create("codegraph-shadow-off-");
    await fsp.writeFile(path.join(root, "a.ts"), 'import { b } from "./b";\nexport function a() { return b(); }\n');
    await fsp.writeFile(path.join(root, "b.ts"), "export function b() { return 1; }\n");
    const index = await buildProjectIndex(root, { cache: "off" });
    const graph = await buildSymbolGraphDetailed(index);
    expect(graph.edges.length).toBeGreaterThan(0);
    expect(dependencyRecording.enabled).toBe(false);
    expect(dependencyRecording.calls).toBe(0);
  });

  it("serves the incremental graph after it matched a full build, across edits, a rename back, and a restore", async () => {
    useTypeScriptEngine("detailed graph units");
    process.env[DETAILED_GRAPH_SHADOW_COMPARE_FLAG] = "1";
    const root = await temps.create("codegraph-shadow-on-");
    fs.cpSync(path.resolve("tests/samples/python"), root, { recursive: true });
    const session = createAgentSession({
      root,
      buildOptions: { cache: "memory", threads: 1 },
      freshness: { policy: "manual" },
    });
    await session.loadProject();
    expect(dependencyRecording.calls).toBeGreaterThan(0);
    expect(shadowRecords()).toEqual([]);

    const helpers = path.join(root, "helpers.py");
    const original = fs.readFileSync(helpers, "utf8");
    const records: DetailedGraphShadowRecord[] = [];
    for (const text of [`${original}\n# shadow\n`, `\n\n${original}`, original]) {
      fs.writeFileSync(helpers, text);
      session.invalidate();
      const { symbolGraph } = await session.loadProject();
      const cold = await buildSymbolGraphDetailed(await buildProjectIndex(root, { cache: "off", threads: 1 }));
      expect(detailedGraphRecords(symbolGraph)).toEqual(detailedGraphRecords(cold));
      records.push(...shadowRecords());
    }
    expect(records).toHaveLength(3);
    for (const record of records) {
      expect(record).toMatchObject({
        mode: "incremental",
        served: "incremental",
        match: true,
        unitMismatches: 0,
        keySetMismatches: 0,
      });
      expect(record.unitsReused).toBeGreaterThan(0);
      expect(record.unitsRebuilt).toBeGreaterThan(0);
    }
  });
});
