import type { SyntaxNodeLike } from "../../languages/types.js";
import { enclosingFunctionBody, pythonScopeDirective, pythonStatementBinding } from "../../util/python-targets.js";
import type { ReferenceHooks } from "../name-resolution-types.js";
import { SymbolKind } from "../types.js";
import { pythonForwardAnnotationCandidateFilter, pythonQuotedAnnotationName } from "./python-annotation-syntax.js";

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
  additionalName: pythonQuotedAnnotationName,
  additionalSameFileReferences: pythonForwardAnnotationCandidateFilter,
  occurrenceRole(node, target) {
    const parent = node.parent;
    if (parent?.type !== "keyword_argument" || parent.childForFieldName("name")?.id !== node.id) return;
    // A dataclass keyword can be the field name even if positioned lookup finds a parameter.
    return target.isMember && target.kind === SymbolKind.Variable ? "multiple" : "label";
  },
  labelledParameterOwner: pythonKeywordParameterOwner,
  namespaceBindingScope: "effective-import",
  partialOnUnprovenBinding: true,
  unprovenNamedImportReferences(imp, { tree, sup }, scope) {
    const name = sup.normalizeIdentifier(imp.local);
    const bindings = scope.bindings.get(name);
    if (!bindings) return false;
    // A wildcard expansion has no source token of its own but can still be the fallback binding.
    if (bindings.some((binding) => binding.import === imp && binding.occurrencesComplete === false)) return true;
    const at = imp.localRange?.start.index;
    let body: SyntaxNodeLike = tree.rootNode;
    if (!imp.moduleLevel && at !== undefined) {
      const token = tree.rootNode.descendantForIndex(at, at);
      for (let owner = token.parent; owner; owner = owner.parent) {
        if (owner.type === "class_definition") return false;
        if (owner.type !== "function_definition") continue;
        const suite = owner.childForFieldName("body");
        if (!suite) return false;
        body = suite;
        break;
      }
    }
    return bindings.some((binding) => {
      if (binding.kind !== "function" || binding.occurrencesComplete !== false) return false;
      const def = binding.node?.parent;
      if (!def) return false;
      const statement = def.parent?.type === "decorated_definition" ? def.parent : def;
      if (body.type === "block" && statement.parent?.startIndex === body.startIndex) return true;
      // Another import of this spelling can replace the scope map entry. Use the marked
      // declaration's lexical owner to check this import, including a module fallback.
      if (statement.startIndex < body.startIndex || statement.endIndex > body.endIndex) return false;
      const ownerBody = enclosingFunctionBody(statement);
      return (
        !!ownerBody &&
        pythonStatementBinding(ownerBody, name) === "unproven-def" &&
        !pythonScopeDirective(ownerBody, name)
      );
    });
  },
  packageSubmodules: true,
  sameFileNamespaceImports: true,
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
