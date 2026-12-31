import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import { analyzeImpactFromDiff } from "../src/impact/index.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraph,
  findReferences,
  getApiSurface,
  getUndocumentedApiSurface,
  goToDefinition,
  type ProjectIndex,
} from "../src/index.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { REOPENED, snapshotOf } from "./helpers/warm-builds.js";

const build = { logLevel: "silent", useNativeWorkers: false, threads: 1 } as const;
const surface = `import os
from typing import TYPE_CHECKING
from pkg.mod import helper, Pub as Pub
if TYPE_CHECKING:
    class Stub: pass
with open('data') as temp:
    pass
def _hidden(): pass
def visible(): pass
`;

beforeEach(() => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

it("reports only public exports without changing explicit, qualified, or star navigation", async () => {
  const root = await createTempProjectRoot("cg-python-surface-", [
    { path: "surface.py", contents: surface },
    { path: "pkg/__init__.py", contents: "" },
    { path: "pkg/mod.py", contents: "class Pub: pass\ndef helper(): pass\n" },
    { path: "direct.py", contents: "from surface import _hidden\nimport surface\n_hidden(); surface._hidden()\n" },
    { path: "star.py", contents: "from surface import *\n_hidden()\n" },
    { path: "empty.py", contents: "__all__ = []\ndef public_name(): pass\n" },
  ]);
  const report = (index: ProjectIndex) => getApiSurface(index).find(({ file }) => path.basename(file) === "surface.py");
  const verify = async (index: ProjectIndex, expected: readonly string[], partial: boolean) => {
    const entry = report(index);
    expect(entry?.exports.map((item) => item.exportedAs).sort()).toEqual(expected);
    expect(entry?.coverage).toBe(partial ? "partial" : undefined);
    expect(getApiSurface(index).some(({ file }) => path.basename(file) === "empty.py")).toBe(false);
    const undocumented = getUndocumentedApiSurface(index);
    expect(undocumented.coverage.state).toBe(partial ? "partial" : "complete");
    expect(
      undocumented.symbols.filter(({ file }) => path.basename(file) === "surface.py").map(({ name }) => name),
    ).toEqual(partial ? [] : expected.filter((name) => name === "visible" || name === "_hidden"));
    const file = path.join(root, "direct.py");
    for (const column of [1, 20]) {
      expect(await goToDefinition(index, { file, line: 3, column })).toMatchObject({
        status: "ok",
        definition: { localName: "_hidden", range: { start: { line: 8 } } },
      });
    }
  };
  for (const [suffix, expected, partial] of [
    ["", ["Pub", "helper", "visible"], false],
    ['__all__ = ["visible"]\n__all__ = ("_hidden", "helper")\n', ["_hidden", "helper"], false],
    ["__all__ = compute_exports()\n", ["Pub", "helper", "visible"], true],
    ["", ["Pub", "helper", "visible"], false],
  ] as const) {
    await fs.writeFile(path.join(root, "surface.py"), surface + suffix);
    const warm = await buildProjectIndexIncremental(root, { ...build, cache: "disk" });
    await verify(warm, expected, partial);
    await verify(await buildProjectIndex(root, { ...build, cache: "off" }), expected, partial);
    if (expected.some((name) => name === "_hidden")) {
      const found = await goToDefinition(warm, { file: path.join(root, "star.py"), line: 2, column: 1 });
      expect(found).toMatchObject({ status: "ok", definition: { localName: "_hidden" } });
      if (found.status !== "ok") throw new Error("Missing star target");
      const refs = await findReferences(warm, { def: found.definition });
      expect(refs).toMatchObject({
        status: "ok",
        references: expect.arrayContaining([
          expect.objectContaining({
            file: expect.stringMatching(/star\.py$/),
            range: { start: expect.objectContaining({ line: 2 }), end: expect.anything() },
          }),
        ]),
      });
      const rename = await previewRenameInSnapshot(await snapshotOf(root, warm), {
        root,
        handle: "surface.py:8:5",
        newName: "_renamed",
      });
      expect(rename.edits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            file: "surface.py",
            range: { start: expect.objectContaining({ line: 11 }), end: expect.anything() },
          }),
        ]),
      );
    }
  }
});

