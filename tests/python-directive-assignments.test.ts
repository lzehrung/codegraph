import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defNodeId } from "../src/graphs/symbol-graph.js";
import { buildProjectIndex, buildProjectIndexIncremental, findReferences, type ProjectIndex } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import {
  expectGoto,
  expectReferences,
  placeOf,
  withBatch3Fixture,
  type Batch3Fixture,
  type Place,
  type Sources,
} from "./helpers/csharp-java-batch3-fixture.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { markedSource, type MarkedSource } from "./helpers/marked-source.js";
import { editKeys, placeKeys, previewRenameAt } from "./helpers/rename-edits.js";
import {
  WARM_BUILDS,
  detailedEdges,
  moveFile,
  probeAnswers,
  siteOf,
  snapshotOf,
  warmMatchingCold,
  writeFiles,
  type WarmBuild,
} from "./helpers/warm-builds.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  clearMemoryCache();
  await roots.cleanup();
});

const FILE = "bindings.py";
const SETTINGS = { threads: 1, logLevel: "silent" } as const;
const ASSIGNMENT = ["count = wrap(count)"];
const FORMS = [
  { name: "assignment", body: ASSIGNMENT },
  { name: "augmented assignment", body: ["count = callback", "count += delta"] },
  { name: "tuple unpacking", body: ["head, count = callbacks"] },
  { name: "nested tuple unpacking", body: ["(head, (count, tail)) = callbacks"] },
  { name: "list unpacking", body: ["count = callback", "[head, count] = callbacks"] },
  { name: "with alias", body: ["with ctx as count:", "    count()"] },
  { name: "except alias", body: ["try:", "    run()", "except Error as count:", "    return count"] },
  { name: "walrus", body: ["if (count := callback):", "    count()"] },
  { name: "comprehension walrus", body: ["[(count := item) for item in callbacks]"] },
  { name: "del", body: ["count = callback", "if discard:", "    del count", "    return None"] },
];

const MODULE_WRITER = markedSource(FILE, [
  "hook = int  # module declaration",
  "",
  "def setup(callback):",
  "    global hook  # directive",
  "    hook = callback  # write",
  "",
  "def read():",
  "    return hook()  # writer call",
  "",
]);
const MODULE_READER = markedSource("reader.py", [
  "from bindings import hook  # named import",
  "import bindings",
  "",
  "named = hook()  # named call",
  "member = bindings.hook()  # member call",
  "",
]);
const MODULE_WRITER_SOURCES = { [FILE]: MODULE_WRITER.text, [MODULE_READER.name]: MODULE_READER.text };
const MODULE_WARM_BUILDS: readonly WarmBuild[] = [
  ...WARM_BUILDS,
  {
    name: "reopened disk update",
    async build(root, report) {
      closeDiskCacheDatabase(root);
      clearMemoryCache();
      return buildProjectIndexIncremental(root, { ...SETTINGS, cache: "disk", report });
    },
  },
];

/** A single module binding, a closure binding of the same name, and a separate unlisted local. */
function writers(body: readonly string[]): MarkedSource {
  const args = "callback, callbacks, ctx, delta, discard, run, wrap";
  const writer = (directive: "global" | "nonlocal") => [
    `    def ${directive}_writer(${args}):`,
    `        ${directive} count  # ${directive} directive`,
    ...body.map((line, index) => `        ${line}  # ${directive} site ${index}:`),
    `        return count()  # ${directive} call`,
  ];
  return markedSource(FILE, [
    "count = int  # module declaration",
    "",
    "def outer(callback):",
    "    count = callback  # closure declaration",
    ...writer("global"),
    ...writer("nonlocal"),
    "    return global_writer, nonlocal_writer",
    "",
    "def decoy(callback):",
    "    count = callback  # local declaration",
    "    return count()  # local call",
    "",
  ]);
}

function writerSites(source: MarkedSource, body: readonly string[], directive: "global" | "nonlocal"): Place[] {
  return [
    source.at("count", `# ${directive} directive`),
    ...body.flatMap((line, index) =>
      Array.from(line.matchAll(/\bcount\b/gu), (_, nth) =>
        source.at("count", `# ${directive} site ${index}:`, nth + 1),
      ),
    ),
    source.at("count", `# ${directive} call`),
  ];
}

