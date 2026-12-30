import type { SyntaxNodeLike } from "../../languages/types.js";

function goLiteralKey(node: SyntaxNodeLike): SyntaxNodeLike | null {
  const element = node.type === "identifier" ? node.parent : null;
  if (element?.type !== "literal_element") return null;
  const pair = element.parent;
  if (pair?.type !== "keyed_element" || pair.childForFieldName("key")?.startIndex !== element.startIndex) return null;
  return pair;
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

function goStructFieldOwner(declaration: SyntaxNodeLike): SyntaxNodeLike | null {
  if (declaration.type !== "field_identifier") return null;
  const field = declaration.parent;
  const owner = field?.type === "field_declaration" ? field.parent?.parent : undefined;
  return owner?.type === "struct_type" ? owner : null;
}

export function goDeclaresStructField(declaration: SyntaxNodeLike): boolean {
  return !!goStructFieldOwner(declaration);
}
