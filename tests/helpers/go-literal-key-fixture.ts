import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { previewRenameInSnapshot } from "../../src/agent/rename-preview.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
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
import { byEngine, RUST_ENGINE } from "./engine.js";
import { detailedEdges, probeAnswers, siteOf, snapshotOf, type Site } from "./warm-builds.js";

const MODEL = "model/types.go";
const FOREIGN = "foreign/types.go";
const PEER = "model/use.go";
const CLIENT = "client/use.go";
const ALIAS = "client/aliased.go";
const UNKNOWN = "client/unknown.go";
const PROMOTION = "model/promoted.go";
const SHADOW = "shadow/local.go";
const DEFINED = "model/defined.go";
const TYPE_ALIAS = "model/type-alias.go";
const FORWARD_USE = "client/forwarded.go";
const TAG_MODEL = "tags/types.go";
const TAG_ALIASES = "tags/aliases.go";
const TAG_PEER = "tags/peer.go";
const TAG_CLIENT = "taguse/use.go";
const TAG_DECOY = "tagdecoy/types.go";

export const GO_LITERAL_KEY_SOURCES = {
  "go.mod": "module example.com/literalkeys\n\ngo 1.22\n",
  [MODEL]: [
    "package model",
    "type Diagnostic struct{ Label, End int }",
    "type Decoy struct{ Label int }",
    "type Container struct{ Inner Diagnostic }",
    "type Entries map[int]int",
    "type Box[T any] struct{ Label T }",
    "type Embedded struct{ Diagnostic }",
    "type RemoteFlags struct{ RemoteListenTimeout int }",
    "type Application struct{ RemoteFlags }",
    "type PointerApplication struct{ *RemoteFlags }",
    "type ShadowApplication struct{ RemoteFlags; RemoteListenTimeout int }",
    "type Keyed[K, V comparable] map[K]V",
    "type Diagnostics = []Diagnostic",
    "type MethodTree struct{ method int }",
    "type DiagnosticList []Diagnostic",
    "type ListAlias = DiagnosticList",
    "var AliasOfNamed = ListAlias{{Label: 15}}",
    "",
  ].join("\n"),
  [FOREIGN]: "package foreign\ntype Diagnostic struct{ Label int }\n",
  [PEER]: [
    "package model",
    "func Print(Label int) Diagnostic { return Diagnostic{Label: Label} }",
    "var Pointer = &Diagnostic{Label: 2}",
    "var Nested = Container{Inner: Diagnostic{Label: 3}}",
    "var Different = Decoy{Label: 4}",
    "func Key(Label int) Entries { return Entries{Label: 1} }",
    "func Read(d Diagnostic) int { return d.Label }",
    "type Ranger interface{ Label() int }",
    "func Range(r Ranger) int { return r.Label() }",
    "var WithEmbedded = Embedded{Diagnostic: Diagnostic{}}",
    "var DirectFlags = &RemoteFlags{RemoteListenTimeout: 1}",
    "var Shadowed = ShadowApplication{RemoteListenTimeout: 2}",
    "var PointerFlags = PointerApplication{RemoteFlags: &RemoteFlags{RemoteListenTimeout: 3}}",
    "func Add(method int) MethodTree { return MethodTree{method: method} }",
    "func Local() MethodTree { method := 1; return MethodTree{method: method} }",
    "func Browse(values []MethodTree) int { return values[0].method }",
    "func Maps(method int) []map[int]int { return []map[int]int{{method: 1}} }",
    "",
  ].join("\n"),
  [CLIENT]: [
    "package client",
    'import "example.com/literalkeys/model"',
    'import "example.com/literalkeys/foreign"',
    "var Qualified = model.Diagnostic{Label: 5}",
    "var Foreign = foreign.Diagnostic{Label: 6}",
    "var Generic = model.Box[int]{Label: 7}",
    "var Elided = []model.Diagnostic{{Label: 8}}",
    "var Array = [...]*model.Diagnostic{0: {Label: 9}}",
    "var AliasSlice = model.Diagnostics{{Label: 10}}",
    "var ElidedMap = map[model.Diagnostic]foreign.Diagnostic{{Label: 11}: {Label: 12}}",
    "var GenericMap = model.Keyed[foreign.Diagnostic, model.Diagnostic]{{Label: 13}: {Label: 14}}",
    "",
  ].join("\n"),
  [ALIAS]: 'package client\nimport kit "example.com/literalkeys/model"\nvar Aliased = kit.Diagnostic{Label: 8}\n',
  [SHADOW]: [
    "package shadow",
    "func Make() int {",
    "  type Opt struct{ Label int }",
    "  o := Opt{Label: 1}",
    "  var empty Opt",
    "  return o.Label + empty.Label",
    "}",
    "type Opt struct{ Label int }",
    "func Other() Opt { return Opt{Label: 2} }",
    "func Read(p Opt) int { return p.Label }",
    "",
  ].join("\n"),
  [TAG_MODEL]: [
    "//go:build !go1.28",
    "",
    "package tags",
    "type Analyzer struct{ Mode int }",
    "type Pass struct{}",
    "func (Pass) Visit() int { return 1 }",
    "type Diagnostic struct{ Where int }",
    "type TaggedList []int",
    "var Before TaggedList",
    "type TaggedStruct struct{ Before int }",
    "var BeforeStruct TaggedStruct",
    "",
  ].join("\n"),
  [TAG_ALIASES]: [
    "//go:build go1.28",
    "",
    "package tags",
    'import "example.com/literalkeys/tagdecoy"',
    "type (",
    "  Analyzer = tagdecoy.Analyzer",
    "  Pass = tagdecoy.Pass",
    "  Diagnostic = tagdecoy.Diagnostic",
    ")",
    "var FromAlias *Analyzer",
    "type TaggedList = []int",
    "var After TaggedList",
    "type TaggedStruct struct{ After int }",
    "var AfterStruct TaggedStruct",
    "",
  ].join("\r\n"),
  [TAG_PEER]:
    "package tags\nvar Shared *Analyzer\nfunc Shadow[Analyzer any](value Analyzer) Analyzer { return value }\n",
  [TAG_DECOY]: [
    "package tagdecoy",
    "type Analyzer struct{ Mode int }",
    "type Pass struct{}",
    "func (Pass) Visit() int { return 0 }",
    "type Diagnostic struct{ Where int }",
    "var A = Analyzer{Mode: 2}",
    "",
  ].join("\n"),
  [TAG_CLIENT]: [
    "package taguse",
    'import "example.com/literalkeys/tags"',
    "var A = tags.Analyzer{Mode: 1}",
    "func Use(p tags.Pass) int { return p.Visit() }",
    "var D = tags.Diagnostic{Where: 1}",
    "var S tags.TaggedStruct",
    "",
  ].join("\n"),
};

