import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentProjectSnapshot } from "../src/agent/session.js";
import { buildProjectIndexIncremental } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import type { BuildOptions } from "../src/indexer/types.js";
import { normalizePath } from "../src/util/paths.js";
import { eachIndexMode, withBatch3Fixture, type Place, type Sources } from "./helpers/csharp-java-batch3-fixture.js";
import { RUST_ENGINE, useTypeScriptEngine } from "./helpers/engine.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { markedSource, type MarkedSource } from "./helpers/marked-source.js";
import { placeKeys } from "./helpers/rename-edits.js";
import {
  WARM_BUILDS,
  coldSnapshot,
  detailedEdges,
  probeAnswers,
  snapshotOf,
  warmMatchingCold,
  writeFiles,
  type ProbeSites,
  type Site,
} from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  clearMemoryCache();
  await roots.cleanup();
});

/** A token of a marked file, as the place assertions name it and as the probes find it. */
type Spot = { place: Place; site: Site };

function spot(file: MarkedSource, token: string, marker: string, nth = 1): Spot {
  return { place: file.at(token, marker, nth), site: file.site(token, marker, nth) };
}

/** The files of a fixture, by name. */
function sourcesOf(files: readonly MarkedSource[]): Sources {
  return Object.fromEntries(files.map((file) => [file.name, file.text]));
}

/**
 * A name declared inside a function, a lambda or a comprehension is no name of its module. `from m import name` and
 * `m.name` reach the module-level `name`, even when a function above it holds a loop, a comprehension or an
 * assignment of the same name; and with no module-level `name` at all, they reach nothing.
 */
const MODULE_LINES = [
  "def walk(rows):",
  "    for loop_name in rows:  # loop local",
  "        print(loop_name)  # loop read",
  "    assigned_name = rows[0]  # assigned local",
  "    print(assigned_name)  # assigned read",
  "    return [comp_name for comp_name in rows]  # comprehension local",
  "",
  "",
  "squares = [top_name for top_name in range(3)]  # top comprehension local",
  "",
  "",
  'loop_name = "module"  # module loop',
  'assigned_name = "module"  # module assigned',
  'comp_name = "module"  # module comp',
  'top_name = "module"  # module top',
];
const MODULE = markedSource("m.py", MODULE_LINES);
const LOCAL_ONLY = markedSource("m.py", MODULE_LINES.slice(0, 9));
const CONSUMER = markedSource("consumer.py", [
  "from m import loop_name, assigned_name, comp_name, top_name  # import line",
  "import m",
  "",
  "print(loop_name, assigned_name, comp_name, top_name)  # bare uses",
  "print(m.loop_name, m.assigned_name, m.comp_name, m.top_name)  # member uses",
  "",
  "",
  "def use():",
  "    return loop_name, assigned_name, comp_name, top_name  # function uses",
]);
const SOURCES = sourcesOf([MODULE, CONSUMER]);

type Kind = {
  name: string;
  /** The name every declaration of this kind carries. */
  token: string;
  /** The module-level declaration, and the three uses of it in `consumer.py`. */
  declaration: Spot;
  imported: Spot;
  bare: Spot;
  member: Spot;
  inFunction: Spot;
  /** The function-local declaration of the same name, and every site of it. */
  local: Spot;
  localSites: readonly Spot[];
};

/** The uses of `token` in `consumer.py`: its import, a bare use, a member use, and a bare use inside a function. */
function consumerUses(token: string): Pick<Kind, "imported" | "bare" | "member" | "inFunction"> {
  return {
    imported: spot(CONSUMER, token, "# import line"),
    bare: spot(CONSUMER, token, "# bare uses"),
    member: spot(CONSUMER, token, "# member uses"),
    inFunction: spot(CONSUMER, token, "# function uses"),
  };
}

