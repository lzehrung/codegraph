import type { ModuleIndex, ProjectIndex, ResolvedExport, SymbolDef } from "../../indexer/types.js";
import type { ImportBinding } from "../../indexer/types.js";
import type { Binding, ScopeIndex } from "../../indexer/scope-types.js";
import { phpNamedImportRole } from "../../indexer/import-types.js";
import {
  cjsRequireValueBinding,
  directModuleValueEntry,
  memberContainerForDefinition,
  resolveImported,
} from "../../indexer/navigation-resolve.js";
import { resolveRustModuleNamespace } from "../../indexer/navigation-goto.js";
import { languageHasDeclarationVisibility } from "../../indexer/declaration-visibility.js";
import { resolvePhpExplicitImport } from "../../indexer/php-namespace-symbols.js";
import {
  effectiveExplicitOrLocalBinding,
  isExpandedStarBinding,
  resolveStarImportedName,
  starImportPrecedence,
} from "../../indexer/star-import-precedence.js";
import { supportForFileWithoutHeaderSample } from "../../languages.js";
import { isJsTsLanguage } from "../../languages/js-family.js";
import { fileIdentityKey, normalizePath } from "../../util/paths.js";
import { isPythonDottedImportBinding, pythonImportedModuleFiles } from "../../indexer/python-dotted-imports.js";
import { isModuleNameCandidate } from "../../indexer/name-lookup-policies/imports.js";
import { graphImportRulesFor } from "../../indexer/name-lookup-policies/reference-rules.js";

export type ImportAliasMaps = {
  aliasToTargetDef: Map<string, SymbolDef>;
  aliasToTargetModule: Map<string, string>;
  /** The key both tables are written and read by; a use-site spelling must go through it first. */
  aliasKey: (name: string) => string;
};

type ResolveExportNamespace = (file: string, exportedName: string) => ResolvedExport | null;
type ResolveExportFrom = (file: string, exportedName: string) => SymbolDef | null;

function targetModuleForImport(index: ProjectIndex, imp: ImportBinding): ModuleIndex | undefined {
  const targetFile = typeof imp.resolved === "string" ? normalizePath(imp.resolved) : undefined;
  return targetFile ? index.byFile.get(fileIdentityKey(targetFile)) : undefined;
}

/**
 * A C/C++ `#include` expands into named bindings tagged with `cNamespace`. They are the only
 * way a C file names header declarations, and their tag/ordinary split needs the namespace-aware
 * lookup below, so they are resolved as ordinary bindings rather than as star-only names.
 */
function isCIncludeBinding(imp: ImportBinding): boolean {
  return imp.kind === "named" && !!imp.cNamespace;
}

function explicitBindingLocalName(imp: ImportBinding): string | undefined {
  if (imp.kind === "namespace") return imp.localNS;
  if (imp.kind === "named" || imp.kind === "default") return imp.local;
  return undefined;
}

/**
 * Every simple name reachable only through a star import, read off the extra bindings
 * `expandStarImports` already appended to `moduleEntry.imports` (one per exported name per star
 * import). A copy's own attached target is not used here: `resolveStarImportedName` re-derives
 * the winner below so multi-star precedence and ambiguity match navigation, instead of trusting
 * whichever copy this array happens to place last.
 */
function starReachableNames(moduleEntry: ModuleIndex): Set<string> {
  const names = new Set<string>();
  for (const imp of moduleEntry.imports) {
    if (isCIncludeBinding(imp) || !isExpandedStarBinding(imp, moduleEntry.imports)) continue;
    if (imp.kind === "named") names.add(imp.local);
    else if (imp.kind === "namespace") names.add(imp.localNS);
  }
  return names;
}

