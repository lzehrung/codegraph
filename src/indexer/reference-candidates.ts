import type { FileId } from "../types.js";
import { fileIdentityKey } from "../util/paths.js";
import { isRustRelativeSpecifier } from "../util/resolution/rust.js";
import type { ImportBinding, ModuleIndex } from "./types.js";
import type { ReferenceCandidateIndex } from "./reference-candidate-types.js";
import { pythonDottedImportPackageCandidates } from "./python-dotted-imports.js";
import { referenceRulesFor } from "./name-lookup-policies/reference-rules.js";
import { rustPatternName } from "./scope-binding-policies/rust-pattern-syntax.js";

/** Imports that can name declarations of the importing file through a second spelling. */
export function canReferenceThroughOwnImport(binding: ImportBinding | undefined): boolean {
  if (binding?.kind === "namespace") {
    return !!binding.mechanism && !!referenceRulesFor(binding.mechanism).sameFileNamespaceImports;
  }
  return binding?.kind === "named" && !!binding.importedRange && binding.rustStatementStartIndex !== undefined;
}

export function buildReferenceCandidateIndex(modules: ReadonlyMap<FileId, ModuleIndex>): ReferenceCandidateIndex {
  const byTargetFile = new Map<FileId, Set<FileId>>();
  let unresolvedRustImportsByName: Map<string, Set<FileId>> | undefined;
  for (const moduleIndex of modules.values()) {
    if (!moduleIndex.imports.length) continue;
    const fileId = moduleIndex.file;
    const importerKey = fileIdentityKey(fileId);
    const recordTarget = (targetFile: FileId, binding?: ImportBinding): void => {
      const targetKey = fileIdentityKey(targetFile);
      if (targetKey === importerKey && !canReferenceThroughOwnImport(binding)) return;
      const files = byTargetFile.get(targetKey);
      if (files) files.add(fileId);
      else byTargetFile.set(targetKey, new Set([fileId]));
    };
    for (const imp of moduleIndex.imports) {
      if (imp.kind === "star" && imp.jvmPackageFiles) {
        for (const targetFile of imp.jvmPackageFiles) recordTarget(targetFile);
      } else if (typeof imp.resolved === "string") {
        recordTarget(imp.resolved, imp);
        // An unaliased Python `import a.b.c` also loads and names the packages `a` and `a.b`.
        for (const packageFile of pythonDottedImportPackageCandidates(imp)) recordTarget(packageFile);
      } else if (imp.kind === "named" && isRustRelativeSpecifier(imp.from)) {
        const name = rustPatternName(imp.imported);
        unresolvedRustImportsByName ??= new Map();
        const files = unresolvedRustImportsByName.get(name);
        if (files) files.add(importerKey);
        else unresolvedRustImportsByName.set(name, new Set([importerKey]));
      }
      for (const targetFile of imp.pythonAmbiguousFiles ?? []) recordTarget(targetFile);
    }
  }
  return { byTargetFile, ...(unresolvedRustImportsByName ? { unresolvedRustImportsByName } : {}) };
}

export function candidateFilesImportingTarget(
  candidateIndex: ReferenceCandidateIndex | undefined,
  targetFile: FileId,
): ReadonlySet<FileId> | undefined {
  const files = candidateIndex?.byTargetFile.get(fileIdentityKey(targetFile));
  if (!files) return undefined;
  return files;
}
