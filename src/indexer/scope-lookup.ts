import type { LanguageSupport } from "../languages.js";
import type { SyntaxNodeLike } from "../languages/types.js";
import {
  bindingCoversUse,
  bindingHiddenFromUse,
  closestContainingScope,
  scopeAllowsUse,
  scopeIdentifierKey,
  scopeNodesFor,
  typeOnlyName,
} from "./scope-nodes.js";
import type { Binding, ScopeIndex } from "./scope-types.js";

export function findClosestScopeBinding(
  scopeIndex: ScopeIndex,
  bindingName: string,
  currentNode: SyntaxNodeLike,
  support: LanguageSupport,
  jvmTypeOnly = false,
): Binding | null {
  const row = scopeNodesFor(support.id);
  const normalizedName = scopeIdentifierKey(row, bindingName, currentNode, support.normalizeIdentifier);
  let currentScope = closestContainingScope(scopeIndex, currentNode);
  const typeOnly = jvmTypeOnly || typeOnlyName(row, currentNode);
  while (currentScope) {
    if (!scopeAllowsUse(currentScope, currentNode)) {
      currentScope = currentScope.parent;
      continue;
    }
    let binding: Binding | undefined = currentScope.map.get(normalizedName);
    while (binding) {
      const wrongNamespace = bindingHiddenFromUse(row, binding, currentNode, typeOnly, support.normalizeIdentifier);
      if (!wrongNamespace) {
        if (bindingCoversUse(row, currentScope, binding, currentNode.startIndex)) {
          break;
        }
      }
      binding = binding.earlierSameScope;
    }
    if (binding) return binding;
    currentScope = currentScope.parent;
  }

  return null;
}
