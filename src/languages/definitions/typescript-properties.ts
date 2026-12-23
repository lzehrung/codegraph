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

/** Only key syntax, never a local bound by a pattern, ordinary string, or variable subscript. */
export function typescriptUnprovenPropertyKey(node: SyntaxNodeLike): PropertyKeyReceiver | null | undefined {
  let key = node;
  if (node.type === "string_fragment") {
    const literal = node.parent;
    if (!literal || literal.namedChildren.length !== 1) return undefined;
    if (literal.type !== "string" && literal.type !== "template_string") return undefined;
    key = literal;
  } else if (node.type === "shorthand_property_identifier_pattern") {
    const parent = node.parent;
    if (parent?.type === "object_assignment_pattern") return patternReceiver(parent.parent);
    if (parent?.type === "object_pattern") return patternReceiver(parent);
    return undefined;
  } else if (node.type !== "property_identifier") return undefined;
  let parent = key.parent;
  if (parent?.type === "computed_property_name" && key.type === "string") {
    key = parent;
    parent = key.parent;
  }
  if (parent?.type === "pair_pattern" && parent.childForFieldName("key") === key) {
    return patternReceiver(parent.parent);
  }
  if (key.type !== "string" && key.type !== "template_string") return undefined;
  if (parent?.type === "subscript_expression" && parent.childForFieldName("index") === key) {
    const receiver = parent.childForFieldName("object");
    return receiver && { node: receiver, context: parent };
  }
  const lookup = parent?.parent;
  if (parent?.type !== "literal_type" || lookup?.type !== "lookup_type") return undefined;
  const receiver = lookup.namedChildren.find((child) => child.type !== "comment");
  return receiver && receiver !== parent ? { node: receiver, context: lookup, typeOnly: true } : null;
}
