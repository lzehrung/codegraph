import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
  goToDefinition,
  listSymbols,
  symbolId,
  type ProjectIndex,
} from "../src/index.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { snapshotOf } from "./helpers/warm-builds.js";

const build = { logLevel: "silent", useNativeWorkers: false, threads: 1 } as const;
beforeEach(() => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

it("keeps Python parameters out of file symbols but available by position and handle", async () => {
  const root = await createTempProjectRoot("cg-python-parameter-outline-", [{ path: "example.py", contents: "" }]);
  const file = path.join(root, "example.py");
  const verify = async (index: ProjectIndex, parameter: string) => {
    expect(
      listSymbols(index, { file })
        .map(({ name }) => name)
        .sort(),
    ).toEqual(["neighbour", "work"]);
    const found = await goToDefinition(index, { file, line: 2, column: 12 });
    if (found.status !== "ok") throw new Error("Missing parameter target");
    expect(found.definition).toMatchObject({ localName: parameter, range: { start: { line: 1 } } });
    const refs = await findReferences(index, { def: found.definition });
    expect(refs).toMatchObject({
      status: "ok",
      references: expect.arrayContaining([
        expect.objectContaining({ range: { start: expect.objectContaining({ line: 2 }), end: expect.anything() } }),
      ]),
    });
    const snapshot = await snapshotOf(root, index);
    for (const handle of [symbolId(found.definition), "example.py:1:10", `symbol:example.py:${parameter}:1:10`]) {
      const rename = await previewRenameInSnapshot(snapshot, { root, handle, newName: "updated" });
      expect(rename.conflicts, handle).toEqual([]);
      expect(rename.edits.map(({ range }) => range.start.line).sort(), handle).toEqual([1, 2]);
    }
  };
  for (const parameter of ["value", "next_value", "value"]) {
    await fs.writeFile(file, `def work(${parameter}):\n    return ${parameter}\nneighbour = 1\n`);
    await verify(await buildProjectIndexIncremental(root, { ...build, cache: "disk" }), parameter);
    await verify(await buildProjectIndex(root, { ...build, cache: "off" }), parameter);
  }
});