const KINDS: readonly Kind[] = [
  {
    name: "loop",
    token: "loop_name",
    declaration: spot(MODULE, "loop_name", "# module loop"),
    ...consumerUses("loop_name"),
    local: spot(MODULE, "loop_name", "# loop local"),
    localSites: [spot(MODULE, "loop_name", "# loop local"), spot(MODULE, "loop_name", "# loop read")],
  },
  {
    name: "assignment",
    token: "assigned_name",
    declaration: spot(MODULE, "assigned_name", "# module assigned"),
    ...consumerUses("assigned_name"),
    local: spot(MODULE, "assigned_name", "# assigned local"),
    localSites: [spot(MODULE, "assigned_name", "# assigned local"), spot(MODULE, "assigned_name", "# assigned read")],
  },
  {
    name: "comprehension",
    token: "comp_name",
    declaration: spot(MODULE, "comp_name", "# module comp"),
    ...consumerUses("comp_name"),
    local: spot(MODULE, "comp_name", "# comprehension local", 2),
    localSites: [
      spot(MODULE, "comp_name", "# comprehension local", 1),
      spot(MODULE, "comp_name", "# comprehension local", 2),
    ],
  },
  {
    name: "module-level comprehension",
    token: "top_name",
    declaration: spot(MODULE, "top_name", "# module top"),
    ...consumerUses("top_name"),
    local: spot(MODULE, "top_name", "# top comprehension local", 2),
    localSites: [
      spot(MODULE, "top_name", "# top comprehension local", 1),
      spot(MODULE, "top_name", "# top comprehension local", 2),
    ],
  },
];

const keys = (spots: readonly Spot[]): string[] =>
  placeKeys(
    SOURCES,
    spots.map((entry) => entry.place),
  );

/** The sites of a name that the module-level declaration owns: it, the import, and every use. */
const moduleSites = (kind: Kind): string[] =>
  keys([kind.declaration, kind.imported, kind.bare, kind.member, kind.inFunction]);

const USED_AT = (kind: Kind): Spot[] => [kind.imported, kind.bare, kind.member, kind.inFunction];

const USES: Site[] = KINDS.flatMap((kind) => USED_AT(kind).map((entry) => entry.site));

/** The edges from the namespace import `m` to the names no step removes: `walk` and `squares`. */
const KEPT_EDGES = [spot(MODULE, "walk", "def walk"), spot(MODULE, "squares", "squares = ")].map(
  (entry) => `m -${entry.place.token}-> ${keys([entry])[0]}`,
);

type Step = {
  name: string;
  change: (root: string) => Promise<void>;
  probe: ProbeSites;
  /** What every probed site answers; the cold build of the same tree answers the same. */
  expected: {
    gotos: string[];
    references: Array<{ coverage?: string; sites: string[] }>;
    renames: Array<{ sites: string[] }>;
    /** The detailed graph edges that start at an import of `consumer.py`, with the declaration each reaches. */
    imports: string[];
    /** The detailed `uses` edges: the function `use` of `consumer.py` names each imported declaration. */
    uses: string[];
  };
};

function fullStep(name: string, change: Step["change"]): Step {
  return {
    name,
    change,
    probe: {
      uses: USES,
      declarations: KINDS.flatMap((kind) => [kind.declaration.site, kind.local.site]),
      rename: true,
      newName: "renamed",
      detail: true,
    },
    expected: {
      gotos: KINDS.flatMap((kind) => USED_AT(kind).map(() => keys([kind.declaration])[0]!)),
      references: KINDS.flatMap((kind) => [
        { coverage: "complete", sites: moduleSites(kind) },
        { sites: keys(kind.localSites) },
      ]),
      renames: KINDS.flatMap((kind) => [{ sites: moduleSites(kind) }, { sites: keys(kind.localSites) }]),
      uses: KINDS.map((kind) => `consumer.py:use -> m.py:${kind.token}`).sort(),
      imports: [
        ...KINDS.map((kind) => `${kind.token} -${kind.token}-> ${keys([kind.declaration])[0]}`),
        ...KINDS.map((kind) => `m -${kind.token}-> ${keys([kind.declaration])[0]}`),
        ...KEPT_EDGES,
      ].sort(),
    },
  };
}

