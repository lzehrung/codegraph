import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentProjectSnapshot } from "../src/agent/session.js";
import {
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  type ProjectIndex,
} from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import type { BuildOptions } from "../src/indexer/types.js";
import { normalizePath } from "../src/util/paths.js";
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
  moveFile,
  probeAnswers,
  snapshotOf,
  warmMatchingCold,
  writeFiles,
  type Site,
} from "./helpers/warm-builds.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  clearMemoryCache();
  await roots.cleanup();
});

const MAIN = markedSource("main.py", [
  "def unpack(values, rows):",
  "    first, *rest = values",
  "    print(first, rest)",
  "    for head, *tail in rows:",
  "        print(head, tail)",
  "    [p, *qs] = values",
  "    print(p, qs)",
  "    return rest",
  "",
  "",
  "def decoy(rest, tail, qs, item, line, count):",
  "    return rest, tail, qs, item, line, count",
  "",
  "",
  "def loops(rows):",
  "    for item in rows:",
  "        print(item)",
  "    lines = [line for line in rows]",
  "    return item, lines",
  "",
  "",
  "def reassigned(rows):",
  "    for count in rows:  # reassigned target",
  "        count = count + 1  # reassigned write",
  "    return count  # reassigned return",
  "",
  "",
  "def other_loops(rows):",
  "    for item in rows:  # other target",
  "        print(item)  # other read",
  "    return [line for line in rows]  # other line",
  "",
  "",
  "def comprehension_scope(rows):",
  "    x = 1",
  "    squares = [x for x in rows]",
  "    print(x)",
  "    total = [y for y in rows if (z := y)]",
  "    print(z)",
  "    return squares, total",
  "",
  "",
  "def first_iterable(x):",
  "    return [x for x in x]",
  "",
  "",
  "*lead, last = [1, 2, 3]",
  "print(lead, last)",
  "for entry in lead:",
  "    print(entry)",
  "",
  "",
  "def pinned(path):",
  "    with open(path) as (a, b):",
  "        print(a, b)",
  "    with open(path) as [c, d]:",
  "        print(c, d)",
  "    with open(path) as handle:",
  "        print(handle)",
  "",
]);

/**
 * Comprehensions inside comprehensions and inside a class body. Only the outermost iterable of a comprehension is read
 * where the comprehension stands; every other name in it, and the iterable of an inner comprehension, reads the
 * variables of the comprehension around it. A class body is no scope a comprehension in it can read.
 */
const NESTED = markedSource("nested.py", [
  "rows = [[0]]  # module rows",
  "",
  "",
  "class Batch:",
  "    rows = [[1, 2]]  # class rows",
  "    kept = [[rows for rows in rows] for rows in rows]  # nested",
  "    after = rows  # after",
  "    other = [rows for unused in rows]  # other",
  "",
  "",
  "def accumulate(rows):",
  "    result = [[(last := value) for value in row] for row in rows]  # walrus",
  "    return result, last  # result",
  "",
]);

const SOURCES = { [MAIN.name]: MAIN.text, [NESTED.name]: NESTED.text };

const at = MAIN.at;

type Group = (
  goto: (use: Place, target: Place | "not_found") => Promise<void>,
  fixture: Batch3Fixture,
  index: ProjectIndex,
) => Promise<void>;

/** A starred name in an assignment, a for loop and a list target; `decoy` names the same variables as parameters. */
const starredNames: Group = async (goto, fixture, index) => {
  await goto(at("rest", "print(first, rest)"), at("rest", "first, *rest = values"));
  await goto(at("rest", "return rest"), at("rest", "first, *rest = values"));
  await goto(at("tail", "print(head, tail)"), at("tail", "for head, *tail in rows"));
  await goto(at("qs", "print(p, qs)"), at("qs", "[p, *qs] = values"));
  await goto(at("p", "print(p, qs)"), at("p", "[p, *qs] = values"));
  await goto(at("rest", "return rest, tail"), at("rest", "def decoy"));
  await goto(at("tail", "return rest, tail"), at("tail", "def decoy"));
  await goto(at("qs", "return rest, tail"), at("qs", "def decoy"));
  await expectReferences(
    fixture,
    index,
    at("rest", "first, *rest = values"),
    [at("rest", "first, *rest = values"), at("rest", "print(first, rest)"), at("rest", "return rest")],
    "complete",
  );
  await expectReferences(
    fixture,
    index,
    at("tail", "for head, *tail in rows"),
    [at("tail", "for head, *tail in rows"), at("tail", "print(head, tail)")],
    "complete",
  );
};

