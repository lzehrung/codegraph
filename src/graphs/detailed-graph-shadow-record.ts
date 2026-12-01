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

/** The recorded keys whose value changed since the previous generation, by key kind. */
export type DetailedGraphChangedKeys = {
  modules: Set<string>;
  syntax: Set<string>;
  tables: Set<string>;
  files: Set<string>;
};

/**
 * Why a build served the full detailed graph: no state to start from, a fact every unit assumes changed, a unit that
 * must not be reused, a language not served incrementally yet, a failed incremental build, or a shadow mismatch.
 */
export type DetailedGraphFallbackReason =
  | "no-previous-state"
  | "base-identity-changed"
  | `doubt:${DependencyDoubt}`
  | "python-receiver-unresolved"
  | "disabled-language"
  | "incremental-error"
  | "shadow-mismatch";

/**
 * One detailed graph build of a session that keeps file units (`detailed-graph-reuse.ts`): which graph it served, the
 * units it reused, and why it served the full graph when it did. Kept as a debug record while
 * `CODEGRAPH_DEBUG_DETAILED_GRAPH_TIMINGS=1` is set, and logged at debug level.
 */
export type DetailedGraphReuseRecord = {
  kind: "incremental-build";
  served: "incremental" | "full";
  /** Why the full graph was served; absent when the incremental graph was. */
  fallbackReason?: DetailedGraphFallbackReason;
  /** The detail of an `incremental-error` fallback. */
  fallbackDetail?: string;
  filesTotal: number;
  unitsReused: number;
  unitsRebuilt: number;
  /** More than max(64, 30%) of the units read a changed key; reported only, the incremental graph is still served. */
  thresholdExceeded: boolean;
  keysChanged: DetailedGraphKeyCounts;
  /** The first changed keys, each prefixed with its kind (a short sample), for diagnosis. */
  changedKeysSample: string[];
  ms: { keys: number; build: number; capture: number };
};

/**
 * One shadow comparison of the incremental detailed graph with a full build (`detailed-graph-shadow.ts`). `mode` says
 * whether an incremental graph was built and compared; a fallback compares nothing and reports `match: true`.
 */
export type DetailedGraphShadowRecord = {
  kind: "shadow-compare";
  mode: "incremental" | "fallback";
  fallbackReason?: DetailedGraphFallbackReason;
  /** The detail of an `incremental-error` fallback. */
  fallbackDetail?: string;
  /** The graph the build served: the incremental one only when it matched and every file's language is served. */
  served: "incremental" | "full";
  /** Why the full graph was served, when it was. */
  servedReason?: DetailedGraphFallbackReason;
  filesTotal: number;
  unitsReused: number;
  unitsRebuilt: number;
  /** More than max(64, 30%) of the units read a changed key. */
  thresholdExceeded: boolean;
  keysChanged: DetailedGraphKeyCounts;
  /** The first changed keys, each prefixed with its kind (a short sample), for diagnosis. */
  changedKeysSample: string[];
  /** No graph, payload, reused-unit, or rebuilt-unit key-set difference. */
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