const at = (file: string, line: number, token = "Label", nth?: number): Place => ({
  file,
  line,
  token,
  ...(nth ? { nth } : {}),
});
const nominalTagPair = {
  nominal: at(TAG_MODEL, 10, "TaggedStruct"),
  counterpart: at(TAG_ALIASES, 13, "TaggedStruct"),
  nominalUses: [at(TAG_MODEL, 11, "TaggedStruct"), at(TAG_CLIENT, 6, "TaggedStruct")],
  counterpartUses: [at(TAG_ALIASES, 14, "TaggedStruct")],
  renameFromCounterpart: true,
};
const tagPairs = [
  {
    nominal: at(TAG_MODEL, 4, "Analyzer"),
    counterpart: at(TAG_ALIASES, 6, "Analyzer"),
    nominalUses: [at(TAG_CLIENT, 3, "Analyzer"), at(TAG_PEER, 2, "Analyzer")],
    counterpartUses: [at(TAG_ALIASES, 10, "Analyzer")],
    renameFromCounterpart: true,
  },
  {
    nominal: at(TAG_MODEL, 5, "Pass"),
    counterpart: at(TAG_ALIASES, 7, "Pass"),
    nominalUses: [at(TAG_MODEL, 6, "Pass"), at(TAG_CLIENT, 4, "Pass")],
    counterpartUses: [],
  },
  {
    nominal: at(TAG_MODEL, 7, "Diagnostic"),
    counterpart: at(TAG_ALIASES, 8, "Diagnostic"),
    nominalUses: [at(TAG_CLIENT, 5, "Diagnostic")],
    counterpartUses: [],
  },
  {
    nominal: at(TAG_MODEL, 8, "TaggedList"),
    counterpart: at(TAG_ALIASES, 11, "TaggedList"),
    nominalUses: [at(TAG_MODEL, 9, "TaggedList")],
    counterpartUses: [at(TAG_ALIASES, 12, "TaggedList")],
    renameFromCounterpart: true,
  },
  nominalTagPair,
] as const;

