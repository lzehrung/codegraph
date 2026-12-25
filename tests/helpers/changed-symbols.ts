import { locateChangedSymbolsWithLines } from "../../src/impact/map.js";
import type { ChangedSymbol, FileChange } from "../../src/impact/types.js";
import type { ProjectIndex } from "../../src/indexer/types.js";
import type { FileId } from "../../src/types.js";

/** The changed symbols of one file's hunks, without the changed lines and the parse outcome. */
export async function locateChangedSymbols(
  index: ProjectIndex,
  file: FileId,
  hunks: FileChange["hunks"],
): Promise<ChangedSymbol[]> {
  return (await locateChangedSymbolsWithLines(index, file, hunks)).changedSymbols;
}
