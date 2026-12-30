import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProjectIndex, buildSymbolGraphDetailed, type ProjectIndex } from "../src/index.js";
import { takeDetailedGraphDebugRecords, type DetailedGraphBuildRecord } from "../src/graphs/detailed-graph-debug.js";
import {
  buildSymbolGraphDetailedWithUnitOrder,
  type BuildDetailedSymbolGraphOptions,
  type DetailedSymbolGraph,
  type FileUnitBuildOrder,
} from "../src/graphs/symbol-graph-detailed.js";
import type * as EdgePasses from "../src/graphs/symbol-graph-detailed/edge-passes.js";
import {
  CallableNameTable,
  DetailedGraphAssembly,
  FileUnitWriter,
} from "../src/graphs/symbol-graph-detailed/file-units.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { RUST_ENGINE, useTypeScriptEngine } from "./helpers/engine.js";

const TIMINGS_FLAG = "CODEGRAPH_DEBUG_DETAILED_GRAPH_TIMINGS";

const temps = createTempRootRegistry();

afterEach(async () => {
  delete process.env[TIMINGS_FLAG];
  takeDetailedGraphDebugRecords();
  vi.restoreAllMocks();
  vi.resetModules();
  vi.doUnmock("../src/graphs/symbol-graph-detailed/edge-passes.js");
  await temps.cleanup();
});

async function writeProject(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await temps.create("codegraph-detailed-units-");
  for (const [file, text] of Object.entries(files)) await fsp.writeFile(path.join(root, file), text);
  return root;
}

const lines = (...text: string[]): string => `${text.join("\n")}\n`;

/** The graph as the sidecar keeps it: nodes and edges in order with each object's key order, then the alias table. */
function graphRecords(graph: DetailedSymbolGraph, root: string): string[] {
  const bases = [...new Set([root, fs.realpathSync(root)].map((base) => base.replace(/\\/g, "/")))];
  const relative = (value: unknown): string => {
    let text = JSON.stringify(value);
    for (const base of bases) text = text.split(base).join("<root>");
    return text;
  };
  const aliases: unknown = Object.getOwnPropertyDescriptor(graph, "nodeAliases")?.value;
  return [
    ...[...graph.nodes.values()].map((node) => `N ${relative(node)}`),
    ...graph.edges.map((edge) => `E ${relative(edge)}`),
    ...(aliases instanceof Map ? [...aliases].map((entry) => `A ${relative(entry)}`) : []),
  ];
}

type BuildCounts = Omit<DetailedGraphBuildRecord, "kind" | "stages" | "passes" | "fileWallMs">;

/** A file-order build and the counts of its debug build record. */
type OrderedBuild = { graph: DetailedSymbolGraph; counts: BuildCounts[] };

/** Every order besides `index.byFile` order that a check builds the file units in. */
const UNIT_ORDERS: readonly FileUnitBuildOrder[] = [
  { kind: "reverse" },
  { kind: "shuffle", seed: 1 },
  { kind: "shuffle", seed: 2 },
  { kind: "shuffle", seed: 3 },
  { kind: "independent" },
];

/** The counts of the build records collected since the previous call. */
function takeBuildCounts(): BuildCounts[] {
  return takeDetailedGraphDebugRecords()
    .filter((record): record is DetailedGraphBuildRecord => record.kind === "build")
    .map(({ kind: _kind, stages: _stages, passes: _passes, fileWallMs: _fileWallMs, ...counts }) => counts);
}

async function indexProject(root: string): Promise<ProjectIndex> {
  return await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
}

type GraphBuilders = {
  inFileOrder: typeof buildSymbolGraphDetailed;
  inUnitOrder: typeof buildSymbolGraphDetailedWithUnitOrder;
};

/**
 * Builds `root`'s graph in file order and then with its file units built in every order of {@link UNIT_ORDERS}, each
 * from a fresh index, and expects the same graph and the same build counts every time.
 */
async function buildInEveryUnitOrder(
  root: string,
  opts?: BuildDetailedSymbolGraphOptions,
  builders: GraphBuilders = {
    inFileOrder: buildSymbolGraphDetailed,
    inUnitOrder: buildSymbolGraphDetailedWithUnitOrder,
  },
): Promise<OrderedBuild> {
  process.env[TIMINGS_FLAG] = "1";
  takeDetailedGraphDebugRecords();
  const graph = await builders.inFileOrder(await indexProject(root), opts);
  const records = graphRecords(graph, root);
  const counts = takeBuildCounts();
  for (const order of UNIT_ORDERS) {
    const reordered = await builders.inUnitOrder(await indexProject(root), order, opts);
    expect({ order, records: graphRecords(reordered, root) }).toEqual({ order, records });
    expect({ order, counts: takeBuildCounts() }).toEqual({ order, counts });
  }
  return { graph, counts };
}