const field = at(MODEL, 2);
const end = at(MODEL, 2, "End");
const decoy = at(MODEL, 3);
const foreign = at(FOREIGN, 2);
const box = at(MODEL, 6);
const timeout = at(MODEL, 8, "RemoteListenTimeout");
const timeoutUses = [at(PEER, 11, "RemoteListenTimeout"), at(PEER, 13, "RemoteListenTimeout")];
const alias = at(ALIAS, 3);
const fieldUses = [
  at(PEER, 2, "Label", 2),
  at(PEER, 3),
  at(PEER, 4),
  at(PEER, 7),
  at(CLIENT, 4),
  at(CLIENT, 7),
  at(CLIENT, 8),
  at(CLIENT, 9),
  at(CLIENT, 10),
  at(CLIENT, 11, "Label", 2),
  at(MODEL, 17),
];
const embeddedType = at(MODEL, 2, "Diagnostic");
const embeddedKey = at(PEER, 10, "Diagnostic");
const known = [
  [field, [...fieldUses, alias]],
  [end, []],
  [decoy, [at(PEER, 5)]],
  [foreign, [at(CLIENT, 5), at(CLIENT, 10, "Label", 2), at(CLIENT, 11)]],
  [box, [at(CLIENT, 6)]],
  [timeout, timeoutUses],
  [at(MODEL, 11, "RemoteListenTimeout"), [at(PEER, 12, "RemoteListenTimeout")]],
  [at(PEER, 2), [at(PEER, 2, "Label", 3)]],
  [at(PEER, 6), [at(PEER, 6, "Label", 2)]],
  [at(PEER, 14, "method"), [at(PEER, 14, "method", 3)]],
  [at(PEER, 15, "method"), [at(PEER, 15, "method", 3)]],
  [at(SHADOW, 3), [at(SHADOW, 4), at(SHADOW, 6), at(SHADOW, 6, "Label", 2)]],
  [at(SHADOW, 8), [at(SHADOW, 9), at(SHADOW, 10)]],
  [at(MODEL, 13, "Diagnostics"), [at(CLIENT, 9, "Diagnostics")]],
  [at(TAG_DECOY, 2, "Analyzer"), [at(TAG_DECOY, 6, "Analyzer"), at(TAG_ALIASES, 6, "Analyzer", 2)]],
  [
    embeddedType,
    [
      at(MODEL, 4, "Diagnostic"),
      at(MODEL, 7, "Diagnostic"),
      at(MODEL, 13, "Diagnostic"),
      at(MODEL, 15, "Diagnostic"),
      at(PEER, 2, "Diagnostic"),
      at(PEER, 2, "Diagnostic", 2),
      at(PEER, 3, "Diagnostic"),
      at(PEER, 4, "Diagnostic"),
      at(PEER, 7, "Diagnostic"),
      ...byEngine("an embedded field", [embeddedKey], []),
      at(PEER, 10, "Diagnostic", 2),
      at(CLIENT, 4, "Diagnostic"),
      at(CLIENT, 7, "Diagnostic"),
      at(CLIENT, 8, "Diagnostic"),
      at(CLIENT, 10, "Diagnostic"),
      at(CLIENT, 11, "Diagnostic", 2),
      at(ALIAS, 3, "Diagnostic"),
    ],
  ],
] as const;

