import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findCycles } from "../src/graphs/queries.js";
import { buildProjectIndex, buildProjectIndexIncremental, type ProjectIndex } from "../src/index.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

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
  const verify = (index: ProjectIndex, leaf: string, child: string) => {
    const module = index.byFile.get(fileIdentityKey(file));
    expect(module?.imports.map((item) => item.from)).toEqual([`importlib.${leaf}`, "os", "."]);
    expect(module?.imports[0]).toMatchObject({ kind: "namespace", localNS: "importlib" });
    const edges = index.graph.edges.filter((edge) => path.basename(edge.from) === "__init__.py");
    expect(edges.map(({ raw }) => raw)).toEqual([`importlib.${leaf}`, "os", `.${child}`]);
    expect(edges[2]?.to).toMatchObject({ type: "file", path: expect.stringMatching(`/${child}\\.py$`) });
    expect(findCycles(index.graph)).toEqual([]);
  };
  for (const [leaf, child] of [
    ["util", "child"],
    ["metadata", "other"],
    ["util", "child"],
  ] as const) {
    await fs.writeFile(file, `import importlib.${leaf}\nimport os\nfrom . import ${child}\n`);
    verify(await buildProjectIndexIncremental(root, { ...build, cache: "disk" }), leaf, child);
    verify(await buildProjectIndex(root, { ...build, cache: "off" }), leaf, child);
  }
});
