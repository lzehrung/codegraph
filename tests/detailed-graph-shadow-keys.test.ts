import fs from "node:fs";
import path from "node:path";
import { useTypeScriptEngine } from "./helpers/engine.js";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import type * as SessionModule from "../src/agent/session.js";
import { takeDetailedGraphDebugRecords } from "../src/graphs/detailed-graph-debug.js";
import type * as DebugModule from "../src/graphs/detailed-graph-debug.js";
import { buildDetailedGraphWithReuse, type DetailedGraphState } from "../src/graphs/detailed-graph-reuse.js";
import type * as ReuseModule from "../src/graphs/detailed-graph-reuse.js";
import {
  compareShadowBuilds,
  DETAILED_GRAPH_SHADOW_COMPARE_FLAG,
  detailedGraphRecords,
} from "../src/graphs/detailed-graph-shadow.js";
import type { DetailedGraphShadowRecord } from "../src/graphs/detailed-graph-shadow-record.js";
import type * as ShadowModule from "../src/graphs/detailed-graph-shadow.js";
import { buildSymbolGraphDetailedUnits } from "../src/graphs/symbol-graph-detailed.js";
import type * as DetailedModule from "../src/graphs/symbol-graph-detailed.js";
import type { FileUnit } from "../src/graphs/symbol-graph-detailed/file-units.js";
import type { SymbolGraph } from "../src/graphs/symbol-graph.js";
import { buildProjectIndex } from "../src/index.js";
import type * as IndexModule from "../src/index.js";
import * as recorderModule from "../src/indexer/dependency-recorder.js";
import type * as RecorderModule from "../src/indexer/dependency-recorder.js";
import * as valuesModule from "../src/indexer/dependency-values.js";
import type * as ValuesModule from "../src/indexer/dependency-values.js";
import { memberLookupDeps, peekCsharpOuterMember, warmCsharpOwnerChains } from "../src/indexer/navigation-goto.js";
import type * as GotoModule from "../src/indexer/navigation-goto.js";
import { resolveExport } from "../src/indexer/navigation-resolve.js";
import type * as ResolveModule from "../src/indexer/navigation-resolve.js";
import { ensureParsedContextForIndex } from "../src/indexer/parsed-cache.js";
import type * as ParsedModule from "../src/indexer/parsed-cache.js";
import type { ProjectIndex } from "../src/indexer/types.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";

/**
 * One fixture per dependency key kind of the incremental detailed graph (docs/plans/2026-11-28-incremental-detailed-graph.md,
 * section 6.5): a name key, a negative module lookup, a global table key, the history flag, the module view of the file
 * identity, the re-export targets of its graph level, and memo replay. Each edit changes what a unit read only through
 * that key, so a build that loses the key reuses a stale unit and the shadow compare reports a mismatch, or skips the
 * full rebuild a doubt demands. A last group checks that a unit's keys do not depend on which unit filled a shared table.
 *
 * The tests run `src`, or the built `dist` directory that `CODEGRAPH_SHADOW_TEST_DIST` names: a dist copy with one key
 * kind broken fails that kind's test.
 */
type Implementation = {
  createAgentSession: typeof SessionModule.createAgentSession;
  takeDetailedGraphDebugRecords: typeof DebugModule.takeDetailedGraphDebugRecords;
  shadowFlag: string;
  buildDetailedGraphWithReuse: typeof ReuseModule.buildDetailedGraphWithReuse;
  detailedGraphRecords: typeof ShadowModule.detailedGraphRecords;
  compareShadowBuilds: typeof ShadowModule.compareShadowBuilds;
  buildProjectIndex: typeof IndexModule.buildProjectIndex;
  recorder: typeof RecorderModule;
  values: typeof ValuesModule;
  buildSymbolGraphDetailedUnits: typeof DetailedModule.buildSymbolGraphDetailedUnits;
  memberLookupDeps: typeof GotoModule.memberLookupDeps;
  peekCsharpOuterMember: typeof GotoModule.peekCsharpOuterMember;
  warmCsharpOwnerChains: typeof GotoModule.warmCsharpOwnerChains;
  resolveExport: typeof ResolveModule.resolveExport;
  ensureParsedContextForIndex: typeof ParsedModule.ensureParsedContextForIndex;
};