export async function expectGoLiteralKeyGoto(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  for (const [definition, uses] of known) {
    for (const use of uses) await expectGoto(fixture, index, use, definition);
  }
  const key = at(PEER, 10, "Diagnostic");
  await expectGoto(
    fixture,
    index,
    key,
    byEngine("an embedded field", at(MODEL, 2, "Diagnostic"), at(MODEL, 7, "Diagnostic")),
  );
  for (const pair of tagPairs) {
    for (const use of pair.nominalUses) {
      const ambiguous = pair === nominalTagPair && use.file === TAG_CLIENT;
      const target = ambiguous
        ? byEngine("a Go name selected under different build conditions", "not_found", pair.nominal)
        : pair.nominal;
      await expectGoto(fixture, index, use, target);
    }
    for (const use of pair.counterpartUses) await expectGoto(fixture, index, use, pair.counterpart);
  }
}

export async function expectGoLiteralKeyReferences(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  for (const [definition, uses] of known) {
    await expectReferences(fixture, index, definition, [definition, ...uses], "complete");
  }
  for (const { nominal, counterpart, nominalUses, counterpartUses } of tagPairs) {
    const sites = [nominal, counterpart, ...nominalUses, ...counterpartUses];
    await expectReferences(fixture, index, nominal, sites, "complete");
    await expectReferences(fixture, index, counterpart, sites, "complete");
  }
  const { nominal, nominalUses, counterpartUses } = tagPairs[0];
  const usages = await findUsageReferences(index, {
    file: fixture.files[nominal.file]!,
    ...placeOf(fixture.sources, nominal),
  });
  if (usages.status !== "ok") throw new Error("Expected uses of the build-tagged type");
  expect(usages.referenceCoverage.state).toBe("complete");
  expect(usages.references.map(({ file, range }) => siteOf(fixture.root, file, range)).sort()).toEqual(
    [...nominalUses, ...counterpartUses]
      .map((use) => {
        const { line, column } = placeOf(fixture.sources, use);
        return `${use.file}:${line}:${column}`;
      })
      .sort(),
  );
}

export async function expectGoLiteralKeyRename(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  const { root } = fixture;
  const snapshot = await snapshotOf(root, index);
  const cases = [
    ...known.map(([origin, uses]) => ({
      origin,
      declarations: [origin],
      // The key of an embedded field is no use of its type, but it has to take the new name of the type.
      uses: RUST_ENGINE && origin === embeddedType ? [...uses, embeddedKey] : uses,
    })),
    ...tagPairs.flatMap((pair) => {
      const { nominal, counterpart, nominalUses, counterpartUses } = pair;
      const group = { declarations: [nominal, counterpart], uses: [...nominalUses, ...counterpartUses] };
      const origins = "renameFromCounterpart" in pair ? [nominal, counterpart] : [nominal];
      return origins.map((origin) => ({ origin, ...group }));
    }),
  ];
  for (const { origin, declarations, uses } of cases) {
    const definition = await findReferences(index, {
      file: fixture.files[origin.file]!,
      ...placeOf(fixture.sources, origin),
    });
    expect(definition.status).toBe("ok");
    if (definition.status !== "ok") continue;
    const renamed = await previewRenameInSnapshot(snapshot, {
      root,
      handle: symbolId(definition.definition),
      newName: "Renamed",
    });
    const sites = [...declarations, ...uses].map((use) => {
      const { line, column } = placeOf(fixture.sources, use);
      return { site: `${use.file}:${line}:${column}`, text: use.token };
    });
    expect(renamed.safe).toBe(!RUST_ENGINE || declarations.length === 1);
    expect(
      renamed.edits.map((edit) => ({
        site: `${edit.file}:${edit.range.start.line}:${edit.range.start.column}`,
        text: edit.oldText,
      })),
    ).toEqual(expect.arrayContaining(sites));
    expect(renamed.edits).toHaveLength(sites.length);
    if (declarations.length > 1) {
      const declarationSites = sites.slice(0, declarations.length).map(({ site }) => site);
      expect(
        renamed.edits
          .filter(({ kind }) => kind === "definition")
          .map((edit) => `${edit.file}:${edit.range.start.line}:${edit.range.start.column}`)
          .sort(),
      ).toEqual(declarationSites.sort());
    }
  }
  const { line, column } = placeOf(fixture.sources, at(TAG_CLIENT, 4, "Visit"));
  expect(
    detailedEdges(root, snapshot.symbolGraph, "calls").filter((edge) => edge.startsWith(`${TAG_CLIENT}:Use ->`)),
  ).toEqual(
    byEngine(
      "a Go name selected under different build conditions",
      [`${TAG_CLIENT}:Use -> ${TAG_MODEL}:Visit @${TAG_CLIENT}:${line}:${column}`],
      [TAG_DECOY, TAG_MODEL].map((file) => `${TAG_CLIENT}:Use -> ${file}:Visit @${TAG_CLIENT}:${line}:${column}`),
    ),
  );
}