/** `file::name -> file::name` for each edge with `label`, by base file name. */
function edgeNames(graph: DetailedSymbolGraph, label: string): string[] {
  const name = (id: string): string => {
    const node = graph.nodes.get(id);
    return node ? `${path.basename(node.file)}::${node.name}` : id;
  };
  return graph.edges.filter((edge) => edge.label === label).map((edge) => `${name(edge.from)} -> ${name(edge.to)}`);
}

// Member calls through `typeof import()` bindings: `helper` is a function-valued constant, which only its own file's
// unit proves callable, and `make` is a function. `a-lib.ts` sorts before its caller and `z-lib.ts` after its caller.
const IMPORT_TYPE_FIXTURE: Readonly<Record<string, string>> = {
  "a-lib.ts": lines("export const helper = () => 1;", "export function make(): number {", "  return 1;", "}"),
  "b-use.ts": lines(
    "export async function useEarlier(): Promise<number> {",
    '  let lib: typeof import("./a-lib.js") | undefined;',
    '  lib = await import("./a-lib.js");',
    "  return lib.helper() + lib.make();",
    "}",
  ),
  "c-use.ts": lines(
    "export async function useLater(): Promise<number> {",
    '  let lib: typeof import("./z-lib.js") | undefined;',
    '  lib = await import("./z-lib.js");',
    "  return lib.helper() + lib.make();",
    "}",
  ),
  "z-lib.ts": lines("export const helper = () => 2;", "export function make(): number {", "  return 2;", "}"),
};

// A build scoped to `use-a.ts` and `use-b.ts` gives `lib.ts`'s functions no base graph node (no import binding names
// them), so each unit that calls one adds its node: `second` first appears in `use-a.ts`, which sorts first, and
// `first` in `use-b.ts`.
const SCOPED_FIXTURE: Readonly<Record<string, string>> = {
  "lib.ts": lines(
    "export function first(): number {",
    "  return 1;",
    "}",
    "export function second(): number {",
    "  return 2;",
    "}",
  ),
  "use-a.ts": lines(
    "export async function one(): Promise<number> {",
    '  let lib: typeof import("./lib.js") | undefined;',
    '  lib = await import("./lib.js");',
    "  return lib.second();",
    "}",
  ),
  "use-b.ts": lines(
    "export async function two(): Promise<number> {",
    '  let lib: typeof import("./lib.js") | undefined;',
    '  lib = await import("./lib.js");',
    "  return lib.first() + lib.second();",
    "}",
  ),
};

// Base import edges, nodes and node properties written by other files (C++ out-of-line definitions), a Kotlin
// interface, a function-valued constant, receiver calls settled after every file, node aliases, and member
// implementation edges.
const MULTI_FILE_FIXTURE: Readonly<Record<string, string>> = {
  "shape.h": lines("class Shape {", " public:", "  virtual int area(int scale) const;", "};"),
  "shape.cpp": lines('#include "shape.h"', "", "int Shape::area(int scale) const { return scale; }"),
  "square.h": lines(
    '#include "shape.h"',
    "",
    "class Square : public Shape {",
    " public:",
    "  int area(int scale) const override;",
    "};",
  ),
  "square.cpp": lines(
    '#include "square.h"',
    "",
    "int Square::area(int scale) const { return Shape::area(scale) * 2; }",
  ),
  "base.ts": lines(
    "export const helper = () => 1;",
    "export class Base {",
    "  run(count: number): number {",
    "    return count;",
    "  }",
    "}",
  ),
  "derived.ts": lines(
    'import { Base, helper } from "./base";',
    "",
    "export class Derived extends Base {",
    "  run(count: number): number {",
    "    return super.run(count) + this.twice(count) + helper();",
    "  }",
    "  twice(count: number): number {",
    "    return count * 2;",
    "  }",
    "}",
  ),
  "Greeter.kt": lines(
    "interface Greeter {",
    "    fun greet(name: String): String",
    "}",
    "",
    "class Polite : Greeter {",
    '    override fun greet(name: String): String = "Hello, " + name',
    "}",
  ),
};

