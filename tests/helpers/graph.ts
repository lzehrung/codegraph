import type { Edge } from "../../src/index.js";
import { normalizeTestPath } from "./filesystem.js";

export function edgeFrom(filePath: string): (edge: Pick<Edge, "from">) => boolean {
  return (edge) => normalizeTestPath(edge.from) === normalizeTestPath(filePath);
}
