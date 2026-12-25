import type { FileId, Range } from "../types.js";
import { fileIdentityKey } from "../util/paths.js";

export {
  compareEdges,
  edgeFromImportBinding,
  edgeKey,
  toRelativeEdge,
  type EdgeImportSource,
} from "../util/graph-edges.js";

export const DEFAULT_REF_CONTEXT_LINES = 5;
export function toTreeSitterPosition(position: { line: number; column: number }): { row: number; column: number } {
  return { row: Math.max(0, position.line - 1), column: Math.max(0, position.column - 1) };
}

/** Identity of a source site: the file identity plus the start line and column of its range. */
export function siteKey(file: FileId, range: Range): string {
  return `${fileIdentityKey(file)}:${range.start.line}:${range.start.column}`;
}

/**
 * One bound for every receiver-hierarchy walk: keyword `super`/`parent` lookup, Go struct embedding, and Python base
 * classes. Each walk keeps its own visited set, so this is a resource bound rather than a cycle guard; keeping a single
 * constant stops the three walks from drifting to different semantic cutoffs.
 */
export const RECEIVER_HIERARCHY_DEPTH = 16;