export function buildImportAliasMaps(
  index: ProjectIndex,
  moduleEntry: ModuleIndex,
  resolveExportNamespace: ResolveExportNamespace,
  resolveExportFrom: ResolveExportFrom,
  scopeIndex: ScopeIndex,
): ImportAliasMaps {
  const aliasToTargetDef = new Map<string, SymbolDef>();
  const aliasToTargetModule = new Map<string, string>();
  const languageSupport = supportForFileWithoutHeaderSample(moduleEntry.file, index.languageExtensions);
  const languageId = languageSupport?.id ?? "";
  const graphImportRules = graphImportRulesFor(languageId);
  const aliasKey = graphImportRules.aliasKey ?? ((name: string): string => name);
  const moduleNamedImports = !!graphImportRules.moduleNamedImports;
  const starNamesUseTargetSpelling = !!graphImportRules.starNamesUseTargetSpelling;
  const precedence = starImportPrecedence(languageId);
  const sourceOrderedBindings = precedence === "last-wins";
  const pythonLocalStartIndexes = new Map<string, number>();
  if (sourceOrderedBindings) {
    for (const binding of scopeIndex.allScopes[0]?.map.values() ?? []) {
      for (let current: Binding | undefined = binding; current; current = current.earlierSameScope) {
        const startIndex = current.def?.start.index;
        if (startIndex === undefined) continue;
        const previous = pythonLocalStartIndexes.get(current.name);
        if (previous === undefined || startIndex > previous) {
          pythonLocalStartIndexes.set(current.name, startIndex);
        }
      }
    }
  }

  /** An unaliased Python import of a module of the package `name`: `import name` or `import name.sub`. */
  const importsModuleOfPackage = (binding: ImportBinding, name: string): boolean =>
    binding.kind === "namespace" &&
    binding.mechanism === "python" &&
    !binding.explicitAlias &&
    binding.localNS === name &&
    binding.from.split(".")[0] === name;

  /**
   * An unaliased `import a.b.c` binds the package `a` and lets the source spell `a.b` and `a.b.c`. The name maps to the
   * package and each longer spelling to its module under its dotted key, which no identifier alias can collide with.
   * A spelling only counts while the name still means that package: its effective binding imports a module of it.
   */
  const registerPythonDottedImport = (imp: ImportBinding, effective: ImportBinding): void => {
    if (imp.kind !== "namespace") return;
    if (effective !== imp && !importsModuleOfPackage(effective, imp.localNS)) return;
    for (const { phrase, file } of pythonImportedModuleFiles(index, imp)) {
      if (phrase.includes(".")) aliasToTargetModule.set(phrase, normalizePath(file));
      else if (effective === imp) aliasToTargetModule.set(aliasKey(phrase), normalizePath(file));
    }
  };

  moduleEntry.imports.forEach((imp) => {
    // Star expansion republishes the star's own names as extra bindings with no source range.
    // Resolving those here would let whichever copy this array places last silently overwrite
    // an explicit import, regardless of source order or the language's star precedence;
    // star-only names are resolved separately below instead.
    if (!isCIncludeBinding(imp) && isExpandedStarBinding(imp, moduleEntry.imports)) return;
    const bindingName = explicitBindingLocalName(imp);
    // C# `@B` and `B` are one binding name, so both reach the same entry; see `aliasKey`.
    const key = bindingName === undefined ? undefined : aliasKey(bindingName);
    if (sourceOrderedBindings && bindingName) {
      const effectiveBinding = effectiveExplicitOrLocalBinding(
        moduleEntry.imports,
        languageId,
        (candidate) => explicitBindingLocalName(candidate) === bindingName,
        pythonLocalStartIndexes.get(bindingName),
      );
      if (effectiveBinding?.kind === "explicit" && isPythonDottedImportBinding(imp)) {
        registerPythonDottedImport(imp, effectiveBinding.binding);
        return;
      }
      if (effectiveBinding?.kind !== "explicit" || effectiveBinding.binding !== imp) return;
    }
    if (key === undefined) return;
    if (imp.kind === "named") {
      const phpRole = phpNamedImportRole(imp);
      if (phpRole) {
        const resolved = resolvePhpExplicitImport(index, imp, phpRole);
        if (resolved) aliasToTargetDef.set(key, resolved);
        return;
      }
    }
    const targetModule = targetModuleForImport(index, imp);
    const targetFile = typeof imp.resolved === "string" ? normalizePath(imp.resolved) : undefined;
    if (!targetModule || !targetFile) return;
    if (imp.kind === "named") {
      if (imp.cNamespace) {
        // This map resolves expression names, not C tag-form type references.
        if (imp.cNamespace === "tag") return;
        const resolved = resolveImported(index, imp, imp.imported, { allowLocalFallback: false });
        if (resolved && !("namespace" in resolved)) {
          aliasToTargetDef.set(key, resolved);
        }
        return;
      }
      if (languageHasDeclarationVisibility(languageId)) {
        // A Rust `use crate::mod_name;` binding indexes as a named import pointing at the
        // crate root, not at an export; the module itself is a separate indexed namespace
        // import there (`pub mod mod_name;`). Checking this first matches navigation's order.
        if (moduleNamedImports) {
          const moduleFile = resolveRustModuleNamespace(index, imp);
          if (moduleFile) {
            aliasToTargetModule.set(key, normalizePath(moduleFile));
            return;
          }
        }
        // Navigation only admits declarations exported by the imported module. The raw
        // locals also contain private Rust/JVM names and names in other C# namespaces.
        const resolved = resolveImported(index, imp, imp.imported, { allowLocalFallback: false });
        if (resolved && !("namespace" in resolved)) {
          aliasToTargetDef.set(key, resolved);
        } else if (resolved && "namespace" in resolved) {
          aliasToTargetModule.set(key, normalizePath(resolved.namespace));
        }
        return;
      }
      const targetLanguageId = supportForFileWithoutHeaderSample(targetFile, index.languageExtensions)?.id;
      const localFallback = targetModule.locals.find(
        (local) => local.localName === imp.imported && isModuleNameCandidate(local, targetLanguageId),
      );
      const fallbackResolved: ResolvedExport | null = localFallback
        ? {
            kind: "resolved",
            def: localFallback,
          }
        : null;
      const resolved = resolveExportNamespace(targetFile, imp.imported) ?? fallbackResolved;
      if (resolved?.kind === "resolved") {
        aliasToTargetDef.set(key, resolved.def);
      } else if (resolved?.kind === "namespace") {
        aliasToTargetModule.set(key, normalizePath(resolved.file));
      }
    } else if (imp.kind === "default") {
      const defaultExport = resolveExportFrom(targetFile, "default");
      const fallbackExport = isJsTsLanguage(languageId)
        ? directModuleValueEntry(targetModule)?.target
        : targetModule.exports.find((entry) => entry.type === "local")?.target;
      const raw = defaultExport ?? fallbackExport;
      const container = raw ? memberContainerForDefinition(index, raw) : undefined;
      const def = container ?? raw;
      if (def) aliasToTargetDef.set(key, def);
      // An ES default binding names one value, never the enclosing module namespace.
      if (!isJsTsLanguage(languageId)) aliasToTargetModule.set(key, targetFile);
    } else if (imp.kind === "namespace") {
      const classValue = imp.mechanism === "cjs" ? cjsRequireValueBinding(index, targetFile) : undefined;
      if (classValue) {
        aliasToTargetDef.set(key, classValue);
      } else {
        aliasToTargetModule.set(key, targetFile);
      }
    }
  });

  // Star-only names use the same explicit/local winner as navigation. A missing effective
  // explicit binding blocks an earlier star rather than leaving a stale alias target behind.
  for (const name of starReachableNames(moduleEntry)) {
    const decision = resolveStarImportedName(index, moduleEntry, languageId, name);
    if (decision.status !== "resolved") continue;
    // An alias of the same identifier blocks the star even when the directive spells it `@B`
    // and the star publishes `B`, so the comparison goes through the language's alias key. A
    // star name declared in another language's file (a Java star import of a Kotlin package)
    // is spelled as that language spells it.
    const targetSupport = starNamesUseTargetSpelling
      ? supportForFileWithoutHeaderSample(decision.definition.file, index.languageExtensions)
      : undefined;
    const nameKey =
      targetSupport && targetSupport.id !== languageId ? targetSupport.normalizeIdentifier(name) : aliasKey(name);
    const effectiveBinding = effectiveExplicitOrLocalBinding(
      moduleEntry.imports,
      languageId,
      (candidate) => {
        const local = explicitBindingLocalName(candidate);
        return local !== undefined && aliasKey(local) === nameKey;
      },
      pythonLocalStartIndexes.get(name),
    );
    if (effectiveBinding?.kind === "local") continue;
    if (effectiveBinding?.kind === "explicit") {
      if (precedence !== "last-wins") continue;
      const starAt = moduleEntry.imports.indexOf(decision.imp);
      const explicitAt = moduleEntry.imports.indexOf(effectiveBinding.binding);
      if (explicitAt > starAt) continue;
    }
    aliasToTargetModule.delete(nameKey);
    aliasToTargetDef.set(nameKey, decision.definition);
  }

  return { aliasToTargetDef, aliasToTargetModule, aliasKey };
}
