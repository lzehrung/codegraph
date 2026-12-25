import type { SyntaxNodeLike } from "../../languages/types.js";
import { goControlBinding } from "../../languages/definitions/go.js";
import type { Binding, Scope } from "../scope-types.js";
import type { ImportBinding } from "../types.js";

/** The reason a use of the Go blank identifier names nothing. */
export const GO_BLANK_IDENTIFIER_REASON = "The Go blank identifier declares and names nothing";

/**
 * The blank identifier `_` binds nothing wherever it is written: a declaration, a parameter, a field, an assignment
 * target, or a range variable. It is never a binding, a reference, or a rename target, and no other `_` can answer for it.
 */
export function goBlankIdentifier(node: SyntaxNodeLike): boolean {
  if (node.endIndex - node.startIndex !== 1) return false;
  if (node.type !== "identifier" && node.type !== "field_identifier" && node.type !== "type_identifier") return false;
  return node.text === "_";
}

export function goRangeBinding(name: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const clause = goControlBinding(name);
  return clause?.type === "range_clause" ? clause : undefined;
}

/**
 * `:=` declares only the names new to its block and assigns the rest. Parameters, results, and the receiver belong to
 * the function body's block, and a type switch declares its variable in the block of each clause.
 */
export function goReassignedBinding(name: SyntaxNodeLike, block: Scope, canonicalName: string): Binding | undefined {
  if (name.parent?.parent?.type !== "short_var_declaration") return;
  let declared = block.map.get(canonicalName);
  if (!declared) {
    const outer = block.parent?.map.get(canonicalName);
    const clauseAlias = !!outer?.node && goControlBinding(outer.node)?.type === "type_switch_statement";
    if (clauseAlias || block.parent?.kind === "function") declared = outer;
  }
  return declared?.kind === "local" || declared?.kind === "param" ? declared : undefined;
}

/** A Go package qualifier has a dedicated type token or occupies the receiver slot of a selector. */
export function goQualifierSyntax(node: SyntaxNodeLike): boolean {
  if (node.type === "identifier") return node.parent?.type === "selector_expression";
  return node.type === "package_identifier" && node.parent?.type === "qualified_type";
}

/** `r.handlers[r.index](x)` can parse with Go type-argument and conversion nodes. */
export function goIndexedCallQualifier(node: SyntaxNodeLike): boolean {
  let parent = node.parent?.parent;
  if (parent?.type === "type_elem" && parent.parent?.type === "type_arguments") parent = parent.parent.parent;
  return (
    parent?.type === "call_expression" ||
    (parent?.type === "generic_type" && parent.parent?.type === "type_conversion_expression")
  );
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

/** Control bindings start after their clause; struct fields introduce no bare names. */
export function goFieldBindingHiddenAt(binding: Pick<Binding, "node">, use: SyntaxNodeLike): boolean {
  const name = binding.node;
  if (!name) return false;
  const control = goControlBinding(name);
  if (control && name.startIndex !== use.startIndex) {
    if (control.type !== "type_switch_statement") return use.startIndex < control.endIndex;
    // Each case binds the switch variable in its body, not in its list of types.
    for (let node = use.parent; node && node.id !== control.id; node = node.parent) {
      if (node.type === "statement_list" && node.parent?.parent?.id === control.id) return false;
    }
    return true;
  }
  if (name.type !== "field_identifier" || name.parent?.type !== "field_declaration") return false;
  // Qualified suffixes already go through positioned reference verification rather than bare-name lookup.
  if (use.type === "field_identifier" || (use.type === "type_identifier" && use.parent?.type === "qualified_type")) {
    return false;
  }
  // Keep the existing lookup for literal key slots, which may be field designators rather than bare values.
  return !goLiteralKey(use);
}

function goLiteralKey(node: SyntaxNodeLike): SyntaxNodeLike | null {
  const element = node.type === "identifier" ? node.parent : null;
  if (element?.type !== "literal_element") return null;
  const pair = element.parent;
  if (pair?.type !== "keyed_element" || pair.childForFieldName("key")?.startIndex !== element.startIndex) return null;
  return pair;
}

export function goPotentialLiteralFieldType(node: SyntaxNodeLike): SyntaxNodeLike | "elided" | null {
  const literal = goLiteralKey(node)?.parent?.parent;
  // A nested literal may elide its type. An explicit map, slice or array takes expression keys, not field names.
  if (literal?.type === "literal_element") return "elided";
  const type = literal?.childForFieldName("type");
  switch (type?.type) {
    case "type_identifier":
    case "qualified_type":
    case "generic_type":
    case "struct_type":
      return type;
    default:
      return null;
  }
}

/** Only a directly enclosing, explicitly typed collection can prove the inner literal's type. */
export function goElidedLiteralContainer(node: SyntaxNodeLike): { type: SyntaxNodeLike; key: boolean } | null {
  const element = goLiteralKey(node)?.parent?.parent;
  if (element?.type !== "literal_element") return null;
  const pair = element.parent?.type === "keyed_element" ? element.parent : null;
  const body = pair ? pair.parent : element.parent;
  const outer = body?.type === "literal_value" ? body.parent : null;
  if (outer?.type !== "composite_literal") return null;
  const type = outer.childForFieldName("type");
  return type ? { type, key: pair?.childForFieldName("key")?.id === element.id } : null;
}

/** A lexical occurrence alone cannot distinguish a struct field from a map or array key. */
export function goPotentialLiteralFieldKey(node: SyntaxNodeLike): boolean {
  return !!goPotentialLiteralFieldType(node);
}

/** A selector suffix or a key in another lexical scope cannot name the queried local value. */
export function goUnprovenReferenceCandidate(
  use: SyntaxNodeLike,
  declaration: SyntaxNodeLike,
  isLexicalReference: (node: SyntaxNodeLike) => boolean,
): boolean {
  if (declaration.type !== "identifier") return true;
  for (let owner = declaration.parent; owner; owner = owner.parent) {
    const parameter = owner.type === "parameter_declaration" || owner.type === "variadic_parameter_declaration";
    if (parameter || owner.type === "block") return use.type === "identifier" && isLexicalReference(use);
  }
  return true;
}

function goStructFieldOwner(declaration: SyntaxNodeLike): SyntaxNodeLike | null {
  if (declaration.type !== "field_identifier") return null;
  const field = declaration.parent;
  const owner = field?.type === "field_declaration" ? field.parent?.parent : undefined;
  return owner?.type === "struct_type" ? owner : null;
}

export function goDeclaresStructField(declaration: SyntaxNodeLike): boolean {
  return !!goStructFieldOwner(declaration);
}

/** Fields outside a direct type specification are available from scope, not the indexed locals query. */
export function goAnonymousStructFieldOwner(declaration: SyntaxNodeLike): SyntaxNodeLike | null {
  const owner = goStructFieldOwner(declaration);
  return owner && owner.parent?.type !== "type_spec" ? owner : null;
}

/** A same-spelled key cannot name a synthetic field by lexical proximity alone. */
export function goAnonymousFieldUnprovenAtKey(declaration: SyntaxNodeLike, use: SyntaxNodeLike): boolean {
  const owner = goAnonymousStructFieldOwner(declaration);
  if (!owner) return false;
  const type = goPotentialLiteralFieldType(use);
  return type === "elided" || (!!type && type.startIndex !== owner.startIndex);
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