async function loadImplementation(): Promise<Implementation> {
  const dist = process.env.CODEGRAPH_SHADOW_TEST_DIST;
  if (!dist) {
    return {
      createAgentSession,
      takeDetailedGraphDebugRecords,
      shadowFlag: DETAILED_GRAPH_SHADOW_COMPARE_FLAG,
      buildDetailedGraphWithReuse,
      detailedGraphRecords,
      compareShadowBuilds,
      buildProjectIndex,
      recorder: recorderModule,
      values: valuesModule,
      buildSymbolGraphDetailedUnits,
      peekCsharpOuterMember,
      memberLookupDeps,
      warmCsharpOwnerChains,
      resolveExport,
      ensureParsedContextForIndex,
    };
  }
  // The dist directory is chosen at run time, so its modules cannot be imported statically.
  const load = (relative: string) => import(pathToFileURL(path.join(path.resolve(dist), relative)).href);
  const session: typeof SessionModule = await load("agent/session.js");
  const debug: typeof DebugModule = await load("graphs/detailed-graph-debug.js");
  const shadow: typeof ShadowModule = await load("graphs/detailed-graph-shadow.js");
  const reuse: typeof ReuseModule = await load("graphs/detailed-graph-reuse.js");
  const detailed: typeof DetailedModule = await load("graphs/symbol-graph-detailed.js");
  const api: typeof IndexModule = await load("index.js");
  const recorder: typeof RecorderModule = await load("indexer/dependency-recorder.js");
  const values: typeof ValuesModule = await load("indexer/dependency-values.js");
  const goto: typeof GotoModule = await load("indexer/navigation-goto.js");
  const resolve: typeof ResolveModule = await load("indexer/navigation-resolve.js");
  const parsed: typeof ParsedModule = await load("indexer/parsed-cache.js");
  return {
    createAgentSession: session.createAgentSession,
    takeDetailedGraphDebugRecords: debug.takeDetailedGraphDebugRecords,
    shadowFlag: shadow.DETAILED_GRAPH_SHADOW_COMPARE_FLAG,
    buildDetailedGraphWithReuse: reuse.buildDetailedGraphWithReuse,
    detailedGraphRecords: shadow.detailedGraphRecords,
    compareShadowBuilds: shadow.compareShadowBuilds,
    buildProjectIndex: api.buildProjectIndex,
    recorder,
    values,
    buildSymbolGraphDetailedUnits: detailed.buildSymbolGraphDetailedUnits,
    memberLookupDeps: goto.memberLookupDeps,
    peekCsharpOuterMember: goto.peekCsharpOuterMember,
    warmCsharpOwnerChains: goto.warmCsharpOwnerChains,
    resolveExport: resolve.resolveExport,
    ensureParsedContextForIndex: parsed.ensureParsedContextForIndex,
  };
}

const implementation = loadImplementation();
const temps = createTempRootRegistry();

afterEach(async () => {
  const loaded = await implementation;
  delete process.env[loaded.shadowFlag];
  loaded.takeDetailedGraphDebugRecords();
  await temps.cleanup();
});

/** File contents by project-relative path; `null` deletes the file. */
type FileChanges = Record<string, string | null>;

