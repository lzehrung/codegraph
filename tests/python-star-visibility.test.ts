import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { closeDiskCacheDatabase, clearMemoryCache } from "../src/indexer/build-cache.js";
import { buildProjectIndex, goToDefinition } from "../src/index.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import {
  coldSnapshot,
  edges,
  probeAnswers,
  snapshotOf,
  warmMatchingCold,
  WARM_BUILDS,
  writeFiles,
  type Site,
} from "./helpers/warm-builds.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

const roots = createTempRootRegistry();
afterEach(() => roots.cleanup());
const declaration = { file: "dep.py", line: 1, token: "run" };
const leaf = "pkg/inner/core.py";
const importer = "from pkg import *\ndef consume():\n    return helpers.run()\n";
const use = { file: "use.py", line: 3, token: "run" };
const direct = { ...use, file: "direct.py" };
const receiverSources = {
  "dep.py": "def run(): return 1\n",
  [leaf]: "import dep as helpers\n",
  "pkg/inner/__init__.py": "from .core import *\n",
  "pkg/__init__.py": "from .inner import *\n",
  "use.py": importer,
  "direct.py": importer.replace("from pkg", "from pkg.inner.core"),
};

it("honors a tuple and literal += through two package levels without hiding explicit imports", async () => {
  useTypeScriptEngine("a Python list that needs no doubt");
  const root = await roots.create("cg-python-star-names-");
  const source = {
    ...receiverSources,
    [leaf]:
      'from dep import run as _listed\nimport dep as helpers\n__all__ = ["shown"]\n__all__ += ["Shown", "_listed"]\n' +
      "def shown(): return 1\ndef hidden(): return 0\nclass Shown:\n    def member(self): return 2\n",
    "pkg/inner/__init__.py": 'from .core import *\n__all__ = ("shown", "Shown")\n',
    "use.py":
      "from pkg import *\ndef consume():\n    shown()\n    hidden()\n    helpers.run()\n    return Shown().member()\n",
    "direct.py": "from pkg.inner.core import *\ndef consume():\n    return _listed()\n",
    "explicit.py": "from pkg.inner.core import hidden\ndef consume():\n    return hidden()\n",
    "explicit_list.py": 'from missing import *\nfrom missing import __all__ as names\n__all__ = ["names"]\n',
    "rebound.py": "from pkg.inner.core import *\ndef shown(): return 3\ndef consume(): return shown()\n",
    "missing.py": '__all__ = ["missing"]\ndef excluded(): return 1\n',
    "missing_user.py": "from missing import *\ndef consume():\n    missing()\n    excluded()\n",
  };
  await writeFiles(root, source);
  const snapshot = await coldSnapshot(root);
  const cases: Array<[Site, string]> = [
    [{ ...use, line: 3, token: "shown" }, `${leaf}:5:5`],
    [{ ...use, line: 4, token: "hidden" }, "not_found"],
    [{ ...use, line: 5 }, "not_found"],
    [{ ...use, line: 6, token: "member" }, `${leaf}:8:9`],
    [{ ...direct, token: "_listed" }, "dep.py:1:5"],
    [{ file: "explicit.py", line: 3, token: "hidden" }, `${leaf}:6:5`],
    [{ file: "explicit_list.py", line: 2, token: "__all__" }, "missing.py:1:1"],
    [{ file: "rebound.py", line: 3, token: "shown" }, "rebound.py:2:5"],
    [{ file: "missing_user.py", line: 3, token: "missing" }, "not_found"],
    [{ file: "missing_user.py", line: 4, token: "excluded" }, "not_found"],
  ];
  const answers = await probeAnswers(root, snapshot, {
    uses: cases.map(([site]) => site),
    declarations: [{ file: leaf, line: 6, token: "hidden" }],
    rename: true,
  });
  expect(answers.gotos).toEqual(cases.map(([, answer]) => answer));
  expect(answers.references).toEqual([
    {
      coverage: "partial",
      sites: ["explicit.py:1:28", "explicit.py:3:12", `${leaf}:6:5`],
      unaccountedOccurrence: "use.py:4:5",
    },
  ]);
  expect(answers.renames).toEqual([{ safe: false, sites: ["explicit.py:1:28", "explicit.py:3:12", `${leaf}:6:5`] }]);
  expect(answers.calls).toContain(`use.py:consume -> ${leaf}:member @use.py:6:20`);
  expect(answers.calls).toContain(`explicit.py:consume -> ${leaf}:hidden @explicit.py:3:12`);
  expect(answers.calls.some((entry) => entry.startsWith(`use.py:consume -> ${leaf}:hidden`))).toBe(false);
  expect(answers.calls.some((entry) => entry.startsWith("use.py:consume -> dep.py:run"))).toBe(false);
  expect(edges(snapshot.index, root)).toContain("pkg/inner/__init__.py -> pkg/inner/core.py");
  expect(edges(snapshot.index, root)).toContain("pkg/__init__.py -> pkg/inner/__init__.py");
});

