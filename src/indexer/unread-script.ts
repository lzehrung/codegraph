import { isEngineModule } from "../engine/modules.js";
import { fileIdentityKey } from "../util/paths.js";
import { bloomFilterMayContainName } from "../util/bloom-filter.js";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import { IMPLICIT_UNIT_LANGUAGES } from "./compilation-units.js";
import { dependencyFamilyOfLanguage } from "../languages/families.js";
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

type UnreadScriptOptions = {
  isRename?: boolean;
  isHidden?: boolean;
  isParameter?: boolean;
  canReach?: (entry: Pick<ReferenceModuleEntry, "file" | "key" | "module">) => boolean;
};

/**
 * The files that can use `definition` in script that no parser reads (`LanguageDefinition.unreadScriptFamily`): each spells
 * a name of it, and its imports reach the declaration. No list of references to the definition is complete then.
 * Markup names what C# declares without any import, and the parameters that it calls something with. `isHidden` says that
 * the module of the definition does not export it, and `canReach` replaces the imports in a language that has none.
 */
export function* unreadScriptUses(
  index: ProjectIndex,
  definition: SymbolDef,
  { isRename = false, isHidden = false, isParameter = false, canReach }: UnreadScriptOptions = {},
): Generator<FileId, undefined> {
  const language = supportForFileWithoutHeaderSample(definition.file, index.languageExtensions)?.id;
  const family = language && dependencyFamilyOfLanguage(language);
  if (!family) return undefined;
  const isShared = IMPLICIT_UNIT_LANGUAGES[family];
  // Nothing else inside a function has a name outside of it.
  if (isShared ? definition.functionScoped && !isParameter : isHidden) return undefined;
  const scripts = referenceModuleTable(index).unreadScripts.get(family);
  if (!scripts) return undefined;
  const reaches = canReach ?? (isShared ? () => true : reachesDefinition(index, definition));
  // A clause can give it another name on the way, which a rename leaves alone. The loop also reaches what it adds.
  const names = new Set([definition.localName]);
  const modules = isRename ? [] : reverseReachableModules(index, [definition.file]).modules;
  for (const name of names) {
    for (const entry of modules.flatMap(({ exports }) => exports)) {
      const isOwn = entry.type === "local" && entry.target.localName === name;
      if (isOwn || (entry.type === "reexport" && entry.sourceSpecifier === name)) names.add(entry.exportedAs);
    }
  }
  // The address of a module need not spell its name, and neither does the import of a default.
  const isUnspelled = definition.kind === SymbolKind.Module || names.has("default");
  for (const entry of scripts) {
    const { file, key, module, support } = entry;
    // The engine has a doubt of its own about a text that nobody can parse. Without a text it knows nothing of the file.
    if (!support || (isEngineModule(module) && module.nativeOutcome)) continue;
    const mayUse = isUnspelled || bloomFilterMayContainName(index.bloomFilters?.get(key), support, names);
    const canName = support.unreadScriptReaches?.(file, definition) ?? true;
    if (mayUse && canName && reaches(entry)) yield file;
  }
  return undefined;
}

/** The first of `unreadScriptUses`. */
export function findUnreadScriptUse(...args: Parameters<typeof unreadScriptUses>): FileId | undefined {
  return unreadScriptUses(...args).next().value;
}

export function unreadScriptCoverage(file: FileId): ReferenceCoverage {
  return { scope: "indexed_candidates", state: "partial", reasons: ["strategy_unavailable"], affectedFiles: [file] };
}
