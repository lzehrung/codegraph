import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { closeDiskCacheDatabase, clearMemoryCache } from "../src/indexer/build-cache.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import {
  coldSnapshot,
  edges,
  probeAnswers,
  snapshotOf,
  warmMatchingCold,
  WARM_BUILDS,
  writeFiles,
} from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();
afterEach(() => roots.cleanup());

const init = "pkg/__init__.py";
const child = "pkg/child.py";
const childSource = '__all__ = ["hit"]\ndef hit(): return 1\n';
const decoy = "decoy.py";
const load = "from .child import *\n";
const sources = {
  [init]: load,
  [child]: childSource,
  [decoy]: "def hit(): return 2\n",
  "use.py": "import pkg\ndef consume(): return pkg.child.hit()\n",
};
const external = { file: "use.py", line: 2, token: "hit" };

it.each([
  ["from pkg.child import hit\n", ""],
  [load, "import pkg.child\n"],
] as const)("finds an initialized submodule beside an excluded namespace (%j)", async (submodule, dotted) => {
  const root = await roots.create("cg-python-loaded-child-");
  await writeFiles(root, {
    ...sources,
    [init]: `from prior import *\n${submodule}${dotted}def inside(): return child.hit()\nexported = child.__all__\n`,
    "prior.py": "import decoy as child\n__all__ = []\n",
  });
  const snapshot = await coldSnapshot(root);
  const insideLine = dotted ? 4 : 3;
  const answers = await probeAnswers(root, snapshot, {
    uses: [
      { file: init, line: insideLine, token: "hit" },
      external,
      { file: init, line: insideLine + 1, token: "__all__" },
    ],
    declarations: [
      { file: child, line: 2, token: "hit" },
      { file: decoy, line: 1, token: "hit" },
    ],
    rename: true,
  });
  expect(answers.gotos).toEqual([`${child}:2:5`, `${child}:2:5`, `${child}:1:1`]);
  expect(answers.calls.map((edge) => edge.split(" @")[0])).toEqual([
    `${init}:inside -> ${child}:hit`,
    `use.py:consume -> ${child}:hit`,
  ]);
  expect(answers.references[0]).toEqual(
    expect.objectContaining({ sites: expect.arrayContaining([`${init}:${insideLine}:28`, "use.py:2:33"]) }),
  );
  expect(answers.references[1]).toEqual(expect.objectContaining({ sites: ["decoy.py:1:5"] }));
  expect(answers.renames[0]).toEqual(
    expect.objectContaining({ sites: expect.arrayContaining([`${init}:${insideLine}:28`, "use.py:2:33"]) }),
  );
  expect(edges(snapshot.index, root)).toContain(`${init} -> ${child}`);
});

// The answers for the early read, the call behind the load, the call and the name behind the later binding, and the call in
// the other file. Between two stars nobody says which of them a call means.
it.each([
  ["def child(): return 3\n", [`${init}:4:5`, `${child}:2:5`, "not_found", `${init}:4:5`, "not_found"]],
  ["from later import *\n", ["not_found", "not_found", "decoy.py:1:5", "decoy.py:1:1", "decoy.py:1:5"]],
  ["from missing import *\n", ["not_found", "not_found", `${child}:2:5`, `${child}:1:1`, "not_found"]],
  ["from dynamic import *\n", ["not_found", "not_found", "decoy.py:1:5", "not_found", "decoy.py:1:5"]],
] as const)("applies later bindings only to the uses after the load (%j)", async (later, gotos) => {
  const root = await roots.create("cg-python-child-rebind-");
  await writeFiles(root, {
    ...sources,
    [init]: `early = child\n${load}before = child.hit()\n${later}after = child.hit()\n`,
    "later.py": 'import decoy as child\n__all__ = ["child"]\n',
    "dynamic.py": 'import decoy as child\n__all__ = ["child"] if flag else []\n',
  });
  const answers = await probeAnswers(root, await coldSnapshot(root), {
    uses: [
      { file: init, line: 1, token: "child" },
      { file: init, line: 3, token: "hit" },
      { file: init, line: 5, token: "hit" },
      { file: init, line: 5, token: "child" },
      external,
    ],
    declarations: [],
    rename: false,
  });
  expect(answers.gotos).toEqual(gotos);
  // Only a list that is written out makes the call certain.
  expect(answers.calls.map((edge) => edge.split(" @")[0])).toEqual(
    later.includes("later") ? ["use.py:consume -> decoy.py:hit"] : [],
  );
});

