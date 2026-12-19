import type { SyntaxNodeLike } from "../../languages/types.js";
import type { ReferenceHooks } from "../name-resolution-types.js";

function pythonParameterName(parameter: SyntaxNodeLike): SyntaxNodeLike | null {
  if (parameter.type === "identifier") return parameter;
  if (parameter.type === "default_parameter" || parameter.type === "typed_default_parameter") {
    return parameter.childForFieldName("name");
  }
  if (parameter.type !== "typed_parameter") return null;
  const name = parameter.namedChildren[0];
  return name?.type === "identifier" ? name : null;
}

function pythonKeywordParameterOwner(name: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const parameter = name.parent?.type === "parameters" ? name : name.parent;
  if (!parameter || pythonParameterName(parameter)?.startIndex !== name.startIndex) return undefined;
  const list = parameter.parent;
  if (list?.type !== "parameters" || list.parent?.type !== "function_definition") return undefined;
  const positionalOnly = list.namedChildren.some(
    (node) => node.type === "positional_separator" && node.startIndex > name.startIndex,
  );
  return positionalOnly ? undefined : list.parent;
}

export const pythonReferenceHooks: ReferenceHooks = {
  namespaceBindingScope: "effective-import",
  partialOnUnprovenBinding: true,
  unprovenNamedImportReferences(imp, { tree, sup }, scope) {
    const at = imp.localRange?.start.index;
    if (at === undefined) return false;
    const name = sup.normalizeIdentifier(imp.local);
    const bindings = scope.bindings.get(name);
    if (!bindings) return false;
    if (imp.moduleLevel) {
      return bindings.some((binding) => binding.import === imp && binding.occurrencesComplete === false);
    }
    const token = tree.rootNode.descendantForIndex(at, at);
    for (let owner = token.parent; owner; owner = owner.parent) {
      if (owner.type === "class_definition") return false;
      if (owner.type !== "function_definition") continue;
      const body = owner.childForFieldName("body");
      if (!body) return false;
      return bindings.some((binding) => {
        if (binding.kind !== "function" || binding.occurrencesComplete !== false) return false;
        const def = binding.node?.parent;
        const statement = def?.parent?.type === "decorated_definition" ? def.parent : def;
        return statement?.parent?.startIndex === body.startIndex;
      });
    }
    return false;
  },
  packageSubmodules: true,
  sameFileParameterLabels: {
    ownerOfParameter: pythonKeywordParameterOwner,
    reboundParameter(binding) {
      if (binding.kind === "param" && binding.mergedDeclarations) return binding.node;
      const earlier = binding.earlierSameScope;
      if (binding.kind === "local" && earlier?.kind === "param") return earlier.node;
    },
    callAt(label, { sup }) {
      const normalize = sup.normalizeIdentifier;
      const call = label.parent?.parent?.parent;
      const called = call?.type === "call" ? call.childForFieldName("function") : null;
      if (!called) return undefined;
      let callee = called;
      if (called.type === "attribute") {
        const receiver = called.childForFieldName("object");
        const name = called.childForFieldName("attribute");
        if (receiver?.type !== "identifier" || !name) return undefined;
        const receiverName = normalize(receiver.text);
        if (receiverName !== "self" && receiverName !== "cls") return undefined;
        callee = name;
      } else if (called.type !== "identifier") {
        return undefined;
      }
      const calledName = normalize(callee.text);
      for (let owner = call?.parent; owner; owner = owner.parent) {
        if (owner.type !== "function_definition") continue;
        const name = owner.childForFieldName("name");
        if (!name || normalize(name.text) !== calledName) continue;
        const ownerStart = owner.startIndex;
        return {
          couldName: (candidate) => candidate.startIndex === ownerStart,
          async select(lookup) {
            const hit = await lookup.owner(callee);
            if (!hit) return hit;
            if (hit.type === "class_definition") return undefined;
            if (hit.type !== "function_definition") return null;
            if (hit.startIndex !== ownerStart) return undefined;
            const parameters = hit.childForFieldName("parameters");
            const wanted = normalize(label.text);
            for (const parameter of parameters?.namedChildren ?? []) {
              const name = pythonParameterName(parameter);
              if (name && normalize(name.text) === wanted && pythonKeywordParameterOwner(name)) return name;
            }
          },
        };
      }
    },
  },
  unprojectableExportProbes: "reachable",
};
