import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import { analyzeImpactFromDiff } from "../src/impact/index.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
  getApiSurface,
  getUndocumentedApiSurface,
  goToDefinition,
  type ProjectIndex,
} from "../src/index.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { snapshotOf } from "./helpers/warm-builds.js";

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
  const verify = async (index: ProjectIndex, expected: readonly string[] | undefined) => {
    const entry = report(index);
    expect(entry?.exports.map((item) => item.exportedAs).sort()).toEqual(expected ?? []);
    expect(entry?.coverage).toBe(expected ? undefined : "partial");
    expect(getApiSurface(index).some(({ file }) => path.basename(file) === "empty.py")).toBe(false);
    const undocumented = getUndocumentedApiSurface(index);
    expect(undocumented.coverage.state).toBe(expected ? "complete" : "partial");
    expect(
      undocumented.symbols.filter(({ file }) => path.basename(file) === "surface.py").map(({ name }) => name),
    ).toEqual((expected ?? []).filter((name) => name === "visible" || name === "_hidden"));
    const file = path.join(root, "direct.py");
    for (const column of [1, 20]) {
      expect(await goToDefinition(index, { file, line: 3, column })).toMatchObject({
        status: "ok",
        definition: { localName: "_hidden", range: { start: { line: 8 } } },
      });
    }
  };
  for (const [suffix, expected] of [
    ["", ["Pub", "visible"]],
    ['__all__ = ["visible"]\n__all__ = ("_hidden", "helper")\n', ["_hidden", "helper"]],
    ["__all__ = compute_exports()\n", undefined],
    ["", ["Pub", "visible"]],
  ] as const) {
    await fs.writeFile(path.join(root, "surface.py"), surface + suffix);
    const warm = await buildProjectIndexIncremental(root, { ...build, cache: "disk" });
    await verify(warm, expected);
    await verify(await buildProjectIndex(root, { ...build, cache: "off" }), expected);
    if (expected?.some((name) => name === "_hidden")) {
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
    expect(paths?.map((chain) => chain.map((file) => path.basename(file)))).toEqual(
      isLoaded ? [["mod.py", "__init__.py"]] : [],
    );
  };
  for (const loaded of [true, false, true]) {
    await fs.writeFile(path.join(root, "pkg/__init__.py"), loaded ? "from .mod import Pub as Pub\n" : "");
    await verify(await buildProjectIndexIncremental(root, { ...build, cache: "disk" }), loaded);
    await verify(await buildProjectIndex(root, { ...build, cache: "off" }), loaded);
  }
});