/** A plain loop variable, a comprehension variable, and the leak of a `for` variable past its loop. */
const loopVariables: Group = async (goto, fixture, index) => {
  await goto(at("item", "print(item)"), at("item", "for item in rows"));
  await goto(at("item", "return item, lines"), at("item", "for item in rows"));
  await goto(at("line", "lines = [line for line in rows]"), at("line", "lines = [line for line in rows]", 2));
  await goto(at("item", "return rest, tail"), at("item", "def decoy"));
  await goto(at("line", "return rest, tail"), at("line", "def decoy"));
  await expectReferences(
    fixture,
    index,
    at("item", "for item in rows"),
    [at("item", "for item in rows"), at("item", "print(item)"), at("item", "return item, lines")],
    "complete",
  );
};

/** A comprehension variable never binds an outer variable of the same name, and the outer one never binds it. */
const comprehensionScope: Group = async (goto, fixture, index) => {
  await goto(at("x", "squares = [x for x in rows]"), at("x", "squares = [x for x in rows]", 2));
  await goto(at("x", "print(x)"), at("x", "x = 1"));
  await expectReferences(fixture, index, at("x", "x = 1"), [at("x", "x = 1"), at("x", "print(x)")], "complete");
  await expectReferences(
    fixture,
    index,
    at("x", "squares = [x for x in rows]", 2),
    [at("x", "squares = [x for x in rows]", 1), at("x", "squares = [x for x in rows]", 2)],
    "complete",
  );
  // An assignment expression in a comprehension binds in the function around it.
  await goto(at("z", "print(z)"), at("z", "(z := y)"));
  // The first iterable is read outside the comprehension's variables.
  await goto(at("x", "return [x for x in x]", 3), at("x", "def first_iterable"));
  await goto(at("x", "return [x for x in x]", 1), at("x", "return [x for x in x]", 2));
};

/** The binding of every name of two comprehensions that nest, and of one in a class body that reads the module. */
const nestedComprehensions: Group = async (goto, fixture, index) => {
  const n = NESTED.at;
  const moduleRows = n("rows", "# module rows");
  const classRows = n("rows", "# class rows");
  const innerElement = n("rows", "# nested", 1);
  const innerTarget = n("rows", "# nested", 2);
  const innerIterable = n("rows", "# nested", 3);
  const outerTarget = n("rows", "# nested", 4);
  const outerIterable = n("rows", "# nested", 5);
  await goto(innerElement, innerTarget);
  await goto(innerTarget, innerTarget);
  // The inner comprehension's iterable is read inside the outer one, so it is the outer variable, not the class's.
  await goto(innerIterable, outerTarget);
  await goto(outerTarget, outerTarget);
  // The outermost iterable is read where the class body stands.
  await goto(outerIterable, classRows);
  await goto(n("rows", "# after"), classRows);
  // A comprehension in a class body cannot read the class's names: its element reads the module's.
  await goto(n("rows", "# other", 1), moduleRows);
  await goto(n("rows", "# other", 2), classRows);
  await expectReferences(fixture, index, innerTarget, [innerElement, innerTarget], "complete");
  await expectReferences(fixture, index, outerTarget, [innerIterable, outerTarget], "complete");
  await expectReferences(
    fixture,
    index,
    classRows,
    [classRows, outerIterable, n("rows", "# after"), n("rows", "# other", 2)],
    "complete",
  );
  await expectReferences(fixture, index, moduleRows, [moduleRows, n("rows", "# other", 1)], "complete");
  // The assignment expression of the inner comprehension binds in the function that holds both.
  await goto(n("last", "# result"), n("last", "# walrus"));
  await expectReferences(
    fixture,
    index,
    n("last", "# walrus"),
    [n("last", "# walrus"), n("last", "# result")],
    "complete",
  );
};

/** A reference lookup at a name no declaration binds reports nothing to look up. */
async function expectNoDeclaration(fixture: Batch3Fixture, index: ProjectIndex, use: Place): Promise<void> {
  const result = await findReferences(index, {
    file: fixture.files[use.file]!,
    ...placeOf(fixture.sources, use),
  });
  expect(result.status, `${use.token} on line ${use.line}`).toBe("not_found");
}

