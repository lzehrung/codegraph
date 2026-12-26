import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "vitest";
import { previewRenameInSnapshot } from "../../src/agent/rename-preview.js";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
  symbolId,
  type ProjectIndex,
} from "../../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import { fileIdentityKey } from "../../src/util/paths.js";
import {
  expectGoto,
  placeOf,
  withBatch3Fixture,
  type Batch3Fixture,
  type Place,
} from "./csharp-java-batch3-fixture.js";
import { byEngine } from "./engine.js";
import { probeAnswers, siteOf, snapshotOf, type Site } from "./warm-builds.js";

const DECL = "p/a.go";
const USE = "p/use.go";
const FOREIGN = "q/q.go";
const NESTED = "p/nested.go";
const DOT = "consumer/dot.go";
const EMBED = "p/wrapper.go";
const ALT = "consumer/alternate.go";

export const GO_INTERFACE_METHOD_SOURCES = {
  "go.mod": "module example.com/interface-methods\n\ngo 1.22\n",
  [DECL]: [
    "package p",
    "type Widget struct{}",
    "func (w *Widget) Run() int { return 1 }",
    "type Other struct{}",
    "func (w Other) Run() int { return 2 }",
    "type Runner interface {",
    "  Run() int",
    "}",
    "var _ Runner = (*Widget)(nil)",
    "func (*Widget) Finish() {}",
    "func (*Widget) private() {}",
    "func UsePrivate(w *Widget) { w.private() }",
    "func (*Widget) halt() {}",
    "func UseHalt(w *Widget) { w.halt() }",
    "func MethodValues(r Runner, w *Widget) {",
    "  f := r.Run",
    "  g := Runner.Run",
    "  h := (*Widget).Run",
    "  _ = w.Run",
    "  _, _, _ = f, g, h",
    "}",
    "func shadowed(Widget *Other) { _ = (*Widget).Run }",
    "",
  ].join("\n"),
  [USE]: [
    "package p",
    "type Holder struct{ Run func() int }",
    "func UseIface(r Runner) int { return r.Run() }",
    "func UseStruct(r *Widget) int { return r.Run() }",
    "func UseOther(r Other) int { return r.Run() }",
    "func UseField(r Holder) int { return r.Run() }",
    "func UseLocal() int { Run := func() int { return 3 }; return Run() }",
    "func UseNested(r Runner) int {",
    "  inner := func(r Other) int { return r.Run() }",
    "  return r.Run() + inner(Other{})",
    "}",
    "func UseAssigned() int { var r Runner = &Widget{}; return r.Run() }",
    "func UseParam(Run func() int, r Runner) int { return Run() + r.Run() }",
    "",
  ].join("\n"),
  [FOREIGN]: [
    "package q",
    'import pkg "example.com/interface-methods/p"',
    "type Runner interface{ Run() int }",
    "func UseOwn(r Runner) int { return r.Run() }",
    "func UseImported(r pkg.Runner) int { return r.Run() }",
    "func UseWidget() int { r := &pkg.Widget{}; return r.Run() }",
    "var _ Runner = (*pkg.Widget)(nil)",
    "type CrossPackage interface{ Finish() }",
    "var _ CrossPackage = (*pkg.Widget)(nil)",
    "type Private interface{ private() }",
    "",
  ].join("\n"),
  "alt/default.go": "//go:build !alternate\n\npackage alt\ntype Runner interface{ Run() int }\n",
  "alt/alternate.go": "//go:build alternate\n\npackage alt\ntype Runner interface{ Run() int }\n",
  [ALT]: [
    "package consumer",
    'import alt "example.com/interface-methods/alt"',
    "func UseAlternate(r alt.Runner) int { return r.Run() }",
    "",
  ].join("\n"),
  [DOT]: [
    "package consumer",
    'import . "example.com/interface-methods/p"',
    "func UseDot(r Runner) int { return r.Run() }",
    "",
  ].join("\n"),
  [EMBED]: [
    "package p",
    "type Wrapper struct{ Runner }",
    'func (Wrapper) Run() string { return "wrong result type" }',
    "type Box struct{ Runner }",
    "func UseBox(b Box) int { return b.Run() }",
    "type halter interface{ halt() }",
    "",
  ].join("\n"),
  [NESTED]: [
    "package p",
    "type Nested interface { Run(x int) int; Wrap() interface{ Run() int } }",
    "func UseNestedIface(r Nested) int { return r.Run(1) }",
    "type Embedded interface{ Runner }",
    "func UseEmbedded(r Embedded) int { return r.Run() }",
    "func CallFactory(makeRunner func() Runner) int { return makeRunner().Run() }",
    "",
  ].join("\n"),
};