// The answers for the call before and the one behind the local binding, and for the calls in the other files.
it.each([
  ["child = None\n", "child = 2\n", "not_found", "not_found", "not_found"],
  ["def child(): return 0\n", "def child(): return 2\n", "not_found", "not_found", "not_found"],
  ["", "if flag:\n    child = 2\n", "not_found", "not_found", `${child}:2:5`],
  [
    "",
    "try:\n    from unindexed import hit as child\nexcept ImportError:\n    pass\n",
    `${child}:2:5`,
    `${child}:2:5`,
    `${child}:2:5`,
  ],
  ["", "def lazy():\n    from . import child\n    return child\n", `${child}:2:5`, `${child}:2:5`, `${child}:2:5`],
  ["", "if flag:\n    from . import child\n", `${child}:2:5`, `${child}:2:5`, `${child}:2:5`],
  ["from prior import *\n", "if flag:\n    child = 2\n", "not_found", "not_found", `${child}:2:5`],
  [
    "",
    "if flag:\n    class child:\n        @staticmethod\n        def hit(): return 2\n",
    `${init}:6:13`,
    `${init}:6:13`,
    `${init}:6:13`,
  ],
  ["def child(): return 0\n", "", "not_found", "not_found", "not_found"],
] as const)(
  "takes nothing for certain about a child that a repeated or conditional local can replace (%j, %j)",
  async (earlier, later, before, after, outside) => {
    const root = await roots.create("cg-python-child-local-");
    const consumers = [external, { ...external, file: "named.py" }, { ...external, file: "star.py" }];
    await writeFiles(root, {
      ...sources,
      [init]: `${earlier}from .child import hit\nbefore = child.hit()\n${later}def after(): return child.hit()\n`,
      "prior.py": "import decoy as child\n",
      "named.py": "from pkg import child\ndef consume(): return child.hit()\n",
      "star.py": "from pkg import *\ndef consume(): return child.hit()\n",
    });
    const beforeLine = earlier ? 3 : 2;
    const afterLine = beforeLine + later.split("\n").length;
    const answers = await probeAnswers(root, await coldSnapshot(root), {
      uses: [
        { file: init, line: beforeLine, token: "hit" },
        { file: init, line: afterLine, token: "hit" },
        ...consumers,
      ],
      declarations: [{ file: child, line: 2, token: "hit" }],
      rename: true,
    });
    expect(answers.gotos).toEqual([before, after, outside, outside, outside]);
    const calls = answers.calls
      .map((edge) => edge.split(" @")[0])
      .filter((edge) => /:(?:after|consume) -> /u.test(edge!));
    // An import inside of a function binds nothing in the package.
    if (!later.startsWith("def lazy")) {
      expect(answers.references[0]).toMatchObject({
        coverage: "partial",
        sites: [`${init}:${beforeLine - 1}:20`, `${child}:2:5`],
      });
      expect(answers.renames[0]).toMatchObject({ safe: false });
      expect(calls).toEqual([]);
      return;
    }
    const uses = [
      `${init}:${beforeLine}:16`,
      `${init}:${afterLine}:27`,
      "named.py:2:29",
      "star.py:2:29",
      "use.py:2:33",
    ];
    for (const answer of [answers.references[0], answers.renames[0]]) {
      expect(answer).toMatchObject({ sites: expect.arrayContaining([`${child}:2:5`, ...uses]) });
    }
    const callers = [`${init}:after`, ...consumers.map(({ file }) => `${file}:consume`)];
    expect(calls).toEqual(callers.map((caller) => `${caller} -> ${child}:hit`).sort());
  },
);

it("does not expose a child that a conditional module import can replace", async () => {
  const root = await roots.create("cg-python-child-conditional-");
  await writeFiles(root, {
    ...sources,
    [init]: "from .child import hit\ntry:\n    import unindexed as child\nexcept ImportError:\n    pass\n",
    "named.py": "from pkg import child\ndef consume(): return child.hit()\n",
  });
  const answers = await probeAnswers(root, await coldSnapshot(root), {
    uses: [external, { ...external, file: "named.py" }],
    declarations: [{ file: child, line: 2, token: "hit" }],
    rename: true,
  });
  expect(answers.gotos).toEqual(["pkg/child.py:2:5", "pkg/child.py:2:5"]);
  expect(answers.calls).toEqual([]);
  expect(answers.references[0]).toEqual(expect.objectContaining({ coverage: "partial" }));
  expect(answers.renames[0]).toEqual(expect.objectContaining({ safe: false }));
});