// Ruby receiver calls skip a member name that neither an indexed function nor a binding the Ruby file proves callable
// carries. The JavaScript file proves `lateHelper`, `otherHelper`, and `unknownName` callable, which no other file's
// unit reads, so the Ruby file skips `unknownName` whichever file sorts first.
const RUBY_WIDGET = lines(
  "class Widget",
  "  attr_reader :lateHelper",
  "",
  "  def helper",
  "    1",
  "  end",
  "",
  "  def render(item)",
  "    item.lateHelper",
  "    item.helper",
  "    item.unknownName",
  "    self.lateHelper",
  "    Widget.lateHelper",
  "    w = Widget.new",
  "    w.lateHelper",
  "    w.helper",
  "    w.unknownName",
  "  end",
  "",
  "  def self.build(item)",
  "    item.lateHelper",
  "    new.lateHelper",
  "  end",
  "end",
  "",
  "class Gadget < Widget",
  "  def render(item)",
  "    super",
  "    item.lateHelper",
  "    lateHelper",
  "  end",
  "end",
);
const JS_HELPERS = lines(
  "export const lateHelper = () => 1;",
  "export const otherHelper = function () { return 2; };",
  "export function plain() { return 3; }",
  "const unknownName = () => 4;",
  "export { unknownName };",
);