export async function expectUnprovenGoLiteralKeys(): Promise<void> {
  const sources = {
    ...GO_LITERAL_KEY_SOURCES,
    "go.mod": "module example.com/literalkeys\n\ngo 1.27\n",
    [DEFINED]: "package model\ntype Alt Diagnostic\nvar Defined = Alt{Label: 12}\n",
    [TYPE_ALIAS]: "package model\ntype DA = Diagnostic\nvar Aliased = DA{Label: 13}\n",
    "model/forwarding.go": "package model\ntype Forwarded = DiagnosticList\n",
    [FORWARD_USE]: 'package client\nimport kit "example.com/literalkeys/model"\nvar F = kit.Forwarded{{Label: 14}}\n',
    [PROMOTION]: [
      "package model",
      "func newApplication() *Application { return &Application{RemoteListenTimeout: 4} }",
      "",
    ].join("\n"),
    [UNKNOWN]: [
      "package client",
      'import kit "example.com/literalkeys/model"',
      'import missing "example.com/outside"',
      "var Deep = [][]kit.Diagnostic{{{Label: 9}}}",
      'var UnknownMap = map[string]missing.Diagnostic{"inner": {Label: 10}}',
      "var Unknown = missing.Diagnostic{Label: 11}",
      "func Value(Label int) missing.Diagnostic { return missing.Diagnostic{Label: Label} }",
      // Go 1.27 permits promotion through the embedded value but not through an implicit pointer dereference.
      "var PointerPromotion = kit.PointerApplication{RemoteListenTimeout: 5}",
      "",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-go-key-unproven-", sources, async (fixture) => {
    const { root } = fixture;
    const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
    const writtenKeys = [at(UNKNOWN, 4), ...[DEFINED, TYPE_ALIAS, FORWARD_USE].map((file) => at(file, 3))];
    const provenKeys = byEngine("a Go method or field reached through a known value", [], writtenKeys);
    const fieldSites = [field, ...fieldUses, alias, ...provenKeys];
    await expectReferences(fixture, index, field, fieldSites, "partial");
    const writtenTarget = byEngine("a Go method or field reached through a known value", "not_found", field);
    for (const key of writtenKeys) await expectGoto(fixture, index, key, writtenTarget);
    for (const line of [5, 6]) await expectGoto(fixture, index, at(UNKNOWN, line), "not_found");
    const value = at(UNKNOWN, 7);
    await expectGoto(fixture, index, at(UNKNOWN, 7, "Label", 2), "not_found");
    await expectReferences(fixture, index, value, [value, at(UNKNOWN, 7, "Label", 3)], "partial");
    const snapshot = await snapshotOf(root, index);
    const result = await findReferences(index, { file: fixture.files[MODEL]!, ...placeOf(sources, field) });
    if (result.status !== "ok") throw new Error("Expected the named struct field");
    const unprovenFiles = byEngine(
      "a Go method or field reached through a known value",
      [UNKNOWN, DEFINED, TYPE_ALIAS, FORWARD_USE],
      [UNKNOWN],
    );
    expect(result.referenceCoverage.affectedFiles).toEqual(
      expect.arrayContaining(unprovenFiles.map((file) => fixture.files[file])),
    );
    const renamed = await previewRenameInSnapshot(snapshot, {
      root,
      handle: symbolId(result.definition),
      newName: "Renamed",
    });
    expect(renamed.safe).toBe(false);
    const sites = (places: readonly Place[]) =>
      places
        .map((site) => {
          const { line, column } = placeOf(sources, site);
          return `${site.file}:${line}:${column}`;
        })
        .sort();
    expect(renamed.edits.map(({ file, range }) => siteOf(root, join(root, file), range)).sort()).toEqual(
      sites(fieldSites),
    );

    const promoted = at(PROMOTION, 2, "RemoteListenTimeout");
    await expectGoto(fixture, index, promoted, byEngine("a promoted key", "not_found", timeout));
    await expectGoto(fixture, index, at(UNKNOWN, 8, "RemoteListenTimeout"), "not_found");
    const timeoutSites = [timeout, ...timeoutUses, ...byEngine("a promoted key", [], [promoted])];
    await expectReferences(fixture, index, timeout, timeoutSites, "partial");
    const refs = await findReferences(index, { file: fixture.files[MODEL]!, ...placeOf(sources, timeout) });
    if (refs.status !== "ok") throw new Error("Expected the embedded Go field");
    expect(refs.referenceCoverage.reasons).toContain(
      byEngine("a promoted key", "strategy_unavailable", "unaccounted_occurrence"),
    );
    const affected = byEngine("a promoted key", [PROMOTION, UNKNOWN], [UNKNOWN]);
    expect(refs.referenceCoverage.affectedFiles).toEqual(
      expect.arrayContaining(affected.map((file) => fixture.files[file])),
    );
    const timeoutRename = await previewRenameInSnapshot(snapshot, {
      root,
      handle: symbolId(refs.definition),
      newName: "ListenTimeout",
    });
    expect(timeoutRename.safe).toBe(false);
    expect(timeoutRename.edits.map(({ file, range }) => siteOf(root, join(root, file), range)).sort()).toEqual(
      sites(timeoutSites),
    );
  });
}