/** Module level, and the limits: a tuple or list target under `with ... as` is not a declaration, a plain name is. */
const moduleLevelAndLimits: Group = async (goto, fixture, index) => {
  await goto(at("lead", "print(lead, last)"), at("lead", "*lead, last"));
  await goto(at("lead", "for entry in lead"), at("lead", "*lead, last"));
  await goto(at("entry", "print(entry)"), at("entry", "for entry in lead"));
  await goto(at("handle", "print(handle)"), at("handle", "as handle"));
  for (const use of [at("a", "print(a, b)"), at("b", "print(a, b)"), at("c", "print(c, d)"), at("d", "print(c, d)")]) {
    await goto(use, "not_found");
    await expectNoDeclaration(fixture, index, use);
  }
};

const GROUPS: Record<string, Group> = {
  "starred names": starredNames,
  "loop and comprehension variables": loopVariables,
  "comprehension scope": comprehensionScope,
  "nested comprehensions": nestedComprehensions,
  "module level and limits": moduleLevelAndLimits,
};

/** The variable nodes of the detailed graph that each name has: one for every declaration of it in `main.py`. */
const VARIABLE_NODES: Readonly<Record<string, number>> = {
  // A starred name in an assignment and at module level.
  rest: 1,
  lead: 1,
  // A loop variable in a function, a starred one, and one at module level.
  head: 1,
  tail: 1,
  entry: 1,
  // A loop and a comprehension variable in two functions.
  item: 2,
  line: 2,
  // The loop variable and the assignment that reuses it are two declarations.
  count: 2,
  // An assignment, a comprehension variable, and a second comprehension variable beside a parameter of the same name.
  x: 3,
  // A tuple or list target of `with ... as` declares nothing.
  a: 0,
  b: 0,
  c: 0,
  d: 0,
};

async function expectGraphNodes(index: ProjectIndex): Promise<void> {
  const graph = await buildSymbolGraphDetailed(index);
  const variables = [...graph.nodes.values()].filter((node) => node.kind === "variable");
  for (const [name, count] of Object.entries(VARIABLE_NODES)) {
    expect(variables.filter((node) => node.name === name).length, `variables named ${name}`).toBe(count);
  }
}

describe("Python target declarations", () => {
  for (const [name, group] of Object.entries(GROUPS)) {
    it(`resolves ${name} through goto and references in every index mode`, async () => {
      useTypeScriptEngine("a Python variable that several places write", /module level and limits/);
      await withBatch3Fixture("cg-py-targets-", SOURCES, async (fixture) => {
        try {
          await eachIndexMode(fixture, async (index) => {
            await group((use, target) => expectGoto(fixture, index, use, target), fixture, index);
          });
        } finally {
          closeDiskCacheDatabase(fixture.root);
        }
      });
    });
  }

  it("lists every declared target in the detailed graph", async () => {
    useTypeScriptEngine("a Python variable that several places write");
    await withBatch3Fixture("cg-py-targets-graph-", SOURCES, async (fixture) => {
      try {
        await eachIndexMode(fixture, expectGraphNodes);
      } finally {
        closeDiskCacheDatabase(fixture.root);
      }
    });
  });
});

/**
 * Every shape of target that a loop, a comprehension and an assignment bind names with, at any depth. Each name is a
 * symbol of the file, so goto, references and a rename started at it agree, and the same names of `decoy`'s parameters
 * stay out of every edit.
 */
const SHAPES = markedSource("shapes.py", [
  "def tuple_loop(rows):",
  "    for key, (low, *rest) in rows:  # tuple loop",
  "        print(key, low, rest)  # tuple read",
  "    return key  # tuple return",
  "",
  "",
  "def deep_loop(rows):",
  "    for (a, (b, (c, *d))) in rows:  # deep loop",
  "        print(a, b, c, d)  # deep read",
  "",
  "",
  "def list_loop(rows):",
  "    for [e, f] in rows:  # list loop",
  "        print(e, f)  # list read",
  "",
  "",
  "async def async_loop(rows):",
  "    async for g, h in rows:  # async loop",
  "        print(g, h)  # async read",
  "    return [k async for k in rows], g  # async comprehension",
  "",
  "",
  "def comprehensions(rows):",
  "    pairs = [(m, n) for m, (n, *o) in rows]  # pair comprehension",
  "    table = {u: v for u, v in rows if v}  # table comprehension",
  "    return pairs, table",
  "",
  "",
  "def nested_assignment(rows):",
  "    first, (second, *third) = rows  # nested assignment",
  "    return second, third  # nested read",
  "",
  "",
  "class Holder:",
  "    for member in range(3):  # class loop",
  "        label = member  # class read",
  "",
  "",
  "def decoy(key, low, rest, a, b, c, d, e, f, g, h, k, m, n, o, u, v, second, third, member):",
  "    return key, low, rest, a, b, c, d, e, f, g, h, k, m, n, o, u, v, second, third, member  # decoy read",
  "",
]);

