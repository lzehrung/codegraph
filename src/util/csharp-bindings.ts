import type { SyntaxNodeLike } from "../languages/types.js";

function sameNode(left: SyntaxNodeLike | null | undefined, right: SyntaxNodeLike): boolean {
  return !!left && left.startIndex === right.startIndex && left.endIndex === right.endIndex;
}

/** Multiplication in an argument is parsed as a pointer declaration by the C# grammar. */
export function isCsharpPointerExpression(node: SyntaxNodeLike): boolean {
  const declaration = node.type === "declaration_expression" ? node : node.parent;
  if (declaration?.type !== "declaration_expression") return false;
  if (declaration.childForFieldName("type")?.type !== "pointer_type") return false;
  const argument = declaration.parent;
  if (argument?.type === "argument") {
    let hasOut = false;
    for (let i = 0; ; i += 1) {
      const child = argument.child(i);
      if (!child) break;
      if (child.type === "out") hasOut = true;
    }
    if (!hasOut) return true;
  }
  for (let current: SyntaxNodeLike | null = declaration; current; current = current.parent) {
    if (current.type === "unsafe_statement") return false;
    if (current.namedChildren.some((child) => child.type === "modifier" && child.text === "unsafe")) return false;
  }
  return true;
}

/** The declaration token of a query range variable, including query continuations. */
export function isCsharpQueryVariable(node: SyntaxNodeLike): boolean {
  const parent = node.parent;
  if (!parent || node.type !== "identifier") return false;
  if (parent.type === "query_expression") return true;
  if (parent.type === "from_clause") return sameNode(parent.childForFieldName("name"), node);
  if (parent.type === "let_clause" || parent.type === "join_clause" || parent.type === "join_into_clause") {
    const type = parent.childForFieldName("type");
    const name = parent.namedChildren.find((child) => child.type === "identifier" && !sameNode(type, child));
    return sameNode(name, node);
  }
  return false;
}

/** A foreach name or an untyped deconstruction name under one or more tuple patterns. */
export function isCsharpIterationOrDeconstructionName(node: SyntaxNodeLike): boolean {
  if (node.type !== "identifier") return false;
  let designation = node;
  while (designation.parent?.type === "tuple_pattern") designation = designation.parent;
  const parent = designation.parent;
  if (parent?.type === "foreach_statement") return parent.childForFieldName("left")?.id === designation.id;
  return (
    designation !== node && parent?.type === "variable_declarator" && parent.parent?.type === "variable_declaration"
  );
}