async function expectWriterAnswers(
  fixture: Batch3Fixture,
  index: ProjectIndex,
  source: MarkedSource,
  body: readonly string[],
): Promise<void> {
  const groups = [
    { owner: source.at("count", "# module declaration"), sites: writerSites(source, body, "global") },
    { owner: source.at("count", "# closure declaration"), sites: writerSites(source, body, "nonlocal") },
    { owner: source.at("count", "# local declaration"), sites: [source.at("count", "# local call")] },
  ];
  const snapshot = await snapshotOf(fixture.root, index);
  const { symbolGraph } = snapshot;
  const lines = source.text.split("\n");
  const ids: string[] = [];
  const expectedCalls: string[] = [];
  for (const { owner, sites } of groups) {
    const expected = [owner, ...sites];
    for (const site of sites) await expectGoto(fixture, index, site, owner);
    await expectReferences(fixture, index, owner, expected, "complete");
    const preview = await previewRenameAt(fixture, index, snapshot, sites.at(-1)!);
    expect(preview.safe).toBe(true);
    expect(editKeys(fixture, preview)).toEqual(placeKeys(fixture.sources, expected));

    const result = await findReferences(index, { file: fixture.files[FILE]!, ...placeOf(fixture.sources, owner) });
    if (result.status !== "ok") throw new Error("Missing the variable's graph target");
    const id = defNodeId(result.definition);
    ids.push(id);
    const callSites = sites.filter((site) => lines[site.line! - 1]!.includes("count()"));
    for (const site of callSites) {
      const { line, column } = placeOf(fixture.sources, site);
      expectedCalls.push(`${line}:${column} -> ${id}`);
    }
  }
  const countNodes = [...symbolGraph.nodes.values()].filter((node) => node.name === "count");
  expect(countNodes.map(({ id }) => id).sort()).toEqual(ids.sort());
  const countIds = new Set(ids);
  const actualCalls = symbolGraph.edges.flatMap((edge) => {
    if (edge.label !== "calls" || !edge.site || !countIds.has(edge.to)) return [];
    const { line, column } = edge.site.range.start;
    return [`${line}:${column} -> ${edge.to}`];
  });
  expect(actualCalls.sort()).toEqual(expectedCalls.sort());
}

async function inEveryIndexMode(
  sources: Sources,
  check: (fixture: Batch3Fixture, index: ProjectIndex) => Promise<void>,
): Promise<void> {
  await withBatch3Fixture("cg-py-directive-writes-", sources, async (fixture) => {
    const disk = { ...SETTINGS, cache: "disk" } as const;
    try {
      await check(fixture, await buildProjectIndex(fixture.root, { ...SETTINGS, cache: "memory" }));
      await check(fixture, await buildProjectIndex(fixture.root, disk));
      closeDiskCacheDatabase(fixture.root);
      clearMemoryCache();
      await check(fixture, await buildProjectIndex(fixture.root, disk));
    } finally {
      closeDiskCacheDatabase(fixture.root);
    }
  });
}

