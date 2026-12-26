import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "vitest";
import { previewRenameInSnapshot } from "../../src/agent/rename-preview.js";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
  goToDefinition,
  queryCallHierarchy,
  symbolId,
  type ProjectIndex,
} from "../../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import { findUsageReferences } from "../../src/indexer/navigation.js";
import {
  expectGoto,
  expectReferences,
  placeOf,
  withBatch3Fixture,
  type Batch3Fixture,
  type Place,
} from "./csharp-java-batch3-fixture.js";
import { byEngine } from "./engine.js";
import { probeAnswers, siteOf, snapshotOf } from "./warm-builds.js";

const DEFAULT = "binding/binding.go";
const ALTERNATE = "binding/binding_nomsgpack.go";
const USE = "binding/use.go";
const FOREIGN = "outside/outside.go";
const EXTERNAL_TEST = "binding/external_test.go";

export const GO_BUILD_TAG_CALLABLE_SOURCES = {
  "go.mod": "module example.com/binding\n\ngo 1.25\n",
  [DEFAULT]: [
    "// Copyright Example Authors.",
    "// See LICENSE.",
    "",
    "//go:build !nomsgpack",
    "",
    "package binding",
    "func Validate() int { return 1 }",
    "func (Validator) Check() int { return 2 }",
    "func RunDefault(v *Validator) int { return Validate() + v.Check() }",
    "func (Box[P]) Inspect() int { return 10 }",
    "",
  ].join("\n"),
  [ALTERNATE]: [
    "//go:build nomsgpack",
    "",
    "package binding",
    "func Validate() int { return 3 }",
    "func (x *Validator) Check() int { return 4 }",
    "func RunAlternate(v *Validator) int { return Validate() + v.Check() }",
    "func (b *Box[Q]) Inspect() int { return 11 }",
    "",
  ].join("\r\n"),
  "binding/Zeta.go": "//go:build fast\n\npackage binding\nfunc Select() int { return 1 }\n",
  "binding/alpha.go": "//go:build !fast\n\npackage binding\nfunc Select() int { return 2 }\n",
  [USE]: [
    "package binding",
    "type Validator struct{}",
    "type Decoy struct{ Validate func() int }",
    "func (Decoy) Check() int { return 5 }",
    "func Run(v *Validator) int { return Validate() + v.Check() }",
    "func Value() func() int { return Validate }",
    "func RunDecoy(d Decoy, Validate func() int) int { return Validate() + d.Check() }",
    "func (Validator) Validate() int { return 9 }",
    "func RunReceiver(v Validator) int { return v.Validate() }",
    "func RunSelect() int { return Select() }",
    "type Box[T any] struct{}",
    "func (Decoy) Inspect() int { return 12 }",
    "func RunInspect(b *Box[int]) int { return b.Inspect() }",
    "func RunInspectDecoy(d Decoy) int { return d.Inspect() }",
    "",
  ].join("\n"),
  [FOREIGN]: [
    "package binding",
    "type Validator struct{}",
    "func Validate() int { return 6 }",
    "func (*Validator) Check() int { return 7 }",
    "func RunOutside(v *Validator) int { return Validate() + v.Check() }",
    "",
  ].join("\n"),
  [EXTERNAL_TEST]: [
    "package binding_test",
    'import "example.com/binding/binding"',
    "func Validate() int { return 8 }",
    "func RunTest() int { return Validate() + binding.Validate() }",
    "",
  ].join("\n"),
};

const at = (file: string, line: number, token: string, nth?: number): Place & { line: number } => ({
  file,
  line,
  token,
  ...(nth ? { nth } : {}),
});
const functions = [at(DEFAULT, 7, "Validate"), at(ALTERNATE, 4, "Validate")];
const methods = [at(DEFAULT, 8, "Check"), at(ALTERNATE, 5, "Check")];
const genericMethods = [at(DEFAULT, 10, "Inspect"), at(ALTERNATE, 7, "Inspect")];
const genericCall = at(USE, 13, "Inspect");
const plainCall = at(USE, 5, "Validate");
const defaultCall = at(DEFAULT, 9, "Validate");
const alternateCall = at(ALTERNATE, 6, "Validate");
const qualifiedCall = at(EXTERNAL_TEST, 4, "Validate", 2);
const directCalls = [plainCall, defaultCall, alternateCall, qualifiedCall];
const methodCalls = [at(USE, 5, "Check"), at(DEFAULT, 9, "Check"), at(ALTERNATE, 6, "Check")];
const valueUse = at(USE, 6, "Validate");

