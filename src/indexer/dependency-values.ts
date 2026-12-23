import { createHash, type Hash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { directoryListingPath } from "../util/paths.js";
import {
  ABSENT_DEPENDENCY_VALUE,
  dependencyFamilyOf,
  dependencyTableOf,
  FILE_SIGNATURE_PREFIX,
  LANGUAGE_FAMILY_TABLE,
  MODULE_SCAN_TABLE,
  peekIndexedModule,
  TABLE_SEPARATOR,
  withoutDependencyRecording,
} from "./dependency-recorder.js";
import { fileGenerationIdentity } from "./file-generation-identity.js";
import type { ModuleIndex, ProjectIndex } from "./types.js";

/**
 * The values of recorded dependency keys (`dependency-recorder.ts`) against one index: a file's module and syntax
 * identity, a registered table's entry, a language family's digest, and what a disk probe sees. The incremental build
 * compares them with the values the previous generation recorded.
 */

/** Values of the per-language digests of one index, computed once per evaluation. */
type FamilyDigests = Map<string, string>;

function familyDigests(index: ProjectIndex): FamilyDigests {
  const hashes = new Map<string, Hash>();
  const all = createHash("sha256");
  for (const [fileKey, mod] of Map.prototype.entries.call(index.byFile) as MapIterator<[string, ModuleIndex]>) {
    const family = dependencyFamilyOf(index, mod.file);
    let hash = hashes.get(family);
    if (!hash) {
      hash = createHash("sha256");
      hashes.set(family, hash);
    }
    // A parser-degraded module has no graph identity; its syntax identity still changes with its content.
    const identity =
      fileGenerationIdentity(index, fileKey, "graph") ??
      fileGenerationIdentity(index, fileKey, "syntax") ??
      `\0unknown:${fileKey}`;
    hash.update(fileKey).update("\0").update(identity).update("\n");
    all.update(fileKey).update("\0").update(identity).update("\n");
  }
  const digests: FamilyDigests = new Map();
  for (const [family, hash] of hashes) digests.set(family, hash.digest("base64"));
  digests.set("*", all.digest("base64"));
  return digests;
}

/** Evaluates key values against one index; the family digests are computed once, on first use. */
export class DependencyValueReader {
  private digests: FamilyDigests | undefined;

  constructor(readonly index: ProjectIndex) {}

  /** The digest of every module of `family` (`*` for every module); a family with no module has the absent value. */
  familyDigest(family: string): string {
    this.digests ??= withoutDependencyRecording(() => familyDigests(this.index));
    return this.digests.get(family) ?? ABSENT_DEPENDENCY_VALUE;
  }

  module(fileKey: string): string | undefined {
    if (!peekIndexedModule(this.index, fileKey)) return ABSENT_DEPENDENCY_VALUE;
    return withoutDependencyRecording(() => fileGenerationIdentity(this.index, fileKey, "graph"));
  }

  syntax(fileKey: string): string | undefined {
    if (!peekIndexedModule(this.index, fileKey)) return ABSENT_DEPENDENCY_VALUE;
    return withoutDependencyRecording(() => fileGenerationIdentity(this.index, fileKey, "syntax"));
  }

  table(tableKey: string): string | undefined {
    if (tableKey === MODULE_SCAN_TABLE) return this.familyDigest("*");
    const table = dependencyTableOf(tableKey);
    if (!table) return undefined;
    const arg = tableKey.length > table.id.length ? tableKey.slice(table.id.length + TABLE_SEPARATOR.length) : "";
    if (table.id === LANGUAGE_FAMILY_TABLE) return this.familyDigest(arg);
    const { value } = table;
    if (!value) return undefined;
    return withoutDependencyRecording(() => value(this.index, arg));
  }

  /** The metadata, kind, or directory entries a dependency probe of `path` observed. */
  file(key: string): string {
    if (key.startsWith(FILE_SIGNATURE_PREFIX)) {
      try {
        const stat = statSync(key.slice(FILE_SIGNATURE_PREFIX.length), { bigint: true });
        return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
      } catch {
        return ABSENT_DEPENDENCY_VALUE;
      }
    }
    try {
      const path = key;
      const stat = statSync(path);
      if (!stat.isDirectory()) return stat.isFile() ? "file" : "other";
      const entries = readdirSync(directoryListingPath(path), { withFileTypes: true })
        .map((entry) => `${entry.name}\0${entry.isDirectory() ? "d" : "f"}`)
        .sort();
      return `dir:${createHash("sha256").update(entries.join("\n")).digest("base64")}`;
    } catch {
      return ABSENT_DEPENDENCY_VALUE;
    }
  }
}
