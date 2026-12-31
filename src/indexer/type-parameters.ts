import type { LanguageSupport } from "../languages.js";
import type { SyntaxNodeLike } from "../languages/types.js";
import { sliceText } from "../util/ast.js";

/** Type-parameter list nodes across the Java, Rust, Swift, C#, Kotlin, and C++ grammars. */
const TYPE_PARAMETER_LIST_TYPES: Readonly<Record<string, true>> = {
  type_parameters: true,
  type_parameter_list: true,
  template_parameter_list: true,
};

const NAME_NODE_TYPES: Readonly<Record<string, true>> = {
  identifier: true,
  type_identifier: true,
};

function isNameNode(node: SyntaxNodeLike): boolean {
  return !!NAME_NODE_TYPES[node.type];
}

/** Generic parameter names; C++ also has template value parameters. */
export function declaredNameNodes(parameter: SyntaxNodeLike): SyntaxNodeLike[] {
  if (parameter.type === "template_template_parameter_declaration") {
    return parameter.namedChildren
      .filter((child) => child.type === "type_parameter_declaration")
      .flatMap((child) => declaredNameNodes(child));
  }
  if (parameter.type === "type_parameter_declaration") return parameter.namedChildren.filter(isNameNode);
  const declarator = parameter.childForFieldName("declarator");
  if (declarator) {
    let current: SyntaxNodeLike | null = declarator;
    while (current) {
      if (isNameNode(current)) return [current];
      current = current.childForFieldName("declarator") ?? current.namedChildren[0] ?? null;
    }
    return [];
  }
  if (
    parameter.type === "parameter_declaration" ||
    parameter.type === "optional_parameter_declaration" ||
    parameter.type === "variadic_parameter_declaration"
  ) {
    return [];
  }
  const name = parameter.namedChildren.find(isNameNode) ?? parameter.childForFieldName("name");
  return name ? [name] : [];
}

/** Name nodes of the type parameters `declaration` itself declares. */
function declarationNameNodes(declaration: SyntaxNodeLike, use: SyntaxNodeLike): SyntaxNodeLike[] {
  const names: SyntaxNodeLike[] = [];
  for (const child of declaration.namedChildren) {
    // A declaration's parameter list precedes everything inside it, so later siblings cannot hold it.
    if (child.startIndex > use.startIndex) break;
    if (!TYPE_PARAMETER_LIST_TYPES[child.type]) continue;
    for (const parameter of child.namedChildren) names.push(...declaredNameNodes(parameter));
  }
  return names;
}

/**
 * Generic type parameters visible at `node`: those declared by the enclosing declarations (function, method, type,
 * `template`). A type parameter is a type variable, never a nominal type, whatever a same-named class declares.
 */
export function typeParameterNamesInScope(node: SyntaxNodeLike, source: string): Set<string> {
  const names = new Set<string>();
  for (let current: SyntaxNodeLike | null = node; current?.parent; current = current.parent) {
    for (const name of declarationNameNodes(current, node)) names.add(sliceText(name, source));
  }
  return names;
}

/** Whether `name` at `node` is a generic type parameter of an enclosing declaration. */
export function bindsTypeParameter(
  name: string,
  node: SyntaxNodeLike,
  source: string,
  support: LanguageSupport,
): boolean {
  const normalized = support.normalizeIdentifier(name);
  for (let current: SyntaxNodeLike | null = node; current?.parent; current = current.parent) {
    for (const declared of declarationNameNodes(current, node)) {
      if (support.normalizeIdentifier(sliceText(declared, source)) === normalized) return true;
    }
  }
  return false;
}

/** A Kotlin type parameter's one declared upper bound, never an intersection or an inferred constraint. */
export function kotlinSingleUpperBound(
  node: SyntaxNodeLike,
  source: string,
  support: LanguageSupport,
): SyntaxNodeLike | null {
  const name = support.normalizeIdentifier(sliceText(node, source));
  for (let owner: SyntaxNodeLike | null = node; owner?.parent; owner = owner.parent) {
    for (const declared of declarationNameNodes(owner, node)) {
      if (support.normalizeIdentifier(sliceText(declared, source)) !== name) continue;
      const parameter = declared.parent;
      if (parameter?.type !== "type_parameter") return null;
      let bound = parameter.namedChildren.find((child) => child.type === "user_type") ?? null;
      const constraints = owner.namedChildren.find((child) => child.type === "type_constraints");
      for (const constraint of constraints?.namedChildren ?? []) {
        const constrained = constraint.namedChildren.find((child) => child.type === "identifier");
        if (!constrained || support.normalizeIdentifier(sliceText(constrained, source)) !== name) continue;
        if (bound) return null;
        bound = constraint.namedChildren.find((child) => child.type === "user_type") ?? null;
        if (!bound) return null;
      }
      return bound;
    }
  }
  return null;
}
