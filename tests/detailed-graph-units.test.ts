import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProjectIndex, buildSymbolGraphDetailed } from "../src/index.js";
import { takeDetailedGraphDebugRecords, type DetailedGraphBuildRecord } from "../src/graphs/detailed-graph-debug.js";
import type { DetailedSymbolGraph } from "../src/graphs/symbol-graph-detailed.js";
import type * as EdgePasses from "../src/graphs/symbol-graph-detailed/edge-passes.js";
import {
  CallableNameTable,
  DetailedGraphAssembly,
  FileUnitWriter,
} from "../src/graphs/symbol-graph-detailed/file-units.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";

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

// A member call through a `typeof import()` binding records a `calls` edge to a function-valued constant only once the
// constant's own file has proven it callable. `a-lib.ts` sorts before its caller and `z-lib.ts` after its caller.
const ORDER_FIXTURE: Readonly<Record<string, string>> = {
  "a-lib.ts": lines("export const helper = () => 1;"),
  "b-use.ts": lines(
    "export async function useEarlier(): Promise<number> {",
    '  let lib: typeof import("./a-lib.js") | undefined;',
    '  lib = await import("./a-lib.js");',
    "  return lib.helper();",
    "}",
  ),
  "c-use.ts": lines(
    "export async function useLater(): Promise<number> {",
    '  let lib: typeof import("./z-lib.js") | undefined;',
    '  lib = await import("./z-lib.js");',
    "  return lib.helper();",
    "}",
  ),
  "z-lib.ts": lines("export const helper = () => 2;"),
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

// Ruby receiver calls skip a member name that neither an indexed function nor a binding proven callable so far carries.
// The JavaScript file proves `lateHelper`, `otherHelper`, and `unknownName` callable, so the Ruby file reads those
// proofs only when the JavaScript file sorts first.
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
  'E {"from":"<root>/Greeter.kt::greet::101","to":"<root>/Greeter.kt::greet::28","label":"implements_member","site":{"file":"<root>/Greeter.kt","range":{"start":{"line":5,"column":16,"index":74},"end":{"line":5,"column":23,"index":81}}}}',
  'E {"from":"<root>/square.h::area::65","to":"<root>/shape.h::area::37","label":"overrides","site":{"file":"<root>/square.h","range":{"start":{"line":3,"column":23,"index":42},"end":{"line":3,"column":28,"index":47}}}}',
  'A ["<root>/shape.cpp::area::31","<root>/shape.h::area::37"]',
  'A ["<root>/square.cpp::area::33","<root>/square.h::area::65"]',
];

describe("detailed graph file units", () => {
  it("replays each file's unit before the next file's passes read the graph", async () => {
    const root = await writeProject(ORDER_FIXTURE);
    process.env[TIMINGS_FLAG] = "1";
    const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
    const graph = await buildSymbolGraphDetailed(index);
    const name = (id: string): string => {
      const node = graph.nodes.get(id);
      return node ? `${path.basename(node.file)}::${node.name}` : id;
    };
    const calls = graph.edges
      .filter((edge) => edge.label === "calls")
      .map((edge) => `${name(edge.from)} -> ${name(edge.to)}`);

    expect(calls).toContain("b-use.ts::useEarlier -> a-lib.ts::helper");
    expect(calls).not.toContain("c-use.ts::useLater -> z-lib.ts::helper");
    // Both callers read whether a constant of another file holds a function.
    const builds = takeDetailedGraphDebugRecords().filter(
      (record): record is DetailedGraphBuildRecord => record.kind === "build",
    );
    expect(builds.map((build) => build.unitHazards)).toEqual([{ "callable-flag": 2 }]);
  });

  it("assembles a multi-file build into the graph the unsplit build produced", async () => {
    const root = await writeProject(MULTI_FILE_FIXTURE);
    const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });

    expect(graphRecords(await buildSymbolGraphDetailed(index), root)).toEqual(MULTI_FILE_GRAPH);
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
    const graph = await buildWithFailingOwnership(index);
    const edgeNames = graph.edges.map((edge) => {
      const from = graph.nodes.get(edge.from);
      const to = graph.nodes.get(edge.to);
      return `${from?.name} -[${edge.label}]-> ${to?.name}`;
    });

    // The calls of `a.ts` come from the pass before the one that failed.
    expect(edgeNames).toContain("render -[calls]-> helper");
    expect(edgeNames).not.toContain("render -[member_of]-> Widget");
    expect(edgeNames).toContain("show -[member_of]-> Panel");
    const failures = warnSpy.mock.calls.filter((call) =>
      String(call[0]).startsWith("Warning: Failed to build detailed"),
    );
    expect(failures.map((call) => path.basename(String(call[0]).replace(/:$/, "")))).toEqual(["a.ts"]);
  });

  it("gives a Ruby file the same graph whether a JavaScript file that proves names callable sorts before or after it", async () => {
    process.env[TIMINGS_FLAG] = "1";
    const built: Array<{ records: string[]; hazards: DetailedGraphBuildRecord["unitHazards"][] }> = [];
    for (const files of [
      { ruby: "a_widget.rb", javascript: "z_helpers.js" },
      { ruby: "z_widget.rb", javascript: "a_helpers.js" },
    ]) {
      const root = await writeProject({ [files.ruby]: RUBY_WIDGET, [files.javascript]: JS_HELPERS });
      takeDetailedGraphDebugRecords();
      const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
      const graph = await buildSymbolGraphDetailed(index);
      const hazards = takeDetailedGraphDebugRecords()
        .filter((record): record is DetailedGraphBuildRecord => record.kind === "build")
        .map((build) => build.unitHazards);
      // The two projects list their files in opposite orders, so their records compare as sets under shared names.
      const records = graphRecords(graph, root)
        .map((record) => record.split(files.ruby).join("widget.rb").split(files.javascript).join("helpers.js"))
        .sort();
      built.push({ records, hazards });
    }

    const [rubyFirst, javascriptFirst] = built;
    expect(rubyFirst?.records).toEqual(javascriptFirst?.records);
    // Only the Ruby file asks whether a name that no indexed function carries was proven callable.
    expect(rubyFirst?.hazards).toEqual([{ "callable-name-set": 1 }]);
    expect(javascriptFirst?.hazards).toEqual([{ "callable-name-set": 1 }]);
    const calls = (rubyFirst?.records ?? []).filter((record) => record.includes('"label":"calls"'));
    expect(calls.some((record) => record.includes('"to":"<root>/widget.rb::lateHelper::'))).toBe(true);
    expect(calls.some((record) => record.includes('"to":"<root>/widget.rb::helper::'))).toBe(true);
    expect(calls.some((record) => record.includes('"to":"<root>/helpers.js::'))).toBe(false);
  });

  it("takes no write after the unit is handed over", () => {
    const callableNames = new CallableNameTable(() => ({ exact: new Set(), free: new Set() }));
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
