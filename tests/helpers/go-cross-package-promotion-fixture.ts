import { rename, rm, writeFile } from "node:fs/promises";
import { expect, vi } from "vitest";
import { previewRenameInSnapshot } from "../../src/agent/rename-preview.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
  symbolId,
  type ProjectIndex,
} from "../../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import { loadBinding } from "../../src/native/runtime.js";
import {
  expectGoto,
  expectReferences,
  placeOf,
  withBatch3Fixture,
  type Batch3Fixture,
} from "./csharp-java-batch3-fixture.js";
import { detailedEdges, probeAnswers, snapshotOf } from "./warm-builds.js";

const BASE = "base/inner.go";
const WRAPPER = "outer/wrapper.go";
const CLIENT = "client/use.go";
const DECOY = "decoy/inner.go";
const MID = "mid/mid.go";
const FAR = "far/far.go";
const baseField = { file: BASE, line: 2, token: "X" };
const decoyField = { ...baseField, file: DECOY };
const decoyUse = { ...decoyField, line: 3 };
const selector = { file: CLIENT, line: 3, token: "X" };
const key = { ...selector, line: 4 };
const selectorSource = "func Select(v outer.Outer) int { return v.X }";

export const GO_CROSS_PACKAGE_PROMOTION_SOURCES = {
  "go.mod": "module example.com/promotion\n\ngo 1.27\n",
  [BASE]: "package base\ntype Inner struct{ X int }\n",
  // Imports can name a package file other than the one that declares the embedding type.
  "outer/a.go": "package outer\n",
  [WRAPPER]: 'package outer\nimport b "example.com/promotion/base"\ntype Outer struct{ b.Inner }\n',
  [CLIENT]: [
    "package client",
    'import "example.com/promotion/outer"',
    selectorSource,
    "var Literal = outer.Outer{X: 1}",
    "",
  ].join("\n"),
  [DECOY]: "package decoy\ntype Inner struct{ X int }\nfunc Select(v Inner) int { return v.X }\n",
};

export async function expectGoCrossPackagePromotionGoto(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  await expectGoto(fixture, index, selector, baseField);
  // Go 1.27 accepts the promoted key, but navigation proves only direct fields.
  await expectGoto(fixture, index, key, "not_found");
  await expectGoto(fixture, index, decoyUse, decoyField);
}

export async function expectGoCrossPackagePromotionReferences(
  fixture: Batch3Fixture,
  index: ProjectIndex,
): Promise<void> {
  await expectReferences(fixture, index, decoyField, [decoyField, decoyUse], key);
  await expectBasePromotionCoverage(fixture, index, CLIENT);
}

