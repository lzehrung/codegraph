import { goToDefinition } from "../../src/index.js";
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
