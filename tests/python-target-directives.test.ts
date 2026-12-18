import { afterEach, describe, expect, it } from "vitest";
import type { AgentProjectSnapshot } from "../src/agent/session.js";
import { buildProjectIndexIncremental, type ProjectIndex } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import type { BuildOptions } from "../src/indexer/types.js";
import {
  eachIndexMode,
  expectGoto,
  expectReferences,
  placeOf,
  withBatch3Fixture,
  type Batch3Fixture,
  type Place,
} from "./helpers/csharp-java-batch3-fixture.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { markedSource } from "./helpers/marked-source.js";
import { editKeys, placeKeys, previewRenameAt } from "./helpers/rename-edits.js";
import {
  WARM_BUILDS,
  coldSnapshot,
  detailedEdges,
  probeAnswers,
  snapshotOf,
  warmMatchingCold,
  writeFiles,
  type ProbeSites,
} from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  clearMemoryCache();
  await roots.cleanup();
});

/**
 * Names that `global` and `nonlocal` bind outside the function. A loop, starred or list target of one is a use of
 * that outer variable, where the same target of an unlisted name declares a local. A comprehension variable is local
 * to its comprehension whatever the enclosing function says.
 */
const DIRECTIVES = markedSource("directives.py", [
  "total = 0  # module total",
  "last = None  # module last",
  "pending = None  # module pending",
  "others = None  # module others",
  "scale = 1  # module scale",
  "trail = None  # module trail",
  "",
  "",
  "def global_loop(rows):",
  "    global total  # loop directive",
  "    for total in rows:  # loop target",
  "        seen = total  # loop read",
  "    return total  # loop return",
  "",
  "",
  "async def global_async(rows):",
  "    global last  # async directive",
  "    async for last in rows:  # async target",
  "        pass",
  "    return last  # async return",
  "",
  "",
  "def global_starred(rows):",
  "    global pending  # starred directive",
  "    first, *pending = rows  # starred target",
  "    return first, pending  # starred return",
  "",
  "",
  "def global_list(rows):",
  "    global others  # list directive",
  "    [head, *others] = rows  # list target",
  "    return head, others  # list return",
  "",
  "",
  "def global_comprehension(rows):",
  "    global scale  # comprehension directive",
  "    return [scale for scale in rows], scale  # comprehension line",
  "",
  "",
  "def global_nested(rows, flag):",
  "    if flag:",
  "        global trail  # nested directive",
  "    for trail in rows:  # nested target",
  "        pass",
  "    return trail  # nested return",
  "",
  "",
  "def local_loop(rows):",
  "    for total in rows:  # local target",
  "        shown = total  # local read",
  "    return total  # local return",
  "",
  "",
  "def read_all():",
  "    return pending, others, scale, last, trail, total  # module reads",
  "",
  "",
  "def outer(rows):",
  "    saved = 0  # enclosing saved",
  "    kept = None  # enclosing kept",
  "    tally = 0  # enclosing tally",
  "    ratio = 1  # enclosing ratio",
  "",
  "    def nonlocal_loop():",
  "        nonlocal saved  # nonlocal directive",
  "        for saved in rows:  # nonlocal target",
  "            seen = saved  # nonlocal read",
  "        return saved  # nonlocal return",
  "",
  "    def nonlocal_starred():",
  "        nonlocal kept  # nonlocal starred directive",
  "        first, *kept = rows  # nonlocal starred target",
  "        return kept  # nonlocal starred return",
  "",
  "    async def nonlocal_async():",
  "        nonlocal tally  # nonlocal async directive",
  "        async for tally in rows:  # nonlocal async target",
  "            pass",
  "        return tally  # nonlocal async return",
  "",
  "    def nonlocal_comprehension():",
  "        nonlocal ratio  # nonlocal comprehension directive",
  "        return [ratio for ratio in rows], ratio  # nonlocal comprehension line",
  "",
  "    return nonlocal_loop, nonlocal_starred, nonlocal_async, nonlocal_comprehension, saved, kept, tally, ratio  # enclosing reads",
  "",
]);

/** One variable the directives bind outside their function: its declaration and every site that names it. */
type BoundVariable = { name: string; declaration: Place; sites: readonly Place[] };