const at = (file: string, line: number, token = "Run", nth?: number): Place => ({
  file,
  line,
  token,
  ...(nth === undefined ? {} : { nth }),
});
const widget = at(DECL, 3);
const runner = at(DECL, 7);
const widgetReads = [
  ...byEngine("a Go method or field reached through a known value", [], [at(DECL, 18)]),
  at(DECL, 19),
];
const otherReads = byEngine("a Go method or field reached through a known value", [], [at(DECL, 22)]);
const runnerReads = [at(DECL, 16), at(DECL, 17)];
type Call = { use: Place; caller: Place };
function call(file: string, line: number, caller: string, callerLine = line): Call {
  return { use: at(file, line), caller: at(file, callerLine, caller) };
}
// The parameter's declaration and bare use on this line do not name the interface method.
const parameterSelector = { use: at(USE, 13, "Run", 3), caller: at(USE, 13, "UseParam") };
const factoryCall = call(NESTED, 6, "CallFactory");
const factoryCalls = byEngine("a Go method or field reached through a known value", [], [factoryCall]);
const variantCall = call(ALT, 3, "UseAlternate");
const variantCalls = byEngine("a Go name selected under different build conditions", [], [variantCall]);
const cases = [
  {
    declaration: widget,
    owner: at(DECL, 2, "Widget"),
    calls: [call(USE, 4, "UseStruct"), call(FOREIGN, 6, "UseWidget")],
    reads: widgetReads,
    partial: true,
  },
  {
    declaration: at(DECL, 5),
    owner: at(DECL, 4, "Other"),
    calls: [call(USE, 5, "UseOther"), call(USE, 9, "UseNested", 8)],
    reads: otherReads,
  },
  {
    declaration: runner,
    owner: at(DECL, 6, "Runner"),
    calls: [
      call(USE, 3, "UseIface"),
      call(USE, 10, "UseNested", 8),
      call(USE, 12, "UseAssigned"),
      parameterSelector,
      call(FOREIGN, 5, "UseImported"),
      call(NESTED, 5, "UseEmbedded"),
      call(DOT, 3, "UseDot"),
      call(EMBED, 5, "UseBox"),
      ...factoryCalls,
    ],
    reads: runnerReads,
    partial: true,
  },
  {
    declaration: at(FOREIGN, 3),
    owner: at(FOREIGN, 3, "Runner"),
    calls: [call(FOREIGN, 4, "UseOwn")],
    partial: true,
  },
  {
    declaration: at(NESTED, 2),
    owner: at(NESTED, 2, "Nested"),
    calls: [call(NESTED, 3, "UseNestedIface")],
    partial: true,
  },
  { declaration: at(NESTED, 2, "Run", 2), owner: null, calls: [], partial: true },
  { declaration: at(EMBED, 3), owner: at(EMBED, 2, "Wrapper"), calls: [] },
  {
    declaration: at("alt/default.go", 4),
    owner: at("alt/default.go", 4, "Runner"),
    calls: variantCalls,
    linked: byEngine("a Go name selected under different build conditions", [], [at("alt/alternate.go", 4)]),
    partial: true,
  },
  {
    declaration: at("alt/alternate.go", 4),
    owner: at("alt/alternate.go", 4, "Runner"),
    calls: variantCalls,
    linked: byEngine("a Go name selected under different build conditions", [], [at("alt/default.go", 4)]),
    partial: true,
  },
];

function query(fixture: Batch3Fixture, place: Place) {
  return { file: fixture.files[place.file]!, ...placeOf(fixture.sources, place) };
}

function location(fixture: Batch3Fixture, place: Place): string {
  const { line, column } = placeOf(fixture.sources, place);
  return `${place.file}:${line}:${column}`;
}

