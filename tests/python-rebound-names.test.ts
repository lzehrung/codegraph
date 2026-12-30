import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { buildProjectIndex, type ProjectIndex } from "../src/index.js";
import {
  expectGoto,
  expectReferences,
  withBatch3Fixture,
  type Batch3Fixture,
  type Place,
} from "./helpers/csharp-java-batch3-fixture.js";
import { expectRenameDoubt } from "./helpers/coverage-witness.js";
import { markedSource, type MarkedSource } from "./helpers/marked-source.js";
import {
  PYTHON_MODULE_REBIND,
  PYTHON_MODULE_REBIND_SOURCES,
  PYTHON_MODULE_REBIND_USER,
  pythonModuleRebindSites,
} from "./helpers/python-module-export-fixture.js";
import { editKeys, placeKeys, previewRenameAt } from "./helpers/rename-edits.js";
import { snapshotOf } from "./helpers/warm-builds.js";

afterEach(() => {
  clearMemoryCache();
});

async function inEveryIndexMode(
  prefix: string,
  sources: Record<string, string>,
  check: (fixture: Batch3Fixture, index: ProjectIndex) => Promise<void>,
): Promise<void> {
  await withBatch3Fixture(prefix, sources, async (fixture) => {
    const options = { threads: 1, logLevel: "silent" } as const;
    try {
      await check(fixture, await buildProjectIndex(fixture.root, { ...options, cache: "memory" }));
      await check(fixture, await buildProjectIndex(fixture.root, { ...options, cache: "disk" }));
      closeDiskCacheDatabase(fixture.root);
      clearMemoryCache();
      await check(fixture, await buildProjectIndex(fixture.root, { ...options, cache: "disk" }));
    } finally {
      closeDiskCacheDatabase(fixture.root);
    }
  });
}

/** A rename started at `declaration` edits exactly `group`, and the answers for every site of it agree. */
async function expectGroup(
  fixture: Batch3Fixture,
  index: ProjectIndex,
  group: readonly Place[],
  declaration: Place,
  renameable: boolean,
  doubt?: string,
): Promise<void> {
  for (const place of group) await expectReferences(fixture, index, place, group, "complete");
  if (!renameable) return;
  const preview = await previewRenameAt(fixture, index, await snapshotOf(fixture.root, index), declaration);
  if (doubt) expectRenameDoubt(preview, doubt);
  else expect(preview.safe, "rename is safe").toBe(true);
  expect(editKeys(fixture, preview)).toEqual(placeKeys(fixture.sources, group));
}

/** The same for a variable that the code also deletes or reads by its name, so that no rename of it is safe. */
async function expectUnsafeGroup(
  fixture: Batch3Fixture,
  index: ProjectIndex,
  group: readonly Place[],
  declaration: Place,
): Promise<void> {
  await expectGroup(fixture, index, group, declaration, false);
  const preview = await previewRenameAt(fixture, index, await snapshotOf(fixture.root, index), declaration);
  expect(preview.safe).toBe(false);
  expect(editKeys(fixture, preview)).toEqual(placeKeys(fixture.sources, group));
}

/**
 * A loop or starred target that rebinds a parameter names the same variable as the parameter: the parameter, every read,
 * and the later declaration answer with one group, and a same-named parameter of another function stays out of it.
 */
const PARAMETERS = markedSource("main.py", [
  "def loop_param(option_string, /):  # loop param",
  "    chars = option_string  # loop first read",
  "    for option_string in chars:  # loop target",
  "        print(option_string)  # loop body read",
  "    return option_string  # loop return",
  "",
  "",
  "def starred_param(pattern, *args):  # starred param",
  "    if args:  # starred first read",
  "        count, *args = args  # starred target",
  "        if args:  # starred later read",
  "            return count, args  # starred return",
  "    return pattern",
  "",
  "",
  "def plain_param(value, /):  # plain param",
  "    print(value)  # plain first read",
  "    value = 2  # plain assignment",
  "    return value  # plain return",
  "",
  "",
  "def decoy(option_string, args, value):  # decoy params",
  "    return option_string, args, value  # decoy reads",
]);

