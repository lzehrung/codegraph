import type { FileId } from "../types.js";

export type ReferenceCandidateIndex = {
  byTargetFile: Map<FileId, Set<FileId>>;
  /** @deprecated Always absent, since the Rust engine reads Rust. */
  unresolvedRustImportsByName?: ReadonlyMap<string, ReadonlySet<FileId>>;
};
