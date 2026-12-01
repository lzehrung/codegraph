import type { ProjectIndex } from "../../../src/indexer/types.js";

const ownerTables = new WeakMap<ProjectIndex, Map<string, string>>();
export function owners(index: ProjectIndex): Map<string, string> | undefined {
  return ownerTables.get(index);
}