export async function expectGoBuildTagCallableGoto(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  await expectGoto(fixture, index, alternateCall, functions[1]!);
  for (const use of [plainCall, defaultCall, qualifiedCall, valueUse]) {
    await expectGoto(fixture, index, use, functions[0]!);
  }
  for (const use of methodCalls) {
    const variant = use.file === ALTERNATE ? methods[1]! : methods[0]!;
    await expectGoto(
      fixture,
      index,
      use,
      byEngine("a Go name selected under different build conditions", methods[0]!, variant),
    );
  }
  const select = byEngine(
    "a Go name selected under different build conditions",
    at("binding/Zeta.go", 4, "Select"),
    at("binding/alpha.go", 4, "Select"),
  );
  await expectGoto(fixture, index, at(USE, 10, "Select"), select);
  await expectGoto(fixture, index, genericCall, genericMethods[0]!);
  await expectGoto(fixture, index, at(USE, 14, "Inspect"), at(USE, 12, "Inspect"));
  await expectGoto(fixture, index, at(USE, 7, "Check"), at(USE, 4, "Check"));
  await expectGoto(fixture, index, at(USE, 7, "Validate", 2), at(USE, 7, "Validate"));
  await expectGoto(fixture, index, at(USE, 9, "Validate"), at(USE, 8, "Validate"));
  await expectGoto(fixture, index, at(FOREIGN, 5, "Validate"), at(FOREIGN, 3, "Validate"));
  await expectGoto(fixture, index, at(EXTERNAL_TEST, 4, "Validate"), at(EXTERNAL_TEST, 3, "Validate"));
}

export async function expectGoBuildTagCallableReferences(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  for (const [declarations, uses] of [
    [functions, [...directCalls, valueUse]],
    [methods, methodCalls],
    [genericMethods, [genericCall]],
  ] as const) {
    for (const declaration of declarations) {
      await expectReferences(fixture, index, declaration, [...declarations, ...uses], "complete");
      const result = await findUsageReferences(index, {
        file: fixture.files[declaration.file]!,
        ...placeOf(fixture.sources, declaration),
      });
      if (result.status !== "ok") throw new Error("Expected a callable declaration");
      expect(result.references.map(({ file, range }) => siteOf(fixture.root, file, range)).sort()).toEqual(
        uses.map((use) => location(fixture, use)).sort(),
      );
    }
  }
}

export async function expectGoPairedMethodWithUnprovenUse(): Promise<void> {
  const sources = {
    ...GO_BUILD_TAG_CALLABLE_SOURCES,
    "binding/factory.go":
      "package binding\nfunc create() *Validator { return &Validator{} }\nfunc ThroughFactory() int { return create().Check() }\n",
  };
  const factoryCall = at("binding/factory.go", 3, "Check");
  const uses = byEngine("a Go method or field reached through a known value", methodCalls, [
    ...methodCalls,
    factoryCall,
  ]);
  const coverage = byEngine("a Go method or field reached through a known value", "partial", "complete");
  await withBatch3Fixture("cg-go-callable-unresolved-", sources, async (fixture) => {
    const { root } = fixture;
    const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
    const snapshot = await snapshotOf(root, index);
    for (const declaration of methods) {
      await expectReferences(fixture, index, declaration, [...methods, ...uses], coverage);
      const result = await findReferences(index, {
        file: fixture.files[declaration.file]!,
        ...placeOf(sources, declaration),
      });
      if (result.status !== "ok") throw new Error("Expected a callable declaration");
      const preview = await previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(result.definition),
        newName: "CheckUpdated",
      });
      expect(preview.safe).toBe(false);
      expect(
        preview.edits
          .filter(({ file }) => file === factoryCall.file)
          .map(({ file, range }) => siteOf(root, path.join(root, file), range)),
      ).toEqual(byEngine("a Go method or field reached through a known value", [], [location(fixture, factoryCall)]));
    }
  });
}

function location({ sources }: Batch3Fixture, position: Place): string {
  const { line, column } = placeOf(sources, position);
  return `${position.file}:${line}:${column}`;
}

