import { NON_LEXICAL_SELECTOR_REASON } from "./ambiguous-resolution.js";
import type { BareNameUse, NameLookupPolicy, NameLookupState, NameResolution } from "./name-resolution-types.js";
import { definitionForBinding, laterLocalShadowsUse } from "./navigation-local.js";
import { genericNamedImportStage } from "./navigation-named-core.js";
import { okGoToResult } from "./navigation-provenance.js";
import { findClosestScopeBinding } from "./scope-lookup.js";
import { rejectsLexicalBindingAtSelector, scopeNodesFor } from "./scope-nodes.js";

/** Run the common lexical and import stages after the consumer has selected its language policy. */
export function resolveScopedName(
  use: BareNameUse,
  policy: NameLookupPolicy,
  resolveName: (use: BareNameUse) => NameResolution | null,
  jvmTypeOnly = false,
): NameResolution | null {
  const { index, mod, file, parsed, scopeIndex, node } = use;
  const { sup, source, tree } = parsed;
  const lookupName = policy.lookupName?.(use) ?? use.name;
  const early = policy.beforeLexical?.(use, lookupName, resolveName);
  if (early !== undefined) return early;
  let found = findClosestScopeBinding(scopeIndex, lookupName, node, sup, jvmTypeOnly);
  const row = scopeNodesFor(sup.id);
  if (rejectsLexicalBindingAtSelector(row, found, node)) {
    return { status: "not_found", reason: NON_LEXICAL_SELECTOR_REASON };
  }
  // A binding the language never reads at this use gives way to the earlier one declared in the same scope.
  while (found && policy.ignoresBinding?.(use, found)) found = found.earlierSameScope ?? null;
  const state: NameLookupState = {
    use,
    lookupName,
    closestBinding: found,
  };
  const fromBinding = policy.fromClosestBinding?.(state);
  if (fromBinding !== undefined) return fromBinding;
  const rest = (): NameResolution | null => {
    const beforeLocal = policy.beforeLocal?.(state);
    if (beforeLocal !== undefined) return beforeLocal;
    const { closestBinding } = state;
    const local = closestBinding ? definitionForBinding(closestBinding, file, node, sup, source, tree, row) : null;
    if (local) {
      const adjusted = policy.onLocal?.(state, local);
      if (adjusted !== undefined) return adjusted;
      return okGoToResult(index, local, { resolution: "exact", confidence: "high" });
    }
    const unbound = policy.onUnboundLocal?.(state);
    if (unbound !== undefined) return unbound;
    if (!jvmTypeOnly && laterLocalShadowsUse(scopeIndex, lookupName, node, sup, row)) {
      return { status: "not_found", reason: "Local is not in scope before its declaration" };
    }
    const beforeCrossModule = policy.beforeCrossModule?.(state);
    if (beforeCrossModule !== undefined) return beforeCrossModule;
    if (!sup.supportsCrossModuleSymbols) return null;
    const namedImports = policy.namedImports ?? genericNamedImportStage;
    const resolved = namedImports(
      index,
      mod,
      file,
      sup,
      policy.crossModuleName?.(state) ?? lookupName,
      policy.cNamespace?.(node),
      node.startIndex,
      { node, source, ...(jvmTypeOnly ? { typeOnly: true } : {}) },
      scopeIndex,
    );
    const adjusted = policy.afterCrossModule?.(state, resolved);
    return adjusted !== undefined ? adjusted : resolved;
  };
  return policy.wrapRest ? policy.wrapRest(state, rest) : rest();
}
