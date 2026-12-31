import fsp from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { buildProjectIndexIncremental } from "../src/index.js";
import { expectGoto, expectReferences, withBatch3Fixture } from "./helpers/csharp-java-batch3-fixture.js";
import { markedSource } from "./helpers/marked-source.js";
import { placeKeys } from "./helpers/rename-edits.js";
import { coldSnapshot, probeAnswers, snapshotOf } from "./helpers/warm-builds.js";

const PLAIN = [
  "    def __init__(self, name=None):",
  "        if name is not None:",
  "            self.value = name  # write",
];
const EARLY_RETURN = [
  "    def __init__(self, name=None):",
  "        if name is None:",
  "            return",
  "        self.value = name  # write",
];
const EARLY_RAISE = [
  "    def __init__(self, name=None):",
  "        if name is None:",
  "            raise ValueError()",
  "        self.value = name  # write",
];
const EARLY_YIELD = [
  "    def __init__(self, name=None):",
  "        if name is None:",
  "            yield None",
  "        self.value = name  # write",
];
const ALWAYS = ["    def __init__(self, name=None):", "        self.value = name  # write"];
const LATER_METHOD = ["    def set_value(self, name):", "        self.value = name  # write"];
const NESTED_WRITE = [
  "    class Nested:",
  "        def __init__(self, name=None):",
  "            if name is not None:",
  "                self.value = name  # nested write",
];

const cases = [
  { name: "conditional initializer", body: PLAIN, declaration: true },
  { name: "initializer with an early return", body: EARLY_RETURN, declaration: true },
  { name: "initializer with an early raise", body: EARLY_RAISE, declaration: true },
  { name: "initializer with an early yield", body: EARLY_YIELD, declaration: true },
  { name: "write in another method", body: LATER_METHOD, declaration: true },
  { name: "unconditional initializer", body: ALWAYS, declaration: true },
  { name: "decorated unconditional initializer", body: ["    @preserve", ...ALWAYS], declaration: true },
  { name: "default beside a nested class write", body: NESTED_WRITE, declaration: true },
  { name: "class default only", body: [], declaration: true },
  { name: "instance write only", body: PLAIN, declaration: false },
] as const;

function attributeFixture(body: readonly string[], declaration: boolean) {
  return markedSource("models.py", [
    "def preserve(init): return init",
    "",
    "class Example:",
    declaration ? "    value = None  # default" : "    pass",
    ...body,
    "",
    "instance = Example()",
    "instance.value  # instance read",
    ...(declaration ? ["Example.value  # class read"] : []),
    "",
    "class OtherDefault:",
    "    value = None  # unrelated default",
    "class OtherWrite:",
    ...ALWAYS,
    "",
  ]);
}

describe("Python class attribute defaults", () => {
  it.each(cases)(
    "takes the default and every write through self for one attribute: $name",
    async ({ body, declaration }) => {
      const source = attributeFixture(body, declaration);
      const sources = { [source.name]: source.text };
      await withBatch3Fixture("cg-python-default-", sources, async (fixture) => {
        const snapshot = await coldSnapshot(fixture.root);
        const hasWrite = body.some((line: string) => line.endsWith("# write"));
        const declared = [...(declaration ? ["# default"] : []), ...(hasWrite ? ["# write"] : [])];
        const reads = ["# instance read", ...(declaration ? ["# class read"] : [])];
        const sites = [...declared, ...reads].map((marker) => source.at("value", marker));
        // The first place that gives the class the name stands for all of them.
        for (const site of sites) await expectGoto(fixture, snapshot.index, site, sites[0]!);
        for (const site of sites) await expectReferences(fixture, snapshot.index, site, sites, "complete");
        const answers = await probeAnswers(fixture.root, snapshot, {
          uses: [],
          declarations: declared.map((marker) => source.site("value", marker)),
          rename: true,
        });
        expect(answers.renames).toEqual(declared.map(() => ({ safe: true, sites: placeKeys(sources, sites) })));
      });
    },
  );

  it.each(["memory", "disk"] as const)(
    "agrees with cold builds after adding and removing the default (%s)",
    async (cache) => {
      const initial = attributeFixture(PLAIN, false);
      await withBatch3Fixture("cg-python-default-warm-", { [initial.name]: initial.text }, async ({ root, files }) => {
        const options = { cache, cacheDir: path.join(root, ".codegraph"), threads: 1, logLevel: "silent" } as const;
        try {
          for (const declaration of [false, true, false]) {
            const source = attributeFixture(PLAIN, declaration);
            await fsp.writeFile(files[initial.name]!, source.text);
            const probe = {
              uses: [source.site("value", "# instance read")],
              declarations: [source.site("value", "# write")],
              rename: true,
            };
            const cold = await probeAnswers(root, await coldSnapshot(root), probe);
            const markers = ["# write", "# instance read", ...(declaration ? ["# default", "# class read"] : [])];
            const sites = placeKeys(
              { [source.name]: source.text },
              markers.map((marker) => source.at("value", marker)),
            );
            expect(cold.references[0]).toEqual({ coverage: "complete", sites });
            expect(cold.renames[0]).toEqual({ safe: true, sites });
            const warm = await buildProjectIndexIncremental(root, options);
            expect(await probeAnswers(root, await snapshotOf(root, warm), probe)).toEqual(cold);
            if (cache === "disk") {
              closeDiskCacheDatabase(root, options);
              clearMemoryCache();
              const reopened = await buildProjectIndexIncremental(root, options);
              expect(await probeAnswers(root, await snapshotOf(root, reopened), probe)).toEqual(cold);
            }
          }
        } finally {
          closeDiskCacheDatabase(root, options);
        }
      });
    },
  );
});
