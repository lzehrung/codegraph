import { fileIdentityKey } from "../util/paths.js";
import { bloomFilterMayContainName } from "../util/bloom-filter.js";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import { dependencyFamilyOfLanguage } from "./dependency-recorder.js";
import { referenceModuleTable, reverseReachableModules } from "./reference-query-index.js";
import type { FileId } from "../types.js";
import type { ProjectIndex, ReferenceCoverage, SymbolDef } from "./types.js";

/**
 * A file that can use `definition` in script that no parser reads (`LanguageDefinition.unreadScriptFamily`): it spells
 * the name, and its imports reach the declaration. No list of references to the definition is complete then.
 */
export function findUnreadScriptUse(index: ProjectIndex, definition: SymbolDef): FileId | undefined {
  const language = supportForFileWithoutHeaderSample(definition.file, index.languageExtensions)?.id;
  const family = language && dependencyFamilyOfLanguage(language);
  if (!family) return undefined;
  let reaching: ReadonlySet<string> | undefined;
  for (const { file, key, module, support } of referenceModuleTable(index).entries) {
    if (support?.unreadScriptFamily !== family || !module.imports.length) continue;
    if (!bloomFilterMayContainName(index.bloomFilters?.get(key), support, [definition.localName])) continue;
    // An object can bring its members through modules that never name them. Another name needs an export.
    const throughImports = !!definition.isMember;
    reaching ??= reverseReachableModules(index, [definition.file], { throughImports }).keys;
    const isReached = ({ resolved }: (typeof module.imports)[number]): boolean =>
      typeof resolved === "string" && !!reaching?.has(fileIdentityKey(resolved));
    if (throughImports ? reaching.has(key) : module.imports.some(isReached)) return file;
  }
  return undefined;
}

export function unreadScriptCoverage(file: FileId): ReferenceCoverage {
  return { scope: "indexed_candidates", state: "partial", reasons: ["strategy_unavailable"], affectedFiles: [file] };
}