describe("Python parameters rebound by a loop, starred or plain target", () => {
  it("answers one group for the parameter, its reads and the later declaration", async () => {
    const at = PARAMETERS.at;
    const loop = [
      at("option_string", "def loop_param"),
      at("option_string", "chars = option_string"),
      at("option_string", "for option_string"),
      at("option_string", "print(option_string)"),
      at("option_string", "return option_string"),
    ];
    const starred = [
      at("args", "def starred_param"),
      at("args", "if args:  # starred first"),
      at("args", "count, *args = args"),
      at("args", "count, *args = args", 2),
      at("args", "if args:  # starred later"),
      at("args", "return count, args"),
    ];
    const plain = [
      at("value", "def plain_param"),
      at("value", "print(value)  # plain"),
      at("value", "value = 2"),
      at("value", "return value  # plain"),
    ];
    const decoy = [at("option_string", "def decoy"), at("args", "def decoy"), at("value", "def decoy")];
    await inEveryIndexMode("cg-py-rebound-params-", { [PARAMETERS.name]: PARAMETERS.text }, async (fixture, index) => {
      await expectGoto(fixture, index, at("option_string", "print(option_string)"), loop[0]!);
      await expectGoto(fixture, index, at("option_string", "for option_string"), loop[0]!);
      await expectGroup(fixture, index, loop, at("option_string", "for option_string"), true);
      await expectGoto(fixture, index, at("args", "return count, args"), starred[0]!);
      await expectGroup(fixture, index, starred, at("args", "count, *args = args"), true);
      await expectGroup(fixture, index, plain, at("value", "value = 2"), true);
      // The decoy function's own parameters read their own reads only.
      await expectReferences(
        fixture,
        index,
        decoy[0]!,
        [decoy[0]!, at("option_string", "return option_string,")],
        "complete",
      );
    });
  });
});

const KEYWORD_REBINDS = markedSource("main.py", [
  "def g(dest):",
  "    return dest  # callee value",
  "",
  "def rec(rows, depth, acc=0):",
  "    for acc in rows:  # loop target",
  "        g(dest=acc)  # loop body",
  "    return rec((), depth - 1, acc=acc) if depth else acc",
  "",
  "def unpack(rows, depth, acc=()):",
  "    first, *acc = rows  # starred target",
  "    return unpack(rows, depth - 1, acc=acc) if depth else acc",
  "",
  "def uncertain(uncertain, rows, acc=0):",
  "    for acc in rows:  # uncertain target",
  "        print(acc)  # uncertain body",
  "    return uncertain(acc=acc)",
  "",
  "def use(rows):",
  "    for dest in rows:  # local target",
  "        g(dest=dest)  # local label and value",
  "    return dest  # local return",
  "",
  "rec((), 0, acc=3)  # other caller",
]);

describe("Python keyword labels beside rebound parameters and loop locals", () => {
  it("includes proven recursive labels from either a loop or a starred binding site", async () => {
    const { at } = KEYWORD_REBINDS;
    const cases = [
      {
        param: at("acc", "def rec"),
        target: at("acc", "loop target"),
        label: at("acc", "return rec"),
        reads: [
          at("acc", "loop body"),
          at("acc", "return rec", 2),
          at("acc", "return rec", 3),
          at("acc", "other caller"),
        ],
      },
      {
        param: at("acc", "def unpack"),
        target: at("acc", "starred target"),
        label: at("acc", "return unpack"),
        reads: [at("acc", "return unpack", 2), at("acc", "return unpack", 3)],
      },
    ];
    const sources = { [KEYWORD_REBINDS.name]: KEYWORD_REBINDS.text };
    await inEveryIndexMode("cg-py-rebound-recursive-labels-", sources, async (fixture, index) => {
      for (const { param, target, label, reads } of cases) {
        await expectGoto(fixture, index, target, param);
        await expectGoto(fixture, index, label, param);
        const sites = [param, target, label, ...reads];
        await expectReferences(fixture, index, target, sites, "complete");
        await expectReferences(fixture, index, param, sites, "complete");
        const preview = await previewRenameAt(fixture, index, await snapshotOf(fixture.root, index), target);
        expect(editKeys(fixture, preview)).toEqual(placeKeys(sources, sites));
        expect(preview.safe).toBe(false);
      }
      await expectGoto(fixture, index, at("acc", "other caller"), at("acc", "def rec"));
    });
  });

  it("keeps unproven labels partial and unrelated keyword labels out of loop references", async () => {
    const { at } = KEYWORD_REBINDS;
    const sources = { [KEYWORD_REBINDS.name]: KEYWORD_REBINDS.text };
    const param = at("acc", "def uncertain");
    const rebound = at("acc", "uncertain target");
    const uncertainLabel = at("acc", "return uncertain");
    const local = at("dest", "local target");
    const localLabel = at("dest", "local label and value");
    const localValue = at("dest", "local label and value", 2);
    await inEveryIndexMode("cg-py-rebound-unproven-labels-", sources, async (fixture, index) => {
      await expectGoto(fixture, index, uncertainLabel, "not_found");
      await expectReferences(
        fixture,
        index,
        rebound,
        [param, rebound, at("acc", "uncertain body"), at("acc", "return uncertain", 2)],
        "partial",
      );
      await expectGoto(fixture, index, localLabel, at("dest", "def g(dest)"));
      await expectGoto(fixture, index, localValue, local);
      await expectReferences(fixture, index, local, [local, localValue, at("dest", "local return")], "complete");
    });
  });
});

