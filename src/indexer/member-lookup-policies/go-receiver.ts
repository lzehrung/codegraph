import type { SyntaxNodeLike } from "../../languages/types.js";

type GoNominalReceiver = { name: SyntaxNodeLike; qualifier?: SyntaxNodeLike; pointer?: true };

export function goNominalReceiverType(type: SyntaxNodeLike, allowGenerics = false): GoNominalReceiver | null {
  const pointer = type.type === "pointer_type";
  let nominal = pointer ? type.namedChildren.find((child) => child.type !== "comment") : type;
  if (allowGenerics && nominal?.type === "generic_type") {
    nominal = nominal.childForFieldName("type") ?? undefined;
    if (nominal?.type !== "type_identifier") return null;
  }
  const name = nominal?.type === "qualified_type" ? nominal.childForFieldName("name") : nominal;
  if (name?.type !== "type_identifier") return null;
  const qualifier = nominal?.childForFieldName("package");
  return { name, ...(qualifier ? { qualifier } : {}), ...(pointer ? { pointer: true } : {}) };
}
