import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
  goToDefinition,
  goToDefinitionById,
  listSymbols,
  resolveSymbolTarget,
  symbolId,
  type ProjectIndex,
} from "../src/index.js";
import { resolveSemanticSymbol } from "../src/agent/semantic-symbols.js";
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
    const id = symbolId(found.definition);
    const portable = `symbol:example.py:${parameter}:1:10`;
    expect(goToDefinitionById(index, id)).toMatchObject({ status: "ok", definition: found.definition });
    expect(resolveSymbolTarget(index, `example.py::${parameter}`)).toMatchObject({
      status: "exact",
      target: { handle: id },
    });
    expect(resolveSemanticSymbol(snapshot, portable)).toMatchObject({ id });
    for (const handle of [id, "example.py:1:10", portable]) {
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

it("does not resolve an internal export shorthand as a second declaration", async () => {
  const root = await createTempProjectRoot("cg-hidden-export-shorthand-", [
    { path: "lib.ts", contents: "" },
    { path: "use.ts", contents: 'import tools from "./lib"; tools.click();\n' },
  ]);
  const file = path.join(root, "lib.ts");
  for (const property of ["{click}", "{ click}"]) {
    const source = `function click(){return 1} export default ${property};\n`;
    const offset = source.lastIndexOf("click");
    const column = offset + 1;
    await fs.writeFile(file, source);
    const warm = await buildProjectIndexIncremental(root, { ...build, cache: "disk" });
    const cold = await buildProjectIndex(root, { ...build, cache: "off" });
    for (const index of [warm, cold]) {
      const snapshot = await snapshotOf(root, index);
      expect(resolveSymbolTarget(index, `lib.ts:1:${column}`).status).toBe("not_found");
      expect(resolveSymbolTarget(index, `${file}::click::${offset}`).status).toBe("not_found");
      expect(resolveSemanticSymbol(snapshot, `symbol:lib.ts:click:1:${column}`)).toBeNull();
      expect(resolveSymbolTarget(index, "lib.ts::click")).toMatchObject({
        status: "exact",
        target: { definition: { range: { start: { line: 1, column: 10 } } } },
      });
    }
  }
});