const IMPORT_PATHS = markedSource("pkg/use.py", [
  "def run(values):",
  "    import pkg.items  # dotted import",
  "    from pkg.items import emit as send  # from import",
  "    from .items import emit as relay  # relative import",
  "    for items in values:  # loop target",
  "        send(items)  # alias reads value",
  "        relay(items)  # relative alias reads value",
  "    return pkg.items.emit(items)  # qualified call",
]);

it("keeps dotted import module paths out of same-named loop references and edits", async () => {
  const { at } = IMPORT_PATHS;
  const module = markedSource("pkg/items.py", ["def emit(value):", "    return value"]);
  const sources = { "pkg/__init__.py": "", [module.name]: module.text, [IMPORT_PATHS.name]: IMPORT_PATHS.text };
  const target = at("items", "loop target");
  const localSites = [
    target,
    at("items", "alias reads value"),
    at("items", "relative alias reads value"),
    at("items", "qualified call", 2),
  ];
  await inEveryIndexMode("cg-py-loop-import-paths-", sources, async (fixture, index) => {
    await expectGroup(fixture, index, localSites, target, true);
    for (const marker of ["dotted import", "from import", "relative import"]) {
      await expectGoto(fixture, index, at("items", marker), module.at("def", "def emit"));
    }
    const callee = module.at("emit", "def emit");
    await expectGoto(fixture, index, at("send", "alias reads value"), callee);
    await expectGoto(fixture, index, at("relay", "relative alias reads value"), callee);
    await expectGoto(fixture, index, at("emit", "qualified call"), callee);
  });
});

/**
 * A later declaration of a local (a second loop target, a tuple target, a reassignment) names the same variable as the
 * first: it answers with the whole group and the same rename, never `complete` with its own site alone.
 */
const LATER = markedSource("main.py", [
  "def update(other, kwds):",
  "    if other:",
  "        for key in other:  # first key",
  "            print(key)  # first read",
  "    else:",
  "        for key, value in kwds:  # second key",
  "            print(key, value)  # second read",
  "    for key in kwds:  # third key",
  "        print(key)  # third read",
  "    entry = 1  # entry first",
  "    print(entry)  # entry read",
  "    entry = 2  # entry second",
  "    return entry  # entry return",
  "",
  "",
  "def decoy(kwds):",
  "    for key in kwds:  # decoy key",
  "        print(key)  # decoy read",
]);

describe("Python later declarations of a local", () => {
  it("answer for the whole variable from every declaration", async () => {
    const at = LATER.at;
    const key = [
      at("key", "for key in other"),
      at("key", "print(key)  # first read"),
      at("key", "for key, value in kwds"),
      at("key", "print(key, value)"),
      at("key", "for key in kwds"),
      at("key", "print(key)  # third read"),
    ];
    const entry = [
      at("entry", "entry = 1"),
      at("entry", "print(entry)"),
      at("entry", "entry = 2"),
      at("entry", "return entry"),
    ];
    const decoy = [at("key", "for key in kwds:  # decoy"), at("key", "print(key)  # decoy read")];
    await inEveryIndexMode("cg-py-later-declarations-", { [LATER.name]: LATER.text }, async (fixture, index) => {
      await expectGroup(fixture, index, key, at("key", "for key, value in kwds"), true);
      await expectGroup(fixture, index, key, at("key", "for key in kwds"), true);
      await expectGroup(fixture, index, entry, at("entry", "entry = 2"), true);
      await expectGroup(fixture, index, decoy, decoy[0]!, true);
    });
  });
});

