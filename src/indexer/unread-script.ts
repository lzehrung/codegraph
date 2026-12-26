import { fileIdentityKey } from "../util/paths.js";
import { bloomFilterMayContainName } from "../util/bloom-filter.js";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import { dependencyFamilyOfLanguage } from "./dependency-recorder.js";
import { referenceModuleTable, reverseReachableModules, type ReferenceModuleEntry } from "./reference-query-index.js";
import type { FileId } from "../types.js";
import { SymbolKind, type ProjectIndex, type ReferenceCoverage, type SymbolDef } from "./types.js";

/** Whether the imports of a module reach `definition`. The modules are followed once, when the first one is asked. */
export function reachesDefinition(
  index: ProjectIndex,
  definition: SymbolDef,
): (entry: Pick<ReferenceModuleEntry, "key" | "module">) => boolean {
  // An object can bring its members through modules that never name them. Another name needs an export.
  const throughImports = !!definition.isMember;
  let reaching: ReadonlySet<string> | undefined;
  return ({ key, module }) => {
    const reached = (reaching ??= reverseReachableModules(index, [definition.file], { throughImports }).keys);
    if (throughImports) return reached.has(key);
    return module.imports.some(
      ({ resolved }) => typeof resolved === "string" && reached.has(fileIdentityKey(resolved)),
    );
  };
}

/**
 * A file that can use `definition` in script that no parser reads (`LanguageDefinition.unreadScriptFamily`): it spells
 * the name, and its imports reach the declaration. No list of references to the definition is complete then.
 */
export function findUnreadScriptUse(index: ProjectIndex, definition: SymbolDef): FileId | undefined {
  const language = supportForFileWithoutHeaderSample(definition.file, index.languageExtensions)?.id;
  const family = language && dependencyFamilyOfLanguage(language);
  if (!family) return undefined;
  const reaches = reachesDefinition(index, definition);
  // The address of a module need not spell its name.
  const isUnspelled = definition.kind === SymbolKind.Module;
  for (const entry of referenceModuleTable(index).unreadScripts.get(family) ?? []) {
    const { file, key, support } = entry;
    if (!support) continue;
    const mayUse =
      isUnspelled || bloomFilterMayContainName(index.bloomFilters?.get(key), support, [definition.localName]);
    if (mayUse && reaches(entry)) return file;
  }
  return undefined;
}

export function unreadScriptCoverage(file: FileId): ReferenceCoverage {
  return { scope: "indexed_candidates", state: "partial", reasons: ["strategy_unavailable"], affectedFiles: [file] };
}