export async function expectGoLiteralKeyCacheTransitions(cache: "memory" | "disk"): Promise<void> {
  await withBatch3Fixture("cg-go-key-warm-", GO_LITERAL_KEY_SOURCES, async ({ root, files, sources }) => {
    const options = { cache, threads: 1, logLevel: "silent" } as const;
    const file = files[ALIAS]!;
    const original = sources[ALIAS]!;
    const aliases = [field, end, decoy];
    const asSite = ({ file: name, line, token, nth }: Place): Site => ({
      file: name,
      line: line!,
      token,
      ...(nth ? { occurrence: nth } : {}),
    });
    const atLocation = (place: Place): string => {
      const { line, column } = placeOf(sources, place);
      return siteOf(root, files[place.file]!, { start: { line, column }, end: { line, column } });
    };
    const check = async (owner: Place | "unproven" | undefined, source = original, key = "Label") => {
      const collect = async (index: ProjectIndex) =>
        probeAnswers(root, await snapshotOf(root, index), {
          uses: owner ? [asSite({ ...alias, token: key })] : [],
          declarations: aliases.map(asSite),
          rename: true,
          newName: "Renamed",
        });
      const warm = await collect(await buildProjectIndexIncremental(root, options));
      const cold = await collect(await buildProjectIndex(root, { ...options, cache: "off" }));
      expect(warm).toEqual(cold);
      if (cache === "disk") {
        closeDiskCacheDatabase(root, options);
        expect(await collect(await buildProjectIndex(root, options))).toEqual(cold);
      }
      if (owner) expect(warm.gotos).toEqual([owner === "unproven" ? "not_found" : atLocation(owner)]);
      for (const [i, declaration] of aliases.entries()) {
        const refs = warm.references[i];
        const edits = warm.renames[i];
        const sites = [atLocation(declaration)];
        if (declaration === field) {
          for (const use of fieldUses) sites.push(atLocation(use));
        } else if (declaration === decoy) {
          sites.push(atLocation(at(PEER, 5)));
        }
        if (declaration === owner) {
          const { line, column } = placeOf({ [ALIAS]: source }, { ...alias, token: key });
          sites.push(`${ALIAS}:${line}:${column}`);
        }
        const partial = owner === "unproven" && declaration.token === key;
        expect(refs).toMatchObject({ coverage: partial ? "partial" : "complete", sites: sites.sort() });
        expect(edits).toEqual({ safe: !partial, sites });
      }
    };
    try {
      const collection = join(root, "model/rolling.go");
      const useCollection = original.replace("kit.Diagnostic{Label: 8}", "kit.Rolling{{Label: 8}}");
      const diagnostic = "package model\ntype Rolling = []Diagnostic\n";
      const decoys = "package model\ntype Rolling = []Decoy\n";
      await writeFile(file, useCollection);
      await check("unproven", useCollection);
      await writeFile(collection, diagnostic);
      await check(field, useCollection);
      await writeFile(collection, decoys);
      await check(decoy, useCollection);
      await rm(collection);
      await check("unproven", useCollection);
      await writeFile(collection, diagnostic);
      await check(field, useCollection);
      await rm(collection);
      await writeFile(file, original);
      await check(field);
      const edited = original.replace("Label:", "End:");
      await writeFile(file, edited);
      await check(end, edited, "End");
      const retargeted = original.replace("kit.Diagnostic{Label: 8}", "[]kit.Decoy{{Label: 8}}");
      await writeFile(file, retargeted);
      await check(decoy, retargeted);
      await rename(file, `${file}.moved`);
      await check(undefined);
      await rename(`${file}.moved`, file);
      await check(decoy, retargeted);
      await rm(file);
      await check(undefined);
      await writeFile(file, original);
      await check(field);
    } finally {
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
    }
  });
}

