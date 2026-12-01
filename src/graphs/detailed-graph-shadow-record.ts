import type { DependencyDoubt } from "../indexer/dependency-recorder.js";

/** Changed keys by the kind a report counts them under. */
export type DetailedGraphKeyCounts = {
  module: number;
  syntax: number;
  name: number;
  global: number;
  fileEdge: number;
  fs: number;
};

/** Why an incremental build gave way to a full one. */
export type DetailedGraphFallbackReason =
  | "base-identity-changed"
  | `doubt:${DependencyDoubt}`
  | "python-receiver-unresolved"
  | "incremental-error";

/**
 * One shadow comparison of the incremental detailed graph (`detailed-graph-shadow.ts`). A fallback compares nothing and
 * reports `match: true`.
 */
export type DetailedGraphShadowRecord = {
  kind: "shadow-compare";
  mode: "incremental" | "fallback";
  fallbackReason?: DetailedGraphFallbackReason;
  /** The detail of an `incremental-error` fallback. */
  fallbackDetail?: string;
  filesTotal: number;
  unitsReused: number;
  unitsRebuilt: number;
  /** The plan's serving threshold (more than max(64, 30%) of units invalidated); the shadow compares regardless. */
  thresholdExceeded: boolean;
  keysChanged: DetailedGraphKeyCounts;
  /** The first changed keys, each prefixed with its kind (a short sample), for diagnosis. */
  changedKeysSample: string[];
  match: boolean;
  graphDigest?: { full: string; incremental: string };
  payloadDigest?: { full: string; incremental: string };
  firstDifference?: string;
  /** Reused units whose writes differ from the full build's unit of the same file. */
  unitMismatches: number;
  firstUnitMismatch?: { file: string; field: string; keys: number; changedKeysRead: string[] };
  /** Rebuilt units whose recorded keys differ from the full build's unit of the same file. */
  keySetMismatches: number;
  firstKeySetMismatch?: { file: string; onlyFull: string[]; onlyIncremental: string[] };
  ms: { keys: number; incremental: number; compare: number };
};
