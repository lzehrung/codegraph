import type { FileId } from "../types.js";

export type ReferenceCandidateIndex = {
  byTargetFile: Map<FileId, Set<FileId>>;
  /** Derived from indexed bindings, never persisted. A relative Rust import may have no file edge yet. */
  unresolvedRustImportsByName?: ReadonlyMap<string, ReadonlySet<FileId>>;
};