const tagSources = {
  "go.mod": GO_LITERAL_KEY_SOURCES["go.mod"],
  [TAG_MODEL]: GO_LITERAL_KEY_SOURCES[TAG_MODEL],
  [TAG_ALIASES]: GO_LITERAL_KEY_SOURCES[TAG_ALIASES],
  [TAG_PEER]: GO_LITERAL_KEY_SOURCES[TAG_PEER],
  [TAG_DECOY]: GO_LITERAL_KEY_SOURCES[TAG_DECOY],
  [TAG_CLIENT]: GO_LITERAL_KEY_SOURCES[TAG_CLIENT],
};

export async function expectUnprovenGoBuildTagCounterparts(): Promise<void> {
  const { [TAG_MODEL]: modelSource, ...sources } = tagSources;
  for (const [constraint, outcome, file = TAG_MODEL] of [
    ["//go:build !go1.28 && windows", "separate"],
    ["//go:build !go1.28 || !go1.28", "paired"],
    ["//go:build (!go1.28)", "paired"],
    ["//go:build !!go1.28", "neither"],
    ["", "both-in-some", "tags/types_windows.go"],
    ["", "nominal-only"],
    ["//go:build !go1.28\n// +build !go1.28", "paired"],
    ["//go:build !go1.28\n//go:build windows", "neither"],
    ["//go:build go1.28", "neither"],
  ] as const) {
    const contents = { ...sources, [file]: modelSource.replace("//go:build !go1.28", constraint) };
    await withBatch3Fixture("cg-go-tag-unproven-", contents, async (fixture) => {
      const { root } = fixture;
      const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
      const snapshot = await snapshotOf(root, index);
      const paired = outcome === "paired";
      const coverage = byEngine(
        "a Go name selected under different build conditions",
        "partial",
        paired || outcome === "separate" ? "complete" : "partial",
      );
      for (const { nominal, counterpart, nominalUses, counterpartUses } of [tagPairs[0], nominalTagPair]) {
        const declared = { file, token: nominal.token };
        const linesAdded = constraint.includes("\n") ? 1 : 0;
        const nominalLocal = nominalUses
          .filter((site) => site.file === TAG_MODEL)
          .map((site) => ({ ...site, file, line: site.line! + linesAdded }));
        const shared = nominalUses.filter((site) => site.file !== TAG_MODEL);
        const altSites = [counterpart, ...counterpartUses];
        const ownSites = [declared, ...nominalLocal];
        for (const [declaration, local, isNominal] of [
          [declared, ownSites, true],
          [counterpart, altSites, false],
        ] as const) {
          const controlHasShared = isNominal === (nominal.token === "Analyzer");
          const hasShared =
            outcome === "separate" || outcome === "both-in-some" || (isNominal && outcome === "nominal-only");
          const sites = byEngine(
            "a Go name selected under different build conditions",
            controlHasShared ? [...local, ...shared] : local,
            paired ? [...ownSites, ...altSites, ...shared] : [...local, ...(hasShared ? shared : [])],
          );
          const refs = await findReferences(index, {
            file: fixture.files[declaration.file]!,
            ...placeOf(contents, declaration),
          });
          if (refs.status !== "ok") throw new Error("Expected the build-specific type declaration");
          const label = `${constraint || file}, ${declaration.file}:${declaration.token}`;
          const expected = sites
            .map((site) => {
              const { line, column } = placeOf(contents, site);
              return `${site.file}:${line}:${column}`;
            })
            .sort();
          expect(refs.referenceCoverage.state, label).toBe(coverage);
          expect(refs.references.map(({ file, range }) => siteOf(root, file, range)).sort(), label).toEqual(expected);
          const preview = await previewRenameInSnapshot(snapshot, {
            root,
            handle: symbolId(refs.definition),
            newName: "Validator",
          });
          expect(preview.safe, label).toBe(false);
          expect(preview.edits.map(({ file, range }) => siteOf(root, join(root, file), range)).sort(), label).toEqual(
            expected,
          );
        }
        if (outcome === "neither") {
          const target =
            nominal.token === "Analyzer"
              ? byEngine("a Go name selected under different build conditions", declared, "not_found")
              : "not_found";
          await expectGoto(fixture, index, shared[0]!, target);
        }
      }
    });
  }
}