export async function expectGoBuildTagCallableRenameAndCallers(
  fixture: Batch3Fixture,
  index: ProjectIndex,
): Promise<void> {
  const { root } = fixture;
  const snapshot = await snapshotOf(root, index);
  const qualifiedCallsite = at(EXTERNAL_TEST, 4, "binding.Validate");
  for (const [declarations, calls, uses] of [
    [functions, [plainCall, defaultCall, alternateCall, qualifiedCallsite], [...directCalls, valueUse]],
    [methods, methodCalls, methodCalls],
    [genericMethods, [genericCall], [genericCall]],
  ] as const) {
    for (const declaration of declarations) {
      const result = await findReferences(index, {
        file: fixture.files[declaration.file]!,
        ...placeOf(fixture.sources, declaration),
      });
      if (result.status !== "ok") throw new Error("Expected a callable declaration");
      const preview = await previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(result.definition),
        newName: `${declaration.token}Updated`,
      });
      expect(preview.safe).toBe(byEngine("a Go name selected under different build conditions", true, false));
      expect(
        preview.edits
          .filter(({ kind }) => kind === "definition")
          .map(({ file, range }) => siteOf(root, path.join(root, file), range))
          .sort(),
      ).toEqual(declarations.map((site) => location(fixture, site)).sort());
      expect(preview.edits.map(({ file, range }) => siteOf(root, path.join(root, file), range)).sort()).toEqual(
        [...declarations, ...uses].map((site) => location(fixture, site)).sort(),
      );
      const callers = queryCallHierarchy(snapshot.symbolGraph, defNodeId(result.definition), "incoming");
      if (callers.status !== "ok") throw new Error(callers.reason);
      expect(
        callers.entries
          .flatMap(({ callsites }) => callsites.map(({ file, range }) => siteOf(root, file, range)))
          .sort(),
      ).toEqual(calls.map((site) => location(fixture, site)).sort());
    }
    const edges = snapshot.symbolGraph.edges.filter(
      ({ label, to }) => label === "calls" && snapshot.symbolGraph.nodes.get(to)?.name === declarations[0]!.token,
    );
    const files = new Set(declarations.map(({ file }) => file));
    expect(
      edges
        .flatMap(({ site, to }) => {
          const node = snapshot.symbolGraph.nodes.get(to);
          if (!node || !site || !files.has(path.relative(root, node.file).replaceAll("\\", "/"))) return [];
          return [`${siteOf(root, site.file, site.range)} -> ${path.relative(root, node.file).replaceAll("\\", "/")}`];
        })
        .sort(),
    ).toEqual(
      calls
        .flatMap((site) => {
          const at = location(fixture, site);
          if (site.file === DEFAULT) return [`${at} -> ${DEFAULT}`];
          if (site.file === ALTERNATE) {
            // Today's method graph uses the default declaration as the representative for both builds.
            const legacy = site.token === "Check" ? DEFAULT : ALTERNATE;
            return byEngine(
              "a Go name selected under different build conditions",
              [`${at} -> ${legacy}`],
              [`${at} -> ${ALTERNATE}`],
            );
          }
          return byEngine(
            "a Go name selected under different build conditions",
            [`${at} -> ${DEFAULT}`],
            [`${at} -> ${DEFAULT}`, `${at} -> ${ALTERNATE}`],
          );
        })
        .sort(),
    );
  }
}

export async function expectUnprovenGoCallableCounterparts(): Promise<void> {
  const sources = {
    "default.go":
      "//go:build nomsgpack\n\npackage binding\ntype Validator struct{}\nfunc Compound() {}\nfunc (Validator) CompoundMethod() {}\nfunc Triple() {}\nfunc (Validator) TripleMethod() {}\n",
    "other.go":
      "//go:build !nomsgpack && linux\n\npackage binding\nfunc Compound() {}\nfunc (Validator) CompoundMethod() {}\n",
    "a.go":
      "package binding\nfunc Duplicate() {}\nfunc (Validator) DuplicateMethod() {}\nfunc Triple() {}\nfunc (Validator) TripleMethod() {}\n",
    "b.go": "//go:build !nomsgpack\n\npackage binding\nfunc Triple() {}\nfunc (Validator) TripleMethod() {}\n",
    "c.go": "package binding\nfunc Duplicate() {}\nfunc (Validator) DuplicateMethod() {}\n",
  };
  const separate = [
    at("default.go", 5, "Compound"),
    at("other.go", 4, "Compound"),
    at("default.go", 6, "CompoundMethod"),
    at("other.go", 5, "CompoundMethod"),
  ];
  const duplicates = [
    at("a.go", 2, "Duplicate"),
    at("c.go", 2, "Duplicate"),
    at("a.go", 3, "DuplicateMethod"),
    at("c.go", 3, "DuplicateMethod"),
    at("default.go", 7, "Triple"),
    at("b.go", 4, "Triple"),
    at("default.go", 8, "TripleMethod"),
    at("b.go", 5, "TripleMethod"),
  ];
  await withBatch3Fixture("cg-go-callable-unproven-", sources, async (fixture) => {
    const { root } = fixture;
    const snapshot = await snapshotOf(
      root,
      await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" }),
    );
    for (const declaration of [...separate, ...duplicates]) {
      // These two conditions never select both callables, and no shared use asks for either one.
      const independent =
        separate.includes(declaration) && byEngine("a Go name selected under different build conditions", false, true);
      await expectReferences(fixture, snapshot.index, declaration, [declaration], independent ? "complete" : "partial");
      const result = await findReferences(snapshot.index, {
        file: fixture.files[declaration.file]!,
        ...placeOf(sources, declaration),
      });
      if (result.status !== "ok") throw new Error("Expected a callable declaration");
      const preview = await previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(result.definition),
        newName: `${declaration.token}Updated`,
      });
      const isMethod = declaration.token.endsWith("Method");
      expect(preview.safe).toBe(independent && byEngine("an exported Go method", true, !isMethod));
      expect(preview.edits.map(({ file, range }) => siteOf(root, path.join(root, file), range))).toEqual([
        location(fixture, declaration),
      ]);
    }
  });
}