type ShapeName = { declaration: Place; uses: readonly Place[] };

const SHAPE_NAMES: readonly ShapeName[] = (() => {
  const s = SHAPES.at;
  return [
    { declaration: s("key", "# tuple loop"), uses: [s("key", "# tuple read"), s("key", "# tuple return")] },
    { declaration: s("low", "# tuple loop"), uses: [s("low", "# tuple read")] },
    { declaration: s("rest", "# tuple loop"), uses: [s("rest", "# tuple read")] },
    { declaration: s("a", "# deep loop"), uses: [s("a", "# deep read")] },
    { declaration: s("b", "# deep loop"), uses: [s("b", "# deep read")] },
    { declaration: s("c", "# deep loop"), uses: [s("c", "# deep read")] },
    { declaration: s("d", "# deep loop"), uses: [s("d", "# deep read")] },
    { declaration: s("e", "# list loop"), uses: [s("e", "# list read")] },
    { declaration: s("f", "# list loop"), uses: [s("f", "# list read")] },
    {
      declaration: s("g", "# async loop"),
      uses: [s("g", "# async read"), s("g", "# async comprehension")],
    },
    { declaration: s("h", "# async loop"), uses: [s("h", "# async read")] },
    { declaration: s("k", "# async comprehension", 2), uses: [s("k", "# async comprehension", 1)] },
    { declaration: s("m", "# pair comprehension", 2), uses: [s("m", "# pair comprehension", 1)] },
    { declaration: s("n", "# pair comprehension", 2), uses: [s("n", "# pair comprehension", 1)] },
    { declaration: s("o", "# pair comprehension"), uses: [] },
    { declaration: s("u", "# table comprehension", 2), uses: [s("u", "# table comprehension", 1)] },
    {
      declaration: s("v", "# table comprehension", 2),
      uses: [s("v", "# table comprehension", 1), s("v", "# table comprehension", 3)],
    },
    { declaration: s("second", "# nested assignment"), uses: [s("second", "# nested read")] },
    { declaration: s("third", "# nested assignment"), uses: [s("third", "# nested read")] },
    { declaration: s("member", "# class loop"), uses: [s("member", "# class read")] },
  ];
})();

describe("Python target shapes", () => {
  it("starts goto, references and a rename at every name a target binds", async () => {
    await withBatch3Fixture("cg-py-shapes-", { [SHAPES.name]: SHAPES.text }, async (fixture) => {
      try {
        await eachIndexMode(fixture, async (index) => {
          const snapshot = await snapshotOf(fixture.root, index);
          for (const { declaration, uses } of SHAPE_NAMES) {
            const sites = [declaration, ...uses];
            for (const site of sites) await expectGoto(fixture, index, site, declaration);
            await expectReferences(fixture, index, declaration, sites, "complete");
            const preview = await previewRenameAt(fixture, index, snapshot, declaration);
            expect(preview.safe, declaration.token).toBe(true);
            expect(editKeys(fixture, preview), declaration.token).toEqual(placeKeys(fixture.sources, sites));
          }
        });
      } finally {
        closeDiskCacheDatabase(fixture.root);
      }
    });
  });
});

/**
 * The names of `main.py` that goto, references and rename resolve: a starred name, a loop variable and a comprehension
 * variable are symbols of the file, as a plain assignment is, so a rename can start at any of them. A same-named
 * parameter, loop variable and comprehension variable of another function, and a plain variable of the same function,
 * stay out of every edit.
 */