export async function expectGoBuildTagCacheTransitions(cache: "memory" | "disk"): Promise<void> {
  await withBatch3Fixture("cg-go-build-tag-warm-", tagSources, async ({ root, files }) => {
    const options = { cache, threads: 1, logLevel: "silent" } as const;
    const nominals: Site[] = [
      { file: TAG_MODEL, line: 8, token: "TaggedList" },
      { file: TAG_MODEL, line: 10, token: "TaggedStruct" },
    ];
    const counterparts: Site[] = [
      { file: TAG_ALIASES, line: 11, token: "TaggedList" },
      { file: TAG_ALIASES, line: 13, token: "TaggedStruct" },
    ];
    const file = files[TAG_ALIASES]!;
    const original = tagSources[TAG_ALIASES];
    const check = async (state: "complete" | "partial", hasCounterparts = true) => {
      const declarations = hasCounterparts ? [...nominals, ...counterparts] : nominals;
      const collect = async (index: ProjectIndex) =>
        probeAnswers(root, await snapshotOf(root, index), {
          uses: [],
          declarations,
          rename: true,
          newName: "Validator",
          detail: true,
        });
      const warm = await collect(await buildProjectIndexIncremental(root, options));
      const cold = await collect(await buildProjectIndex(root, { ...options, cache: "off" }));
      expect(warm).toEqual(cold);
      if (cache === "disk") {
        closeDiskCacheDatabase(root, options);
        expect(await collect(await buildProjectIndex(root, options))).toEqual(cold);
      }
      const coverage = byEngine("a Go name selected under different build conditions", state, "complete");
      expect(warm.references).toMatchObject(declarations.map(() => ({ coverage })));
      expect(warm.renames).toMatchObject(
        declarations.map(({ token }) => ({
          safe: byEngine(
            "a Go name selected under different build conditions",
            state === "complete",
            !hasCounterparts || (state === "partial" && token === "TaggedList"),
          ),
        })),
      );
    };
    try {
      await check("complete");
      await writeFile(file, original.replace("go1.28", "go1.29"));
      await check("partial");
      await rename(file, `${file}.moved`);
      await check("complete", false);
      await rename(`${file}.moved`, file);
      await check("partial");
      await rm(file);
      await check("complete", false);
      await writeFile(file, original);
      await check("complete");
    } finally {
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
    }
  });
}
