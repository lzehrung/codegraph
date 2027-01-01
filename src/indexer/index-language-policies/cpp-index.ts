import { ProjectedSyntaxTree } from "../../native/projected-tree.js";
import { collectCppDeclaredModules, isCppNamedModuleSpecifier } from "../../util/resolution/cpp.js";
import type { PublicSurfaceHooks } from "../public-surface-types.js";
import type { ModuleIndexHooks } from "../language-hook-types.js";
import { cppUsingDirectiveTarget, visitCppNamespaceUsingDeclarations } from "../scope-binding-policies/cpp-binding.js";
import { cFamilyModule } from "./c-family-index.js";

export const cppModule: ModuleIndexHooks = {
  ...cFamilyModule,
  declaredContainers: collectCppDeclaredModules,
  collectFacts(_file, _source, tree, _support, _nativeQueries, module) {
    if (!tree) return;
    if (
      (tree instanceof ProjectedSyntaxTree && !tree.columns.kinds.includes("using_declaration")) ||
      !visitCppNamespaceUsingDeclarations(tree.rootNode, (node) => !!cppUsingDirectiveTarget(node))
    ) {
      module.cppNamespaceUsingDirectiveAbsent = true;
    }
  },
};

export const cppPublicSurface: PublicSurfaceHooks = {
  declarationNames(mod, support) {
    const names = new Set<string>();
    const add = (name: string): void => {
      const normalized = support.normalizeIdentifier?.(name) ?? name;
      if (normalized) names.add(normalized);
    };
    for (const name of mod.declaredContainers ?? []) add(name);
    return names;
  },
  recheck(binding) {
    if ("includeForm" in binding && binding.includeForm) return "none";
    return undefined;
  },
  acceptSpecifier: isCppNamedModuleSpecifier,
  remainingSpecifierMatches: () => false,
  resolvedBindingNamesAdded: () => false,
};
