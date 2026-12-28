import fsp from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { buildProjectIndexIncremental } from "../src/index.js";
import { expectGoto, expectReferences, withBatch3Fixture } from "./helpers/csharp-java-batch3-fixture.js";
import { markedSource } from "./helpers/marked-source.js";
import { placeKeys } from "./helpers/rename-edits.js";
import { coldSnapshot, probeAnswers, snapshotOf } from "./helpers/warm-builds.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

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
  { name: "conditional initializer", body: PLAIN, declaration: true, safe: false },
  { name: "initializer with an early return", body: EARLY_RETURN, declaration: true, safe: false },
  { name: "initializer with an early raise", body: EARLY_RAISE, declaration: true, safe: false },
  { name: "initializer with an early yield", body: EARLY_YIELD, declaration: true, safe: false },
  { name: "write in another method", body: LATER_METHOD, declaration: true, safe: false },
  { name: "unconditional initializer", body: ALWAYS, declaration: true, safe: true },
  { name: "decorated unconditional initializer", body: ["    @preserve", ...ALWAYS], declaration: true, safe: true },
  { name: "default beside a nested class write", body: NESTED_WRITE, declaration: true, safe: true },
  { name: "class default only", body: [], declaration: true, safe: true },
  { name: "instance write only", body: PLAIN, declaration: false, safe: true },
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
  it.each(cases)("reports appropriate coverage and rename safety for $name", async ({ body, declaration, safe }) => {
    useTypeScriptEngine(
      "a Python variable that several places write",
      /conditional initializer|initializer with an early return|initializer with an early raise|initializer with an early yield|write in another method|unconditional initializer|decorated unconditional initializer/,
    );
    const source = attributeFixture(body, declaration);
    const sources = { [source.name]: source.text };
    await withBatch3Fixture("cg-python-default-", sources, async (fixture) => {
      const snapshot = await coldSnapshot(fixture.root);
      const instanceRead = source.at("value", "# instance read");
      const classRead = declaration ? source.at("value", "# class read") : undefined;
      const defaultName = declaration ? source.at("value", "# default") : undefined;
      const hasWrite = body.some((line: string) => line.endsWith("# write"));
      const write = hasWrite ? source.at("value", "# write") : undefined;
      const readTarget = write ?? defaultName!;
      await expectGoto(fixture, snapshot.index, instanceRead, readTarget);
      if (classRead && defaultName) await expectGoto(fixture, snapshot.index, classRead, defaultName);
      const expectedEdits = [];
      if (defaultName && classRead) {
        const sites = [defaultName, classRead, ...(write ? [] : [instanceRead])];
        await expectReferences(fixture, snapshot.index, defaultName, sites, safe ? "complete" : "partial");
        expectedEdits.push({ safe, sites: placeKeys(sources, sites) });
      }
      if (write) {
        const sites = [write, instanceRead];
        await expectReferences(fixture, snapshot.index, write, sites, safe ? "complete" : "partial");
        expectedEdits.push({ safe, sites: placeKeys(sources, sites) });
      }
      const answers = await probeAnswers(fixture.root, snapshot, {
        uses: [],
        declarations: [
          ...(declaration ? [source.site("value", "# default")] : []),
          ...(hasWrite ? [source.site("value", "# write")] : []),
        ],
        rename: true,
      });
      expect(answers.renames).toEqual(expectedEdits);
    });
  });

  it.each(["memory", "disk"] as const)(
    "agrees with cold builds after adding and removing the default (%s)",
    async (cache) => {
      useTypeScriptEngine("a Python variable that several places write");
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
            expect(cold.references[0]).toMatchObject({ coverage: declaration ? "partial" : "complete" });
            expect(cold.renames[0]).toMatchObject({ safe: !declaration });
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