type Case = {
  name: string;
  /** A use of the name, where goto starts and where the lookups of its declaration start. */
  use: Site;
  declaration: Place;
  /** The declaration and every use the references list and the rename edits. */
  sites: readonly Place[];
};

const CASES: readonly Case[] = [
  {
    name: "starred assignment",
    use: MAIN.site("rest", "print(first, rest)"),
    declaration: at("rest", "first, *rest = values"),
    sites: [at("rest", "first, *rest = values"), at("rest", "print(first, rest)"), at("rest", "return rest")],
  },
  {
    name: "starred loop",
    use: MAIN.site("tail", "print(head, tail)"),
    declaration: at("tail", "for head, *tail in rows"),
    sites: [at("tail", "for head, *tail in rows"), at("tail", "print(head, tail)")],
  },
  {
    name: "plain loop",
    use: MAIN.site("item", "print(item)"),
    declaration: at("item", "for item in rows"),
    sites: [at("item", "for item in rows"), at("item", "print(item)"), at("item", "return item, lines")],
  },
  {
    name: "loop that an assignment reuses",
    use: MAIN.site("count", "# reassigned return"),
    declaration: at("count", "# reassigned target"),
    sites: [
      at("count", "# reassigned target"),
      at("count", "# reassigned write", 1),
      at("count", "# reassigned write", 2),
      at("count", "# reassigned return"),
    ],
  },
  {
    name: "comprehension",
    use: MAIN.site("line", "lines = [line for line in rows]", 1),
    declaration: at("line", "lines = [line for line in rows]", 2),
    sites: [at("line", "lines = [line for line in rows]", 1), at("line", "lines = [line for line in rows]", 2)],
  },
  {
    name: "comprehension beside a variable of the same name",
    use: MAIN.site("x", "squares = [x for x in rows]", 1),
    declaration: at("x", "squares = [x for x in rows]", 2),
    sites: [at("x", "squares = [x for x in rows]", 1), at("x", "squares = [x for x in rows]", 2)],
  },
  {
    name: "assignment expression",
    use: MAIN.site("z", "print(z)"),
    declaration: at("z", "(z := y)"),
    sites: [at("z", "(z := y)"), at("z", "print(z)")],
  },
  {
    name: "module-level starred name",
    use: MAIN.site("lead", "print(lead, last)"),
    declaration: at("lead", "*lead, last"),
    sites: [at("lead", "*lead, last"), at("lead", "print(lead, last)"), at("lead", "for entry in lead")],
  },
  {
    name: "module-level loop",
    use: MAIN.site("entry", "print(entry)"),
    declaration: at("entry", "for entry in lead"),
    sites: [at("entry", "for entry in lead"), at("entry", "print(entry)")],
  },
  {
    name: "loop of the same name in another function",
    use: MAIN.site("item", "# other read"),
    declaration: at("item", "# other target"),
    sites: [at("item", "# other target"), at("item", "# other read")],
  },
  {
    name: "comprehension of the same name in another function",
    use: MAIN.site("line", "# other line", 1),
    declaration: at("line", "# other line", 2),
    sites: [at("line", "# other line", 1), at("line", "# other line", 2)],
  },
];

type Step = {
  name: string;
  change: (root: string) => Promise<void>;
  /** The file the project holds, or null when a step deletes it. */
  file: string | null;
  text: string;
};

const EDITED = MAIN.text.replace("first, *rest = values", "first, *others = values");

const STEPS: readonly Step[] = [
  { name: "the project is built", change: async () => {}, file: "main.py", text: MAIN.text },
  { name: "nothing changes", change: async () => {}, file: "main.py", text: MAIN.text },
  {
    name: "the starred name is renamed",
    change: (root) => writeFiles(root, { "main.py": EDITED }),
    file: "main.py",
    text: EDITED,
  },
  {
    name: "the file is deleted",
    change: (root) => fsp.rm(path.join(root, "main.py")),
    file: null,
    text: "",
  },
  {
    name: "the file is restored",
    change: (root) => writeFiles(root, { "main.py": MAIN.text }),
    file: "main.py",
    text: MAIN.text,
  },
  {
    name: "the file is moved",
    change: (root) => moveFile(root, "main.py", "moved.py"),
    file: "moved.py",
    text: MAIN.text,
  },
  {
    name: "the file is moved back",
    change: (root) => moveFile(root, "moved.py", "main.py"),
    file: "main.py",
    text: MAIN.text,
  },
];

