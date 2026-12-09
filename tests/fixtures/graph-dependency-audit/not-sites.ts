// Forms the graph dependency audit must not report: none of them keeps state across calls or reads past a key.
import fs from "node:fs";
import type { ModuleIndex, ProjectIndex } from "../../../src/indexer/types.js";

// A constant table that no function mutates.
const KEYWORDS = new Set(["class", "def"]);

// A per-call Map keyed by modules, dropped when the function returns.
export function moduleOrder(index: ProjectIndex, modules: readonly ModuleIndex[]): number {
  const order = new Map<ModuleIndex, number>();
  for (const mod of modules) order.set(mod, order.size);
  return order.size + (index.byFile.has("a") ? 1 : 0);
}

// Point reads of the module table (recorded at run time), its size, and a field that is not the file graph.
export function pointReads(index: ProjectIndex): number {
  const mod = index.byFile.get("a");
  return (mod ? 1 : 0) + index.byFile.size + (index.graphAdjacency ? 1 : 0) + KEYWORDS.size;
}

// Holding an index in a local object, and a local alias that is never scanned.
export function holder(index: ProjectIndex): ProjectIndex {
  const local: { index?: ProjectIndex } = {};
  local.index = index;
  const table = index.byFile;
  return table.has("b") ? index : (local.index ?? index);
}

// A disk write is not a read.
export function write(file: string): void {
  fs.writeFileSync(file, "");
}

// A pattern keeps only its scan position between calls, and an instance that no function changes holds no state.
const PATTERN = new RegExp("a+", "g");
const STARTED_AT = new Date(0);
export function scan(text: string): number {
  PATTERN.lastIndex = 0;
  return PATTERN.test(text) ? STARTED_AT.getTime() : -1;
}
