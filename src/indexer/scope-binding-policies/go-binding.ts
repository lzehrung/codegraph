import type { SyntaxNodeLike } from "../../languages/types.js";
import type { Binding } from "../scope-types.js";
import type { ImportBinding } from "../types.js";

/** A Go package qualifier has a dedicated type token or occupies the receiver slot of a selector. */
export function goQualifierSyntax(node: SyntaxNodeLike): boolean {
  if (node.type === "identifier") return node.parent?.type === "selector_expression";
  return node.type === "package_identifier" && node.parent?.type === "qualified_type";
}

/** A selector's bare receiver might be an import or a lexical value; check its binding before using the suffix. */
export function goSelectorQualifier(node: SyntaxNodeLike): SyntaxNodeLike | null {
  if (node.type !== "field_identifier" && node.type !== "type_identifier") return null;
  const parent = node.parent;
  if (node.type === "type_identifier") {
    return parent?.type === "qualified_type" ? parent.childForFieldName("package") : null;
  }
  if (parent?.type !== "selector_expression") return null;
  const qualifier = parent.childForFieldName("operand");
  return qualifier?.type === "identifier" ? qualifier : null;
}

/** Lexical occurrences are sufficient unless a package import could own this selection. */
export function goSelectorNeedsImportProof(
  node: SyntaxNodeLike,
  imports: readonly ImportBinding[],
  normalizeIdentifier: (name: string) => string,
): boolean {
  if (node.type === "type_identifier") return node.parent?.type === "qualified_type";
  if (!imports.length) return false;
  const qualifier = goSelectorQualifier(node);
  if (!qualifier) return false;
  const name = normalizeIdentifier(qualifier.text);
  return imports.some((binding) => binding.kind === "namespace" && normalizeIdentifier(binding.localNS) === name);
}

/** Struct fields do not introduce bare names into the enclosing scope. */
export function goFieldBindingHiddenAt(binding: Pick<Binding, "node">, use: SyntaxNodeLike): boolean {
  if (binding.node?.type !== "field_identifier" || binding.node.parent?.type !== "field_declaration") return false;
  // Qualified suffixes already go through positioned reference verification rather than bare-name lookup.
  if (use.type === "field_identifier" || (use.type === "type_identifier" && use.parent?.type === "qualified_type")) {
    return false;
  }
  // Keep the existing lookup for literal key slots, which may be field designators rather than bare values.
  const element = use.type === "identifier" ? use.parent : null;
  if (element?.type !== "literal_element") return true;
  const pair = element.parent;
  return pair?.type !== "keyed_element" || pair.childForFieldName("key")?.startIndex !== element.startIndex;
}

/** A function type's parameter names declare its signature, not a use of an enclosing binding. */
export function isGoFunctionTypeParameterName(node: SyntaxNodeLike): boolean {
  if (node.type !== "identifier") return false;
  const parent = node.parent;
  if (parent?.type !== "parameter_declaration" && parent?.type !== "variadic_parameter_declaration") return false;
  return parent.parent?.parent?.type === "function_type";
}

/** Value parameters start at the body, not in the parameter or result types of their own signature. */
export function goParameterBindingVisibleAt(declaration: SyntaxNodeLike, use: SyntaxNodeLike): boolean {
  if (declaration.startIndex === use.startIndex) return true;
  // A receiver type parameter cannot hide the receiver's own named type, which appears before the argument list.
  if (declaration.type === "type_identifier") return declaration.startIndex < use.startIndex;
  const body = declaration.parent?.parent?.parent?.childForFieldName("body");
  return !!body && use.startIndex >= body.startIndex && use.endIndex <= body.endIndex;
}