// The graph the build produced for MULTI_FILE_FIXTURE before it was split into per-file units.
const MULTI_FILE_GRAPH = [
  'N {"id":"<root>/Greeter.kt::Greeter::10","file":"<root>/Greeter.kt","name":"Greeter","kind":"interface","lineSpan":1,"complexity":1}',
  'N {"id":"<root>/Greeter.kt::greet::28","file":"<root>/Greeter.kt","name":"greet","kind":"function","lineSpan":1,"complexity":1,"memberArity":1}',
  'N {"id":"<root>/Greeter.kt::name::34","file":"<root>/Greeter.kt","name":"name","kind":"variable","lineSpan":1}',
  'N {"id":"<root>/Greeter.kt::Polite::65","file":"<root>/Greeter.kt","name":"Polite","kind":"class","lineSpan":1,"complexity":1}',
  'N {"id":"<root>/Greeter.kt::greet::101","file":"<root>/Greeter.kt","name":"greet","kind":"function","lineSpan":1,"complexity":1,"implementationTarget":true,"memberArity":1}',
  'N {"id":"<root>/Greeter.kt::name::107","file":"<root>/Greeter.kt","name":"name","kind":"variable","lineSpan":1}',
  'N {"id":"<root>/base.ts::helper::13","file":"<root>/base.ts","name":"helper","kind":"variable","lineSpan":1,"callable":true}',
  'N {"id":"<root>/base.ts::Base::44","file":"<root>/base.ts","name":"Base","kind":"class","lineSpan":1,"complexity":1}',
  'N {"id":"<root>/base.ts::count::57","file":"<root>/base.ts","name":"count","kind":"variable","lineSpan":1}',
  'N {"id":"<root>/base.ts::run::53","file":"<root>/base.ts","name":"run","kind":"function","lineSpan":1,"complexity":1,"memberArity":1}',
  'N {"id":"<root>/derived.ts::Derived::53","file":"<root>/derived.ts","name":"Derived","kind":"class","lineSpan":1,"complexity":1}',
  'N {"id":"<root>/derived.ts::count::82","file":"<root>/derived.ts","name":"count","kind":"variable","lineSpan":1}',
  'N {"id":"<root>/derived.ts::count::179","file":"<root>/derived.ts","name":"count","kind":"variable","lineSpan":1}',
  'N {"id":"<root>/derived.ts::run::78","file":"<root>/derived.ts","name":"run","kind":"function","lineSpan":1,"complexity":1,"memberArity":1}',
  'N {"id":"<root>/derived.ts::twice::173","file":"<root>/derived.ts","name":"twice","kind":"function","lineSpan":1,"complexity":1,"memberArity":1}',
  'N {"id":"<root>/shape.cpp::scale::40","file":"<root>/shape.cpp","name":"scale","kind":"variable","lineSpan":1}',
  'N {"id":"<root>/shape.h::Shape::6","file":"<root>/shape.h","name":"Shape","kind":"class","lineSpan":1,"complexity":1}',
  'N {"id":"<root>/shape.h::area::37","file":"<root>/shape.h","name":"area","kind":"function","lineSpan":1,"complexity":1,"implementationTarget":true,"memberArity":1}',
  'N {"id":"<root>/shape.h::scale::46","file":"<root>/shape.h","name":"scale","kind":"variable","lineSpan":1}',
  'N {"id":"<root>/square.cpp::scale::42","file":"<root>/square.cpp","name":"scale","kind":"variable","lineSpan":1}',
  'N {"id":"<root>/square.h::Square::26","file":"<root>/square.h","name":"Square","kind":"class","lineSpan":1,"complexity":1}',
  'N {"id":"<root>/square.h::area::65","file":"<root>/square.h","name":"area","kind":"function","lineSpan":1,"complexity":1,"memberArity":1}',
  'N {"id":"<root>/square.h::scale::74","file":"<root>/square.h","name":"scale","kind":"variable","lineSpan":1}',
  'N {"id":"<root>/derived.ts::Base::import","file":"<root>/derived.ts","name":"Base","kind":"import"}',
  'N {"id":"<root>/derived.ts::helper::import","file":"<root>/derived.ts","name":"helper","kind":"import"}',
  'N {"id":"<root>/shape.cpp::Shape::import","file":"<root>/shape.cpp","name":"Shape","kind":"import"}',
  'N {"id":"<root>/square.cpp::Square::import","file":"<root>/square.cpp","name":"Square","kind":"import"}',
  'N {"id":"<root>/square.h::Shape::import","file":"<root>/square.h","name":"Shape","kind":"import"}',
  'E {"from":"<root>/derived.ts::Base::import","to":"<root>/base.ts::Base::44","label":"Base"}',
  'E {"from":"<root>/derived.ts::helper::import","to":"<root>/base.ts::helper::13","label":"helper"}',
  'E {"from":"<root>/shape.cpp::Shape::import","to":"<root>/shape.h::Shape::6","label":"Shape"}',
  'E {"from":"<root>/square.cpp::Square::import","to":"<root>/square.h::Square::26","label":"Square"}',
  'E {"from":"<root>/square.h::Shape::import","to":"<root>/shape.h::Shape::6","label":"Shape"}',
  'E {"from":"<root>/Greeter.kt::greet::28","to":"<root>/Greeter.kt::Greeter::10","label":"member_of"}',
  'E {"from":"<root>/Greeter.kt::greet::101","to":"<root>/Greeter.kt::Polite::65","label":"member_of"}',
  'E {"from":"<root>/Greeter.kt::Polite::65","to":"<root>/Greeter.kt::Greeter::10","label":"implements","site":{"file":"<root>/Greeter.kt","range":{"start":{"line":5,"column":16,"index":74},"end":{"line":5,"column":23,"index":81}}}}',
  'E {"from":"<root>/base.ts::run::53","to":"<root>/base.ts::Base::44","label":"member_of"}',
  'E {"from":"<root>/derived.ts::run::78","to":"<root>/derived.ts::twice::173","label":"calls","site":{"file":"<root>/derived.ts","range":{"start":{"line":5,"column":36,"index":142},"end":{"line":5,"column":41,"index":147}}}}',
  'E {"from":"<root>/derived.ts::run::78","to":"<root>/base.ts::helper::13","label":"calls","site":{"file":"<root>/derived.ts","range":{"start":{"line":5,"column":51,"index":157},"end":{"line":5,"column":57,"index":163}}}}',
  'E {"from":"<root>/derived.ts::run::78","to":"<root>/base.ts::helper::13","label":"uses"}',
  'E {"from":"<root>/derived.ts::run::78","to":"<root>/derived.ts::Derived::53","label":"member_of"}',
  'E {"from":"<root>/derived.ts::twice::173","to":"<root>/derived.ts::Derived::53","label":"member_of"}',
  'E {"from":"<root>/derived.ts::Derived::53","to":"<root>/base.ts::Base::44","label":"extends","site":{"file":"<root>/derived.ts","range":{"start":{"line":3,"column":30,"index":69},"end":{"line":3,"column":34,"index":73}}}}',
  'E {"from":"<root>/shape.h::area::37","to":"<root>/shape.h::Shape::6","label":"uses"}',
  'E {"from":"<root>/shape.h::area::37","to":"<root>/shape.h::Shape::6","label":"member_of"}',
  'E {"from":"<root>/square.h::area::65","to":"<root>/square.h::Square::26","label":"uses"}',
  'E {"from":"<root>/square.h::area::65","to":"<root>/square.h::Square::26","label":"member_of"}',
  'E {"from":"<root>/square.h::Square::26","to":"<root>/shape.h::Shape::6","label":"extends","site":{"file":"<root>/square.h","range":{"start":{"line":3,"column":23,"index":42},"end":{"line":3,"column":28,"index":47}}}}',
  'E {"from":"<root>/derived.ts::run::78","to":"<root>/base.ts::run::53","label":"calls","site":{"file":"<root>/derived.ts","range":{"start":{"line":5,"column":18,"index":124},"end":{"line":5,"column":21,"index":127}}}}',
  'E {"from":"<root>/square.h::area::65","to":"<root>/shape.h::area::37","label":"calls","site":{"file":"<root>/square.cpp","range":{"start":{"line":3,"column":51,"index":71},"end":{"line":3,"column":55,"index":75}}}}',
  'E {"from":"<root>/Greeter.kt::greet::101","to":"<root>/Greeter.kt::greet::28","label":"implements_member","site":{"file":"<root>/Greeter.kt","range":{"start":{"line":5,"column":16,"index":74},"end":{"line":5,"column":23,"index":81}}}}',
  'E {"from":"<root>/square.h::area::65","to":"<root>/shape.h::area::37","label":"overrides","site":{"file":"<root>/square.h","range":{"start":{"line":3,"column":23,"index":42},"end":{"line":3,"column":28,"index":47}}}}',
  'A ["<root>/shape.cpp::area::31","<root>/shape.h::area::37"]',
  'A ["<root>/square.cpp::area::33","<root>/square.h::area::65"]',
];

