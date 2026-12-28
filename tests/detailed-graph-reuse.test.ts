import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import type * as SessionModule from "../src/agent/session.js";
import { takeDetailedGraphDebugRecords } from "../src/graphs/detailed-graph-debug.js";
import type * as DebugModule from "../src/graphs/detailed-graph-debug.js";
import * as reuseModule from "../src/graphs/detailed-graph-reuse.js";
import type * as ReuseModule from "../src/graphs/detailed-graph-reuse.js";
import { DETAILED_GRAPH_SHADOW_COMPARE_FLAG, detailedGraphRecords } from "../src/graphs/detailed-graph-shadow.js";
import type * as ShadowModule from "../src/graphs/detailed-graph-shadow.js";
import type {
  DetailedGraphFallbackReason,
  DetailedGraphReuseRecord,
  DetailedGraphShadowRecord,
} from "../src/graphs/detailed-graph-shadow-record.js";
import type { SymbolGraph } from "../src/graphs/symbol-graph.js";
import * as detailedModule from "../src/graphs/symbol-graph-detailed.js";
import type * as DetailedModule from "../src/graphs/symbol-graph-detailed.js";
import { buildProjectIndex, buildSymbolGraphDetailed } from "../src/index.js";
import type * as IndexModule from "../src/index.js";
import * as recorderModule from "../src/indexer/dependency-recorder.js";
import type * as RecorderModule from "../src/indexer/dependency-recorder.js";
import type { ProjectIndex } from "../src/indexer/types.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { RUST_ENGINE, useTypeScriptEngine } from "./helpers/engine.js";

/**
 * The incremental detailed graph a session serves (docs/plans/2026-11-28-incremental-detailed-graph.md, section 6.6):
 * after every edit, in memory and disk sessions, the served graph equals a cold full build, and the build reused the
 * units whose keys kept their values. Projects with a file in a language not served incrementally get full builds, and
 * a session whose shadow compare found a mismatch builds in full for the rest of its life.
 *
 * The tests run `src`, or the built `dist` directory that `CODEGRAPH_SHADOW_TEST_DIST` names: a dist copy whose reuse
 * ignores a key kind, or serves a project with a language not served yet, fails a test here.
 */
type Implementation = {
  createAgentSession: typeof SessionModule.createAgentSession;
  takeDetailedGraphDebugRecords: typeof DebugModule.takeDetailedGraphDebugRecords;
  buildDetailedGraphWithReuse: typeof ReuseModule.buildDetailedGraphWithReuse;
  detailedGraphBaseIdentity: typeof ReuseModule.detailedGraphBaseIdentity;
  /** The module itself, whose `buildDetailedGraphWithReuse` a test replaces to reach the state a session keeps. */
  reuse: typeof ReuseModule;
  shadowFlag: string;
  detailedGraphRecords: typeof ShadowModule.detailedGraphRecords;
  buildProjectIndex: typeof IndexModule.buildProjectIndex;
  buildSymbolGraphDetailed: typeof IndexModule.buildSymbolGraphDetailed;
  recorder: typeof RecorderModule;
  /** The detailed graph module, whose build a test counts. */
  detailed: typeof DetailedModule;
};

async function loadImplementation(): Promise<Implementation> {
  const dist = process.env.CODEGRAPH_SHADOW_TEST_DIST;
  if (!dist) {
    return {
      createAgentSession,
      takeDetailedGraphDebugRecords,
      buildDetailedGraphWithReuse: reuseModule.buildDetailedGraphWithReuse,
      detailedGraphBaseIdentity: reuseModule.detailedGraphBaseIdentity,
      reuse: reuseModule,
      shadowFlag: DETAILED_GRAPH_SHADOW_COMPARE_FLAG,
      detailedGraphRecords,
      buildProjectIndex,
      buildSymbolGraphDetailed,
      recorder: recorderModule,
      detailed: detailedModule,
    };
  }
  // The dist directory is chosen at run time, so its modules cannot be imported statically.
  const load = (relative: string) => import(pathToFileURL(path.join(path.resolve(dist), relative)).href);
  const session: typeof SessionModule = await load("agent/session.js");
  const debug: typeof DebugModule = await load("graphs/detailed-graph-debug.js");
  const reuse: typeof ReuseModule = await load("graphs/detailed-graph-reuse.js");
  const shadow: typeof ShadowModule = await load("graphs/detailed-graph-shadow.js");
  const api: typeof IndexModule = await load("index.js");
  const recorder: typeof RecorderModule = await load("indexer/dependency-recorder.js");
  const detailed: typeof DetailedModule = await load("graphs/symbol-graph-detailed.js");
  return {
    createAgentSession: session.createAgentSession,
    takeDetailedGraphDebugRecords: debug.takeDetailedGraphDebugRecords,
    buildDetailedGraphWithReuse: reuse.buildDetailedGraphWithReuse,
    detailedGraphBaseIdentity: reuse.detailedGraphBaseIdentity,
    reuse,
    shadowFlag: shadow.DETAILED_GRAPH_SHADOW_COMPARE_FLAG,
    detailedGraphRecords: shadow.detailedGraphRecords,
    buildProjectIndex: api.buildProjectIndex,
    buildSymbolGraphDetailed: api.buildSymbolGraphDetailed,
    recorder,
    detailed,
  };
}