const BOUND: readonly BoundVariable[] = (() => {
  const at = DIRECTIVES.at;
  return [
    {
      name: "total",
      declaration: at("total", "# module total"),
      sites: [
        at("total", "# module total"),
        at("total", "# loop directive"),
        at("total", "# loop target"),
        at("total", "# loop read"),
        at("total", "# loop return"),
        at("total", "# module reads"),
      ],
    },
    {
      name: "last",
      declaration: at("last", "# module last"),
      sites: [
        at("last", "# module last"),
        at("last", "# async directive"),
        at("last", "# async target"),
        at("last", "# async return"),
        at("last", "# module reads"),
      ],
    },
    {
      name: "pending",
      declaration: at("pending", "# module pending"),
      sites: [
        at("pending", "# module pending"),
        at("pending", "# starred directive"),
        at("pending", "# starred target"),
        at("pending", "# starred return"),
        at("pending", "# module reads"),
      ],
    },
    {
      name: "others",
      declaration: at("others", "# module others"),
      sites: [
        at("others", "# module others"),
        at("others", "# list directive"),
        at("others", "# list target"),
        at("others", "# list return"),
        at("others", "# module reads"),
      ],
    },
    {
      name: "scale",
      declaration: at("scale", "# module scale"),
      // The comprehension's own `scale` variable and its element are not among them.
      sites: [
        at("scale", "# module scale"),
        at("scale", "# comprehension directive"),
        at("scale", "# comprehension line", 3),
        at("scale", "# module reads"),
      ],
    },
    {
      name: "trail",
      declaration: at("trail", "# module trail"),
      // The directive sits in an `if` ahead of the loop.
      sites: [
        at("trail", "# module trail"),
        at("trail", "# nested directive"),
        at("trail", "# nested target"),
        at("trail", "# nested return"),
        at("trail", "# module reads"),
      ],
    },
    {
      name: "saved",
      declaration: at("saved", "# enclosing saved"),
      sites: [
        at("saved", "# enclosing saved"),
        at("saved", "# nonlocal directive"),
        at("saved", "# nonlocal target"),
        at("saved", "# nonlocal read"),
        at("saved", "# nonlocal return"),
        at("saved", "# enclosing reads"),
      ],
    },
    {
      name: "kept",
      declaration: at("kept", "# enclosing kept"),
      sites: [
        at("kept", "# enclosing kept"),
        at("kept", "# nonlocal starred directive"),
        at("kept", "# nonlocal starred target"),
        at("kept", "# nonlocal starred return"),
        at("kept", "# enclosing reads"),
      ],
    },
    {
      name: "tally",
      declaration: at("tally", "# enclosing tally"),
      sites: [
        at("tally", "# enclosing tally"),
        at("tally", "# nonlocal async directive"),
        at("tally", "# nonlocal async target"),
        at("tally", "# nonlocal async return"),
        at("tally", "# enclosing reads"),
      ],
    },
    {
      name: "ratio",
      declaration: at("ratio", "# enclosing ratio"),
      sites: [
        at("ratio", "# enclosing ratio"),
        at("ratio", "# nonlocal comprehension directive"),
        at("ratio", "# nonlocal comprehension line", 3),
        at("ratio", "# enclosing reads"),
      ],
    },
  ];
})();

async function expectDirectiveBindings(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  const snapshot = await snapshotOf(fixture.root, index);
  const at = DIRECTIVES.at;
  for (const variable of BOUND) {
    for (const site of variable.sites) await expectGoto(fixture, index, site, variable.declaration);
    await expectReferences(fixture, index, variable.declaration, variable.sites, "complete");
    const preview = await previewRenameAt(fixture, index, snapshot, variable.declaration);
    expect(preview.safe, `${variable.name} rename`).toBe(true);
    expect(editKeys(fixture, preview), `${variable.name} rename`).toEqual(placeKeys(fixture.sources, variable.sites));
  }

  // A loop, starred or list target of a listed name is no symbol of its own, where the plain names beside it are. The
  // one variable each has is the one the directive reaches; `total` has a second, the unlisted loop of `local_loop`,
  // and a comprehension variable is a symbol of the comprehension even where the function lists its name.
  const variables = [...snapshot.symbolGraph.nodes.values()].filter((node) => node.kind === "variable");
  const symbolsNamed = (name: string): number => variables.filter((node) => node.name === name).length;
  for (const name of ["pending", "others", "kept", "last", "trail", "saved", "tally"]) {
    expect(symbolsNamed(name), `variables named ${name}`).toBe(1);
  }
  for (const name of ["total", "scale", "ratio"]) expect(symbolsNamed(name), `variables named ${name}`).toBe(2);
  expect(symbolsNamed("first")).toBe(2);
  expect(symbolsNamed("head")).toBe(1);

  // A comprehension variable and its element stay inside the comprehension, though the function lists the name.
  for (const [name, marker] of [
    ["scale", "# comprehension line"],
    ["ratio", "# nonlocal comprehension line"],
  ] as const) {
    const element = at(name, marker, 1);
    const target = at(name, marker, 2);
    await expectGoto(fixture, index, element, target);
    await expectGoto(fixture, index, target, target);
    await expectReferences(fixture, index, target, [element, target], "complete");
  }

  // The same loop over a name no directive lists declares a local of its function.
  const local = at("total", "# local target");
  const localUses = [at("total", "# local read"), at("total", "# local return")];
  for (const use of localUses) await expectGoto(fixture, index, use, local);
  await expectReferences(fixture, index, local, [local, ...localUses], "complete");
}