function indexedId(fixture: Batch3Fixture, index: ProjectIndex, place: Place): string {
  const { file, line, column } = query(fixture, place);
  const def = index.byFile
    .get(fileIdentityKey(file))
    ?.locals.find((candidate) => candidate.range.start.line === line && candidate.range.start.column === column);
  if (!def) throw new Error(`Missing definition at ${location(fixture, place)}`);
  return defNodeId(def);
}

export async function expectGoInterfaceMethodGoto(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  for (const { declaration, calls, reads } of cases) {
    await expectGoto(fixture, index, declaration, declaration);
    for (const { use } of calls) {
      if (use === variantCall.use && declaration.file === "alt/alternate.go") continue;
      await expectGoto(fixture, index, use, declaration);
    }
    if (reads) for (const read of reads) await expectGoto(fixture, index, read, declaration);
  }
  // In (*Widget).Run the name can denote either the type or the parameter, not both.
  if (widgetReads.length === 1) await expectGoto(fixture, index, at(DECL, 18), "not_found");
  if (!otherReads.length) await expectGoto(fixture, index, at(DECL, 22), "not_found");
  await expectGoto(fixture, index, at(USE, 6), at(USE, 2));
  await expectGoto(fixture, index, at(USE, 7, "Run", 2), at(USE, 7));
  await expectGoto(fixture, index, at(USE, 13, "Run", 2), at(USE, 13));
  if (!factoryCalls.length) await expectGoto(fixture, index, factoryCall.use, "not_found");
  if (!variantCalls.length) await expectGoto(fixture, index, variantCall.use, "not_found");
}

export async function expectGoInterfaceMethodReferences(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  for (const { declaration, calls, reads, linked, partial } of cases) {
    const refs = await findReferences(index, query(fixture, declaration));
    expect(refs.status, location(fixture, declaration)).toBe("ok");
    if (refs.status !== "ok") continue;
    expect(siteOf(fixture.root, refs.definition.file, refs.definition.range)).toBe(location(fixture, declaration));
    expect(refs.references.map((ref) => siteOf(fixture.root, ref.file, ref.range)).sort()).toEqual(
      [declaration, ...(linked ?? []), ...calls.map(({ use }) => use), ...(reads ?? [])]
        .map((site) => location(fixture, site))
        .sort(),
    );
    if (partial) {
      const coverage = byEngine("Go interface satisfaction without a textual reference", "partial", "complete");
      expect(refs.referenceCoverage.state, location(fixture, declaration)).toBe(coverage);
      if (coverage === "partial") expect(refs.referenceCoverage.reasons).toContain("strategy_unavailable");
    }
  }
}

export async function expectGoInterfaceMethodRenameAndGraph(
  fixture: Batch3Fixture,
  index: ProjectIndex,
): Promise<void> {
  const snapshot = await snapshotOf(fixture.root, index);
  const graph = snapshot.symbolGraph;
  for (const { declaration, owner, calls } of cases) {
    const id = indexedId(fixture, index, declaration);
    const owners = graph.edges.filter((edge) => edge.label === "member_of" && edge.from === id);
    expect(owners.map((edge) => edge.to)).toEqual(owner ? [indexedId(fixture, index, owner)] : []);
    const found = graph.edges.flatMap((edge) =>
      edge.label === "calls" && edge.to === id && edge.site
        ? [`${edge.from} @ ${siteOf(fixture.root, edge.site.file, edge.site.range)}`]
        : [],
    );
    expect(found.sort()).toEqual(
      calls.map(({ use, caller }) => `${indexedId(fixture, index, caller)} @ ${location(fixture, use)}`).sort(),
    );
  }
  const declarationsWithNoExplicitEmbedding = [at(DECL, 2, "Widget"), at(DECL, 4, "Other")];
  const unrelated = new Set(declarationsWithNoExplicitEmbedding.map((owner) => indexedId(fixture, index, owner)));
  expect(
    graph.edges.filter(
      (edge) => edge.label === "implements_member" || (edge.label === "implements" && unrelated.has(edge.from)),
    ),
  ).toEqual([]);
  const privateMethod = at(DECL, 11, "private");
  const renameCases = [
    { declaration: widget, uses: [at(USE, 4), at(FOREIGN, 6), ...widgetReads], unsafe: true },
    {
      declaration: runner,
      uses: [
        at(USE, 3),
        at(USE, 10),
        at(USE, 12),
        parameterSelector.use,
        at(FOREIGN, 5),
        at(NESTED, 5),
        at(DOT, 3),
        at(EMBED, 5),
        ...factoryCalls.map(({ use }) => use),
        ...runnerReads,
      ],
      unsafe: true,
    },
    { declaration: at(DECL, 10, "Finish"), uses: [], unsafe: true },
    { declaration: privateMethod, uses: [at(DECL, 12, "private")], unsafe: false },
    { declaration: at(DECL, 13, "halt"), uses: [at(DECL, 14, "halt")], unsafe: true },
  ];
  for (const { declaration, uses, unsafe } of renameCases) {
    const refs = await findReferences(index, query(fixture, declaration));
    if (refs.status !== "ok") throw new Error(refs.reason);
    const preview = await previewRenameInSnapshot(snapshot, {
      root: fixture.root,
      handle: symbolId(refs.definition),
      newName: "Execute",
    });
    expect(preview.safe, location(fixture, declaration)).toBe(!unsafe);
    if (unsafe) {
      expect(preview.unsafeSites.map((site) => site.provenance.reason)).toContainEqual(
        expect.stringContaining("Go interface satisfaction"),
      );
    }
    expect(
      preview.edits.map((edit) => siteOf(fixture.root, path.resolve(fixture.root, edit.file), edit.range)).sort(),
    ).toEqual([declaration, ...uses].map((site) => location(fixture, site)).sort());
  }
}