const STEPS: readonly Step[] = [
  fullStep("the project is built", async () => {}),
  fullStep("nothing changes", async () => {}),
  {
    // The module declares no `loop_name`, `assigned_name` or `comp_name`: only the functions' locals carry them.
    name: "the module-level names are removed",
    change: (root) => writeFiles(root, { [MODULE.name]: LOCAL_ONLY.text }),
    probe: {
      uses: USES,
      declarations: KINDS.map((kind) => kind.local.site),
      rename: true,
      newName: "renamed",
      detail: true,
    },
    expected: {
      gotos: KINDS.flatMap((kind) => USED_AT(kind).map(() => "not_found")),
      references: KINDS.map((kind) => ({ sites: keys(kind.localSites) })),
      renames: KINDS.map((kind) => ({ sites: keys(kind.localSites) })),
      // Only `walk` and `squares`, the names the module still declares, are reached.
      uses: [],
      imports: [...KEPT_EDGES].sort(),
    },
  },
  fullStep("the module-level names are restored", (root) => writeFiles(root, { [MODULE.name]: MODULE.text })),
];

/** The edges of a `uses` list without the sites they name. */
const withoutSites = (edges: readonly string[]): string[] => edges.map((edge) => edge.replace(/ @.*$/, "")).sort();

/** Each edge that starts at an import of `consumer.py`, as `name -label-> file:line:column` of the declaration it reaches. */
async function importEdges(root: string, snapshot: AgentProjectSnapshot): Promise<string[]> {
  const graph = snapshot.symbolGraph;
  const edges: string[] = [];
  for (const edge of graph.edges) {
    const from = graph.nodes.get(edge.from);
    const to = graph.nodes.get(edge.to);
    if (!to || (from?.kind !== "import" && from?.kind !== "namespaceImport")) continue;
    // A declaration node id ends with the start index of its name.
    const before = (await fsp.readFile(to.file, "utf8")).slice(0, Number(edge.to.slice(edge.to.lastIndexOf("::") + 2)));
    const lines = before.split("\n");
    const place = `${normalizePath(path.relative(root, to.file))}:${lines.length}:${lines[lines.length - 1]!.length + 1}`;
    edges.push(`${from.name} -${edge.label ?? ""}-> ${place}`);
  }
  return edges.sort();
}

/** The answers of a build equal those of a cold build of the same files, and the cold ones are the source's. */
async function expectStepAnswers(root: string, snapshot: AgentProjectSnapshot, step: Step): Promise<void> {
  const answers = await probeAnswers(root, snapshot, step.probe);
  expect(answers, step.name).toEqual(await probeAnswers(root, await coldSnapshot(root), step.probe));
  expect(answers.gotos, step.name).toEqual(step.expected.gotos);
  expect(answers.references, step.name).toMatchObject(step.expected.references);
  expect(answers.renames, step.name).toMatchObject(step.expected.renames);
  expect(withoutSites(answers.uses ?? []), step.name).toEqual(step.expected.uses);
  const imports = await importEdges(root, snapshot);
  expect(imports, step.name).toEqual(step.expected.imports);
  expect(imports, step.name).toEqual(await importEdges(root, await coldSnapshot(root)));
}