describe("Python global and nonlocal targets", () => {
  it("keeps loop, starred and list targets of a listed name on the outer variable in every index mode", async () => {
    await withBatch3Fixture("cg-py-directives-", { [DIRECTIVES.name]: DIRECTIVES.text }, async (fixture) => {
      try {
        await eachIndexMode(fixture, (index) => expectDirectiveBindings(fixture, index));
      } finally {
        closeDiskCacheDatabase(fixture.root);
      }
    });
  });

  /** The probe of the warm builds: the loop and other targets of listed names, and the variables they name. */
  const PROBE: ProbeSites = {
    uses: [
      DIRECTIVES.site("total", "# loop target"),
      DIRECTIVES.site("total", "# loop read"),
      DIRECTIVES.site("total", "# loop return"),
      DIRECTIVES.site("last", "# async target"),
      DIRECTIVES.site("pending", "# starred target"),
      DIRECTIVES.site("others", "# list target"),
      DIRECTIVES.site("scale", "# comprehension line", 1),
      DIRECTIVES.site("scale", "# comprehension line", 3),
      DIRECTIVES.site("saved", "# nonlocal target"),
      DIRECTIVES.site("kept", "# nonlocal starred target"),
      DIRECTIVES.site("trail", "# nested target"),
      DIRECTIVES.site("tally", "# nonlocal async target"),
    ],
    declarations: [
      DIRECTIVES.site("total", "# module total"),
      DIRECTIVES.site("last", "# module last"),
      DIRECTIVES.site("pending", "# module pending"),
      DIRECTIVES.site("others", "# module others"),
      DIRECTIVES.site("scale", "# module scale"),
      DIRECTIVES.site("saved", "# enclosing saved"),
      DIRECTIVES.site("kept", "# enclosing kept"),
      DIRECTIVES.site("trail", "# module trail"),
      DIRECTIVES.site("tally", "# enclosing tally"),
    ],
    rename: true,
    detail: true,
  };

  /** The text with the loop's directive replaced by a statement; no line moves. */
  const DROPPED = DIRECTIVES.text.replace("    global total  # loop directive", "    pass  # loop directive");

  type Step = { name: string; text: string; listed: boolean };

  const STEPS: readonly Step[] = [
    { name: "the project is built", text: DIRECTIVES.text, listed: true },
    { name: "the directive is replaced by a statement", text: DROPPED, listed: false },
    { name: "the directive is restored", text: DIRECTIVES.text, listed: true },
  ];

  /** Warm answers equal cold answers, and the loop over `total` follows whether the function lists the name. */
  async function expectStep(root: string, snapshot: AgentProjectSnapshot, step: Step): Promise<void> {
    const answers = await probeAnswers(root, snapshot, PROBE);
    expect(answers, step.name).toEqual(await probeAnswers(root, await coldSnapshot(root), PROBE));
    const sources = { [DIRECTIVES.name]: DIRECTIVES.text };
    const declaration = placeKeys(sources, [DIRECTIVES.at("total", "# module total")])[0]!;
    const loop = placeKeys(sources, [DIRECTIVES.at("total", "# loop target")])[0]!;
    const owner = step.listed ? declaration : loop;
    expect(answers.gotos.slice(0, 3), step.name).toEqual([owner, owner, owner]);
    const moduleSites = step.listed
      ? BOUND[0]!.sites
      : [DIRECTIVES.at("total", "# module total"), DIRECTIVES.at("total", "# module reads")];
    const wanted = placeKeys(sources, moduleSites);
    expect(answers.references[0], step.name).toEqual({ coverage: "complete", sites: wanted });
    expect(answers.renames[0], step.name).toMatchObject({ safe: true, sites: wanted });
  }

  it.each(WARM_BUILDS)("follows a directive that is dropped and restored like a cold build ($name)", async (warm) => {
    const root = await roots.create("cg-py-directives-warm-");
    await writeFiles(root, { [DIRECTIVES.name]: DIRECTIVES.text });
    try {
      for (const step of STEPS) {
        await writeFiles(root, { [DIRECTIVES.name]: step.text });
        const { index } = await warmMatchingCold(warm, root);
        await expectStep(root, await snapshotOf(root, index), step);
      }
    } finally {
      closeDiskCacheDatabase(root);
    }
  });

  it("follows a directive that is dropped and restored like a cold build when only the disk cache is read", async () => {
    const root = await roots.create("cg-py-directives-reopened-");
    const cacheDir = await roots.create("cg-py-directives-reopened-cache-");
    const options: BuildOptions = { cache: "disk", cacheDir, threads: 1, logLevel: "silent" };
    await writeFiles(root, { [DIRECTIVES.name]: DIRECTIVES.text });
    try {
      for (const step of STEPS) {
        await writeFiles(root, { [DIRECTIVES.name]: step.text });
        await buildProjectIndexIncremental(root, options);
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
        const reopened = await buildProjectIndexIncremental(root, options);
        await expectStep(root, await snapshotOf(root, reopened), step);
      }
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
});

/** A loop variable that shadows an imported function: the call beside the loops reaches the import, theirs do not. */
const PIPELINE = markedSource("pipeline.py", ["def item():  # definition", "    return 10", ""]);

const SHADOW = markedSource("shadow.py", [
  "from pipeline import item  # import",
  "",
  "",
  "def outside():",
  "    return item()  # outside call",
  "",
  "",
  "def plain(rows):",
  "    for item in rows:  # plain target",
  "        item()  # plain call",
  "    return item  # plain read",
  "",
  "",
  "async def consume(rows, subject):",
  "    try:",
  "        async for item in rows:  # async target",
  "            item()  # async call",
  "    except ValueError:",
  "        return ()",
  "    match subject:",
  "        case 1:",
  "            return [item]  # arm read",
  "    return (item,)  # final read",
  "",
]);

describe("Python loop target that shadows an import", () => {
  it("keeps the import's calls, references and rename off the loops' own sites in every index mode", async () => {
    const sources = { [PIPELINE.name]: PIPELINE.text, [SHADOW.name]: SHADOW.text };
    await withBatch3Fixture("cg-py-shadow-", sources, async (fixture) => {
      try {
        await eachIndexMode(fixture, async (index) => {
          const definition = PIPELINE.at("item", "# definition");
          const importName = SHADOW.at("item", "# import");
          const outside = SHADOW.at("item", "# outside call");
          await expectGoto(fixture, index, importName, definition);
          await expectGoto(fixture, index, outside, definition);
          await expectReferences(fixture, index, definition, [definition, importName, outside], "complete");

          const plainTarget = SHADOW.at("item", "# plain target");
          const plainUses = [SHADOW.at("item", "# plain call"), SHADOW.at("item", "# plain read")];
          for (const use of plainUses) await expectGoto(fixture, index, use, plainTarget);
          await expectReferences(fixture, index, plainTarget, [plainTarget, ...plainUses], "complete");

          // The `try` and the `match` arm around the async loop do not end its scope: every later read is the loop's.
          const asyncTarget = SHADOW.at("item", "# async target");
          const asyncUses = [
            SHADOW.at("item", "# async call"),
            SHADOW.at("item", "# arm read"),
            SHADOW.at("item", "# final read"),
          ];
          for (const use of asyncUses) await expectGoto(fixture, index, use, asyncTarget);
          await expectReferences(fixture, index, asyncTarget, [asyncTarget, ...asyncUses], "complete");

          // The edits skip every loop site, and none of them is a site the rename doubts.
          const snapshot = await snapshotOf(fixture.root, index);
          const preview = await previewRenameAt(fixture, index, snapshot, definition);
          expect(editKeys(fixture, preview)).toEqual(placeKeys(fixture.sources, [definition, importName, outside]));
          const loopLines = [plainTarget, ...plainUses, asyncTarget, ...asyncUses].map(
            (place) => placeOf(fixture.sources, place).line,
          );
          const doubted = preview.unsafeSites.map((site) => site.location.range.start.line);
          expect(doubted.filter((line) => loopLines.includes(line))).toEqual([]);

          // A loop variable is a symbol of the file, so a rename starts at it and edits its own sites, not the import's.
          for (const [target, uses] of [
            [plainTarget, plainUses],
            [asyncTarget, asyncUses],
          ] as const) {
            const loopPreview = await previewRenameAt(fixture, index, snapshot, target);
            expect(loopPreview.safe).toBe(true);
            expect(editKeys(fixture, loopPreview)).toEqual(placeKeys(fixture.sources, [target, ...uses]));
          }

          // The call beside the loops reaches the import in the detailed graph; the calls in them reach their own variable.
          const callKey = (place: Place): string => {
            const { line, column } = placeOf(fixture.sources, place);
            return `${place.file}:${line}:${column}`;
          };
          expect(detailedEdges(fixture.root, snapshot.symbolGraph, "calls")).toEqual(
            [
              `shadow.py:outside -> pipeline.py:item @${callKey(outside)}`,
              `shadow.py:plain -> shadow.py:item @${callKey(SHADOW.at("item", "# plain call"))}`,
              `shadow.py:consume -> shadow.py:item @${callKey(SHADOW.at("item", "# async call"))}`,
            ].sort(),
          );
        });
      } finally {
        closeDiskCacheDatabase(fixture.root);
      }
    });
  });
});
