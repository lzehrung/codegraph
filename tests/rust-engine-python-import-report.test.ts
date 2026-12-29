import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildFileGraphContext } from "../src/agent/file-view.js";
import { findCycles } from "../src/graphs/queries.js";
import { buildProjectIndex, buildProjectIndexIncremental, buildSymbolGraph, type ProjectIndex } from "../src/index.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { REOPENED, snapshotOf } from "./helpers/warm-builds.js";

const build = { logLevel: "silent", useNativeWorkers: false, threads: 1 } as const;
beforeEach(() => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

it("reports written dotted and relative child imports, not their package prefixes", async () => {
  const root = await createTempProjectRoot("cg-python-import-report-", [
    { path: "pkg/__init__.py", contents: "" },
    { path: "pkg/child.py", contents: "def work(): pass\n" },
    { path: "pkg/other.py", contents: "def work(): pass\n" },
  ]);
  const file = path.join(root, "pkg/__init__.py");
  const verify = async (index: ProjectIndex, leaf: string, child: string) => {
    const module = index.byFile.get(fileIdentityKey(file));
    expect(module?.imports.map((item) => item.from)).toEqual([`importlib.${leaf}`, "os", "."]);
    expect(module?.imports[0]).toMatchObject({ kind: "namespace", localNS: "importlib" });
    const edges = index.graph.edges.filter((edge) => path.basename(edge.from) === "__init__.py");
    expect(edges.map(({ raw }) => raw)).toEqual([`importlib.${leaf}`, "os", `.${child}`]);
    expect(edges[2]?.to).toMatchObject({ type: "file", path: expect.stringMatching(`/${child}\\.py$`) });
    expect(findCycles(index.graph)).toEqual([]);
    const context = buildFileGraphContext(await snapshotOf(root, index), file);
    expect(context?.imports).toEqual(expect.arrayContaining([`importlib.${leaf}`, "os"]));
    expect(context?.imports).not.toContain("importlib");
  };
  for (const [leaf, child] of [
    ["util", "child"],
    ["metadata", "other"],
    ["util", "child"],
  ] as const) {
    await fs.writeFile(file, `import importlib.${leaf}\nimport os\nfrom . import ${child}\n`);
    await verify(await buildProjectIndexIncremental(root, { ...build, cache: "disk" }), leaf, child);
    await verify(await buildProjectIndex(root, { ...build, cache: "off" }), leaf, child);
  }
});

it("reports the loaded child of an internal dotted import after an update", async () => {
  const root = await createTempProjectRoot("cg-python-dotted-dependency-", [
    { path: "pkg/__init__.py", contents: "def neighbour(): pass\n" },
    { path: "pkg/first.py", contents: "def work(): pass\n" },
    { path: "pkg/second.py", contents: "def work(): pass\n" },
    { path: "consumer.py", contents: "" },
  ]);
  const file = path.join(root, "consumer.py");
  for (const child of ["first", "second", "first"]) {
    await fs.writeFile(file, `import os\nimport pkg.${child}\n`);
    for (const index of [
      await buildProjectIndexIncremental(root, { ...build, cache: "disk" }),
      await REOPENED.build(root, { timings: {} }),
      await buildProjectIndex(root, { ...build, cache: "off" }),
    ]) {
      const module = index.byFile.get(fileIdentityKey(file));
      expect(module?.imports[1]).toMatchObject({
        kind: "namespace",
        from: `pkg.${child}`,
        localNS: "pkg",
        resolved: expect.stringMatching(/\/pkg\/__init__\.py$/),
        loadedModule: expect.stringMatching(new RegExp(`/pkg/${child}\\.py$`)),
      });
      const context = buildFileGraphContext(await snapshotOf(root, index), file);
      expect(context?.imports).toContain(`pkg/${child}.py`);
      expect(context?.imports).not.toContain("pkg/__init__.py");
      expect(context?.imports).toContain("os");
      const graph = await buildSymbolGraph(index);
      const exported = graph.edges.filter(({ from }) => graph.nodes.get(from)?.name === "pkg");
      expect(exported.map(({ label }) => label)).toEqual(["neighbour"]);
    }
  }
});