describe("Python non-loop writes through scope directives", () => {
  it.each(FORMS)("keeps $name on the declared variable in memory, on disk, and reopened", async ({ body }) => {
    const source = writers(body);
    await inEveryIndexMode({ [FILE]: source.text }, (fixture, index) =>
      expectWriterAnswers(fixture, index, source, body),
    );
  });

  it("does not replace a star-imported callable with a write under global", async () => {
    useTypeScriptEngine("a Python variable that several places write");
    const provider = markedSource("lib.py", ["def tool():  # declaration", "    return 1", ""]);
    const writer = markedSource(FILE, [
      "from lib import *",
      "",
      "def configure(callback):",
      "    global tool",
      "    tool = callback",
      "",
      "def run():",
      "    return tool()  # imported call",
      "",
      "def decoy(callback):",
      "    tool = callback  # local declaration",
      "    return tool()  # local call",
      "",
    ]);
    await inEveryIndexMode({ [FILE]: writer.text, [provider.name]: provider.text }, async (fixture, index) => {
      const declaration = provider.at("tool", "# declaration");
      const call = writer.at("tool", "# imported call");
      const decoy = writer.at("tool", "# local call");
      await expectGoto(fixture, index, call, declaration);
      await expectGoto(fixture, index, decoy, writer.at("tool", "# local declaration"));

      const snapshot = await snapshotOf(fixture.root, index);
      const preview = await previewRenameAt(fixture, index, snapshot, declaration);
      const [callKey] = placeKeys(fixture.sources, [call]);
      const [decoyKey] = placeKeys(fixture.sources, [decoy]);
      const edits = editKeys(fixture, preview);
      expect(preview.safe).toBe(false);
      expect(edits).toContain(callKey);
      expect(edits).not.toContain(decoyKey);

      const edges = detailedEdges(fixture.root, snapshot.symbolGraph, "calls");
      expect(edges.filter((edge) => edge.endsWith(`@${callKey}`))).toEqual([
        `${FILE}:run -> ${provider.name}:tool @${callKey}`,
      ]);
    });
  });

  it.each(["other_tool = None", "pass"])(
    "keeps conditional import precedence beside global writes (%s)",
    async (handler) => {
      useTypeScriptEngine("a Python name with several bindings");
      const provider = markedSource("lib.py", ["def other_tool():  # declaration", "    return 1", ""]);
      const writer = markedSource(FILE, [
        "try:",
        "    from lib import other_tool  # import",
        "except ImportError:",
        `    ${handler}  # fallback`,
        "",
        "def configure(callback):",
        "    global other_tool",
        "    other_tool = callback",
        "",
        "def run():",
        "    return other_tool()  # call",
        "",
        "started = other_tool()  # module call",
        "",
      ]);
      await inEveryIndexMode({ [FILE]: writer.text, [provider.name]: provider.text }, async (fixture, index) => {
        const definition = provider.at("other_tool", "# declaration");
        const call = writer.at("other_tool", "# call");
        const moduleCall = writer.at("other_tool", "# module call");
        const imported = writer.at("other_tool", "# import");
        for (const use of [call, moduleCall, imported]) await expectGoto(fixture, index, use, definition);

        const at = { file: fixture.files[provider.name]!, ...placeOf(fixture.sources, definition) };
        const references = await findReferences(index, at);
        if (references.status !== "ok") throw new Error("Missing references to the imported callable");
        expect(references.referenceCoverage.state).toBe("complete");
        const observed = references.references.map((ref) => siteOf(fixture.root, ref.file, ref.range));
        const wanted = placeKeys(fixture.sources, [definition, imported, call, moduleCall]);
        expect(observed).toEqual(expect.arrayContaining(wanted));

        const snapshot = await snapshotOf(fixture.root, index);
        const preview = await previewRenameAt(fixture, index, snapshot, definition);
        const edits = editKeys(fixture, preview);
        expect(preview.safe).toBe(true);
        expect(edits).toEqual(expect.arrayContaining(wanted));
        if (handler !== "pass") {
          const [fallback] = placeKeys(fixture.sources, [writer.at("other_tool", "# fallback")]);
          expect(observed).not.toContain(fallback);
          expect(edits).not.toContain(fallback);
        }
        const [callKey] = placeKeys(fixture.sources, [call]);
        const edges = detailedEdges(fixture.root, snapshot.symbolGraph, "calls");
        expect(edges.filter((edge) => edge.endsWith(`@${callKey}`))).toEqual([
          `${FILE}:run -> ${provider.name}:other_tool @${callKey}`,
        ]);
      });
    },
  );

  it("anchors a global to the write in the module guard, even when the writer comes first", async () => {
    useTypeScriptEngine("a Python variable that several places write");
    const source = markedSource(FILE, [
      "def bump():",
      "    global count  # directive",
      "    count = count + 1  # inside function",
      "    return count  # read",
      "",
      "if __name__ == '__main__':",
      "    count = 0  # declaration",
      "    print(bump(), count)  # module read",
      "",
    ]);
    const owner = source.at("count", "# declaration");
    const uses = [
      source.at("count", "# directive"),
      source.at("count", "# inside function"),
      source.at("count", "# inside function", 2),
      source.at("count", "# read"),
      source.at("count", "# module read"),
    ];
    await inEveryIndexMode({ [FILE]: source.text }, async (fixture, index) => {
      for (const site of uses) await expectGoto(fixture, index, site, owner);
      await expectReferences(fixture, index, owner, [owner, ...uses], "complete");
    });
  });

  it("uses the first global initializer for same-module readers without publishing it as an export", async () => {
    useTypeScriptEngine("a Python variable that several places write");
    const boot = markedSource(FILE, [
      "__all__ = ('hook', 'pool')",
      "",
      "def get_hook():",
      "    return hook()  # other function",
      "",
      "def setup(callback):",
      "    global hook  # setup directive",
      "    hook = callback  # bootstrap anchor",
      "",
      "def replace(callback):",
      "    global hook  # replace directive",
      "    hook = callback  # later bootstrap write",
      "",
      "def __getattr__(name):",
      "    global pool  # lazy directive",
      "    if name == 'pool':",
      "        pool = list  # lazy anchor",
      "        return pool  # lazy read",
      "    raise AttributeError(name)",
      "",
      "def decoy(callback):",
      "    hook = callback  # decoy anchor",
      "    return hook()  # decoy read",
      "",
      "setup(int)",
      "print(hook())  # module reader",
      "",
    ]);
    const importer = markedSource("reader.py", [
      "import bindings",
      "from bindings import hook  # named",
      "print(bindings.hook)  # member",
      "",
    ]);
    const star = markedSource("star.py", ["from bindings import *", "print(pool)  # star reader", ""]);
    const sources = { [FILE]: boot.text, [importer.name]: importer.text, [star.name]: star.text };
    await inEveryIndexMode(sources, async (fixture, index) => {
      const anchor = boot.at("hook", "# bootstrap anchor");
      const hookSites = [
        anchor,
        ...["other function", "setup directive", "replace directive", "later bootstrap write", "module reader"].map(
          (marker) => boot.at("hook", `# ${marker}`),
        ),
      ];
      for (const site of hookSites) await expectGoto(fixture, index, site, anchor);
      await expectReferences(fixture, index, anchor, hookSites, "partial");

      const pool = boot.at("pool", "# lazy anchor");
      const lazySites = [pool, boot.at("pool", "# lazy directive"), boot.at("pool", "# lazy read")];
      for (const site of lazySites) await expectGoto(fixture, index, site, pool);
      await expectReferences(fixture, index, pool, lazySites, "partial");

      const decoy = boot.at("hook", "# decoy anchor");
      const decoyRead = boot.at("hook", "# decoy read");
      await expectGoto(fixture, index, decoyRead, decoy);
      await expectGoto(fixture, index, importer.at("hook", "# named"), "not_found");
      await expectGoto(fixture, index, importer.at("hook", "# member"), "not_found");
      await expectGoto(fixture, index, star.at("pool", "# star reader"), "not_found");

      const snapshot = await snapshotOf(fixture.root, index);
      const preview = await previewRenameAt(fixture, index, snapshot, boot.at("hook", "# other function"));
      expect(preview.safe).toBe(false);
      expect(editKeys(fixture, preview)).toEqual(placeKeys(fixture.sources, hookSites));
      const decoyPreview = await previewRenameAt(fixture, index, snapshot, decoyRead);
      expect(editKeys(fixture, decoyPreview)).toEqual(placeKeys(fixture.sources, [decoy, decoyRead]));
      const { symbolGraph } = snapshot;
      const callers = symbolGraph.edges
        .filter((edge) => edge.label === "calls" && symbolGraph.nodes.get(edge.to)?.name === "hook")
        .map((edge) => symbolGraph.nodes.get(edge.from)?.name);
      expect(callers.sort()).toEqual(["decoy", "get_hook"]);
    });
  });

  it("collects cross-file references and rename edits from a directed write", async () => {
    useTypeScriptEngine("the partners of a Python name");
    const owner = MODULE_WRITER.at("hook", "# module declaration");
    const write = MODULE_WRITER.at("hook", "# write");
    const uses = [
      write,
      MODULE_WRITER.at("hook", "# directive"),
      MODULE_WRITER.at("hook", "# writer call"),
      MODULE_READER.at("hook", "# named import"),
      MODULE_READER.at("hook", "# named call"),
      MODULE_READER.at("hook", "# member call"),
    ];
    await inEveryIndexMode(MODULE_WRITER_SOURCES, async (fixture, index) => {
      for (const use of uses) await expectGoto(fixture, index, use, owner);
      await expectReferences(fixture, index, write, [owner, ...uses], "complete");
      const preview = await previewRenameAt(fixture, index, await snapshotOf(fixture.root, index), write);
      // An unaliased top-level from-import can also re-export the name.
      expect(preview.safe).toBe(false);
      expect(preview.unsafeSites).toContainEqual(
        expect.objectContaining({
          location: expect.objectContaining({ file: MODULE_READER.name }),
          reason: "unsupported_syntax",
        }),
      );
      expect(editKeys(fixture, preview)).toEqual(placeKeys(fixture.sources, [owner, ...uses]));
    });
  });

  it.each(MODULE_WARM_BUILDS)("follows a module declaration removed and restored ($name)", async (warm) => {
    useTypeScriptEngine("a Python name read before its binding");
    const root = await roots.create("cg-py-directive-anchor-warm-");
    const withoutModuleDeclaration = MODULE_WRITER.text.replace("hook = int  # module declaration", "# no declaration");
    const probe = {
      uses: [
        MODULE_WRITER.site("hook", "# writer call"),
        MODULE_READER.site("hook", "# named call"),
        MODULE_READER.site("hook", "# member call"),
      ],
      declarations: [MODULE_WRITER.site("hook", "# write")],
      rename: true,
      detail: true,
    };
    const module = MODULE_WRITER.at("hook", "# module declaration");
    const write = MODULE_WRITER.at("hook", "# write");
    const [moduleKey] = placeKeys(MODULE_WRITER_SOURCES, [module]);
    const [writeKey] = placeKeys(MODULE_WRITER_SOURCES, [write]);
    try {
      await writeFiles(root, { [MODULE_READER.name]: MODULE_READER.text });
      for (const text of [MODULE_WRITER.text, withoutModuleDeclaration, MODULE_WRITER.text]) {
        await writeFiles(root, { [FILE]: text });
        const { index, cold } = await warmMatchingCold(warm, root);
        const answers = await probeAnswers(root, await snapshotOf(root, index), probe);
        expect(answers).toEqual(await probeAnswers(root, await snapshotOf(root, cold), probe));
        expect(answers.gotos).toEqual(
          text === MODULE_WRITER.text ? [moduleKey, moduleKey, moduleKey] : [writeKey, "not_found", "not_found"],
        );
      }
    } finally {
      closeDiskCacheDatabase(root);
    }
  });

  it("keeps a class attribute and parameter separate from a directed-only module anchor", async () => {
    const source = markedSource(FILE, [
      "class Config:",
      "    hook = 1  # class declaration",
      "",
      "def forward(hook):  # parameter declaration",
      "    return hook  # parameter read",
      "",
      "def setup(callback):",
      "    global hook  # directive",
      "    hook = callback  # anchor",
      "",
      "setup(int)",
      "print(hook)  # module read",
      "print(Config.hook)  # class read",
      "",
    ]);
    await inEveryIndexMode({ [FILE]: source.text }, async (fixture, index) => {
      const owner = source.at("hook", "# anchor");
      const directive = source.at("hook", "# directive");
      const moduleRead = source.at("hook", "# module read");
      const attribute = source.at("hook", "# class declaration");
      const attributeRead = source.at("hook", "# class read");
      const param = source.at("hook", "# parameter declaration");
      const paramRead = source.at("hook", "# parameter read");
      await expectGoto(fixture, index, directive, owner);
      await expectGoto(fixture, index, moduleRead, owner);
      await expectGoto(fixture, index, attributeRead, attribute);
      await expectGoto(fixture, index, paramRead, param);
      const sites = [owner, directive, moduleRead];
      await expectReferences(fixture, index, owner, sites, "complete");
      await expectReferences(fixture, index, attribute, [attribute, attributeRead], "complete");
      await expectReferences(fixture, index, param, [param, paramRead], "complete");
      const preview = await previewRenameAt(fixture, index, await snapshotOf(fixture.root, index), owner);
      expect(preview.safe).toBe(true);
      expect(editKeys(fixture, preview)).toEqual(placeKeys(fixture.sources, sites));
    });
  });

  it("follows a nonlocal chain through an intermediate nonlocal function", async () => {
    const source = markedSource(FILE, [
      "def outer():",
      "    count = 1  # declaration",
      "",
      "    def middle():",
      "        nonlocal count  # middle directive",
      "",
      "        def inner():",
      "            nonlocal count  # inner directive",
      "            count = 2  # assignment",
      "            (count, value) = (3, 4)  # tuple write",
      "            return count  # inner read",
      "",
      "        return inner, count  # middle read",
      "",
      "    return middle",
      "",
      "def decoy():",
      "    count = 3  # decoy declaration",
      "    return count  # decoy read",
      "",
    ]);
    const owner = source.at("count", "# declaration");
    const uses = ["middle directive", "inner directive", "assignment", "tuple write", "inner read", "middle read"].map(
      (marker) => source.at("count", `# ${marker}`),
    );
    await inEveryIndexMode({ [FILE]: source.text }, async (fixture, index) => {
      for (const use of uses) await expectGoto(fixture, index, use, owner);
      await expectGoto(fixture, index, source.at("count", "# decoy read"), source.at("count", "# decoy declaration"));
      const sites = [owner, ...uses];
      await expectReferences(fixture, index, owner, sites, "complete");
      const preview = await previewRenameAt(fixture, index, await snapshotOf(fixture.root, index), owner);
      expect(preview.safe).toBe(true);
      expect(editKeys(fixture, preview)).toEqual(placeKeys(fixture.sources, sites));
    });
  });

  it("keeps lambda-body walrus targets local and applies global to a nested default", async () => {
    const source = markedSource(FILE, [
      "count = 0  # declaration",
      "",
      "def outer():",
      "    global count  # directive",
      "    callback = lambda: ((count := 1), count)  # lambda",
      "    def nested(value=(count := 2)):  # default",
      "        return value",
      "    return callback(), nested(), count  # module read",
      "",
    ]);
    const module = source.at("count", "# declaration");
    const lambda = source.at("count", "# lambda");
    const lambdaRead = source.at("count", "# lambda", 2);
    const uses = [
      source.at("count", "# directive"),
      source.at("count", "# default"),
      source.at("count", "# module read"),
    ];
    await inEveryIndexMode({ [FILE]: source.text }, async (fixture, index) => {
      for (const use of uses) await expectGoto(fixture, index, use, module);
      await expectGoto(fixture, index, lambda, lambda);
      await expectGoto(fixture, index, lambdaRead, lambda);
      await expectReferences(fixture, index, module, [module, ...uses], "complete");
      await expectReferences(fixture, index, lambda, [lambda, lambdaRead], "complete");
      const countDefinitions = [...index.byFile.values()]
        .flatMap((entry) => entry.locals)
        .filter((local) => local.localName === "count")
        .map((local) => siteOf(fixture.root, local.file, local.range));
      expect(countDefinitions.sort()).toEqual(placeKeys(fixture.sources, [module, lambda]));
    });
  });

  it.each(WARM_BUILDS)("agrees with cold after editing and moving a directive writer ($name)", async (warm) => {
    const root = await roots.create("cg-py-directive-writes-warm-");
    const source = writers(ASSIGNMENT);
    const edited = source.text.replace("global count  # global directive", "pass  # global directive");
    const keys = (file: string) => ({
      uses: [source.site("count", "# global call"), source.site("count", "# nonlocal call")].map((site) => ({
        ...site,
        file,
      })),
      declarations: [source.site("count", "# module declaration"), source.site("count", "# closure declaration")].map(
        (site) => ({ ...site, file }),
      ),
      rename: true,
      detail: true,
    });
    const check = async (file: string, owner: Place) => {
      const { index, cold } = await warmMatchingCold(warm, root);
      const probe = keys(file);
      const answers = await probeAnswers(root, await snapshotOf(root, index), probe);
      expect(answers).toEqual(await probeAnswers(root, await snapshotOf(root, cold), probe));
      const { line, column } = placeOf({ [FILE]: source.text }, owner);
      expect(answers.gotos[0]).toBe(`${file}:${line}:${column}`);
    };
    const module = source.at("count", "# module declaration");
    const local = source.at("count", "# global site 0:");
    try {
      await writeFiles(root, { [FILE]: source.text });
      await check(FILE, module);
      await writeFiles(root, { [FILE]: edited });
      await check(FILE, local);
      await moveFile(root, FILE, "moved.py");
      await check("moved.py", local);
      await moveFile(root, "moved.py", FILE);
      await check(FILE, local);
      await fsp.unlink(path.join(root, FILE));
      const { index } = await warmMatchingCold(warm, root);
      expect(index.byFile.size).toBe(0);
      await writeFiles(root, { [FILE]: source.text });
      await check(FILE, module);
    } finally {
      closeDiskCacheDatabase(root);
    }
  });
});