it.each([
  ["__all__ = []", "not_found"],
  ['__all__ = ("shown",)', "not_found"],
  ['__all__ = "shown",', "not_found"],
  ["", "not_found"],
  ['def local():\n    __all__ = ["_private"]', "not_found"],
  ["__all__ = a.__all__ + b.__all__", "ok"],
  ['__all__ = ["shown"]\n__all__ += unread', "ok"],
  ['__all__ = ["shown"]\nif flag:\n    __all__ += extra', "ok"],
  ['__all__ = ["shown"]\nfor name in extra:\n    __all__.append(name)', "ok"],
  ['__all__ = ["shown"]\n__all__.extend(extra)', "ok"],
  ['__all__ = ["shown"]\ndef replace():\n    global __all__\n    __all__ = other', "ok"],
  ['__all__ = ["shown"]\n__all__[0] = "_private"', "ok"],
  ['__all__ = ["shown"]\nexports = __all__\nexports.append("_private")', "ok"],
] as const)("distinguishes exact, absent, and dynamic lists (%j)", async (all, privateStatus) => {
  useTypeScriptEngine(
    "a Python list of names that code works out",
    /__all__ = a\.__all__ \+ b\.__all__|__all__ = \[\\"shown\\"\]\\n__all__ \+= unread|__all__ = \[\\"shown\\"\]\\nif flag:\\n    __all__ \+= extra|__all__ = \[\\"shown\\"\]\\nfor name in extra:\\n    __all__\.append\(name\)|__all__ = \[\\"shown\\"\]\\n__all__\.extend\(extra\)|__all__ = \[\\"shown\\"\]\\ndef replace\(\):\\n    global __all__\\n    __all__ = other|__all__ = \[\\"shown\\"\]\\n__all__\[0\] = \\"_private\\"|__all__ = \[\\"shown\\"\]\\nexports = __all__\\nexports\.append\(\\"_private\\"\)/,
  );
  const root = await roots.create("cg-python-star-dynamic-");
  await writeFiles(root, {
    "mod.py": `def shown(): return 1\ndef _private(): return 2\n${all}\n`,
    "use.py": "from mod import *\nshown()\n_private()\n",
  });
  const index = await buildProjectIndex(root, { cache: "off" });
  const file = path.join(root, "use.py");
  expect((await goToDefinition(index, { file, line: 3, column: 1 })).status).toBe(privateStatus);
  expect((await goToDefinition(index, { file, line: 2, column: 1 })).status).toBe(
    all === "__all__ = []" ? "not_found" : "ok",
  );
});

it.each([
  '__all__ = ["shown"]\n__all__.append("_private")',
  '__all__ = ["shown"]\n__all__.extend(["_private"])',
  '__all__ = ["shown"] + ["_private"]',
  '__all__: list[str] = ["shown", "_private"]',
])("uses a static __all__ written as %j at a star consumer", async (all) => {
  const root = await roots.create("cg-python-star-static-");
  await writeFiles(root, {
    "mod.py": `def shown(): return 1\ndef _private(): return 2\ndef unlisted(): return 3\n${all}\n`,
    "use.py": "from mod import *\nshown()\n_private()\nunlisted()\n",
  });
  const answers = await probeAnswers(root, await coldSnapshot(root), {
    uses: [
      { file: "use.py", line: 2, token: "shown" },
      { file: "use.py", line: 3, token: "_private" },
      { file: "use.py", line: 4, token: "unlisted" },
    ],
    declarations: [],
    rename: false,
  });
  expect(answers.gotos).toEqual(["mod.py:1:5", "mod.py:2:5", "not_found"]);
});

it.each(WARM_BUILDS)("rechecks names through star re-exports after list-only edits ($name)", async (warm) => {
  useTypeScriptEngine("a Python list of names that code works out");
  const root = await roots.create("cg-python-star-warm-");
  const file = path.join(root, leaf);
  await writeFiles(root, receiverSources);
  const probe = { declarations: [declaration], uses: [direct, use], rename: true };
  try {
    for (const [list, visible] of [
      ["__all__ = []\n", false],
      ['__all__ = ["helpers"]\n', true],
      ["__all__ = []\n", false],
      ['__all__ = ["helpers"] if flag else []\n', true],
      ["", true],
    ] as const) {
      await fsp.writeFile(file, receiverSources[leaf] + list);
      const checked = await warmMatchingCold(warm, root);
      const expected = await probeAnswers(root, await snapshotOf(root, checked.cold), probe);
      expect(expected.gotos).toEqual(visible ? ["dep.py:1:5", "dep.py:1:5"] : ["not_found", "not_found"]);
      expect(expected.calls).toEqual(
        visible ? ["direct.py:consume -> dep.py:run @direct.py:3:12", "use.py:consume -> dep.py:run @use.py:3:12"] : [],
      );
      const refs = expected.references[0];
      if (typeof refs !== "object") throw new Error("Missing references of dep.run");
      expect(refs.sites).toEqual(visible ? ["dep.py:1:5", "direct.py:3:20", "use.py:3:20"] : ["dep.py:1:5"]);
      expect(await probeAnswers(root, await snapshotOf(root, checked.index), probe)).toEqual(expected);
      if (warm.name.startsWith("disk")) {
        closeDiskCacheDatabase(root);
        clearMemoryCache();
        const reopened = await warm.build(root, { timings: {} });
        expect(await probeAnswers(root, await snapshotOf(root, reopened), probe)).toEqual(expected);
      }
    }
  } finally {
    if (warm.name.startsWith("disk")) closeDiskCacheDatabase(root);
  }
});