describe("detailed graph file units", () => {
  it("proves module-type calls in every unit order", async () => {
    const { graph } = await buildInEveryUnitOrder(await writeProject(IMPORT_TYPE_FIXTURE));
    const calls = edgeNames(graph, "calls");

    expect(calls).toContain("b-use.ts::useEarlier -> a-lib.ts::make");
    expect(calls).toContain("c-use.ts::useLater -> z-lib.ts::make");
    // A constant assigned a known function is callable through the module's type.
    expect(calls.includes("b-use.ts::useEarlier -> a-lib.ts::helper")).toBe(RUST_ENGINE);
    expect(calls.includes("c-use.ts::useLater -> z-lib.ts::helper")).toBe(RUST_ENGINE);
  });

  it("assembles a multi-file build into the graph the unsplit build produced, in every unit order", async () => {
    useTypeScriptEngine("a Java or Kotlin call among overloads");
    const root = await writeProject(MULTI_FILE_FIXTURE);

    expect(graphRecords((await buildInEveryUnitOrder(root)).graph, root).sort()).toEqual([...MULTI_FILE_GRAPH].sort());
  });

  it("adds a node no base graph holds where its first unit names it, in every unit order", async () => {
    const root = await writeProject(SCOPED_FIXTURE);
    const index = await indexProject(root);
    const files = new Set([...index.byFile.values()].map((module) => module.file).filter((file) => /use-/.test(file)));
    const { graph } = await buildInEveryUnitOrder(root, { files });
    const unitNodes = [...graph.nodes.values()].filter((node) => path.basename(node.file) === "lib.ts");

    expect(unitNodes.map((node) => node.name)).toEqual(["second", "first"]);
    expect(edgeNames(graph, "calls")).toEqual([
      "use-a.ts::one -> lib.ts::second",
      "use-b.ts::two -> lib.ts::first",
      "use-b.ts::two -> lib.ts::second",
    ]);
  });

  it("keeps the writes a failing file made before its failure, warns once, and builds the next file", async () => {
    const root = await writeProject({
      "a.ts": lines(
        "export class Widget {",
        "  render(): number {",
        "    return helper();",
        "  }",
        "}",
        "export function helper(): number {",
        "  return 1;",
        "}",
      ),
      "b.ts": lines("export class Panel {", "  show(): number {", "    return 2;", "  }", "}"),
    });
    const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
    vi.resetModules();
    vi.doMock("../src/graphs/symbol-graph-detailed/edge-passes.js", async () => {
      const actual = await vi.importActual<typeof EdgePasses>("../src/graphs/symbol-graph-detailed/edge-passes.js");
      return {
        ...actual,
        emitMemberOwnershipEdges: vi.fn(async (...args: Parameters<typeof actual.emitMemberOwnershipEdges>) => {
          if (path.basename(args[0].moduleEntry.file) === "a.ts") throw new Error("ownership failed");
          await actual.emitMemberOwnershipEdges(...args);
        }),
      };
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Only a module graph imported after `vi.doMock` runs the failing pass.
    const { buildSymbolGraphDetailed: buildWithFailingOwnership } = await import("../src/graphs.js");
    const { buildSymbolGraphDetailedWithUnitOrder: buildInUnitOrderWithFailingOwnership } =
      await import("../src/graphs/symbol-graph-detailed.js");
    const graph = await buildWithFailingOwnership(index);
    const labeledEdges = graph.edges.map((edge) => {
      const from = graph.nodes.get(edge.from);
      const to = graph.nodes.get(edge.to);
      return `${from?.name} -[${edge.label}]-> ${to?.name}`;
    });

    // The calls of `a.ts` come from the pass before the one that failed.
    expect(labeledEdges).toContain("render -[calls]-> helper");
    expect(labeledEdges).not.toContain("render -[member_of]-> Widget");
    expect(labeledEdges).toContain("show -[member_of]-> Panel");
    const failures = (): string[] =>
      warnSpy.mock.calls
        .filter((call) => String(call[0]).startsWith("Warning: Failed to build detailed"))
        .map((call) => path.basename(String(call[0]).replace(/:$/, "")));
    expect(failures()).toEqual(["a.ts"]);
    // The failure and its warning replay from the unit, once, whichever order the units are built in.
    warnSpy.mockClear();
    await buildInEveryUnitOrder(root, undefined, {
      inFileOrder: buildWithFailingOwnership,
      inUnitOrder: buildInUnitOrderWithFailingOwnership,
    });
    expect(failures()).toEqual(Array.from({ length: UNIT_ORDERS.length + 1 }, () => "a.ts"));
  });

  it("gives a Ruby file the same unit whether a JavaScript file that proves names callable sorts before or after it", async () => {
    const built: Array<{ records: string[]; counts: BuildCounts[] }> = [];
    for (const files of [
      { ruby: "a_widget.rb", javascript: "z_helpers.js" },
      { ruby: "z_widget.rb", javascript: "a_helpers.js" },
    ]) {
      const root = await writeProject({ [files.ruby]: RUBY_WIDGET, [files.javascript]: JS_HELPERS });
      const { graph, counts } = await buildInEveryUnitOrder(root);
      // The two projects list their files in opposite orders, so their records compare as sets under shared names.
      const records = graphRecords(graph, root)
        .map((record) => record.split(files.ruby).join("widget.rb").split(files.javascript).join("helpers.js"))
        .sort();
      built.push({ records, counts });
    }

    const [rubyFirst, javascriptFirst] = built;
    expect(rubyFirst?.records).toEqual(javascriptFirst?.records);
    // The receiver calls the Ruby file keeps for the global phase do not depend on the JavaScript file's proofs.
    expect(rubyFirst?.counts).toEqual(javascriptFirst?.counts);
    const calls = (rubyFirst?.records ?? []).filter((record) => record.includes('"label":"calls"'));
    expect(calls.some((record) => record.includes('"to":"<root>/widget.rb::lateHelper::'))).toBe(true);
    expect(calls.some((record) => record.includes('"to":"<root>/widget.rb::helper::'))).toBe(true);
    expect(calls.some((record) => record.includes('"to":"<root>/helpers.js::'))).toBe(false);
  });

  it("takes no write after the unit is handed over", () => {
    const modules = new Map();
    const index: ProjectIndex = {
      graph: { nodes: new Set<string>(), edges: [] },
      modules,
      byFile: modules,
      exportCache: new Map(),
      scopeCache: new Map(),
    };
    const callableNames = new CallableNameTable(index, () => ({ exact: new Set(), free: new Set() }));
    const assembly = new DetailedGraphAssembly(Number.POSITIVE_INFINITY, false, callableNames, "silent");
    const writer = new FileUnitWriter("/project/a.ts", assembly);
    writer.recordEdge("/project/a.ts::caller::0", "/project/a.ts::early::10", "calls");
    const unit = writer.finish();

    expect(() => writer.recordEdge("/project/a.ts::caller::0", "/project/a.ts::late::20", "calls")).toThrow(
      "A detailed graph file unit was written after its passes finished.",
    );
    expect(unit.edgeTo).toEqual(["/project/a.ts::early::10"]);
  });
});
