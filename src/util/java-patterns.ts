import type { SyntaxNodeLike } from "../languages/types.js";

function sameNode(left: SyntaxNodeLike | null | undefined, right: SyntaxNodeLike): boolean {
  return !!left && left.startIndex === right.startIndex && left.endIndex === right.endIndex;
}

/** The name of a type or record pattern; type names and nested pattern components are not declarations. */
export function javaPatternVariableName(pattern: SyntaxNodeLike): SyntaxNodeLike | null {
  if (pattern.type === "instanceof_expression") return pattern.childForFieldName("name");
  if (pattern.type !== "type_pattern" && pattern.type !== "record_pattern_component") return null;
  const name = pattern.namedChildren.at(-1);
  return name?.type === "identifier" ? name : null;
}

export function isJavaPatternVariableName(node: SyntaxNodeLike): boolean {
  const parent = node.parent;
  return !!parent && sameNode(javaPatternVariableName(parent), node);
}