function applyChanges(root: string, changes: FileChanges): void {
  for (const [relative, text] of Object.entries(changes)) {
    const file = path.join(root, relative);
    if (text === null) {
      fs.rmSync(file, { force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

/** The served graph's call edges as `file::name -> file::name`, project-relative. */
function callEdges(graph: SymbolGraph, root: string): string[] {
  const label = (id: string): string => {
    const node = graph.nodes.get(id);
    if (!node) return id;
    return `${path.relative(root, node.file).split(path.sep).join("/")}::${node.name}`;
  };
  return graph.edges
    .filter((edge) => edge.label === "calls")
    .map((edge) => `${label(edge.from)} -> ${label(edge.to)}`)
    .sort();
}

type ShadowStep = { record: DetailedGraphShadowRecord | undefined; calls: string[] };

/** Loads `files` in a shadow-compare session, then applies each change, rebuilds, and returns each build's record. */
async function shadowSteps(files: FileChanges, changes: FileChanges[]): Promise<ShadowStep[]> {
  const loaded = await implementation;
  const root = await temps.create("codegraph-shadow-keys-");
  applyChanges(root, files);
  process.env[loaded.shadowFlag] = "1";
  const session = loaded.createAgentSession({
    root,
    buildOptions: { cache: "memory", threads: 1 },
    freshness: { policy: "manual" },
  });
  await session.loadProject();
  loaded.takeDetailedGraphDebugRecords();
  const steps: ShadowStep[] = [];
  for (const change of changes) {
    applyChanges(root, change);
    session.invalidate();
    const snapshot = await session.loadProject();
    const records = loaded
      .takeDetailedGraphDebugRecords()
      .filter((record): record is DetailedGraphShadowRecord => record.kind === "shadow-compare");
    expect(records).toHaveLength(1);
    steps.push({ record: records[0], calls: callEdges(snapshot.symbolGraph, root) });
  }
  return steps;
}

/** An incremental build that reused at least one unit and matched the full build unit for unit. */
function expectReusedAndMatched(record: DetailedGraphShadowRecord | undefined): void {
  expect(record).toMatchObject({ mode: "incremental", match: true, unitMismatches: 0, keySetMismatches: 0 });
  expect(record?.unitsReused).toBeGreaterThan(0);
}

describe("detailed graph shadow compare: one fixture per dependency key kind", () => {
  it("name key: a Python instance receiver is resolved again when another file adds or removes a function of its name", async () => {
    useTypeScriptEngine("detailed graph units");
    const tools = "def other():\n    return 2\n";
    const steps = await shadowSteps(
      {
        "user.py": "class User:\n    def go(self):\n        return self.launch()\n",
        "tools.py": tools,
        "unrelated.py": "def unrelated():\n    return 3\n",
      },
      [{ "tools.py": `${tools}\n\ndef launch():\n    return 4\n` }, { "tools.py": tools }],
    );
    for (const { record } of steps) {
      expectReusedAndMatched(record);
      // `user.py` read the `launch` name key (absent, then present, then absent), so it is rebuilt with `tools.py`.
      expect(record?.unitsRebuilt).toBe(2);
    }
  });

  it("negative module lookup: an importer is rebuilt when the ignored file its import names becomes indexed", async () => {
    useTypeScriptEngine("detailed graph units");
    const steps = await shadowSteps(
      {
        ".gitignore": "gen.ts\n",
        "gen.ts": "export function generated() { return 1; }\n",
        "app.ts": 'import { generated } from "./gen";\nexport function run() { return generated(); }\n',
        "unrelated.ts": "export function unrelated() { return 2; }\n",
      },
      [{ ".gitignore": "\n" }, { ".gitignore": "gen.ts\n" }],
    );
    for (const { record } of steps) expectReusedAndMatched(record);
    expect(steps[0]?.calls).toContain("app.ts::run -> gen.ts::generated");
    expect(steps[1]?.calls).not.toContain("app.ts::run -> gen.ts::generated");
  });

  it("global table key: a C# file is rebuilt when a new file of its namespace supplies a type it named", async () => {
    const gizmo =
      "namespace Shop\n{\n    public class Gizmo\n    {\n        public int Price() { return 2; }\n    }\n}\n";
    const steps = await shadowSteps(
      {
        "Shop.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>\n',
        "Cart.cs":
          "namespace Shop\n{\n    public class Cart\n    {\n        public int Total()\n        {\n" +
          "            var gizmo = new Gizmo();\n            return gizmo.Price();\n        }\n    }\n}\n",
        "unrelated.ts": "export function unrelated() { return 2; }\n",
      },
      [{ "Gizmo.cs": gizmo }, { "Gizmo.cs": null }],
    );
    for (const { record } of steps) expectReusedAndMatched(record);
    expect(steps[0]?.calls).toContain("Cart.cs::Total -> Gizmo.cs::Price");
    expect(steps[1]?.calls).not.toContain("Cart.cs::Total -> Gizmo.cs::Price");
  });

  it("history flag: a unit whose export lookup cut an export-star cycle forces a full rebuild", async () => {
    useTypeScriptEngine("detailed graph units");
    const steps = await shadowSteps(
      {
        "a.ts": 'export * from "./b";\nexport const A = 1;\n',
        "b.ts": 'export * from "./a";\nexport const B = 2;\n',
        "use.ts": 'import { Missing } from "./a";\nexport function use() { return Missing(); }\n',
        "unrelated.ts": "export function unrelated() { return 2; }\n",
      },
      [{ "unrelated.ts": "export function unrelated() { return 2; }\n// edited\n" }],
    );
    expect(steps[0]?.record).toMatchObject({
      mode: "fallback",
      fallbackReason: "doubt:export-cycle-cut",
      unitsReused: 0,
    });
  });

  it("history flag in a rebuilt unit: an edit that closes an export-star cycle builds in full at once", async () => {
    useTypeScriptEngine("detailed graph units");
    const steps = await shadowSteps(
      {
        "a.ts": 'export * from "./b";\nexport const A = 1;\n',
        "b.ts": "export const B = 2;\n",
        "use.ts": 'import { Missing } from "./a";\nexport function use() { return Missing(); }\n',
        "unrelated.ts": "export function unrelated() { return 2; }\n",
      },
      // No unit of the first build cut a cycle; the units this edit rebuilds do.
      [{ "b.ts": 'export * from "./a";\nexport const B = 2;\n' }],
    );
    expect(steps[0]?.record).toMatchObject({ mode: "fallback", fallbackReason: "doubt:export-cycle-cut" });
  });

  it("module view of the file identity: an unchanged importer is rebuilt when its import resolves to a new file", async () => {
    useTypeScriptEngine("detailed graph units");
    const steps = await shadowSteps(
      {
        "lib/index.ts": "export function value() { return 1; }\n",
        "app.ts": 'import { value } from "./lib";\nexport function run() { return value(); }\n',
        "unrelated.ts": "export function unrelated() { return 2; }\n",
      },
      [{ "lib.ts": "export function value() { return 2; }\n" }, { "lib.ts": null }],
    );
    for (const { record } of steps) expectReusedAndMatched(record);
    expect(steps[0]?.calls).toContain("app.ts::run -> lib.ts::value");
    expect(steps[1]?.calls).toContain("app.ts::run -> lib/index.ts::value");
  });

  it("re-export targets of the graph identity: a reader is rebuilt when an unchanged barrel's export * resolves to a new file", async () => {
    useTypeScriptEngine("detailed graph units");
    const steps = await shadowSteps(
      {
        "lib/index.ts": "export function value() { return 1; }\n",
        "barrel.ts": 'export * from "./lib";\n',
        "app.ts": 'import { value } from "./barrel";\nexport function run() { return value(); }\n',
        "unrelated.ts": "export function unrelated() { return 2; }\n",
      },
      [{ "lib.ts": "export function value() { return 2; }\n" }, { "lib.ts": null }],
    );
    for (const { record } of steps) expectReusedAndMatched(record);
    expect(steps[0]?.calls).toContain("app.ts::run -> lib.ts::value");
    expect(steps[1]?.calls).toContain("app.ts::run -> lib/index.ts::value");
  });

  it("memo replay: a unit that hit another lookup's cached re-export walk is rebuilt when a file inside the walk changes", async () => {
    useTypeScriptEngine("detailed graph units");
    // `second.ts` reads `mid.ts` only through the export lookup that the base graph or `first.ts` cached.
    const steps = await shadowSteps(
      {
        "barrel.ts": 'export { value } from "./mid";\n',
        "mid.ts": 'export { value } from "./impl";\n',
        "impl.ts": "export function value() { return 1; }\n",
        "impl2.ts": "export function value() { return 2; }\n",
        "first.ts": 'import { value } from "./barrel";\nexport function one() { return value(); }\n',
        "second.ts": 'import { value } from "./barrel";\nexport function two() { return value(); }\n',
      },
      [{ "mid.ts": 'export { value } from "./impl2";\n' }, { "mid.ts": 'export { value } from "./impl";\n' }],
    );
    for (const { record } of steps) {
      expectReusedAndMatched(record);
      // `barrel.ts`, `impl.ts`, and `impl2.ts` are reused; `mid.ts` and both importers are rebuilt.
      expect(record?.unitsReused).toBe(3);
    }
    expect(steps[0]?.calls).toContain("second.ts::two -> impl2.ts::value");
    expect(steps[1]?.calls).toContain("second.ts::two -> impl.ts::value");
  });
});

/** Each unit's recorded keys by project-relative file, sorted. */
function unitKeys(units: readonly FileUnit[], root: string): Record<string, string[]> {
  const keys: Record<string, string[]> = {};
  for (const unit of units) {
    const recorded = unit.dependencies;
    const all = recorded
      ? [
          ...recorded.modules.map((key) => `module:${key}`),
          ...recorded.syntax.map((key) => `syntax:${key}`),
          ...recorded.tables.map((key) => `table:${key}`),
          ...recorded.files.map((key) => `fs:${key}`),
          ...recorded.doubts.map((doubt) => `doubt:${doubt}`),
        ]
      : [];
    keys[path.relative(root, unit.file).split(path.sep).join("/")] = all.sort();
  }
  return keys;
}

describe("dependency recording does not depend on which unit filled a shared table", () => {
  // Each project fills compilation-unit, C# namespace and owner-chain, C include, or parse tables inside its units.
  it.each([
    "tests/samples/csharp",
    "tests/samples/swift",
    "tests/samples/graph-navigation-parity",
    "tests/edge-corpus/csharp/declarations",
  ])("%s: a second build on the same index records the same keys as the first", async (project) => {
    const loaded = await implementation;
    const root = path.resolve(project);
    const index = await loaded.buildProjectIndex(root, { cache: "off", threads: 1 });
    loaded.recorder.enableDependencyRecording(index);
    const cold: FileUnit[] = [];
    await loaded.buildSymbolGraphDetailedUnits(index, { replayed: cold });
    const warm: FileUnit[] = [];
    await loaded.buildSymbolGraphDetailedUnits(index, { replayed: warm });
    expect(cold.length).toBeGreaterThan(1);
    expect(unitKeys(warm, root)).toEqual(unitKeys(cold, root));
  });
});

/** A temporary project of `files`, indexed with a memory cache (so module keys have values) and recording on. */
async function recordingIndex(files: FileChanges): Promise<{ root: string; index: ProjectIndex }> {
  const loaded = await implementation;
  const root = await temps.create("codegraph-shadow-keys-");
  applyChanges(root, files);
  const index = await loaded.buildProjectIndex(root, { cache: "memory", threads: 1 });
  loaded.recorder.enableDependencyRecording(index);
  return { root, index };
}

async function recordingUnits(files: FileChanges): Promise<Record<string, string[]>> {
  const loaded = await implementation;
  const { root, index } = await recordingIndex(files);
  const units: FileUnit[] = [];
  await loaded.buildSymbolGraphDetailedUnits(index, { replayed: units });
  return unitKeys(units, root);
}

function moduleOf(index: ProjectIndex, name: string) {
  const found = [...index.byFile.values()].find((module) => path.basename(module.file) === name);
  expect(found).toBeDefined();
  return found!;
}

describe("detailed graph shadow compare: keys only a narrow edit exposes", () => {
  it("file-edge key: a `typeof import()` reader is rebuilt when its specifier resolves to a new file", async () => {
    useTypeScriptEngine("detailed graph units");
    const steps = await shadowSteps(
      {
        "lib/index.ts": "export function value() { return 1; }\n",
        "use.ts": 'export function run(lib: typeof import("./lib")): number {\n  return lib.value();\n}\n',
        "unrelated.ts": "export function unrelated() { return 2; }\n",
      },
      [{ "lib.ts": "export function value() { return 2; }\n" }, { "lib.ts": null }],
    );
    for (const { record } of steps) expectReusedAndMatched(record);
    expect(steps[0]?.calls).toContain("use.ts::run -> lib.ts::value");
    expect(steps[1]?.calls).toContain("use.ts::run -> lib/index.ts::value");
  });

  it("family key: every unit of a language-wide family records its family when it starts, and no other unit does", async () => {
    useTypeScriptEngine("detailed graph units");
    const keys = await recordingUnits({
      "main.go": "package main\n\nfunc main() {}\n",
      "tool.rb": "def tool\n  1\nend\n",
      "lib.rs": "fn helper() {}\n",
      "app.ts": "export const a = 1;\n",
      "app.py": "a = 1\n",
    });
    expect(keys["main.go"]).toContain("table:family\0go");
    expect(keys["tool.rb"]).toContain("table:family\0ruby");
    expect(keys["lib.rs"]).toContain("table:family\0rust");
    for (const file of ["app.ts", "app.py"]) {
      expect(keys[file]?.filter((key) => key.startsWith("table:family\0"))).toEqual([]);
    }
  });

  // Ruby units also record the ruby family key, which hides a lost name key from any edit; the key is checked directly.
  it("free-name key: a Ruby bare call records the name it looked up among top-level functions", async () => {
    const keys = await recordingUnits({
      "a.rb": "def run\n  helper\nend\n",
      "b.rb": "def helper\n  1\nend\n",
    });
    expect(keys["a.rb"]).toContain("table:callable-free\0helper");
    expect(keys["b.rb"]?.filter((key) => key.startsWith("table:callable-free\0"))).toEqual([]);
  });

  it.each(["parts", "bases"] as const)(
    "replays Swift owner %s dependencies when another unit uses the memo",
    async (kind) => {
      const { memberLookupDeps: deps, recorder } = await implementation;
      const { index } = await recordingIndex({
        "Base.swift": "class Base { func inherited() {} }\n",
        "Subject.swift": "class Subject: Base {}\n",
        "Extension.swift": "extension Subject { func extra() {} }\n",
      });
      const mod = moduleOf(index, "Subject.swift");
      const owner = await deps.keywordClassRefFromDef(index, mod.locals.find((def) => def.localName === "Subject")!);
      expect(owner).not.toBeNull();
      const resolve = () =>
        kind === "parts"
          ? deps.resolveSharedOwnerContainers({
              index,
              ownerFile: mod.file,
              ownerContainer: owner!.container,
              ownerSource: owner!.context.source,
              languageId: "swift",
            })
          : deps.baseOwnersOf(index, owner!);
      await recorder.recordUnit(index, resolve);
      const second = await recorder.recordUnit(index, resolve);
      const file = moduleOf(index, kind === "parts" ? "Extension.swift" : "Base.swift").file;
      const key = fileIdentityKey(file);
      expect(second.value.map((part) => part.file)).toEqual([file]);
      // Swift's broad family key could hide missing memo keys in a shadow rebuild.
      const dependencies = recorder.flattenDependencies(second.recorder);
      expect(dependencies.modules).toContain(key);
      expect(dependencies.syntax).toContain(key);
      expect(dependencies.doubts).toEqual([]);
    },
  );
});

describe("detailed graph doubts: each reason is recorded where it arises and forces a full rebuild", () => {
  const OWNERS =
    "public class Outer\n{\n    public void Helper() { }\n\n    public class Inner\n    {\n" +
    "        public void Run() { Helper(); }\n    }\n}\n";

  it("csharp-owner-chain-history: a peek at an owner chain the unit never asked for", async () => {
    const loaded = await implementation;
    const { recorder } = loaded;
    const { index } = await recordingIndex({ "Outer.cs": OWNERS });
    const mod = moduleOf(index, "Outer.cs");
    const parsed = await loaded.ensureParsedContextForIndex(index, mod.file);
    const call = parsed.source.indexOf("Helper();");
    const node = parsed.tree.rootNode.descendantForIndex(call, call + "Helper".length);
    // An earlier query builds the chains outside any unit.
    await loaded.warmCsharpOwnerChains(index, mod, parsed);
    const peeked = await recorder.recordUnit(index, async () =>
      loaded.peekCsharpOuterMember(index, mod.file, node, "Helper"),
    );
    // `undefined` would mean no chain was built to peek at.
    expect(peeked.value).toBeDefined();
    expect(recorder.flattenDependencies(peeked.recorder).doubts).toContain("csharp-owner-chain-history");
    // A unit that asks for the chains itself reads them with their keys.
    const asked = await recorder.recordUnit(index, async () => {
      await loaded.warmCsharpOwnerChains(index, mod, parsed);
      return loaded.peekCsharpOuterMember(index, mod.file, node, "Helper");
    });
    expect(asked.value).toEqual(peeked.value);
    expect(recorder.flattenDependencies(asked.recorder).doubts).toEqual([]);
  });

  it("unrecorded-memo-entry: a unit hits an export cache entry computed before recording started", async () => {
    useTypeScriptEngine("detailed graph units");
    const loaded = await implementation;
    const root = await temps.create("codegraph-shadow-keys-");
    applyChanges(root, {
      "lib.ts": "export function value() { return 1; }\n",
      "app.ts": 'import { value } from "./lib";\nexport function run() { return value(); }\n',
    });
    const index = await loaded.buildProjectIndex(root, { cache: "memory", threads: 1 });
    expect(loaded.resolveExport(index, moduleOf(index, "lib.ts").file, "value")?.kind).toBe("resolved");
    loaded.recorder.enableDependencyRecording(index);
    const units: FileUnit[] = [];
    await loaded.buildSymbolGraphDetailedUnits(index, { replayed: units });
    expect(unitKeys(units, root)["app.ts"]).toContain("doubt:unrecorded-memo-entry");
  });

  it("unregistered-table: a read of a table no key is registered for", async () => {
    const { recorder } = await implementation;
    const { index } = await recordingIndex({ "app.ts": "export const a = 1;\n" });
    const unregistered = await recorder.recordUnit(index, async () =>
      recorder.recordTableRead(index, "not-a-registered-table", "name"),
    );
    expect(recorder.flattenDependencies(unregistered.recorder).doubts).toEqual(["unregistered-table"]);
    const registered = await recorder.recordUnit(index, async () =>
      recorder.recordTableRead(index, "callable-exact", "name"),
    );
    const dependencies = recorder.flattenDependencies(registered.recorder);
    expect(dependencies.doubts).toEqual([]);
    expect(dependencies.tables).toContain("callable-exact\0name");
  });

  it("unkeyed-read: an export walk that throws leaves its keys unlinked", async () => {
    const loaded = await implementation;
    const { recorder } = loaded;
    const { index } = await recordingIndex({ "lib.ts": "export function value() { return 1; }\n" });
    const lib = moduleOf(index, "lib.ts");
    Object.defineProperty(lib, "exports", {
      get() {
        throw new Error("unreadable exports");
      },
    });
    const walked = await recorder.recordUnit(index, async () => {
      try {
        loaded.resolveExport(index, lib.file, "value");
      } catch (error) {
        return error;
      }
      return undefined;
    });
    expect(walked.value).toBeInstanceOf(Error);
    expect(recorder.flattenDependencies(walked.recorder).doubts).toContain("unkeyed-read");
  });

  it.each<RecorderModule.DependencyDoubt>([
    "export-cycle-cut",
    "csharp-owner-chain-history",
    "unrecorded-memo-entry",
    "unregistered-table",
    "unkeyed-read",
    "failed-read",
  ])("%s in a previous unit makes the next build fall back to a full one", async (doubt) => {
    useTypeScriptEngine("detailed graph units");
    const loaded = await implementation;
    const files = {
      "lib.ts": "export function value() { return 1; }\n",
      "app.ts": 'import { value } from "./lib";\nexport function run() { return value(); }\n',
    };
    const { root, index } = await recordingIndex(files);
    const { state } = await loaded.buildDetailedGraphWithReuse(index, undefined);
    const [unit] = state.units.values();
    expect(unit?.dependencies).toBeDefined();
    const doubtful: DetailedGraphState = {
      ...state,
      units: new Map(state.units).set(unit!.fileKey, {
        ...unit!,
        dependencies: { ...unit!.dependencies!, doubts: [doubt] },
      }),
    };
    const next = await loaded.buildProjectIndex(root, { cache: "memory", threads: 1 });
    loaded.recorder.enableDependencyRecording(next);
    const { record } = await loaded.buildDetailedGraphWithReuse(next, doubtful);
    expect(record).toMatchObject({ served: "full", fallbackReason: `doubt:${doubt}`, unitsReused: 0 });
  });
});

describe("reuse planning: one changed key of any kind keeps its unit from reuse", () => {
  type KeyKind = "modules" | "syntax" | "files";
  const FILES: FileChanges = {
    "lib.ts": "export function value() { return 1; }\n",
    "other.ts": "export function other() { return 2; }\n",
    "still.ts": "export function still() { return 3; }\n",
    "assets/readme.txt": "assets\n",
  };

  it.each<{ kind: KeyKind; change: FileChanges }>([
    { kind: "modules", change: { "lib.ts": "export function value() { return 2; }\n" } },
    { kind: "syntax", change: { "lib.ts": "export function value() { return 2; }\n" } },
    { kind: "files", change: { "assets/extra.txt": "extra\n" } },
  ])("a unit whose one $kind key changed is built again", async ({ kind, change }) => {
    useTypeScriptEngine("detailed graph units");
    const loaded = await implementation;
    const { root, index } = await recordingIndex(FILES);
    const { state } = await loaded.buildDetailedGraphWithReuse(index, undefined);
    const unitOf = (name: string): FileUnit => {
      const found = [...state.units.values()].find((unit) => path.basename(unit.file) === name);
      expect(found).toBeDefined();
      return found!;
    };
    const other = unitOf("other.ts");
    const still = unitOf("still.ts");
    // `other.ts` reads nothing of `lib.ts` or `assets/`: its unit gets one key of one kind, with that key's value.
    const key = kind === "files" ? path.join(root, "assets") : unitOf("lib.ts").fileKey;
    const reader = new loaded.values.DependencyValueReader(index);
    const read: Record<KeyKind, (name: string) => string | undefined> = {
      modules: (name) => reader.module(name),
      syntax: (name) => reader.syntax(name),
      files: (name) => reader.file(name),
    };
    const values = {
      modules: new Map(state.values.modules),
      syntax: new Map(state.values.syntax),
      tables: new Map(state.values.tables),
      files: new Map(state.values.files),
    };
    values[kind].set(key, read[kind](key));
    const dependencies = {
      modules: [] as string[],
      syntax: [] as string[],
      tables: [] as string[],
      files: [] as string[],
      doubts: [],
    };
    dependencies[kind] = [key];
    const injected: DetailedGraphState = {
      ...state,
      values,
      units: new Map(state.units).set(other.fileKey, { ...other, dependencies }),
    };
    applyChanges(root, change);
    const next = await loaded.buildProjectIndex(root, { cache: "memory", threads: 1 });
    loaded.recorder.enableDependencyRecording(next);
    const { record, state: after } = await loaded.buildDetailedGraphWithReuse(next, injected);
    expect(record.served).toBe("incremental");
    expect(after.units.get(other.fileKey)).not.toBe(injected.units.get(other.fileKey));
    expect(after.units.get(still.fileKey)).toBe(still);
  });
});

describe("detailed graph shadow compare: what it compares and how it fails", () => {
  it("compares the node map keys, not only the node values", async () => {
    const loaded = await implementation;
    const { index } = await recordingIndex({ "app.ts": "export function run() { return 1; }\n" });
    const { graph } = await loaded.buildDetailedGraphWithReuse(index, undefined);
    const rekeyed = {
      ...graph,
      nodes: new Map([...graph.nodes].map(([id, node], position) => [position ? id : `${id}#renamed`, node])),
    };
    const records = loaded.detailedGraphRecords(graph);
    const rekeyedRecords = loaded.detailedGraphRecords(rekeyed);
    expect(rekeyedRecords).toHaveLength(records.length);
    expect(rekeyedRecords.filter((record, position) => record !== records[position])).toHaveLength(1);
  });

  it("a compare that throws reports incremental-error and still returns the full graph", async () => {
    useTypeScriptEngine("detailed graph units");
    const loaded = await implementation;
    const files = { "app.ts": "export function run() { return 1; }\n", "lib.ts": "export const b = 2;\n" };
    const { root, index } = await recordingIndex(files);
    const { graph, state } = await loaded.buildDetailedGraphWithReuse(index, undefined);
    // A reused unit's field that JSON cannot encode makes the unit compare throw.
    const [unit] = state.units.values();
    Object.assign(unit!, { unencodable: 1n });
    const next = await loaded.buildProjectIndex(root, { cache: "memory", threads: 1 });
    loaded.recorder.enableDependencyRecording(next);
    const result = await loaded.buildDetailedGraphWithReuse(next, state, { shadow: true });
    expect(result.shadow).toMatchObject({ mode: "fallback", fallbackReason: "incremental-error", match: true });
    expect(result.shadow?.fallbackDetail).toMatch(/^shadow compare failed: /);
    expect(result.record).toMatchObject({ served: "full", fallbackReason: "incremental-error" });
    expect(result.graph.nodes.size).toBe(graph.nodes.size);
  });

  it("a rebuilt unit that recorded other keys than the full build's is a mismatch, even when the graphs agree", async () => {
    useTypeScriptEngine("detailed graph units");
    const loaded = await implementation;
    const { index } = await recordingIndex({
      "lib.ts": "export function value() { return 1; }\n",
      "app.ts": 'import { value } from "./lib";\nexport function run() { return value(); }\n',
    });
    const { graph, state } = await loaded.buildDetailedGraphWithReuse(index, undefined);
    const units = [...state.units.values()];
    const [unit, ...others] = units;
    const modules = unit?.dependencies?.modules ?? [];
    expect(modules.length).toBeGreaterThan(0);
    // The incremental build rebuilt `unit` (nothing is reusable) but recorded one module key fewer.
    const narrower = { ...unit!, dependencies: { ...unit!.dependencies!, modules: modules.slice(1) } };
    const record: DetailedGraphShadowRecord = {
      kind: "shadow-compare",
      mode: "incremental",
      served: "full",
      filesTotal: units.length,
      unitsReused: 0,
      unitsRebuilt: units.length,
      thresholdExceeded: false,
      keysChanged: { module: 0, syntax: 0, name: 0, global: 0, fileEdge: 0, fs: 0 },
      changedKeysSample: [],
      match: true,
      unitMismatches: 0,
      keySetMismatches: 0,
      ms: { keys: 0, incremental: 0, compare: 0 },
    };
    const changed = {
      modules: new Set<string>(),
      syntax: new Set<string>(),
      tables: new Set<string>(),
      files: new Set<string>(),
    };
    loaded.compareShadowBuilds(
      index,
      { graph, units },
      { graph, units: [narrower, ...others] },
      new Map(),
      changed,
      record,
    );
    expect(record).toMatchObject({ match: false, unitMismatches: 0, keySetMismatches: 1 });
    expect(record.firstKeySetMismatch).toMatchObject({ onlyFull: [`module:${modules[0]}`], onlyIncremental: [] });
  });

  it("a parser-degraded module still changes its family's key when its content changes", async () => {
    const { values } = await implementation;
    const { index } = await recordingIndex({
      "Shop.cs": "public class Shop { }\n",
      "Cart.cs": "public class Cart { }\n",
    });
    const shop = moduleOf(index, "Shop.cs");
    shop.parserDegraded = true;
    const before = new values.DependencyValueReader(index).familyDigest("csharp");
    expect(new values.DependencyValueReader(index).familyDigest("csharp")).toBe(before);
    const signature = index.manifestEntries?.get(shop.file);
    expect(signature).toBeDefined();
    signature!.sig = `${signature!.sig}-edited`;
    if (signature!.cacheSig) signature!.cacheSig = `${signature!.cacheSig}-edited`;
    if (signature!.gitSig) signature!.gitSig = `${signature!.gitSig}-edited`;
    expect(new values.DependencyValueReader(index).familyDigest("csharp")).not.toBe(before);
  });
});