export async function expectGoInterfaceMethodCacheTransitions(cache: "memory" | "disk"): Promise<void> {
  const main = ["package p", "type Widget struct{}", "func (Widget) Run() {}", "func Use(r Runner) { r.Run() }", ""];
  await withBatch3Fixture(`cg-go-method-${cache}-edits-`, { "main.go": main.join("\n") }, async ({ root }) => {
    const options = { threads: 1, logLevel: "silent" } as const;
    const original = path.join(root, "contract.go");
    const moved = path.join(root, "moved.go");
    const source = "package p\ntype Runner interface{ Run() }\n";
    const use: Site = { file: "main.go", line: 4, token: "Run", occurrence: 2 };
    const concrete: Site = { file: "main.go", line: 3, token: "Run" };
    const check = async (file?: string): Promise<void> => {
      const declarations = [concrete];
      if (file) declarations.push({ file, line: 2, token: "Run", occurrence: 2 });
      const probe = { uses: [use], declarations, rename: true, newName: "Execute", detail: true };
      const answer = async (index: ProjectIndex) => probeAnswers(root, await snapshotOf(root, index), probe);
      const cold = await answer(await buildProjectIndex(root, { ...options, cache: "off" }));
      const warm = await answer(await buildProjectIndexIncremental(root, { ...options, cache }));
      expect(warm).toEqual(cold);
      if (cache === "disk") {
        closeDiskCacheDatabase(root);
        const reopened = await answer(await buildProjectIndex(root, { ...options, cache }));
        expect(reopened).toEqual(cold);
      }
      expect(cold.gotos).toEqual([file ? `${file}:2:24` : "not_found"]);
      expect(cold.references[0]).toMatchObject({ sites: ["main.go:3:15"] });
      if (file) {
        expect(cold.references[1]).toEqual({
          coverage: byEngine("Go interface satisfaction without a textual reference", "partial", "complete"),
          sites: [`${file}:2:24`, "main.go:4:24"].sort(),
        });
        expect(cold.renames[0]).toMatchObject({
          safe: false,
          sites: ["main.go:3:15"],
          warnings: Array(byEngine("an exported Go method", 1, 2)).fill("ambiguous_target:main.go:3:15"),
        });
        expect(cold.calls).toEqual([`main.go:Use -> ${file}:Run @main.go:4:24`]);
      } else {
        expect(cold.calls).toEqual([]);
      }
    };
    try {
      await check();
      await writeFile(original, source);
      await check("contract.go");
      await writeFile(original, source.replace("Run()", "Wait()"));
      await check();
      await writeFile(original, source);
      await rename(original, moved);
      await check("moved.go");
      await rename(moved, original);
      await check("contract.go");
      await rm(original);
      await check();
      await writeFile(original, source);
      await check("contract.go");
    } finally {
      clearMemoryCache();
      closeDiskCacheDatabase(root);
    }
  });
}