it("keeps the loaded package child in API and impact reports after refreshing the index", async () => {
  const root = await createTempProjectRoot("cg-python-barrel-", [
    { path: "pkg/__init__.py", contents: "from .mod import Pub as Pub\n" },
    { path: "pkg/mod.py", contents: "class Pub: pass\ndef helper(): pass\n" },
    { path: "pkg/unused.py", contents: "def helper(): pass\n" },
    { path: "other.py", contents: "from pkg.mod import helper\n" },
  ]);
  const diffText =
    "diff --git a/pkg/mod.py b/pkg/mod.py\n--- a/pkg/mod.py\n+++ b/pkg/mod.py\n@@ -2 +2 @@\n-def helper(old): pass\n+def helper(): pass\n";
  const verify = async (index: ProjectIndex, isLoaded: boolean) => {
    const entry = getApiSurface(index).find(({ file }) => path.basename(file) === "__init__.py");
    expect(entry?.exports.map(({ exportedAs }) => exportedAs).sort() ?? []).toEqual(isLoaded ? ["Pub", "mod"] : []);
    const impact = await analyzeImpactFromDiff(root, index, { provider: "raw", diffText });
    const paths = impact.reexportChains?.chains.find(({ symbol }) => symbol === "helper")?.paths;
    const importers = paths?.map((chain) => path.basename(chain.at(-1)!)).sort();
    expect(importers).toEqual(isLoaded ? ["__init__.py", "other.py"] : ["other.py"]);
  };
  for (const loaded of [true, false, true]) {
    await fs.writeFile(path.join(root, "pkg/__init__.py"), loaded ? "from .mod import Pub as Pub\n" : "");
    await verify(await buildProjectIndexIncremental(root, { ...build, cache: "disk" }), loaded);
    await verify(await buildProjectIndex(root, { ...build, cache: "off" }), loaded);
  }
});

it("keeps one binding per name and proves only direct literal export-list steps", async () => {
  const source = `def alpha(): pass
def beta(): pass
with manager() as handle:
    pass
def _private(): pass
def setup():
    global late
    late = 1
if condition:
    def shared(): pass
else:
    def shared(): pass
`;
  const root = await createTempProjectRoot("cg-python-literal-public-", [{ path: "api.py", contents: "" }]);
  for (const [suffix, proven] of [
    [
      '__all__ = ["alpha", "alpha", "handle"]\n__all__ += ("beta",)\n__all__.append("_private")\n__all__.extend(["shared"])\n__all__.sort()\n__all__.reverse()\nfor _name in __all__:\n    pass\n',
      ["_private", "alpha", "beta", "handle", "shared"],
    ],
    ['__all__ = ["alpha"]\n__all__ = [*__all__, "beta"]\n', undefined],
    ['__all__ = ["alpha"]\ndel __all__\n', undefined],
    ['__all__ = ["al" + "pha"]\n', undefined],
    ['__all__ = ("alpha")\n', undefined],
    ['__all__ = [b"alpha"]\n', undefined],
    ['if condition:\n    __all__ = ["alpha"]\n', undefined],
  ] as const) {
    await fs.writeFile(path.join(root, "api.py"), source + suffix);
    for (const index of [
      await buildProjectIndexIncremental(root, { ...build, cache: "disk" }),
      await buildProjectIndex(root, { ...build, cache: "off" }),
    ]) {
      const [api] = getApiSurface(index);
      expect(api?.exports.map(({ exportedAs }) => exportedAs).sort()).toEqual(
        proven ?? ["alpha", "beta", "setup", "shared"],
      );
      expect(api?.coverage).toBe(proven ? undefined : "partial");
    }
  }
});