describe("Python module names against function-scoped declarations", () => {
  it("resolves an imported name and a module member to the module-level declaration in every index mode", async () => {
    await withBatch3Fixture("cg-fn-scoped-", SOURCES, async (fixture) => {
      try {
        await eachIndexMode(fixture, async (index) => {
          await expectStepAnswers(fixture.root, await snapshotOf(fixture.root, index), STEPS[0]!);
        });
      } finally {
        closeDiskCacheDatabase(fixture.root);
      }
    });
  });

  it.each(WARM_BUILDS)("keeps a warm build equal to a cold build through edits ($name)", async (warm) => {
    useTypeScriptEngine("a Python name read before its binding");
    const root = await roots.create("cg-fn-scoped-warm-");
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
    useTypeScriptEngine("a Python name read before its binding");
    const root = await roots.create("cg-fn-scoped-reopened-");
    const cacheDir = await roots.create("cg-fn-scoped-reopened-cache-");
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

/**
 * The same assertions through every build: a cold build, a cold and a reopened disk build, the warm builds that reuse
 * cached modules (the second extracts nothing again), and a build that reads only the disk cache.
 */
function itAnswersInEveryBuild(
  sources: Sources,
  check: (root: string, snapshot: AgentProjectSnapshot) => Promise<void>,
): void {
  it("answers in every index mode", async () => {
    useTypeScriptEngine("a chain of Python modules", /member chains/);
    await withBatch3Fixture("cg-fn-modes-", sources, async (fixture) => {
      try {
        await eachIndexMode(fixture, async (index) => {
          await check(fixture.root, await snapshotOf(fixture.root, index));
        });
      } finally {
        closeDiskCacheDatabase(fixture.root);
      }
    });
  });

  it.each(WARM_BUILDS)("keeps a warm build equal to a cold build ($name)", async (warm) => {
    useTypeScriptEngine("a chain of Python modules", /member chains/);
    const root = await roots.create("cg-fn-warm-");
    await writeFiles(root, sources);
    try {
      await warmMatchingCold(warm, root);
      const { index, extracted } = await warmMatchingCold(warm, root);
      // `rust-engine-updates.test.ts` counts what the Rust engine reads again.
      if (!RUST_ENGINE) expect(extracted, warm.name).toBe(0);
      await check(root, await snapshotOf(root, index));
    } finally {
      closeDiskCacheDatabase(root);
    }
  });

  it("keeps a build that reads only the disk cache equal to a cold build", async () => {
    useTypeScriptEngine("a chain of Python modules", /member chains/);
    const root = await roots.create("cg-fn-reopened-");
    const cacheDir = await roots.create("cg-fn-reopened-cache-");
    const options: BuildOptions = { cache: "disk", cacheDir, threads: 1, logLevel: "silent" };
    await writeFiles(root, sources);
    try {
      await buildProjectIndexIncremental(root, options);
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
      await check(root, await snapshotOf(root, await buildProjectIndexIncremental(root, options)));
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
}

/**
 * `osmod.path.dirname(value)`, as `os.path.dirname` reads in the standard library. `__all__` lists `path`, which the
 * module declares only as an instance attribute inside a method, so the export names nothing; `dirname` is a loop
 * variable of a function. Neither is a name of the module, so the chain reaches no declaration. `osreal` declares
 * `path` by a module-level import, so its chain reaches the module-level `dirname` of `posixlike` as before.
 */
const CHAIN = {
  posixlike: markedSource("posixlike.py", ["def dirname(p):  # module dirname", "    return p"]),
  osmod: markedSource("osmod.py", [
    "class PathLike:",
    "    def __init__(self, path):",
    "        self.path = path  # attribute named like the export",
    "",
    "",
    '__all__ = ["path", "walk"]',
    "",
    "",
    "def walk(dirs):",
    "    for dirname in dirs:  # loop local named like the member",
    "        print(dirname)",
  ]),
  osreal: markedSource("osreal.py", [
    "import posixlike as path  # a module-level import: a real export",
    "",
    "",
    "def walk(dirs):",
    "    for dirname in dirs:  # loop local named like the member",
    "        print(dirname)",
  ]),
  consumer: markedSource("consumer.py", [
    "import osmod",
    "import osreal",
    "",
    "",
    "def broken(value):",
    "    return osmod.path.dirname(value)  # chain through the attribute",
    "",
    "",
    "def working(value):",
    "    return osreal.path.dirname(value)  # chain through the import",
  ]),
};
const CHAIN_SOURCES = sourcesOf(Object.values(CHAIN));

/** The detailed `calls` and `uses` edges of one snapshot that start in `consumer.py`. */
function consumerEdges(root: string, snapshot: AgentProjectSnapshot): { calls: string[]; uses: string[] } {
  const startsInConsumer = (edge: string): boolean => edge.startsWith("consumer.py:");
  return {
    calls: detailedEdges(root, snapshot.symbolGraph, "calls").filter(startsInConsumer),
    uses: detailedEdges(root, snapshot.symbolGraph, "uses").filter(startsInConsumer),
  };
}

async function expectChainEdges(root: string, snapshot: AgentProjectSnapshot): Promise<void> {
  const edges = consumerEdges(root, snapshot);
  const [call] = placeKeys(CHAIN_SOURCES, [CHAIN.consumer.at("osreal", "# chain through the import")]);
  // Only the chain through a real module export reaches a declaration, the module-level `dirname`.
  expect(edges.calls).toEqual([`consumer.py:working -> posixlike.py:dirname @${call}`]);
  expect(edges.uses).toEqual([expect.stringMatching(/^consumer\.py:working -> posixlike\.py:dirname @/)]);
  expect(edges).toEqual(consumerEdges(root, await coldSnapshot(root)));
}

describe("Python member chains against function-scoped declarations", () => {
  itAnswersInEveryBuild(CHAIN_SOURCES, expectChainEdges);
});

/**
 * Only what a module declares at its top level is a name of the module. A nested def, a nested class and its
 * attribute, the variable and the assignment expression of a comprehension inside a function, and the variable of a
 * module-level comprehension are not; the assignment expression of a module-level comprehension binds outside it, so
 * it is.
 */
const NESTED = markedSource("shapes.py", [
  "def outer(rows):  # outer def",
  "    def inner():  # nested def",
  "        return 1",
  "",
  "    class Inner:  # nested class",
  "        attr = 1  # nested attr",
  "",
  "    return [y for y in rows if (w := y)]  # function comprehension",
  "",
  "",
  "squares = [x for x in range(3) if (z := x)]  # module comprehension",
]);
const NESTED_IMPORT = markedSource("consumer.py", [
  "from shapes import outer, inner, Inner, attr, w, x, y, z, squares  # imports",
]);
const NESTED_SOURCES = sourcesOf([NESTED, NESTED_IMPORT]);

/** Each name the consumer imports, and the declaration go-to-definition reaches. */
const NESTED_NAMES: ReadonlyArray<readonly [string, Place | "not_found"]> = [
  ["outer", NESTED.at("outer", "# outer def")],
  ["inner", "not_found"],
  ["Inner", "not_found"],
  ["attr", "not_found"],
  ["w", "not_found"],
  ["x", "not_found"],
  ["y", "not_found"],
  ["z", NESTED.at("z", "# module comprehension")],
  ["squares", NESTED.at("squares", "# module comprehension")],
];

async function expectNestedScopeNames(root: string, snapshot: AgentProjectSnapshot): Promise<void> {
  const probe: ProbeSites = {
    uses: NESTED_NAMES.map(([name]) => NESTED_IMPORT.site(name, "# imports")),
    declarations: [],
    rename: false,
  };
  const answers = await probeAnswers(root, snapshot, probe);
  expect(answers.gotos).toEqual(
    NESTED_NAMES.map(([, target]) => (target === "not_found" ? target : placeKeys(NESTED_SOURCES, [target])[0]!)),
  );
  expect(answers).toEqual(await probeAnswers(root, await coldSnapshot(root), probe));
}

describe("Python names declared in nested scopes", () => {
  itAnswersInEveryBuild(NESTED_SOURCES, expectNestedScopeNames);
});

/**
 * A star import brings in the names a module declares at its top level. A module whose only top-level name is private
 * has none, so the loop variable and the assignment inside its function are not imported.
 */
const STAR_MODULE = markedSource("m.py", [
  "def _private(rows):",
  "    for row_name in rows:  # star loop",
  "        print(row_name)",
  "    inner_value = 1  # star assignment",
  "    return inner_value",
]);
const STAR_CONSUMER = markedSource("consumer.py", [
  "from m import *",
  "",
  "print(row_name, inner_value)  # star uses",
  "",
  "",
  "def use():",
  "    return row_name, inner_value  # function uses",
]);
const STAR_SOURCES = sourcesOf([STAR_MODULE, STAR_CONSUMER]);

async function expectStarNames(root: string, snapshot: AgentProjectSnapshot): Promise<void> {
  const probe: ProbeSites = {
    uses: [STAR_CONSUMER.site("row_name", "# star uses"), STAR_CONSUMER.site("inner_value", "# star uses")],
    declarations: [],
    rename: false,
  };
  const answers = await probeAnswers(root, snapshot, probe);
  expect(answers.gotos).toEqual(["not_found", "not_found"]);
  expect(answers).toEqual(await probeAnswers(root, await coldSnapshot(root), probe));
  // The star import binds no name, so the graph holds no import of the consumer and no use of a module name.
  const imports = [...snapshot.symbolGraph.nodes.values()].filter((node) => node.kind === "import");
  expect(imports.map((node) => node.name)).toEqual([]);
  expect(withoutSites(detailedEdges(root, snapshot.symbolGraph, "uses"))).toEqual([]);
}

describe("Python star imports against function-scoped declarations", () => {
  itAnswersInEveryBuild(STAR_SOURCES, expectStarNames);
});

/**
 * A function in `ast.zig` has a parameter named `ast`, as the namespace `analysis.zig` imports under that name, and
 * `analysis.zig` reads a field named `ast`. The field reaches no declaration of the imported file, and the call
 * through the namespace still reaches `helper`.
 */
const ZIG_SOURCES = sourcesOf([
  markedSource("ast.zig", [
    "pub const Context = struct {",
    "    pub fn append(self: *Context, ast: *const u32) void {",
    "        _ = self;",
    "        _ = ast;",
    "    }",
    "};",
    "",
    "pub fn helper() u32 {",
    "    return 1;",
    "}",
  ]),
  markedSource("analysis.zig", [
    'const ast = @import("ast.zig");',
    "",
    "const Decl = struct { ast: u32 };",
    "",
    "pub fn mut(decl: Decl) u32 {",
    "    return decl.ast + ast.helper();",
    "}",
  ]),
]);

async function expectZigNamespaceMembers(root: string, snapshot: AgentProjectSnapshot): Promise<void> {
  const startsInMut = (edge: string): boolean => edge.startsWith("analysis.zig:mut -> ");
  const calls = withoutSites(detailedEdges(root, snapshot.symbolGraph, "calls")).filter(startsInMut);
  const uses = withoutSites(detailedEdges(root, snapshot.symbolGraph, "uses")).filter(startsInMut);
  expect(calls).toEqual(["analysis.zig:mut -> ast.zig:helper"]);
  expect(uses).toEqual(["analysis.zig:mut -> ast.zig:helper"]);
  const cold = await coldSnapshot(root);
  expect(withoutSites(detailedEdges(root, snapshot.symbolGraph, "uses"))).toEqual(
    withoutSites(detailedEdges(root, cold.symbolGraph, "uses")),
  );
}

describe("Zig namespace members against function-scoped declarations", () => {
  itAnswersInEveryBuild(ZIG_SOURCES, expectZigNamespaceMembers);
});

/**
 * TypeScript declares its exports explicitly, so a module-level `name` is the export whatever a function above it
 * holds: the answers are those of a project with no local at all, and those the same files gave before a function
 * local carried a fact.
 */
const TS_MODULE = markedSource("m.ts", [
  "export function walk(rows: string[]): string {",
  "  const name = rows[0]; // local",
  "  return name; // local read",
  "}",
  "",
  'export const name = "module"; // module',
]);
const TS_CONSUMER = markedSource("consumer.ts", [
  'import { name } from "./m"; // import line',
  'import * as m from "./m";',
  "",
  "console.log(name, m.name); // uses",
]);
const TS_SOURCES = sourcesOf([TS_MODULE, TS_CONSUMER]);

async function expectTypeScriptNames(root: string, snapshot: AgentProjectSnapshot): Promise<void> {
  const declaration = spot(TS_MODULE, "name", "// module");
  const uses = [
    spot(TS_CONSUMER, "name", "// import line"),
    spot(TS_CONSUMER, "name", "// uses", 1),
    spot(TS_CONSUMER, "name", "// uses", 2),
  ];
  const local = [spot(TS_MODULE, "name", "// local"), spot(TS_MODULE, "name", "// local read")];
  const keysOf = (spots: readonly Spot[]): string[] =>
    placeKeys(
      TS_SOURCES,
      spots.map((entry) => entry.place),
    );
  const answers = await probeAnswers(root, snapshot, {
    uses: uses.map((entry) => entry.site),
    declarations: [declaration.site, local[0]!.site],
    rename: true,
    newName: "renamed",
  });
  expect(answers.gotos).toEqual(uses.map(() => keysOf([declaration])[0]));
  expect(answers.references).toMatchObject([
    { coverage: "complete", sites: keysOf([declaration, ...uses]) },
    { sites: keysOf(local) },
  ]);
  expect(answers.renames).toMatchObject([
    { safe: true, sites: keysOf([declaration, ...uses]) },
    { sites: keysOf(local) },
  ]);
}

describe("TypeScript module names beside a function-scoped declaration", () => {
  itAnswersInEveryBuild(TS_SOURCES, expectTypeScriptNames);
});
