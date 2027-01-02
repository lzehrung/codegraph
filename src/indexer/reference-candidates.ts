import type { FileId } from "../types.js";
import { fileIdentityKey } from "../util/paths.js";
import type { ModuleIndex } from "./types.js";
import type { ReferenceCandidateIndex } from "./reference-candidate-types.js";

export function buildReferenceCandidateIndex(modules: ReadonlyMap<FileId, ModuleIndex>): ReferenceCandidateIndex {
  const byTargetFile = new Map<FileId, Set<FileId>>();
  for (const moduleIndex of modules.values()) {
    if (!moduleIndex.imports.length) continue;
    const fileId = moduleIndex.file;
    const importerKey = fileIdentityKey(fileId);
    const recordTarget = (targetFile: FileId): void => {
      const targetKey = fileIdentityKey(targetFile);
      if (targetKey === importerKey) return;
      const files = byTargetFile.get(targetKey);
      if (files) files.add(fileId);
      else byTargetFile.set(targetKey, new Set([fileId]));
    };
    for (const imp of moduleIndex.imports) {
      if (imp.kind === "star" && imp.jvmPackageFiles) {
        for (const targetFile of imp.jvmPackageFiles) recordTarget(targetFile);
      } else if (typeof imp.resolved === "string") {
        recordTarget(imp.resolved);
        // A Python `import a.b.c` names the package `a` and loads the module `a.b.c`.
        if (imp.kind === "namespace" && imp.loadedModule) recordTarget(imp.loadedModule);
      }
    }
  }
  return { byTargetFile };
}

export function candidateFilesImportingTarget(
  candidateIndex: ReferenceCandidateIndex | undefined,
  targetFile: FileId,
): ReadonlySet<FileId> | undefined {
  const files = candidateIndex?.byTargetFile.get(fileIdentityKey(targetFile));
  if (!files) return undefined;
  return files;
}
