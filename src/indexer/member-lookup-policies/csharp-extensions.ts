import { nearestMemberContainer } from "../../graphs/symbol-graph-detailed/receiver-calls.js";
import { csharpNamespaceRegionAtIndex } from "../../util/csharp-tree.js";
import { normalizeCsharpIdentifier } from "../../util/identifiers.js";
import { fileIdentityKey } from "../../util/paths.js";
import { csharpNamespaceAt, isUnitBareNameVisible } from "../compilation-units.js";
import { csharpGlobalUsingSource, csharpImportNamespace } from "../csharp-global-usings.js";
import { isCsharpAccessibleOutsideType } from "../declaration-visibility.js";
import { unrecordedModules } from "../dependency-recorder.js";
import { csharpShadowedImports } from "../navigation-resolve.js";
import { ensureParsedContextForIndex } from "../parsed-cache.js";
import { definitionIdentityKey } from "../reference-context.js";
import { perIndexCache } from "../reference-query-index.js";
import type { ModuleIndex, ProjectIndex, SymbolDef } from "../types.js";
import type { ReceiverExtensionRules } from "./types.js";

const extensionsByName = perIndexCache((index) => {
  const names = new Map<string, SymbolDef[]>();
  for (const mod of unrecordedModules(index)) {
    if (!mod.csharpNamespaceFacts) continue;
    for (const def of mod.locals) {
      // These two arities differ only when syntax declares a receiver parameter.
      if (!def.callable?.unboundArity) continue;
      const key = normalizeCsharpIdentifier(def.localName);
      const sameName = names.get(key);
      if (sameName) sameName.push(def);
      else names.set(key, [def]);
    }
  }
  return names;
});

function namespaceIsImported(index: ProjectIndex, mod: ModuleIndex, at: number, namespace: string): boolean {
  const regions = mod.csharpNamespaceFacts?.regions;
  if (!regions) return false;
  return mod.imports.some((imp) => {
    if (imp.kind !== "star" || imp.staticMembersOf || csharpImportNamespace(imp) !== namespace) return false;
    const region = csharpNamespaceRegionAtIndex(regions, imp.csharpDirectiveStartIndex);
    if (region && (at < region.start || at >= region.end)) return false;
    return !csharpShadowedImports(index).has(csharpGlobalUsingSource(imp));
  });
}

export const csharpReceiverExtensions: ReceiverExtensionRules = {
  mayDeclare: (index, _mod, name) => extensionsByName(index).has(normalizeCsharpIdentifier(name)),
  isDeclaration: (def) => !!def.callable?.unboundArity,
  async resolve({ index, mod, node, resolveType, deps }, receiver, member, argumentCount) {
    const candidates = extensionsByName(index).get(normalizeCsharpIdentifier(member));
    if (!candidates || argumentCount === undefined) return undefined;
    let selected: SymbolDef | undefined;
    for (const def of candidates) {
      const arity = def.callable?.arity;
      if (!arity || argumentCount < arity.minArgs || (arity.maxArgs !== null && argumentCount > arity.maxArgs))
        continue;
      const start = def.range.start.index;
      if (start === undefined) return undefined;
      const namespace = csharpNamespaceAt(index, def.file, start);
      if (namespace === null) return undefined;
      if (
        !isUnitBareNameVisible({
          index,
          declarationFile: def.file,
          declaration: def.range,
          useFile: mod.file,
          useIndex: node.startIndex,
        }) &&
        !namespaceIsImported(index, mod, node.startIndex, namespace)
      )
        continue;
      const declaredIn = index.byFile.get(fileIdentityKey(def.file));
      if (!declaredIn) return undefined;
      const parsed = await ensureParsedContextForIndex(index, def.file);
      const declaration = deps.nameNodeForDef(parsed, def)?.parent;
      if (declaration?.type !== "method_declaration" || !isCsharpAccessibleOutsideType(declaration)) continue;
      const owner = nearestMemberContainer(declaration);
      if (owner?.type !== "class_declaration" || nearestMemberContainer(owner)) continue;
      if (!owner.namedChildren.some((child) => child.type === "modifier" && child.text === "static")) continue;
      if (declaredIn !== mod && owner.namedChildren.some((child) => child.type === "modifier" && child.text === "file"))
        continue;
      const type = declaration.childForFieldName("parameters")?.namedChildren[0]?.childForFieldName("type");
      if (type?.type !== "identifier") return undefined;
      const target = await resolveType(declaredIn, parsed, type);
      if (!target) return undefined;
      if (definitionIdentityKey(target) !== definitionIdentityKey(receiver)) {
        const ref = await deps.keywordClassRefFromDef(index, target);
        if (!ref) return undefined;
        const compatible = await deps.declarationReaches(index, receiver, {
          file: ref.file,
          containerStart: ref.container.startIndex,
        });
        if (compatible === "unknown") return undefined;
        if (compatible === "no") continue;
      }
      if (selected) return undefined;
      selected = def;
    }
    return selected;
  },
};