function moduleLoops(count: number): MarkedSource {
  return markedSource("loops.py", [
    "values = [c * 2 for c in (20, 30)]  # comprehension",
    "for c in (1, 2):  # first target",
    "    values.append(c)  # first read",
    "for c, unused in ((3, 0),):  # second target",
    "    values.append(c)  # second read",
    ...(count === 3 ? ["for [c] in ([4],):  # third target", "    values.append(c)  # third read"] : []),
    "head, *c = [0, 5, 6]  # starred target",
    "values.extend(c)  # starred read",
    "c = 7  # reassignment",
    "c += 1  # augmented write",
    "values.append(c)  # last read",
    "del c  # delete",
    "",
    "def decoy():",
    "    c = 9  # local target",
    "    return c  # local read",
    "",
    "print(values, decoy(), 'c' in globals(), 'renamed' in globals())",
  ]);
}

function moduleLoopSites(source: MarkedSource, count: number): Place[] {
  return [
    ...["first target", "first read", "second target", "second read"].map((marker) => source.at("c", `# ${marker}`)),
    ...(count === 3 ? [source.at("c", "# third target"), source.at("c", "# third read")] : []),
    ...["starred target", "starred read", "reassignment", "augmented write", "last read", "delete"].map((marker) =>
      source.at("c", `# ${marker}`),
    ),
  ];
}

const CLASS_LOOPS = markedSource("class_loops.py", [
  "c = 100  # module decoy",
  "class Box:",
  "    sizes = []",
  "    for c in (1, 2):  # first target",
  "        sizes.append(c)  # first read",
  "    for c in (3, 4):  # second target",
  "        sizes.append(c)  # second read",
  "    del c  # delete",
  "",
  "print(Box.sizes, c, 'c' in vars(Box), 'renamed' in vars(Box))  # module read",
]);

describe("Python module and class variable rebindings", () => {
  it.each([2, 3])("answers one variable after %i module loops and del", async (count) => {
    const source = moduleLoops(count);
    const sites = moduleLoopSites(source, count);
    await inEveryIndexMode("cg-py-module-loops-", { [source.name]: source.text }, async (fixture, index) => {
      await expectUnsafeGroup(fixture, index, sites, source.at("c", "# first target"));
      await expectGoto(fixture, index, source.at("c", "# second read"), source.at("c", "# first target"));
      await expectGoto(fixture, index, source.at("c", "# delete"), source.at("c", "# first target"));
      const element = source.at("c", "# comprehension");
      const comprehension = source.at("c", "# comprehension", 2);
      await expectGoto(fixture, index, element, comprehension);
      await expectReferences(fixture, index, comprehension, [element, comprehension], "complete");
      const local = source.at("c", "# local target");
      const localRead = source.at("c", "# local read");
      await expectGoto(fixture, index, localRead, local);
      await expectReferences(fixture, index, local, [local, localRead], "complete");
    });
  });

  it("answers one variable from an assignment, a loop, a global writer and an importing reader", async () => {
    const { declaration, loop, globalWrite, importedRead, sites } = pythonModuleRebindSites();
    await inEveryIndexMode("cg-py-module-rebind-", PYTHON_MODULE_REBIND_SOURCES, async (fixture, index) => {
      await expectGoto(fixture, index, globalWrite, declaration);
      await expectGoto(fixture, index, importedRead, declaration);
      await expectGroup(fixture, index, sites, loop, true);
      const local = PYTHON_MODULE_REBIND.at("c", "# enclosing local");
      const read = PYTHON_MODULE_REBIND.at("c", "# enclosing reads");
      await expectGoto(fixture, index, read, local);
      await expectReferences(
        fixture,
        index,
        local,
        [local, read, PYTHON_MODULE_REBIND.at("c", "# enclosing reads", 2)],
        "complete",
      );
    });
  });

  it.each(["import m", "from m import c as drawn"])(
    "follows an import of a name that only loops bind via %s",
    async (statement) => {
      const module = markedSource("m.py", [
        "for c in (1,):  # first target",
        "    first = c  # first read",
        "for c in (2,):  # second target",
        "    second = c  # second read",
      ]);
      const member = statement === "import m";
      const user = markedSource("user.py", [statement, member ? "value = m.c" : "value = drawn"]);
      const sources = { [module.name]: module.text, [user.name]: user.text };
      const own = ["first target", "first read", "second target", "second read"].map((marker) =>
        module.at("c", `# ${marker}`),
      );
      const edited = [...own, user.at("c", member ? "value =" : statement)];
      const sites = member ? edited : [...edited, user.at("drawn", statement), user.at("drawn", "value =")];
      await inEveryIndexMode("cg-py-unproven-loop-export-", sources, async (fixture, index) => {
        await expectGoto(fixture, index, user.at(member ? "c" : "drawn", "value ="), own[0]!);
        const snapshot = await snapshotOf(fixture.root, index);
        for (const declaration of [own[0]!, own[2]!]) {
          await expectReferences(fixture, index, declaration, sites, "complete");
          const preview = await previewRenameAt(fixture, index, snapshot, declaration);
          expect(preview.safe).toBe(true);
          expect(editKeys(fixture, preview)).toEqual(placeKeys(sources, edited));
        }
      });
    },
  );

  it("unites class-body loops without merging a module variable of the same name", async () => {
    const sites = ["first target", "first read", "second target", "second read", "delete"].map((marker) =>
      CLASS_LOOPS.at("c", `# ${marker}`),
    );
    await inEveryIndexMode("cg-py-class-loops-", { [CLASS_LOOPS.name]: CLASS_LOOPS.text }, async (fixture, index) => {
      await expectUnsafeGroup(fixture, index, sites, sites[0]!);
      await expectGoto(fixture, index, CLASS_LOOPS.at("c", "# second read"), sites[0]!);
      const decoy = CLASS_LOOPS.at("c", "# module decoy");
      const read = CLASS_LOOPS.at("c", "# module read");
      await expectGoto(fixture, index, read, decoy);
      await expectReferences(fixture, index, decoy, [decoy, read], "partial");
    });
  });
});

