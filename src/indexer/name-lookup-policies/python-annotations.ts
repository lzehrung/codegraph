import type { SyntaxNodeLike, SyntaxTreeLike } from "../../languages/types.js";
import type { LanguageSupport } from "../../languages.js";
import { AMBIGUOUS_PYTHON_FORWARD_ANNOTATION_REASON } from "../ambiguous-resolution.js";
import { definitionForBinding, laterLocalShadowsUse } from "../navigation-local.js";
import { okGoToResult } from "../navigation-provenance.js";
import { closestContainingScope } from "../scope-nodes.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import type { Binding, ScopeIndex } from "../scope-types.js";
import type { GoToResult, ModuleIndex, ProjectIndex } from "../types.js";
import { explicitBindingStartIndex, isExpandedStarBinding } from "../star-import-precedence.js";
import { classSuite, declarationSuite, pythonSignatureAnnotationOwner } from "./python-annotation-syntax.js";

type LaterDeclaration = Binding | "ambiguous" | undefined;

function laterDeclaration(binding: Binding | undefined, after: number): LaterDeclaration {
  let found: Binding | undefined;
  for (; binding; binding = binding.earlierSameScope) {
    const start = binding.def?.start.index;
    if (start === undefined || start <= after) continue;
    if (found) return "ambiguous";
    found = binding;
  }
  return found;
}

/** Late annotation names do not change the answer when an earlier lexical or import binding can supply the name. */
export function pythonForwardAnnotationAtUse(
  index: ProjectIndex,
  mod: ModuleIndex,
  node: SyntaxNodeLike,
  source: string,
  tree: SyntaxTreeLike,
  sup: LanguageSupport,
  scopeIndex: ScopeIndex,
  name: string,
  earlier?: Binding | null,
): GoToResult | undefined {
  const signature = pythonSignatureAnnotationOwner(node);
  if (!signature) return undefined;
  const key = sup.normalizeIdentifier(name);
  if (!scopeIndex.bindings.has(key)) return undefined;
  const closest = earlier === undefined ? findClosestScopeBinding(scopeIndex, name, node, sup) : earlier;
  if (closest || (earlier === undefined && laterLocalShadowsUse(scopeIndex, name, node, sup))) return undefined;

  const useStart = node.startIndex;
  const suite = declarationSuite(signature);
  let candidate: LaterDeclaration;
  if (classSuite(suite)) {
    for (let scope = closestContainingScope(scopeIndex, node); scope; scope = scope.parent) {
      if (scope.node.id !== suite.id) continue;
      candidate = laterDeclaration(scope.map.get(key), useStart);
      break;
    }
  }
  if (!candidate) {
    candidate = laterDeclaration(scopeIndex.allScopes[0]?.map.get(key), useStart);
    if (
      candidate &&
      mod.imports.some((imp) => {
        if (imp.kind === "star")
          return imp.pythonStatementStartIndex === undefined || imp.pythonStatementStartIndex > useStart;
        if (!imp.moduleLevel || isExpandedStarBinding(imp, mod.imports)) return false;
        const start = explicitBindingStartIndex(imp);
        return (
          start !== undefined &&
          start > useStart &&
          sup.normalizeIdentifier(imp.kind === "namespace" ? imp.localNS : imp.local) === key
        );
      })
    )
      candidate = "ambiguous";
  }
  if (!candidate) return undefined;
  if (candidate === "ambiguous") return { status: "not_found", reason: AMBIGUOUS_PYTHON_FORWARD_ANNOTATION_REASON };
  if (candidate.kind !== "class" && candidate.kind !== "function") return undefined;
  const declaration = candidate.node?.parent;
  const owner = declaration && declarationSuite(declaration);
  if (!owner || (owner.type !== "module" && (!classSuite(owner) || owner.id !== suite?.id))) return undefined;
  const definition = definitionForBinding(candidate, mod.file, node, sup, source, tree);
  return definition ? okGoToResult(index, definition, { resolution: "exact", confidence: "high" }) : undefined;
}
