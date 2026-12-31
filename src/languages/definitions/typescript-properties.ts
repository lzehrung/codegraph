import type { SyntaxNodeLike } from "../types.js";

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