function runPython(root: string, script: string): string {
  const run = spawnSync("python3", ["-B", script], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 5000 });
  if (run.error) throw run.error;
  expect(run.status, run.stderr).toBe(0);
  return run.stdout.trim();
}

it.skipIf(spawnSync("python3", ["--version"], { windowsHide: true, timeout: 5000 }).status !== 0)(
  "Python module and class rename edits preserve execution and leave neither deleted name bound",
  async () => {
    const source = moduleLoops(3);
    const { declaration, loop, globalWrite } = pythonModuleRebindSites();
    const sources = {
      [source.name]: source.text,
      [CLASS_LOOPS.name]: CLASS_LOOPS.text,
      ...PYTHON_MODULE_REBIND_SOURCES,
    };
    const cases = [
      {
        script: source.name,
        anchors: ["first target", "second target", "third target"].map((marker) => source.at("c", `# ${marker}`)),
        output: "[40, 60, 1, 2, 3, 4, 5, 6, 8] 9 False False",
      },
      {
        script: CLASS_LOOPS.name,
        anchors: [CLASS_LOOPS.at("c", "# first target"), CLASS_LOOPS.at("c", "# second target")],
        output: "[1, 2, 3, 4] 100 False False",
      },
      {
        script: PYTHON_MODULE_REBIND_USER.name,
        anchors: [declaration, loop, globalWrite],
        output: "2 6 6",
      },
    ];
    await withBatch3Fixture("cg-py-executable-rebind-", sources, async (fixture) => {
      const index = await buildProjectIndex(fixture.root, { cache: "off", threads: 1 });
      const snapshot = await snapshotOf(fixture.root, index);
      for (const { script, anchors, output } of cases) {
        expect(runPython(fixture.root, script)).toBe(output);
        for (const anchor of anchors) {
          const preview = await previewRenameAt(fixture, index, snapshot, anchor);
          const updated = { ...sources };
          for (const edit of preview.edits.toReversed()) {
            const text = updated[edit.file]!;
            const { start, end } = edit.range;
            expect(text.slice(start.index, end.index)).toBe(edit.oldText);
            updated[edit.file] = text.slice(0, start.index) + edit.newText + text.slice(end.index);
          }
          await withBatch3Fixture("cg-py-renamed-rebind-", updated, async (renamed) => {
            expect(runPython(renamed.root, script), `${anchor.file}:${anchor.line}`).toBe(output);
          });
          // The two other scripts delete the name and read it from `globals()` or `vars(Box)`.
          expect(preview.safe).toBe(script === PYTHON_MODULE_REBIND_USER.name);
        }
      }
    });
  },
);