const implementation = loadImplementation();
const temps = createTempRootRegistry();
const TIMINGS_FLAG = "CODEGRAPH_DEBUG_DETAILED_GRAPH_TIMINGS";

afterEach(async () => {
  vi.restoreAllMocks();
  const loaded = await implementation;
  delete process.env[TIMINGS_FLAG];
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

/** What a step's build must serve: the incremental graph, or the full one for this reason. */
type Served = "incremental" | DetailedGraphFallbackReason;
type Step = { name: string; changes: FileChanges; served: Served };

/** The served graph's call and import-free edges as `file::name -label-> file::name`, project-relative. */
function edgeLines(graph: SymbolGraph, root: string): string[] {
  const label = (id: string): string => {
    const node = graph.nodes.get(id);
    if (!node) return id;
    return `${path.relative(root, node.file).split(path.sep).join("/")}::${node.name}`;
  };
  return graph.edges.map((edge) => `${label(edge.from)} -${edge.label ?? ""}-> ${label(edge.to)}`);
}

type SessionMode = "memory" | "disk";

/**
 * Loads `files` in a session of `mode`, then applies each step's changes, rebuilds, and checks that the served graph
 * equals a cold full build of the same files and that the build served what the step expects. Returns each step's
 * served edges for extra assertions.
 */
async function checkSteps(
  mode: SessionMode,
  files: FileChanges,
  steps: Step[],
  checkTypeScriptUnits = true,
): Promise<Map<string, string[]>> {
  const loaded = await implementation;
  const root = await temps.create("codegraph-reuse-");
  const cacheDir = await temps.create("codegraph-reuse-cache-");
  applyChanges(root, files);
  process.env[TIMINGS_FLAG] = "1";
  const session = loaded.createAgentSession({
    root,
    buildOptions: { cache: mode, threads: 1, ...(mode === "disk" ? { cacheDir } : {}) },
    freshness: { policy: "manual" },
  });
  await session.loadProject();
  loaded.takeDetailedGraphDebugRecords();
  const edgesByStep = new Map<string, string[]>();
  for (const step of steps) {
    applyChanges(root, step.changes);
    session.invalidate();
    const { symbolGraph, index } = await session.loadProject();
    expect(loaded.recorder.isRecordingIndex(index), step.name).toBe(true);
    const cold = await loaded.buildSymbolGraphDetailed(
      await loaded.buildProjectIndex(root, { cache: "off", threads: 1 }),
    );
    expect(loaded.detailedGraphRecords(symbolGraph), step.name).toEqual(loaded.detailedGraphRecords(cold));
    edgesByStep.set(step.name, edgeLines(symbolGraph, root));
    if (!checkTypeScriptUnits) continue;
    const reuse = loaded
      .takeDetailedGraphDebugRecords()
      .filter((record): record is DetailedGraphReuseRecord => record.kind === "incremental-build");
    expect(reuse, step.name).toHaveLength(1);
    const record = reuse[0]!;
    if (step.served === "incremental") {
      expect(record, step.name).toMatchObject({ served: "incremental" });
      expect(record.unitsReused, step.name).toBeGreaterThan(0);
      expect(record.unitsRebuilt, step.name).toBeGreaterThan(0);
    } else {
      expect(record, step.name).toMatchObject({ served: "full", fallbackReason: step.served });
    }
  }
  return edgesByStep;
}

const TS_FILES: FileChanges = {
  "tsconfig.json": `${JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["src/lib/*"] } } })}\n`,
  "src/lib/math.ts":
    "export function add(a: number, b: number): number {\n  return a + b;\n}\n\n" +
    "export function sub(a: number, b: number): number {\n  return a - b;\n}\n",
  "src/lib/strings.ts": "export function upper(text: string): string {\n  return text.toUpperCase();\n}\n",
  "src/lib/index.ts": 'export * from "./math";\nexport * from "./strings";\n',
  "src/app.ts":
    'import { add, upper } from "./lib";\n\nexport function run(): string {\n  return upper(String(add(1, 2)));\n}\n',
  "src/alias.ts": 'import { sub } from "@lib/math";\n\nexport function diff(): number {\n  return sub(3, 1);\n}\n',
  "src/probe.ts": 'export function probe(lib: typeof import("./lib")): number {\n  return lib.add(1, 1);\n}\n',
  "src/shapes.ts":
    "export class Shape {\n  area(): number {\n    return 0;\n  }\n}\n\n" +
    "export class Square extends Shape {\n  area(): number {\n    return 4;\n  }\n}\n",
  "src/use-shapes.ts":
    'import { Square } from "./shapes";\n\nexport function total(): number {\n  return new Square().area();\n}\n',
  "src/unrelated.ts": "export function unrelated(): number {\n  return 0;\n}\n",
};

const MATH = TS_FILES["src/lib/math.ts"]!;
const STRINGS = TS_FILES["src/lib/strings.ts"]!;
const SHAPES = TS_FILES["src/shapes.ts"]!;
const TSCONFIG = TS_FILES["tsconfig.json"]!;

const TS_STEPS: Step[] = [
  { name: "edit", changes: { "src/lib/math.ts": `${MATH}// edited\n` }, served: "incremental" },
  {
    name: "export add",
    changes: {
      "src/lib/math.ts": `${MATH}\nexport function mul(a: number, b: number): number {\n  return a * b;\n}\n`,
    },
    served: "incremental",
  },
  {
    name: "export remove",
    changes: { "src/lib/math.ts": MATH.replace("export function sub", "function sub") },
    served: "incremental",
  },
  { name: "restore math", changes: { "src/lib/math.ts": MATH }, served: "incremental" },
  {
    name: "import change",
    changes: { "src/app.ts": TS_FILES["src/app.ts"]!.replace('from "./lib"', 'from "./lib/math"') },
    served: "incremental",
  },
  {
    name: "star-export change",
    changes: { "src/app.ts": TS_FILES["src/app.ts"]!, "src/lib/index.ts": 'export * from "./math";\n' },
    served: "incremental",
  },
  { name: "restore barrel", changes: { "src/lib/index.ts": TS_FILES["src/lib/index.ts"]! }, served: "incremental" },
  { name: "delete", changes: { "src/shapes.ts": null }, served: "incremental" },
  { name: "restore deleted", changes: { "src/shapes.ts": SHAPES }, served: "incremental" },
  {
    name: "rename",
    changes: { "src/lib/strings.ts": null, "src/lib/text.ts": STRINGS },
    served: "incremental",
  },
  { name: "rename back", changes: { "src/lib/text.ts": null, "src/lib/strings.ts": STRINGS }, served: "incremental" },
  {
    name: "specifier gains a closer target",
    changes: { "src/lib.ts": "export function add(a: number, b: number): number {\n  return a * b;\n}\n" },
    served: "incremental",
  },
  { name: "closer target removed", changes: { "src/lib.ts": null }, served: "incremental" },
  {
    name: "tsconfig change",
    changes: { "tsconfig.json": TSCONFIG.replace("src/lib/*", "src/*") },
    served: "base-identity-changed",
  },
  { name: "tsconfig restore", changes: { "tsconfig.json": TSCONFIG }, served: "base-identity-changed" },
  { name: "edit after restore", changes: { "src/shapes.ts": `${SHAPES}// edited\n` }, served: "incremental" },
];

const PY_FILES: FileChanges = {
  "pyproject.toml": '[project]\nname = "reuse"\n',
  "pkg/__init__.py": "from .core import Engine\n",
  "pkg/core.py":
    "class Engine:\n    def start(self):\n        return self.helper() + self.launch()\n\n" +
    "    def helper(self):\n        return 1\n",
  "pkg/util.py": "def other():\n    return 2\n",
  "app.py":
    "from pkg import Engine\nfrom pkg import extra\nfrom pkg.util import other\n\n\n" +
    "def main():\n    engine = Engine()\n    return engine.start() + other() + extra.run()\n",
  "unrelated.py": "def unrelated():\n    return 3\n",
};

const CORE = PY_FILES["pkg/core.py"]!;
const UTIL = PY_FILES["pkg/util.py"]!;
const PYPROJECT = PY_FILES["pyproject.toml"]!;

const PY_STEPS: Step[] = [
  { name: "edit", changes: { "pkg/core.py": `${CORE}# edited\n` }, served: "incremental" },
  { name: "__init__.py change", changes: { "pkg/__init__.py": "from .util import other\n" }, served: "incremental" },
  { name: "__init__.py restore", changes: { "pkg/__init__.py": PY_FILES["pkg/__init__.py"]! }, served: "incremental" },
  {
    name: "function of a receiver's name added",
    changes: { "pkg/util.py": `${UTIL}\n\ndef launch():\n    return 4\n` },
    served: "incremental",
  },
  { name: "function removed", changes: { "pkg/util.py": UTIL }, served: "incremental" },
  { name: "submodule added", changes: { "pkg/extra.py": "def run():\n    return 5\n" }, served: "incremental" },
  { name: "submodule deleted", changes: { "pkg/extra.py": null }, served: "incremental" },
  { name: "delete", changes: { "pkg/util.py": null }, served: "incremental" },
  { name: "restore deleted", changes: { "pkg/util.py": UTIL }, served: "incremental" },
  { name: "rename", changes: { "pkg/core.py": null, "pkg/engine.py": CORE }, served: "incremental" },
  { name: "rename back", changes: { "pkg/engine.py": null, "pkg/core.py": CORE }, served: "incremental" },
  {
    name: "pyproject change",
    changes: { "pyproject.toml": `${PYPROJECT}version = "1"\n` },
    served: "base-identity-changed",
  },
  { name: "pyproject restore", changes: { "pyproject.toml": PYPROJECT }, served: "base-identity-changed" },
  { name: "edit after restore", changes: { "app.py": `${PY_FILES["app.py"]!}# edited\n` }, served: "incremental" },
];

function vueComponent(stylesheet: string): string {
  return (
    '<template>\n  <div class="a">{{ message }}</div>\n</template>\n\n' +
    '<script setup lang="ts">\nimport { greet } from "./greet";\nconst message = greet("x");\n</script>\n\n' +
    `<style>\n@import "./${stylesheet}";\n</style>\n`
  );
}

const SFC_FILES: FileChanges = {
  "src/App.vue": vueComponent("theme.css"),
  "src/Other.vue": '<script setup lang="ts">\nimport { greet } from "./greet";\ngreet("y");\n</script>\n',
  "src/greet.ts": "export function greet(name: string): string {\n  return `hi ${name}`;\n}\n",
  "src/theme.css": ".a {\n  color: red;\n}\n",
  "src/extra.css": ".a {\n  color: blue;\n}\n",
};

const SFC_STEPS: Step[] = [
  { name: "style-import change", changes: { "src/App.vue": vueComponent("extra.css") }, served: "incremental" },
  {
    name: "script edit",
    changes: { "src/greet.ts": `${SFC_FILES["src/greet.ts"]!}\nexport function wave(): string {\n  return "o/";\n}\n` },
    served: "incremental",
  },
  {
    name: "restore",
    changes: { "src/App.vue": SFC_FILES["src/App.vue"]!, "src/greet.ts": SFC_FILES["src/greet.ts"]! },
    served: "incremental",
  },
];

describe("incremental detailed graph: the served graph equals a cold full build", () => {
  it.each<SessionMode>(["memory", "disk"])("TypeScript project, %s session", async (mode) => {
    const edges = await checkSteps(mode, TS_FILES, TS_STEPS, !RUST_ENGINE);
    // The steps change what readers of the edited files resolve, so a reused stale unit would differ from cold.
    const upper = "src/app.ts::run -calls-> src/lib/strings.ts::upper";
    expect(edges.get("star-export change")).not.toContain(upper);
    expect(edges.get("restore barrel")).toContain(upper);
    expect(edges.get("rename")?.filter((edge) => edge.includes("::upper"))).toEqual([]);
    expect(edges.get("rename back")).toContain(upper);
    const square = "src/use-shapes.ts::total -instantiates-> src/shapes.ts::Square";
    expect(edges.get("delete")).not.toContain(square);
    expect(edges.get("restore deleted")).toContain(square);
    expect(edges.get("specifier gains a closer target")).toContain("src/probe.ts::probe -calls-> src/lib.ts::add");
    expect(edges.get("closer target removed")).toContain("src/probe.ts::probe -calls-> src/lib/math.ts::add");
  });

  it.each<SessionMode>(["memory", "disk"])("Python package, %s session", async (mode) => {
    useTypeScriptEngine("detailed graph units");
    const edges = await checkSteps(mode, PY_FILES, PY_STEPS);
    expect(edges.get("__init__.py change")).not.toContain("app.py::main -calls-> pkg/core.py::Engine");
    expect(edges.get("__init__.py restore")).toContain("app.py::main -calls-> pkg/core.py::Engine");
    expect(edges.get("submodule added")).toContain("app.py::main -calls-> pkg/extra.py::run");
    expect(edges.get("submodule deleted")).not.toContain("app.py::main -calls-> pkg/extra.py::run");
  });

  it.each<SessionMode>(["memory", "disk"])("Vue single-file components, %s session", async (mode) => {
    await checkSteps(mode, SFC_FILES, SFC_STEPS, !RUST_ENGINE);
  });
});

describe("incremental detailed graph: languages not served yet get full builds", () => {
  const MIXED_FILES: FileChanges = {
    "app.ts": 'import { helper } from "./helper";\n\nexport function run(): number {\n  return helper();\n}\n',
    "helper.ts": "export function helper(): number {\n  return 1;\n}\n",
    "tool/main.go": "package main\n\nfunc main() {\n\thelp()\n}\n\nfunc help() {}\n",
  };

  it("a session records nothing for a project with a Go file, and resumes when the file goes", async () => {
    const loaded = await implementation;
    const root = await temps.create("codegraph-reuse-mixed-");
    applyChanges(root, MIXED_FILES);
    process.env[TIMINGS_FLAG] = "1";
    const session = loaded.createAgentSession({
      root,
      buildOptions: { cache: "memory", threads: 1 },
      freshness: { policy: "manual" },
    });
    const steps: Array<{ changes: FileChanges; recording: boolean; served?: Served }> = [
      { changes: {}, recording: false },
      { changes: { "helper.ts": `${MIXED_FILES["helper.ts"]!}// edited\n` }, recording: false },
      { changes: { "tool/main.go": null }, recording: true, served: "no-previous-state" },
      { changes: { "helper.ts": MIXED_FILES["helper.ts"]! }, recording: true, served: "incremental" },
      { changes: { "tool/main.go": MIXED_FILES["tool/main.go"]! }, recording: false },
    ];
    for (const [position, step] of steps.entries()) {
      applyChanges(root, step.changes);
      session.invalidate();
      const { symbolGraph, index } = await session.loadProject();
      const cold = await loaded.buildSymbolGraphDetailed(
        await loaded.buildProjectIndex(root, { cache: "off", threads: 1 }),
      );
      expect(loaded.detailedGraphRecords(symbolGraph), `step ${position}`).toEqual(loaded.detailedGraphRecords(cold));
      expect(loaded.recorder.isRecordingIndex(index), `step ${position}`).toBe(step.recording);
      const reuse = loaded
        .takeDetailedGraphDebugRecords()
        .filter((record): record is DetailedGraphReuseRecord => record.kind === "incremental-build");
      if (!step.served) {
        expect(reuse, `step ${position}`).toEqual([]);
        continue;
      }
      expect(reuse, `step ${position}`).toHaveLength(1);
      if (step.served === "incremental") expect(reuse[0]).toMatchObject({ served: "incremental" });
      else expect(reuse[0]).toMatchObject({ served: "full", fallbackReason: step.served });
    }
  });

  it("a recording index with a Go file serves the full graph even when every unit could be reused", async () => {
    const loaded = await implementation;
    const root = await temps.create("codegraph-reuse-mixed-");
    applyChanges(root, MIXED_FILES);
    const index = await loaded.buildProjectIndex(root, { cache: "memory", threads: 1 });
    loaded.recorder.enableDependencyRecording(index);
    const { state } = await loaded.buildDetailedGraphWithReuse(index, undefined);
    const next = await loaded.buildProjectIndex(root, { cache: "memory", threads: 1 });
    loaded.recorder.enableDependencyRecording(next);
    const { record, graph } = await loaded.buildDetailedGraphWithReuse(next, state);
    expect(record).toMatchObject({ served: "full", fallbackReason: "disabled-language", unitsReused: 0 });
    const cold = await loaded.buildSymbolGraphDetailed(
      await loaded.buildProjectIndex(root, { cache: "off", threads: 1 }),
    );
    expect(loaded.detailedGraphRecords(graph)).toEqual(loaded.detailedGraphRecords(cold));
  });

  it("files the detailed passes skip do not keep a project from incremental builds", async () => {
    useTypeScriptEngine("detailed graph units");
    const loaded = await implementation;
    const root = await temps.create("codegraph-reuse-passive-");
    applyChanges(root, {
      ...TS_FILES,
      "schema.sql": "create table items (id integer);\n",
      "styles/site.css": ".site {\n  color: red;\n}\n",
      "data/items.json": '{ "items": [] }\n',
      "README.md": "# Reuse\n",
    });
    const index = await loaded.buildProjectIndex(root, { cache: "memory", threads: 1 });
    loaded.recorder.enableDependencyRecording(index);
    const { state } = await loaded.buildDetailedGraphWithReuse(index, undefined);
    applyChanges(root, { "src/unrelated.ts": `${TS_FILES["src/unrelated.ts"]!}// edited\n` });
    const next = await loaded.buildProjectIndex(root, { cache: "memory", threads: 1 });
    loaded.recorder.enableDependencyRecording(next);
    const { record } = await loaded.buildDetailedGraphWithReuse(next, state);
    expect(record).toMatchObject({ served: "incremental", unitsRebuilt: 1 });
  });
});

describe("incremental detailed graph: base identity", () => {
  it("reads a project manifest again only when its stat signature changes", async () => {
    const loaded = await implementation;
    const root = await temps.create("codegraph-reuse-identity-");
    applyChanges(root, { "package.json": '{ "name": "reuse" }\n', "app.ts": "export const a = 1;\n" });
    const index = await loaded.buildProjectIndex(root, { cache: "memory", threads: 1 });
    const kept = new Map<string, { signature: string; digest: string }>();
    const identity = loaded.detailedGraphBaseIdentity(index, undefined, kept);
    const manifest = [...kept.keys()].find((file) => path.basename(file) === "package.json");
    expect(manifest).toBeDefined();
    // A kept digest whose signature still matches is used without reading the file: a planted digest shows through.
    const planted = new Map(kept).set(manifest!, { signature: kept.get(manifest!)!.signature, digest: "planted" });
    expect(loaded.detailedGraphBaseIdentity(index, planted)).not.toBe(identity);
    expect(loaded.detailedGraphBaseIdentity(index, kept)).toBe(identity);
    // Once the stat changes, the file is read again and the planted digest is gone.
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(manifest!, later, later);
    expect(loaded.detailedGraphBaseIdentity(index, planted)).toBe(identity);
    // A content change changes the identity.
    fs.writeFileSync(manifest!, '{ "name": "reuse", "type": "module" }\n');
    expect(loaded.detailedGraphBaseIdentity(index, kept)).not.toBe(identity);
  });
});

describe("incremental detailed graph: a shadow compare mismatch", () => {
  it("serves the full graph and turns incremental builds off for the rest of the session", async () => {
    useTypeScriptEngine("detailed graph units");
    const loaded = await implementation;
    const root = await temps.create("codegraph-reuse-mismatch-");
    fs.cpSync(path.resolve("tests/samples/python"), root, { recursive: true });
    process.env[loaded.shadowFlag] = "1";
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const build = loaded.reuse.buildDetailedGraphWithReuse;
    let staleUnits = false;
    const builds = vi
      .spyOn(loaded.reuse, "buildDetailedGraphWithReuse")
      .mockImplementation(async (index, previous, options) => {
        // Kept units that lost their last edge stand for units reused although an input they read changed.
        if (staleUnits && previous) {
          staleUnits = false;
          for (const unit of previous.units.values()) {
            if (!unit.edgeFrom.length) continue;
            unit.edgeFrom.pop();
            unit.edgeTo.pop();
            unit.edgeLabel.pop();
            unit.edgeSite.pop();
          }
        }
        return await build(index, previous, options);
      });
    const session = loaded.createAgentSession({
      root,
      buildOptions: { cache: "memory", threads: 1 },
      freshness: { policy: "manual" },
    });
    expect(loaded.recorder.isRecordingIndex((await session.loadProject()).index)).toBe(true);
    expect(builds).toHaveBeenCalledTimes(1);
    loaded.takeDetailedGraphDebugRecords();

    const helpers = path.join(root, "helpers.py");
    const original = fs.readFileSync(helpers, "utf8");
    for (const [position, text] of [`${original}\n# shadow\n`, `\n\n${original}`, original].entries()) {
      staleUnits = position === 0;
      fs.writeFileSync(helpers, text);
      session.invalidate();
      const { symbolGraph, index } = await session.loadProject();
      const cold = await loaded.buildSymbolGraphDetailed(
        await loaded.buildProjectIndex(root, { cache: "off", threads: 1 }),
      );
      expect(loaded.detailedGraphRecords(symbolGraph), `step ${position}`).toEqual(loaded.detailedGraphRecords(cold));
      const records = loaded
        .takeDetailedGraphDebugRecords()
        .filter((record): record is DetailedGraphShadowRecord => record.kind === "shadow-compare");
      if (position === 0) {
        expect(loaded.recorder.isRecordingIndex(index)).toBe(true);
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({
          mode: "incremental",
          match: false,
          served: "full",
          servedReason: "shadow-mismatch",
        });
        expect(records[0]?.unitMismatches).toBeGreaterThan(0);
        const messages = warnings.mock.calls.map((call) => String(call[0]));
        expect(messages.some((message) => message.includes("off for the rest of this session"))).toBe(true);
        continue;
      }
      // Later generations neither record nor compare: every build is a plain full build.
      expect(loaded.recorder.isRecordingIndex(index), `step ${position}`).toBe(false);
      expect(records, `step ${position}`).toEqual([]);
      expect(builds, `step ${position}`).toHaveBeenCalledTimes(2);
    }
  });
});

describe("incremental detailed graph: a fact a reused unit lacks", () => {
  // `handler` is no indexed function, so the unit of app.py leaves `self.handler()` to the global phase, which resolves
  // it with the file's own resolver when another unit proves the name callable (here a TypeScript binding). A reused
  // unit keeps no resolver: its context belongs to an earlier index generation.
  const APP = "class App:\n    def run(self):\n        return self.handler()\n";
  const UNRELATED = "def unrelated():\n    return 2\n";

  it.each<{ proof: boolean; served: Served }>([
    { proof: true, served: "python-receiver-unresolved" },
    { proof: false, served: "incremental" },
  ])(
    "a reused Python unit whose receiver the global phase resolves builds in full (callable proof: $proof)",
    async ({ proof, served }) => {
      useTypeScriptEngine("detailed graph units");
      const loaded = await implementation;
      const root = await temps.create("codegraph-reuse-receiver-");
      applyChanges(root, {
        "app.py": APP,
        "unrelated.py": UNRELATED,
        ...(proof ? { "tools.ts": "export const handler = () => 1;\n" } : {}),
      });
      const index = await loaded.buildProjectIndex(root, { cache: "memory", threads: 1 });
      loaded.recorder.enableDependencyRecording(index);
      const { state } = await loaded.buildDetailedGraphWithReuse(index, undefined);
      applyChanges(root, { "unrelated.py": `${UNRELATED}# edited\n` });
      const next = await loaded.buildProjectIndex(root, { cache: "memory", threads: 1 });
      loaded.recorder.enableDependencyRecording(next);
      const { record, graph } = await loaded.buildDetailedGraphWithReuse(next, state);
      if (served === "incremental") expect(record).toMatchObject({ served: "incremental", unitsRebuilt: 1 });
      else expect(record).toMatchObject({ served: "full", fallbackReason: served, unitsReused: 0 });
      const cold = await loaded.buildSymbolGraphDetailed(
        await loaded.buildProjectIndex(root, { cache: "off", threads: 1 }),
      );
      expect(loaded.detailedGraphRecords(graph)).toEqual(loaded.detailedGraphRecords(cold));
    },
  );
});

/** A memory-cache index of `root` that records, as a session builds one per generation. */
async function recordingIndexOf(root: string): Promise<ProjectIndex> {
  const loaded = await implementation;
  const index = await loaded.buildProjectIndex(root, { cache: "memory", threads: 1 });
  loaded.recorder.enableDependencyRecording(index);
  return index;
}

/** Makes the first read of each file whose path ends with one of `suffixes` fail with `EBUSY`, as a locked file does. */
function failFirstRead(...suffixes: string[]): { failures: () => number; restore: () => void } {
  const readFile = fsp.readFile;
  const readFileSync = fs.readFileSync;
  let failures = 0;
  const failed = new Set<string>();
  const failOnce = (file: unknown): void => {
    const suffix = suffixes.find((candidate) => !failed.has(candidate) && String(file).endsWith(candidate));
    if (!suffix) return;
    failed.add(suffix);
    failures += 1;
    throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${String(file)}'`), { code: "EBUSY" });
  };
  Reflect.set(fsp, "readFile", async (file: unknown, ...rest: unknown[]) => {
    failOnce(file);
    return await Reflect.apply(readFile, fsp, [file, ...rest]);
  });
  Reflect.set(fs, "readFileSync", (file: unknown, ...rest: unknown[]) => {
    failOnce(file);
    return Reflect.apply(readFileSync, fs, [file, ...rest]);
  });
  syncBuiltinESMExports();
  return {
    failures: () => failures,
    restore: () => {
      Reflect.set(fsp, "readFile", readFile);
      Reflect.set(fs, "readFileSync", readFileSync);
      syncBuiltinESMExports();
    },
  };
}

describe("incremental detailed graph: failures", () => {
  it("a unit that could not read another file's tree once is not kept for reuse", async () => {
    useTypeScriptEngine("detailed graph units");
    const loaded = await implementation;
    const root = await temps.create("codegraph-reuse-flaky-dependency-");
    const cacheDir = await temps.create("codegraph-reuse-flaky-dependency-cache-");
    // app.py's unit runs first and reads the trees of base.py (its base class) and engine.py (a constructed receiver).
    const files: FileChanges = {
      "app.py":
        "from base import Base\nfrom engine import Engine\n\n\nclass App(Base):\n    def run(self):\n" +
        "        engine = Engine()\n        engine.start()\n        return self.helper()\n",
      "base.py": "class Base:\n    def helper(self):\n        return 1\n",
      "engine.py":
        "class Engine:\n    def __init__(self):\n        self.speed = 1\n\n    def start(self):\n        return self.speed\n",
      "other.py": "def other():\n    return 4\n",
    };
    applyChanges(root, files);
    const buildOptions = { cache: "disk" as const, cacheDir, threads: 1, logLevel: "silent" as const };
    const warm = loaded.createAgentSession({ root, buildOptions, freshness: { policy: "manual" } });
    await warm.loadProject();
    warm.invalidate();
    applyChanges(root, { "other.py": `${files["other.py"]!}# first\n` });
    const session = loaded.createAgentSession({ root, buildOptions, freshness: { policy: "manual" } });
    await session.loadProject({ symbolGraph: "skip" });
    const flaky = failFirstRead("base.py", "engine.py");
    try {
      await session.loadProject();
    } finally {
      flaky.restore();
    }
    expect(flaky.failures()).toBeGreaterThan(0);
    applyChanges(root, { "other.py": `${files["other.py"]!}# second\n` });
    session.invalidate();
    const { symbolGraph } = await session.loadProject();
    const cold = await loaded.buildSymbolGraphDetailed(
      await loaded.buildProjectIndex(root, { cache: "off", threads: 1 }),
    );
    expect(loaded.detailedGraphRecords(symbolGraph)).toEqual(loaded.detailedGraphRecords(cold));
  });

  it("a unit built while a read of its file failed once is built again by the next generation", async () => {
    useTypeScriptEngine("detailed graph units");
    const loaded = await implementation;
    const root = await temps.create("codegraph-reuse-flaky-");
    const cacheDir = await temps.create("codegraph-reuse-flaky-cache-");
    const files: FileChanges = {
      "a.ts": 'import { b } from "./b";\nexport function a(): number {\n  return b();\n}\n',
      "b.ts": 'import { c } from "./c";\nexport function b(): number {\n  return c() + 1;\n}\n',
      "c.ts": "export function c(): number {\n  return 1;\n}\n",
      "d.ts": "export function d(): number {\n  return 4;\n}\n",
    };
    applyChanges(root, files);
    const buildOptions = { cache: "disk" as const, cacheDir, threads: 1, logLevel: "silent" as const };
    // A first session fills the disk cache, so that the next one reads sources while its detailed graph builds.
    const warm = loaded.createAgentSession({ root, buildOptions, freshness: { policy: "manual" } });
    await warm.loadProject();
    warm.invalidate();
    applyChanges(root, { "d.ts": `${files["d.ts"]!}// first\n` });
    const session = loaded.createAgentSession({ root, buildOptions, freshness: { policy: "manual" } });
    await session.loadProject({ symbolGraph: "skip" });
    const flaky = failFirstRead("b.ts");
    try {
      await session.loadProject();
    } finally {
      flaky.restore();
    }
    expect(flaky.failures()).toBe(1);
    applyChanges(root, { "d.ts": `${files["d.ts"]!}// second\n` });
    session.invalidate();
    const { symbolGraph } = await session.loadProject();
    const cold = await loaded.buildSymbolGraphDetailed(
      await loaded.buildProjectIndex(root, { cache: "off", threads: 1 }),
    );
    expect(loaded.detailedGraphRecords(symbolGraph)).toEqual(loaded.detailedGraphRecords(cold));
    expect(edgeLines(symbolGraph, root)).toContain("b.ts::b -calls-> c.ts::c");
  });

  it("an incremental build that throws falls back to a full build of the same index", async () => {
    useTypeScriptEngine("detailed graph units");
    const loaded = await implementation;
    const root = await temps.create("codegraph-reuse-error-");
    applyChanges(root, TS_FILES);
    const { state } = await loaded.buildDetailedGraphWithReuse(await recordingIndexOf(root), undefined);
    // A kept unit without its edge columns makes its replay throw, as a defect of the incremental path would.
    const unit = [...state.units.values()].find((candidate) => candidate.edgeFrom.length);
    expect(unit).toBeDefined();
    Reflect.deleteProperty(unit!, "edgeFrom");
    const { record, graph } = await loaded.buildDetailedGraphWithReuse(await recordingIndexOf(root), state);
    expect(record).toMatchObject({ served: "full", fallbackReason: "incremental-error" });
    expect(record.fallbackDetail).toBeTruthy();
    const cold = await loaded.buildSymbolGraphDetailed(
      await loaded.buildProjectIndex(root, { cache: "off", threads: 1 }),
    );
    expect(loaded.detailedGraphRecords(graph)).toEqual(loaded.detailedGraphRecords(cold));
  });
});

describe("incremental detailed graph: each base identity term", () => {
  it("a codegraph.config.json change builds in full, though no module changed", async () => {
    const loaded = await implementation;
    const root = await temps.create("codegraph-reuse-config-");
    applyChanges(root, { ...TS_FILES, "codegraph.config.json": "{}\n" });
    const { state } = await loaded.buildDetailedGraphWithReuse(await recordingIndexOf(root), undefined);
    applyChanges(root, { "codegraph.config.json": "{ }\n" });
    const { record } = await loaded.buildDetailedGraphWithReuse(await recordingIndexOf(root), state);
    expect(record).toMatchObject({ served: "full", fallbackReason: "base-identity-changed" });
  });

  it("after a Python receiver fallback, later builds skip the incremental attempt until the base identity changes", async () => {
    useTypeScriptEngine("detailed graph units");
    const loaded = await implementation;
    const root = await temps.create("codegraph-reuse-receiver-skip-");
    const unrelated = "def unrelated():\n    return 2\n";
    applyChanges(root, {
      "tools.ts": "export const handler = () => 1;\n",
      "app.py": "class App:\n    def run(self):\n        return self.handler()\n",
      "unrelated.py": unrelated,
    });
    let { state } = await loaded.buildDetailedGraphWithReuse(await recordingIndexOf(root), undefined);
    const builds = vi.spyOn(loaded.detailed, "buildSymbolGraphDetailedUnits");
    const steps: Array<{ changes: FileChanges; reason: Served; attempts: number }> = [
      { changes: { "unrelated.py": `${unrelated}# 1\n` }, reason: "python-receiver-unresolved", attempts: 2 },
      { changes: { "unrelated.py": `${unrelated}# 2\n` }, reason: "python-receiver-unresolved", attempts: 1 },
      { changes: { "codegraph.config.json": "{}\n" }, reason: "base-identity-changed", attempts: 1 },
      { changes: { "unrelated.py": `${unrelated}# 3\n` }, reason: "python-receiver-unresolved", attempts: 2 },
    ];
    for (const [position, step] of steps.entries()) {
      applyChanges(root, step.changes);
      builds.mockClear();
      const result = await loaded.buildDetailedGraphWithReuse(await recordingIndexOf(root), state);
      state = result.state;
      expect(result.record, `step ${position}`).toMatchObject({ served: "full", fallbackReason: step.reason });
      expect(builds, `step ${position}`).toHaveBeenCalledTimes(step.attempts);
      const cold = await loaded.buildSymbolGraphDetailed(
        await loaded.buildProjectIndex(root, { cache: "off", threads: 1 }),
      );
      expect(loaded.detailedGraphRecords(result.graph), `step ${position}`).toEqual(loaded.detailedGraphRecords(cold));
    }
  });
});