export async function expectGoBuildTagCallableCacheTransitions(cache: "memory" | "disk"): Promise<void> {
  await withBatch3Fixture("cg-go-callable-cache-", GO_BUILD_TAG_CALLABLE_SOURCES, async ({ root, files }) => {
    const options = { cache, threads: 1, logLevel: "silent" } as const;
    const file = files[ALTERNATE]!;
    const original = GO_BUILD_TAG_CALLABLE_SOURCES[ALTERNATE];
    const check = async (state: "paired" | "ambiguous" | "single") => {
      const declarations = state === "single" ? [functions[0]!, methods[0]!] : [...functions, ...methods];
      const collect = async (index: ProjectIndex) => {
        const snapshot = await snapshotOf(root, index);
        const answers = await probeAnswers(root, snapshot, {
          uses: [plainCall, methodCalls[0]!],
          declarations,
          rename: true,
          newName: "Updated",
        });
        const callers = [];
        for (const declaration of declarations) {
          const result = await goToDefinition(index, {
            file: files[declaration.file]!,
            ...placeOf(GO_BUILD_TAG_CALLABLE_SOURCES, declaration),
          });
          if (result.status !== "ok") throw new Error("Expected a callable declaration");
          const call = queryCallHierarchy(snapshot.symbolGraph, defNodeId(result.definition), "incoming");
          if (call.status !== "ok") throw new Error(call.reason);
          callers.push(
            call.entries
              .flatMap(({ callsites }) => callsites.map(({ file, range }) => siteOf(root, file, range)))
              .sort(),
          );
        }
        return { ...answers, callers };
      };
      const warm = await collect(await buildProjectIndexIncremental(root, options));
      const cold = await collect(await buildProjectIndex(root, { ...options, cache: "off" }));
      expect(warm).toEqual(cold);
      if (cache === "disk") {
        clearMemoryCache();
        closeDiskCacheDatabase(root, options);
        expect(await collect(await buildProjectIndex(root, options))).toEqual(cold);
      }
      const paired = state === "paired";
      const proven = state !== "ambiguous";
      const located = byEngine("a Go name selected under different build conditions", proven, true);
      expect(warm.gotos.map((answer) => answer.split(":")[0])).toEqual(
        located ? [DEFAULT, DEFAULT] : ["not_found", "not_found"],
      );
      expect(warm.references).toMatchObject(
        Array.from({ length: declarations.length }, () => ({ coverage: proven ? "complete" : "partial" })),
      );
      const safe = proven && byEngine("a Go name selected under different build conditions", true, !paired);
      const isFree = byEngine("an exported Go method", true, false);
      expect(warm.renames).toMatchObject(
        declarations.map((declaration) => ({ safe: safe && (isFree || functions.includes(declaration)) })),
      );
      expect(warm.calls.some((edge) => edge.startsWith(`${USE}:Run -> ${DEFAULT}:Validate `))).toBe(located);
      expect(warm.calls.some((edge) => edge.startsWith(`${ALTERNATE}:RunAlternate -> ${ALTERNATE}:Validate `))).toBe(
        state !== "single",
      );
      const toAlternate = warm.calls.some((edge) => edge.startsWith(`${USE}:Run -> ${ALTERNATE}:Validate `));
      expect(toAlternate).toBe(
        byEngine("a Go name selected under different build conditions", false, state !== "single"),
      );
      if (paired) {
        expect(warm.references[0]).toEqual(warm.references[1]);
        expect(warm.callers[0]).toEqual(warm.callers[1]);
        expect(warm.callers[2]).toEqual(warm.callers[3]);
      }
    };
    try {
      await check("paired");
      await writeFile(file, original.replace("nomsgpack", "other"));
      await check("ambiguous");
      await rename(file, `${file}.moved`);
      await check("single");
      await rename(`${file}.moved`, file);
      await check("ambiguous");
      await rm(file);
      await check("single");
      await writeFile(file, original);
      await check("paired");
    } finally {
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
    }
  });
}
