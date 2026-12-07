import { createHash } from "node:crypto";
import type { Edge } from "../types.js";
import { edgeKey } from "../util/graph-edges.js";
import { toProjectDisplayPath } from "../util/paths.js";

export const EMPTY_PROJECT_EDGE_DIGEST = "v1:empty";

export function isProjectEdgeDigest(value: unknown): value is string {
  return typeof value === "string" && /^v1:(?:empty|[a-f0-9]{64})$/u.test(value);
}

/**
 * Only effective project contributions are after `ordinaryCount`: collisions with ordinary edges
 * keep their original slot. Current project passes only add topology. A pass that suppresses edges
 * must also record those signed keys here, or leave the proof unknown.
 */
export function projectEdgeDigest(root: string, edges: readonly Edge[], ordinaryCount: number): string {
  if (edges.length === ordinaryCount) return EMPTY_PROJECT_EDGE_DIGEST;
  const displayPath = (file: string): string => toProjectDisplayPath(root, file);
  const additions: string[] = [];
  for (let i = ordinaryCount; i < edges.length; i++) additions.push(`+${edgeKey(edges[i]!, true, displayPath)}`);
  const hash = createHash("sha256");
  for (const key of additions.sort()) hash.update(`${Buffer.byteLength(key)}:`).update(key);
  return `v1:${hash.digest("hex")}`;
}
