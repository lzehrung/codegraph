import type { LanguageSupport } from "../languages.js";
import { cScopeName, cTagRole } from "../languages/definitions/c.js";
import type { SyntaxNodeLike } from "../languages/types.js";
import {
  bindingCoversUse,
  bindingHiddenFromUse,
  closestContainingScope,
  isExplicitMethodCall,
  laterLocalBlocksOuterUse,
  scopeAllowsUse,
  scopeIdentifierKey,
  scopeIsEmptyBody,
  scopeIsLocalGate,
  scopeNodesFor,
  typeOnlyName,
} from "./scope-nodes.js";
import type { Binding, ScopeIndex } from "./scope-types.js";

/** Follow a C# name token through generic arguments and qualified-name segments. */
export function csharpQualifiedNameNode(node: SyntaxNodeLike): SyntaxNodeLike | null {
  let qualified = node;
  while (qualified.parent) {
    const parent = qualified.parent;
    if (parent.type === "generic_name") {
      const name = parent.childForFieldName("name") ?? parent.namedChildren[0];
      if (name && name.startIndex === qualified.startIndex && name.endIndex === qualified.endIndex) {
        qualified = parent;
        continue;
      }
    }
    if (
      (parent.type === "qualified_name" || parent.type === "alias_qualified_name") &&
      parent.endIndex === qualified.endIndex
    ) {
      qualified = parent;
      continue;
    }
    break;
  }
  return qualified.type === "qualified_name" || qualified.type === "alias_qualified_name" ? qualified : null;
}

export function findClosestScopeBinding(
  scopeIndex: ScopeIndex,
  bindingName: string,
  currentNode: SyntaxNodeLike,
  support: LanguageSupport,
  jvmTypeOnly = false,
): Binding | null {
  const row = scopeNodesFor(support.id);
  const bindingRules = row.bindingRules;
  const qualifiedNameBinding = bindingRules?.qualifiedNameBinding;
  if (qualifiedNameBinding && bindingName.includes(".")) {
    return qualifiedNameBinding(
      scopeIndex,
      bindingName,
      currentNode,
      support,
      findClosestScopeBinding,
      csharpQualifiedNameNode,
    );
  }
  const canonicalName = scopeIdentifierKey(row, bindingName, currentNode, support.normalizeIdentifier);
  const normalizedName =
    row.bindingRules?.usesTagNamespace && cTagRole(currentNode) ? cScopeName(canonicalName, "tag") : canonicalName;
  let currentScope = closestContainingScope(scopeIndex, currentNode);
  const path = currentScope && row.inlineModules?.pathBefore(currentNode);
  if (currentScope && path) {
    const module = row.inlineModules!.moduleAt(currentScope, path, support.normalizeIdentifier);
    if (module === null) return null;
    currentScope = module ?? currentScope;
  }

  const methodCall = isExplicitMethodCall(row, currentNode);
  const typeOnly = jvmTypeOnly || typeOnlyName(row, currentNode);
  const typeArity = bindingRules?.typeArgumentArity?.(currentNode) ?? 0;
  const rejectsTypeArity = bindingRules?.rejectsTypeArity;
  // A gate between the use and a scope hides that scope's local variables.
  let crossedGate = false;
  while (currentScope) {
    if (scopeIsEmptyBody(currentScope)) {
      crossedGate = true;
      currentScope = currentScope.parent;
      continue;
    }
    if (!scopeAllowsUse(row, currentScope, currentNode)) {
      currentScope = currentScope.parent;
      continue;
    }
    let binding: Binding | undefined = currentScope.map.get(normalizedName);
    while (binding) {
      const wrongNamespace = bindingHiddenFromUse(
        row,
        binding,
        currentNode,
        methodCall,
        typeOnly,
        crossedGate,
        support.normalizeIdentifier,
      );
      const wrongTypeArity = rejectsTypeArity?.(binding, currentNode, typeArity);
      if (!wrongNamespace && !wrongTypeArity) {
        if (bindingCoversUse(row, currentScope, binding, currentNode.startIndex, currentNode, support)) {
          break;
        }
      }
      binding = binding.earlierSameScope;
    }
    if (binding) return binding;
    const blockedByLocal =
      !typeOnly &&
      laterLocalBlocksOuterUse(
        row,
        currentScope,
        normalizedName,
        currentNode.startIndex,
        support.normalizeIdentifier,
        currentNode,
      );
    if (blockedByLocal) return null;
    if (scopeIsLocalGate(currentScope)) crossedGate = true;
    currentScope = currentScope.parent;
  }

  return null;
}