const TYPE_PARAMETERS = markedSource("main.py", [
  "def class_case(bases):",
  "    class Box[T: int](*bases): pass",
  "    T, = Box.__type_params__",
  "    print(T)",
  "    class Other[T](*bases): pass",
  "    T, = Other.__type_params__",
  "    return T  # class read",
  "",
  "def function_case():",
  "    def identity[T](value: T) -> T:",
  "        T = value",
  "        return T  # inner read",
  "    T = identity(1)",
  "    return T  # outer read",
  "",
  "def alias_case():",
  "    type Alias[T] = list[T]",
  "    T, = Alias.__type_params__",
  "    type PlainAlias = list[T]",
  "    return T  # alias read",
  "",
  "def decoy():",
  "    T = None  # decoy binding",
  "    return T  # decoy read",
]);

describe("Python PEP 695 type parameters beside same-named value bindings", () => {
  it("keeps type parameters out of local goto, reference and rename groups", async () => {
    const at = TYPE_PARAMETERS.at;
    const group = [at("T", "T, = Box"), at("T", "print(T)"), at("T", "T, = Other"), at("T", "# class read")];
    const inner = [at("T", "T = value"), at("T", "# inner read")];
    const outer = [at("T", "T = identity"), at("T", "# outer read")];
    const alias = [at("T", "T, = Alias"), at("T", "type PlainAlias"), at("T", "# alias read")];
    const decoy = [at("T", "# decoy binding"), at("T", "# decoy read")];
    const typeNames = [
      [at("T", "class Box")],
      [at("T", "class Other")],
      [at("T", "def identity"), at("T", "def identity", 2), at("T", "def identity", 3)],
      [at("T", "type Alias["), at("T", "type Alias[", 2)],
    ];
    await inEveryIndexMode(
      "cg-py-type-params-",
      { [TYPE_PARAMETERS.name]: TYPE_PARAMETERS.text },
      async (fixture, index) => {
        await expectGroup(fixture, index, group, group[2]!, true);
        for (const binding of [inner, outer, alias, decoy]) {
          await expectGoto(fixture, index, binding[1]!, binding[0]!);
          await expectGroup(fixture, index, binding, binding[0]!, true);
        }
        await expectGoto(fixture, index, group[3]!, group[0]!);
        for (const uses of typeNames) {
          for (const use of uses) await expectGoto(fixture, index, use, uses[0]!);
        }
      },
    );
  });
});

/**
 * A class or def declared in a function is read inside a comprehension, a generator, a lambda and a nested function of
 * that function; every one of those reads belongs to it, and a same-named class of another function does not.
 */
const LOCAL_USES = markedSource("main.py", [
  "def build(opts):",
  "    class Item:  # item class",
  "        pass",
  "",
  "    def parse(value):  # parse def",
  "        return value",
  "",
  "    items = [Item() for _ in opts]  # item comprehension",
  "    parsed = {parse(value) for value in opts}  # parse set comprehension",
  "    lazy = list(parse(value) for value in opts)  # parse generator",
  "    make = lambda: Item  # item lambda",
  "",
  "    def nested():  # nested def",
  "        return parse  # parse nested",
  "",
  "    return items, parsed, lazy, make, nested, Item, parse  # final reads",
  "",
  "",
  "def decoy(opts):",
  "    class Item:  # decoy item",
  "        pass",
  "",
  "    return [Item() for _ in opts]  # decoy use",
]);

describe("Python local classes and defs read in nested scopes", () => {
  it("find the reads inside comprehensions, generators, lambdas and nested functions", async () => {
    const at = LOCAL_USES.at;
    const item = [
      at("Item", "class Item:  # item class"),
      at("Item", "items = [Item()"),
      at("Item", "make = lambda: Item"),
      at("Item", "return items, parsed, lazy, make, nested, Item, parse"),
    ];
    const parse = [
      at("parse", "def parse(value)"),
      at("parse", "parsed = {parse(value)"),
      at("parse", "lazy = list(parse(value)"),
      at("parse", "return parse  # parse nested"),
      at("parse", "return items, parsed, lazy, make, nested, Item, parse"),
    ];
    const decoy = [at("Item", "class Item:  # decoy item"), at("Item", "return [Item() for _ in opts]  # decoy use")];
    await inEveryIndexMode("cg-py-local-uses-", { [LOCAL_USES.name]: LOCAL_USES.text }, async (fixture, index) => {
      await expectGroup(fixture, index, item, item[0]!, true);
      await expectGroup(fixture, index, parse, parse[0]!, true);
      await expectGroup(fixture, index, decoy, decoy[0]!, true);
    });
  });
});

