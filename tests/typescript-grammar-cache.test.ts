import { cp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { previewRename } from "../src/agent/rename-preview.js";
import {
  buildProjectIndex,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  symbolId,
  type BuildOptions,
  type ProjectIndex,
  type SymbolDef,
} from "../src/index.js";
import { mkTmpDir } from "./helpers/filesystem.js";

const CORPUS = path.join("tests", "edge-corpus", "typescript", "grammar-forms");
const WARM: BuildOptions = { cache: "disk", cacheLocation: "project", threads: 1 };
const COLD: BuildOptions = { cache: "off", threads: 1 };

/** Every goto answer, reference list, rename preview of the named definitions, and detailed graph edge. */
async function observe(root: string, index: ProjectIndex, options: BuildOptions) {
  const answers: string[] = [];
  const at = (file: string, line: number, column: number) =>
    `${path.relative(root, file).replaceAll("\\", "/")}:${line}:${column}`;
  const definitions = new Map<string, SymbolDef>();
  for (const module of [...index.byFile.values()].sort((a, b) => a.file.localeCompare(b.file))) {
    const lines = (await readFile(module.file, "utf8")).split("\n");
    for (const [row, text] of lines.entries()) {
      for (const word of text.replace(/\/\/.*/, "").matchAll(/[A-Za-z_]\w*/g)) {
        const result = await goToDefinition(index, { file: module.file, line: row + 1, column: word.index + 1 });
        const target = result.status === "ok" ? result.definition : undefined;
        const key = target ? at(target.file, target.range.start.line, target.range.start.column) : result.status;
        answers.push(`goto ${at(module.file, row + 1, word.index + 1)} -> ${key}`);
        if (target) definitions.set(key, target);
      }
    }
  }
  for (const [key, definition] of [...definitions].sort(([a], [b]) => a.localeCompare(b))) {
    const start = definition.range.start;
    const found = await findReferences(index, { file: definition.file, line: start.line, column: start.column });
    const sites =
      found.status === "ok"
        ? found.references.map((ref) => at(ref.file, ref.range.start.line, ref.range.start.column)).sort()
        : [];
    const state = found.status === "ok" ? found.referenceCoverage.state : found.status;
    answers.push(`refs ${key} ${state} ${sites.join(" ")}`);
    if (!["res", "conn", "Square", "Circle", "channelT"].includes(definition.localName)) continue;
    const preview = await previewRename({
      root,
      handle: symbolId(definition),
      newName: "renamed",
      buildOptions: options,
    });
    const edits = preview.edits.map((edit) => `${edit.file}:${edit.range.start.line}`).sort();
    answers.push(`rename ${key} ${preview.safe} ${edits.join(" ")}`);
  }
  const graph = await buildSymbolGraphDetailed(index);
  for (const edge of graph.edges) {
    const label = edge.label ?? "";
    const site = edge.site ? at(edge.site.file, edge.site.range.start.line, edge.site.range.start.column) : "";
    answers.push(`edge ${edge.from} ${edge.to} ${label} ${site}`.replaceAll(root.replaceAll("\\", "/"), ""));
  }
  return answers.sort();
}

const built = async (root: string, options: BuildOptions) =>
  observe(root, await buildProjectIndex(root, options), options);

describe("cached answers for the TypeScript grammar forms", () => {
  it("match a cold build after a reopen, an edit, and a restore", async () => {
    const root = await mkTmpDir("cg-grammar-cache-");
    try {
      await cp(CORPUS, root, { recursive: true });
      const original = await built(root, COLD);
      await buildProjectIndex(root, WARM);
      expect(await built(root, WARM)).toEqual(original);

      const edits = [
        ["declare.ts", "  using res = open(); // @def single", "  const other = open(); // @def single"],
        ["type-barrel.ts", 'from "./shapes"', 'from "./other"'],
      ] as const;
      const saved = new Map<string, string>();
      for (const [name, from, to] of edits) {
        const source = await readFile(path.join(root, name), "utf8");
        saved.set(name, source);
        expect(source).toContain(from);
        await writeFile(path.join(root, name), source.replace(from, to), "utf8");
      }
      const edited = await built(root, COLD);
      expect(edited).not.toEqual(original);
      expect(await built(root, WARM)).toEqual(edited);

      for (const [name, source] of saved) await writeFile(path.join(root, name), source, "utf8");
      expect(await built(root, WARM)).toEqual(original);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
