import type { PropertyKeyReceiver, SyntaxNodeLike } from "../types.js";

function patternReceiver(pattern: SyntaxNodeLike | null): PropertyKeyReceiver | null {
  if (pattern?.type !== "object_pattern") return null;
  const parent = pattern.parent;
  if (!parent) return null;
  if (parent.type === "variable_declarator" && parent.childForFieldName("name") === pattern) {
    const node = parent.childForFieldName("value");
    return node && { node, context: parent };
  }
  if (parent.type === "assignment_expression" && parent.childForFieldName("left") === pattern) {
    const node = parent.childForFieldName("right");
    return node && { node, context: parent };
  }
  if (parent.type === "required_parameter" || parent.type === "optional_parameter") {
    const node = parent.childForFieldName("type")?.namedChildren.find((child) => child.type !== "comment");
    if (node) return { node, context: parent, typeOnly: true };
  }
  // Inside a nested or iterated pattern, the owner's type is not the outer value's type.
  return null;
}

/** Recognize unproven keys without treating pattern bindings or variable subscripts as strings. */
export function typescriptUnprovenPropertyKey(
  node: SyntaxNodeLike,
  structural = false,
): PropertyKeyReceiver | "visible-owner" | null | undefined {
  let key = node;
  if (node.type === "string_fragment") {
    const literal = node.parent;
    if (literal?.type !== "string" && literal?.type !== "template_string") return undefined;
    // A single fragment spans everything between the quotes, with no escape or substitution.
    if (node.startIndex !== literal.startIndex + 1 || node.endIndex !== literal.endIndex - 1) return undefined;
    key = literal;
  } else if (node.type === "shorthand_property_identifier_pattern") {
    const parent = node.parent;
    if (parent?.type === "object_assignment_pattern") return patternReceiver(parent.parent);
    if (parent?.type === "object_pattern") return patternReceiver(parent);
    return undefined;
  } else if (structural && node.type === "shorthand_property_identifier") {
    return null;
  } else if (node.type !== "property_identifier") return undefined;
  let parent = key.parent;
  if (parent?.type === "computed_property_name" && key.type === "string") {
    key = parent;
    parent = key.parent;
  }
  if (parent?.type === "pair_pattern" && parent.childForFieldName("key") === key) {
    return patternReceiver(parent.parent);
  }
  if (structural && parent) {
    switch (parent.type) {
      case "pair":
        return parent.childForFieldName("key") === key ? null : undefined;
      case "jsx_attribute":
        return parent.namedChildren[0] === key ? null : undefined;
      case "property_signature":
      case "method_signature":
      case "method_definition":
      case "public_field_definition":
        return parent.childForFieldName("name") === key ? null : undefined;
    }
  }
  if (key.type !== "string" && key.type !== "template_string") return undefined;
  if (parent?.type === "subscript_expression" && parent.childForFieldName("index") === key) {
    const receiver = parent.childForFieldName("object");
    return receiver && { node: receiver, context: parent };
  }
  const lookup = parent?.parent;
  if (parent?.type !== "literal_type" || lookup?.type !== "lookup_type") {
    return structural ? "visible-owner" : undefined;
  }
  const receiver = lookup.namedChildren.find((child) => child.type !== "comment");
  return receiver && receiver !== parent ? { node: receiver, context: lookup, typeOnly: true } : null;
}

/** A direct signature in a named interface or object type alias, not a nested anonymous type. */
export function typescriptPropertySignatureOwner(name: SyntaxNodeLike): SyntaxNodeLike | null {
  if (name.type !== "property_identifier" || name.text.includes("\\")) return null;
  const signature = name.parent;
  if (signature?.type !== "property_signature" || signature.childForFieldName("name")?.id !== name.id) return null;
  // A standalone key with no annotation can be the first half of a parser-split callable.
  if (!signature.childForFieldName("type")) return null;
  const body = signature.parent;
  const owner = body?.parent;
  if (owner?.type === "interface_declaration") return owner;
  return owner?.type === "type_alias_declaration" && owner.childForFieldName("value")?.id === body?.id ? owner : null;
}