/**
 * A class member is no name of its module. A module attribute, a star import and an export list reach the module-level
 * declaration of the name, or nothing where the module declares none; a same-named class member keeps its own group.
 */
const LIBRARY = markedSource("lib.py", [
  "__all__ = ['firstweekday', 'encode']  # export list",
  "",
  "",
  "class Calendar:",
  "    def __init__(self, firstweekday=0):",
  "        self.firstweekday = firstweekday  # instance attribute",
  "",
  "    firstweekday = property(lambda self: 0)  # class property",
  "",
  "    def encode(self, value):  # class method",
  "        return value",
  "",
  "",
  "firstweekday = Calendar().firstweekday  # module declaration",
]);
const CONSUMER = markedSource("consumer.py", [
  "import lib",
  "",
  "",
  "def use():",
  "    first = lib.firstweekday  # module member read",
  "    return first, lib.encode  # module member without declaration",
]);
const STAR = markedSource("star.py", [
  "from lib import *",
  "",
  "",
  "def use():",
  "    return firstweekday, encode  # star reads",
]);

describe("Python module names and class members of the same name", () => {
  it("reach the module-level declaration and no class member", async () => {
    const declaration = LIBRARY.at("firstweekday", "module declaration");
    const moduleSites = [
      declaration,
      CONSUMER.at("firstweekday", "module member read"),
      STAR.at("firstweekday", "star reads"),
    ];
    const sources = {
      [LIBRARY.name]: LIBRARY.text,
      [CONSUMER.name]: CONSUMER.text,
      [STAR.name]: STAR.text,
    };
    await inEveryIndexMode("cg-py-module-names-", sources, async (fixture, index) => {
      await expectGoto(fixture, index, CONSUMER.at("firstweekday", "module member read"), declaration);
      await expectGoto(fixture, index, STAR.at("firstweekday", "star reads"), declaration);
      await expectGoto(fixture, index, CONSUMER.at("encode", "module member without declaration"), "not_found");
      await expectGoto(fixture, index, STAR.at("encode", "star reads"), "not_found");
      await expectReferences(fixture, index, declaration, moduleSites, "complete");
      // The class members keep their own list and read nothing of the consumers. An access through an instance stays open.
      const property = LIBRARY.at("firstweekday", "class property");
      const access = LIBRARY.at("firstweekday", "module declaration", 2);
      await expectReferences(fixture, index, property, [property, access], "partial");
      const method = LIBRARY.at("encode", "class method");
      await expectReferences(fixture, index, method, [method], "partial");
    });
  });
});

/** A module without an export list lists its class members as exports, yet none of them is a name a star import brings in. */
const WIDGETS = markedSource("widgets.py", [
  "class Widget:",
  "    def wm_state(self, newstate=None):",
  "        return newstate",
  "",
  "    state = wm_state  # class member",
  "",
  "",
  "def configure(widget, state=None):",
  "    return state",
]);
const WIDGET_STAR = markedSource("widget_star.py", [
  "from widgets import *",
  "",
  "",
  "def use(button):",
  "    button.configure(state=1)  # keyword label",
  "    return state  # bare read",
]);

describe("Python star imports of a module without an export list", () => {
  it("bring in no class member", async () => {
    const member = WIDGETS.at("state", "class member");
    const sources = { [WIDGETS.name]: WIDGETS.text, [WIDGET_STAR.name]: WIDGET_STAR.text };
    await inEveryIndexMode("cg-py-star-members-", sources, async (fixture, index) => {
      await expectGoto(fixture, index, WIDGET_STAR.at("state", "keyword label"), "not_found");
      await expectGoto(fixture, index, WIDGET_STAR.at("state", "bare read"), "not_found");
      // The unrelated keyword label is not an edit but cannot yet be ruled out by lookup.
      await expectReferences(fixture, index, member, [member], WIDGET_STAR.at("state", "keyword label"));
    });
  });
});