async function expectBasePromotionCoverage(fixture: Batch3Fixture, index: ProjectIndex, affected?: string) {
  const { line, column } = placeOf(fixture.sources, baseField);
  const answer = await findReferences(index, { file: fixture.files[BASE]!, line, column });
  if (answer.status !== "ok") throw new Error("Expected the original Go field");
  expect(answer.references.map(({ file, range }) => [file, range.start.line, range.start.column])).toEqual([
    [fixture.files[BASE], line, column],
  ]);
  if (!affected) {
    expect(answer.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
    return answer.definition;
  }
  expect(answer.referenceCoverage).toEqual({
    scope: "indexed_candidates",
    state: "partial",
    reasons: ["strategy_unavailable"],
    affectedFiles: [fixture.files[affected]],
  });
  return answer.definition;
}

export async function expectGoCrossPackagePromotionBoundaries(): Promise<void> {
  const { [CLIENT]: directClient, ...noClient } = GO_CROSS_PACKAGE_PROMOTION_SOURCES;
  const selectorOnly = { ...noClient, [CLIENT]: directClient.replace("var Literal = outer.Outer{X: 1}\n", "") };
  const wrapper = noClient[WRAPPER];
  const forwarded = (
    [
      ["alias", "type Alias = b.Inner", "func Select(v outer.Alias) int { return v.X }"],
      [
        "result",
        "func Make() (v *b.Inner, err error) { return }",
        "func Select() int { v, _ := outer.Make(); return v.X }",
      ],
      ["variable", "var Value *b.Inner", "func Select() int { return outer.Value.X }"],
    ] as const
  ).map(([name, declaration, use]) => ({
    name,
    sources: {
      ...selectorOnly,
      [WRAPPER]: wrapper.replace("type Outer struct{ b.Inner }", declaration),
      [CLIENT]: selectorOnly[CLIENT].replace(selectorSource, use),
    },
    affected: CLIENT,
    selectsField: true,
  }));
  const cases = [
    { name: "no-importer", sources: noClient },
    {
      name: "transitive",
      sources: {
        ...noClient,
        [MID]: 'package mid\nimport "example.com/promotion/outer"\ntype Mid struct{ outer.Outer }\n',
        [FAR]: 'package far\nimport "example.com/promotion/mid"\nfunc Select(v mid.Mid) int { return v.X }\n',
      },
      affected: MID,
    },
    {
      name: "pointer",
      sources: { ...selectorOnly, [WRAPPER]: wrapper.replace("b.Inner", "*b.Inner") },
      affected: CLIENT,
    },
    {
      name: "generic",
      sources: {
        ...selectorOnly,
        [BASE]: "package base\ntype Inner[T any] struct{ X int }\n",
        [WRAPPER]: wrapper.replace("b.Inner", "b.Inner[int]"),
      },
      affected: CLIENT,
    },
    ...forwarded,
  ];
  for (const entry of cases) {
    const { name, sources, affected } = entry;
    await withBatch3Fixture(`cg-go-promotion-${name}-`, sources, async (fixture) => {
      const { root } = fixture;
      const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
      if ("selectsField" in entry) await expectGoto(fixture, index, selector, baseField);
      const definition = await expectBasePromotionCoverage(fixture, index, affected);
      const snapshot = await snapshotOf(root, index);
      const preview = await previewRenameInSnapshot(snapshot, { root, handle: symbolId(definition), newName: "Depth" });
      expect(preview.safe, name).toBe(!affected);
      const { line, column } = placeOf(sources, baseField);
      expect(preview.edits.map(({ file, range }) => [file, range.start.line, range.start.column])).toEqual([
        [BASE, line, column],
      ]);
      expect(preview.unsafeSites.map(({ reason }) => reason)).toEqual(affected ? ["unresolved_reference"] : []);
    });
  }
}

export async function expectGoFieldSkipsOwnerOnlyImporters(): Promise<void> {
  const direct = "direct/use.go";
  const sources = {
    "go.mod": GO_CROSS_PACKAGE_PROMOTION_SOURCES["go.mod"],
    [BASE]: GO_CROSS_PACKAGE_PROMOTION_SOURCES[BASE],
    [direct]: [
      "package direct",
      'import "example.com/promotion/base"',
      "func Read(v base.Inner) int { return v.X }",
      "type Defined base.Inner",
      "var literal = Defined{X: 1}",
      "",
    ].join("\n"),
    ...Object.fromEntries(
      Array.from({ length: 12 }, (_, n) => [
        `importer${n}/use.go`,
        `package importer${n}\nimport "example.com/promotion/base"\ntype Holder struct{ Named base.Inner }\n`,
      ]),
    ),
  };
  await withBatch3Fixture("cg-go-field-importer-work-", sources, async (fixture) => {
    const index = await buildProjectIndex(fixture.root, { cache: "off", threads: 1, logLevel: "silent" });
    const runtime = loadBinding();
    if (!runtime.loaded || !runtime.binding.parseSyntaxTree) throw new Error("Expected native Go parser");
    const parse = vi.spyOn(runtime.binding, "parseSyntaxTree");
    try {
      await expectReferences(fixture, index, baseField, [baseField, { file: direct, line: 3, token: "X" }], "partial");
      expect(parse.mock.calls.map(([source]) => source).sort()).toEqual([sources[BASE], sources[direct]].sort());
    } finally {
      parse.mockRestore();
    }
  });
}

async function promotionAnswers(root: string, index: ProjectIndex) {
  const snapshot = await snapshotOf(root, index);
  const answers = await probeAnswers(root, snapshot, {
    uses: [selector, key, decoyUse],
    declarations: [baseField, decoyField],
    rename: true,
    newName: "Depth",
    detail: true,
  });
  const embeds = detailedEdges(root, snapshot.symbolGraph, "implements").filter((edge) =>
    edge.startsWith(`${WRAPPER}:Outer ->`),
  );
  return { ...answers, embeds };
}

export async function expectGoCrossPackagePromotionRename(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  const answers = await promotionAnswers(fixture.root, index);
  expect(answers.renames).toEqual([
    { safe: false, sites: [`${BASE}:2:20`], warnings: [`unresolved_reference:${BASE}:2:20`] },
    { safe: false, sites: [`${DECOY}:2:20`, `${DECOY}:3:37`], warnings: [`unaccounted_occurrence:${CLIENT}:4:27`] },
  ]);
  expect(answers.embeds).toEqual([`${WRAPPER}:Outer -> ${BASE}:Inner @${WRAPPER}:3:20`]);
}

export async function expectGoCrossPackagePromotionCacheTransitions(cache: "memory" | "disk"): Promise<void> {
  await withBatch3Fixture("cg-go-qualified-promotion-warm-", GO_CROSS_PACKAGE_PROMOTION_SOURCES, async (fixture) => {
    const { root, files } = fixture;
    const options = { cache, threads: 1, logLevel: "silent" } as const;
    const wrapper = files[WRAPPER]!;
    const original = GO_CROSS_PACKAGE_PROMOTION_SOURCES[WRAPPER];
    const check = async (
      base: "complete" | "partial",
      decoy: "complete" | "partial",
      embeds: string[],
      doubt?: string,
    ) => {
      const warm = await promotionAnswers(root, await buildProjectIndexIncremental(root, options));
      const cold = await promotionAnswers(root, await buildProjectIndex(root, { ...options, cache: "off" }));
      expect(warm).toEqual(cold);
      if (cache === "disk") {
        closeDiskCacheDatabase(root, options);
        expect(await promotionAnswers(root, await buildProjectIndex(root, options))).toEqual(cold);
      }
      const expected = ([base, decoy] as const).map((coverage, i) => {
        const sites = i ? [`${DECOY}:2:20`, `${DECOY}:3:37`] : [`${BASE}:2:20`];
        return doubt && coverage === "complete"
          ? { coverage: "partial", sites, unaccountedOccurrence: doubt }
          : { coverage, sites };
      });
      expect(warm.references).toEqual(expected);
      expect(warm.renames).toEqual(
        expected.map(({ coverage, sites, unaccountedOccurrence }) => ({
          safe: coverage === "complete",
          sites,
          warnings:
            coverage === "complete"
              ? []
              : [
                  unaccountedOccurrence
                    ? `unaccounted_occurrence:${unaccountedOccurrence}`
                    : `unresolved_reference:${sites[0]}`,
                ],
        })),
      );
      expect(warm.embeds).toEqual(embeds);
    };
    const baseEmbed = [`${WRAPPER}:Outer -> ${BASE}:Inner @${WRAPPER}:3:20`];
    const decoyEmbed = [`${WRAPPER}:Outer -> ${DECOY}:Inner @${WRAPPER}:3:20`];
    try {
      await check("partial", "complete", baseEmbed, `${CLIENT}:4:27`);
      await writeFile(wrapper, original.replace("{ b.Inner }", "{ Named b.Inner; X int }"));
      await check("complete", "complete", []);
      await writeFile(wrapper, original.replace("promotion/base", "promotion/decoy"));
      await check("complete", "partial", decoyEmbed, `${CLIENT}:4:27`);
      const moved = `${wrapper}.moved`;
      await rename(wrapper, moved);
      await check("complete", "complete", [], `${CLIENT}:3:43`);
      await rename(moved, wrapper);
      await check("complete", "partial", decoyEmbed, `${CLIENT}:4:27`);
      await rm(wrapper);
      await check("complete", "complete", [], `${CLIENT}:3:43`);
      await writeFile(wrapper, original);
      await check("partial", "complete", baseEmbed, `${CLIENT}:4:27`);
    } finally {
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
    }
  });
}