it.each([
  ["__all__ = []\nimport decoy as child\n", "child"],
  ["import decoy as unrelated\n", "child"],
  ["import decoy as _child\n", "_child"],
] as const)("does not let an excluded later star overwrite the submodule (%j)", async (later, name) => {
  const root = await roots.create("cg-python-child-excluded-");
  const module = `pkg/${name}.py`;
  const main = sources["use.py"].replace(".child", `.${name}`);
  await writeFiles(root, {
    [init]: `from .${name} import hit\nfrom later import *\n`,
    [module]: childSource,
    [decoy]: sources[decoy],
    "later.py": later,
    "use.py": main,
  });
  const answers = await probeAnswers(root, await coldSnapshot(root), {
    uses: [external],
    declarations: [
      { file: module, line: 2, token: "hit" },
      { file: decoy, line: 1, token: "hit" },
    ],
    rename: false,
  });
  expect(answers.gotos).toEqual([`${module}:2:5`]);
  expect(answers.calls.map((edge) => edge.split(" @")[0])).toEqual([`use.py:consume -> ${module}:hit`]);
  expect(answers.references[0]).toEqual(
    expect.objectContaining({
      sites: expect.arrayContaining([`use.py:2:${main.split("\n")[1]!.indexOf("hit") + 1}`]),
    }),
  );
  expect(answers.references[1]).toEqual(expect.objectContaining({ sites: [`${decoy}:1:5`] }));
});

it.each([
  ["", `${child}:2:5`, []],
  ["from competing import *\n", "decoy.py:1:5", ["use.py:consume -> decoy.py:hit"]],
] as const)("does not let a dynamic star bring the same child back (%j)", async (competing, target, calls) => {
  const root = await roots.create("cg-python-child-same-star-");
  await writeFiles(root, {
    ...sources,
    [init]: `${load}${competing}from .maybe import *\n`,
    "pkg/maybe.py": 'from . import child\n__all__ = ("child",) if flag else ()\n',
    "competing.py": "import decoy as child\n",
  });
  const answers = await probeAnswers(root, await coldSnapshot(root), {
    uses: [external],
    declarations: [{ file: child, line: 2, token: "hit" }],
    rename: false,
  });
  expect(answers.gotos).toEqual([target]);
  expect(answers.calls.map((edge) => edge.split(" @")[0])).toEqual(calls);
});

it.each(WARM_BUILDS)("tracks removal and restoration of a direct package load ($name)", async (warm) => {
  const root = await roots.create("cg-python-child-warm-");
  await writeFiles(root, sources);
  try {
    async function check(found: boolean, fileExists: boolean, producer = child): Promise<void> {
      const probe = {
        uses: [external],
        declarations: fileExists ? [{ file: producer, line: 2, token: "hit" }] : [],
        rename: true,
      };
      const { index, cold } = await warmMatchingCold(warm, root);
      const expected = await probeAnswers(root, await snapshotOf(root, cold), probe);
      expect(expected.gotos).toEqual(found ? [`${producer}:2:5`] : ["not_found"]);
      expect(expected.calls.map((edge) => edge.split(" @")[0])).toEqual(
        found ? [`use.py:consume -> ${producer}:hit`] : [],
      );
      expect(await probeAnswers(root, await snapshotOf(root, index), probe)).toEqual(expected);
      if (warm.name.startsWith("disk")) {
        closeDiskCacheDatabase(root);
        clearMemoryCache();
        expect(
          await probeAnswers(root, await snapshotOf(root, await warm.build(root, { timings: {} })), probe),
        ).toEqual(expected);
      }
    }
    await check(true, true);
    await fsp.writeFile(path.join(root, init), `child = None\n${load}child = 2\n`);
    await check(false, true);
    // `import pkg` alone loads no child, but the name can mean nothing else.
    await fsp.writeFile(path.join(root, init), "\n");
    await check(true, true);
    await fsp.writeFile(path.join(root, init), load);
    await check(true, true);
    const renamed = "pkg/renamed.py";
    await fsp.rename(path.join(root, child), path.join(root, renamed));
    await fsp.writeFile(path.join(root, init), "from .renamed import *\n");
    await check(false, false);
    await fsp.writeFile(path.join(root, "use.py"), sources["use.py"].replace(".child", ".renamed"));
    await check(true, true, renamed);
    await fsp.rename(path.join(root, renamed), path.join(root, child));
    await fsp.writeFile(path.join(root, init), load);
    await fsp.writeFile(path.join(root, "use.py"), sources["use.py"]);
    await check(true, true);
    await fsp.unlink(path.join(root, child));
    await check(false, false);
    await fsp.writeFile(path.join(root, child), childSource);
    await check(true, true);
  } finally {
    if (warm.name.startsWith("disk")) closeDiskCacheDatabase(root);
  }
});
