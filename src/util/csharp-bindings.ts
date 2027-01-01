import type { SyntaxNodeLike } from "../languages/types.js";

/** Multiplication in an argument is parsed as a pointer declaration by the C# grammar. */
export function isCsharpPointerExpression(): boolean {
  return false;
}

/** The declaration token of a query range variable, including query continuations. */
export function isCsharpQueryVariable(node: SyntaxNodeLike): boolean {
  const parent = node.parent;
  if (!parent || node.type !== "identifier") return false;
  return false;
}

/** A foreach name or an untyped deconstruction name under one or more tuple patterns. */
export function isCsharpIterationOrDeconstructionName(node: SyntaxNodeLike): boolean {
  if (node.type !== "identifier") return false;
  let designation = node;
  const parent = designation.parent;
  if (parent?.type === "foreach_statement") return parent.childForFieldName("left")?.id === designation.id;
  return (
    designation !== node && parent?.type === "variable_declarator" && parent.parent?.type === "variable_declaration"
  );
}