it("follows stars through the current index without leaking empty-list or comprehension bindings", async () => {
  const root = await createTempProjectRoot("cg-python-star-api-", [
    { path: "api.py", contents: 'from bridge import *\n__all__ = ["run"]\n' },
    { path: "bridge.py", contents: "from origin import *\n" },
    { path: "pass_through.py", contents: "from api import *\n" },
    { path: "origin.py", contents: "" },
    { path: "empty.py", contents: "__all__ = []\nvalues = [item for item in (1, 2)]\n" },
    { path: "empty_consumer.py", contents: "from empty import *\n" },
    { path: "consumer.py", contents: "import api\n" },
  ]);
  const report = (index: ProjectIndex, target = "api.py") =>
    getApiSurface(index).find(({ file }) => path.basename(file) === target);
  const original = path.join(root, "origin.py");
  for (const name of ["run", "changed", "run"]) {
    await fs.writeFile(original, `def ${name}(): pass\ndef neighbour(): pass\n`);
    const warm = await buildProjectIndexIncremental(root, { ...build, cache: "disk" });
    const cold = await buildProjectIndex(root, { ...build, cache: "off" });
    expect(report(warm)).toEqual(report(cold));
    expect(report(await REOPENED.build(root, { timings: {} }))).toEqual(report(cold));
    expect(report(warm)?.coverage).toBe(name === "run" ? undefined : "partial");
    expect(report(warm, "pass_through.py")?.coverage).toBe(report(warm)?.coverage);
    expect(report(warm)?.starNames).toEqual(["run"]);
    const graph = await buildSymbolGraph(warm);
    const uses = graph.edges.filter(({ from }) => graph.nodes.get(from)?.file.endsWith("/consumer.py"));
    expect(uses.map(({ label }) => label)).toEqual(name === "run" ? ["run"] : []);
    expect([...graph.nodes.values()].filter(({ file }) => file.endsWith("/empty_consumer.py"))).toEqual([]);
  }
  await fs.writeFile(path.join(root, "empty.py"), "values = [item for item in (1, 2)]\n__all__ = computed()\n");
  const refreshed = await buildProjectIndexIncremental(root, { ...build, cache: "disk" });
  const graph = await buildSymbolGraph(refreshed);
  expect(
    [...graph.nodes.values()].filter(({ file }) => file.endsWith("/empty_consumer.py")).map(({ name }) => name),
  ).toEqual(["values"]);
});

it("keeps renamed outside imports out of the API unless explicitly exported", async () => {
  const imports = [
    "from wrappers import Response as BaseResponse",
    "import numpy as np",
    "from elsewhere import y as y",
    "from local import run as renamed",
  ].join("\n");
  const root = await createTempProjectRoot("cg-python-outside-alias-", [
    { path: "surface.py", contents: imports },
    { path: "local.py", contents: "def run(): pass\n" },
  ]);
  const outside = path.join(root, "wrappers.py");
  const surface = path.join(root, "surface.py");
  for (const [local, explicit] of [
    [false, false],
    [true, false],
    [false, true],
    [false, false],
    [true, false],
  ]) {
    if (local) await fs.writeFile(outside, "class Response: pass\n");
    else await fs.rm(outside, { force: true });
    const exports = explicit ? '\n__all__ = ["BaseResponse", "np", "y", "renamed"]\n' : "\n";
    await fs.writeFile(surface, imports + exports);
    const expected = [
      "renamed",
      "y",
      ...(local || explicit ? ["BaseResponse"] : []),
      ...(explicit ? ["np"] : []),
    ].sort();
    for (const read of [
      () => buildProjectIndex(root, { ...build, cache: "off" }),
      () => buildProjectIndexIncremental(root, { ...build, cache: "memory" }),
      () => buildProjectIndexIncremental(root, { ...build, cache: "disk" }),
      () => REOPENED.build(root, { timings: {} }),
    ]) {
      const entry = getApiSurface(await read()).find(({ file }) => path.basename(file) === "surface.py");
      expect(entry?.exports.map(({ exportedAs }) => exportedAs).sort()).toEqual(expected);
    }
  }
});

it("follows a renamed project import through a non-package facade", async () => {
  const root = await createTempProjectRoot("cg-python-impact-facade-", [
    { path: "origin.py", contents: "def run(): pass\n" },
    { path: "mid.py", contents: "from origin import run as renamed\n" },
    { path: "facade.py", contents: "" },
    { path: "neighbour.py", contents: 'from mid import *\n__all__ = ["other"]\n' },
  ]);
  const diffText =
    "diff --git a/origin.py b/origin.py\n--- a/origin.py\n+++ b/origin.py\n@@ -1 +1 @@\n-def run(old): pass\n+def run(): pass\n";
  for (const binding of ["renamed", "absent", "renamed"]) {
    await fs.writeFile(path.join(root, "facade.py"), `from mid import ${binding} as public\n`);
    for (const index of [
      await buildProjectIndexIncremental(root, { ...build, cache: "disk" }),
      await buildProjectIndex(root, { ...build, cache: "off" }),
    ]) {
      const impact = await analyzeImpactFromDiff(root, index, { provider: "raw", diffText });
      const paths = impact.reexportChains?.chains.find(({ symbol }) => symbol === "run")?.paths;
      expect(paths?.map((chain) => chain.map((file) => path.basename(file)))).toEqual(
        binding === "renamed"
          ? [
              ["origin.py", "mid.py"],
              ["origin.py", "mid.py", "facade.py"],
            ]
          : [["origin.py", "mid.py"]],
      );
    }
  }
});
