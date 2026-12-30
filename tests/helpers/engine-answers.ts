import fsp from "node:fs/promises";
import { engineViewOf } from "../../src/engine/view.js";
import { findReferences, goToDefinition, type ProjectIndex, type SymbolGraph } from "../../src/index.js";
import { normalizePath } from "../../src/util/paths.js";
import type { EngineAnswer, EngineDifferenceProgram } from "./engine-differences.js";
import { writeFiles } from "./warm-builds.js";
import { coldSnapshot, probeAnswers, requestAt } from "./warm-builds.js";

/** What the engine that the environment selects says about a program, which it writes into an empty directory. */
export async function answersOf(
  root: string,
  { files, uses, declarations }: Pick<EngineDifferenceProgram, "files" | "uses" | "declarations">,
): Promise<EngineAnswer> {
  await writeFiles(root, files);
  const snapshot = await coldSnapshot(root);
  const probe = { uses, declarations, rename: true, newName: "Renamed" };
  const { gotos, references, renames, calls } = await probeAnswers(root, snapshot, probe);
  const kinds: string[] = [];
  for (const use of uses) {
    const found = await goToDefinition(snapshot.index, await requestAt(root, use));
    kinds.push(found.status === "ok" ? found.definition.kind : found.status);
  }
  return {
    gotos,
    kinds,
    references: references.map((list) => (typeof list === "string" ? list : [list.coverage, ...list.sites].join(" "))),
    safe: renames.map((rename) => typeof rename !== "string" && rename.safe),
    calls,
  };
}

/** What an index says: its modules in their order, its graphs, where each name leads, and who uses each declaration. */
export async function everything(root: string, index: ProjectIndex, graph: SymbolGraph): Promise<string[]> {
  const lines: string[] = [];
  const add = (label: string, value: unknown): void => {
    lines.push(`${label} ${JSON.stringify(value).replaceAll(normalizePath(root), "")}`);
  };
  add("engine", [...(engineViewOf(index)?.numbers.keys() ?? [])]);
  add("file graph", [[...index.graph.nodes].sort(), index.graph.edges.map((edge) => JSON.stringify(edge)).sort()]);
  for (const module of index.byFile.values()) {
    add("module", module);
    for (const def of module.locals) add(`uses of ${def.localName}`, await findReferences(index, { def }));
    if (!/\.(?:go|ts|py|vue|cs)$/.test(module.file)) continue;
    for (const [line, text] of (await fsp.readFile(module.file, "utf8")).split("\n").entries()) {
      for (const word of text.matchAll(/\w+/g)) {
        const place = { file: module.file, line: line + 1, column: word.index + 1 };
        add(`${word[0]} at ${line + 1}`, await goToDefinition(index, place));
      }
    }
  }
  add("graph", [...graph.nodes.values(), ...graph.edges]);
  return lines;
}