/** `file:line:column` of each place in `main.py`'s text, moved to `file`. */
function keysIn(file: string, places: readonly Place[]): string[] {
  return places
    .map((place) => {
      const { line, column } = placeOf({ [MAIN.name]: MAIN.text }, place);
      return `${file}:${line}:${column}`;
    })
    .sort();
}

/** What each consumer answers about the probed sites of one build, and the symbols its graph holds. */
async function consumerAnswers(root: string, snapshot: AgentProjectSnapshot, file: string) {
  const sites = CASES.map(({ use }): Site => ({ ...use, file }));
  return {
    answers: await probeAnswers(root, snapshot, { uses: sites, declarations: sites, rename: true, detail: true }),
    nodes: [...snapshot.symbolGraph.nodes.values()]
      .map((node) => `${normalizePath(path.relative(root, node.file))}:${node.kind}:${node.name}`)
      .sort(),
  };
}

/** The answers a cold build gives for `main.py` as it is in `step`, from the source text. */
function expectedAnswers(step: Step, file: string) {
  const renamed = step.text === EDITED;
  // Only the starred name of `unpack` is renamed away; every other case reads the same text in every step.
  const gone = (name: string): boolean => renamed && name === "starred assignment";
  return {
    gotos: CASES.map(({ name, declaration }) => (gone(name) ? "not_found" : keysIn(file, [declaration])[0])),
    references: CASES.map(({ name, sites }) =>
      gone(name) ? "not_found" : { coverage: "complete", sites: keysIn(file, sites) },
    ),
    renames: CASES.map(({ name, sites }) => (gone(name) ? "not_found" : { safe: true, sites: keysIn(file, sites) })),
  };
}

/** The answers of a build equal those of a cold build of the same files, and the cold ones are the source's. */
async function expectStepAnswers(root: string, snapshot: AgentProjectSnapshot, step: Step): Promise<void> {
  if (!step.file) return;
  const cold = await consumerAnswers(root, await coldSnapshot(root), step.file);
  const answers = await consumerAnswers(root, snapshot, step.file);
  expect(answers, step.name).toEqual(cold);
  const expected = expectedAnswers(step, step.file);
  expect(answers.answers.gotos, step.name).toEqual(expected.gotos);
  expect(answers.answers.references, step.name).toEqual(expected.references);
  expect(answers.answers.renames, step.name).toMatchObject(expected.renames);
  // Every target is a symbol of the file, as the source says, in every build.
  const names = answers.nodes.map((node) => node.split(":").slice(1).join(":"));
  for (const name of ["lead", "entry", "item", "line", "count", "head", "tail"]) {
    expect(names.includes(`variable:${name}`), `${step.name}: ${name}`).toBe(true);
  }
  expect(names.includes("variable:rest"), step.name).toBe(!step.text.includes("*others"));
}

describe("Python target declarations across cache updates", () => {
  it.each(WARM_BUILDS)("keeps a warm build equal to a cold build through edits ($name)", async (warm) => {
    useTypeScriptEngine("a Python variable that several places write");
    const root = await roots.create("cg-py-targets-warm-");
    await writeFiles(root, SOURCES);
    try {
      for (const step of STEPS) {
        await step.change(root);
        const { index, extracted } = await warmMatchingCold(warm, root);
        // The build after an unchanged tree extracts nothing again: the cache under test is the one that answered.
        if (step.name === "nothing changes") expect(extracted, warm.name).toBe(0);
        await expectStepAnswers(root, await snapshotOf(root, index), step);
      }
    } finally {
      closeDiskCacheDatabase(root);
    }
  });

  it("keeps a build that reads only the disk cache equal to a cold build through edits", async () => {
    useTypeScriptEngine("a Python variable that several places write");
    const root = await roots.create("cg-py-targets-reopened-");
    const cacheDir = await roots.create("cg-py-targets-reopened-cache-");
    const options: BuildOptions = { cache: "disk", cacheDir, threads: 1, logLevel: "silent" };
    await writeFiles(root, SOURCES);
    try {
      for (const step of STEPS) {
        await step.change(root);
        await buildProjectIndexIncremental(root, options);
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
        const reopened = await buildProjectIndexIncremental(root, options);
        await expectStepAnswers(root, await snapshotOf(root, reopened), step);
      }
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
});
