import type { SyntaxNodeLike } from "../../languages/types.js";
import type { ImplicitReceiverRules, MemberUseSyntax } from "./receiver-syntax-types.js";

const CALL = { nodeType: "invocation_expression", calleeField: "function" };
export const csharpMemberUseSyntax: MemberUseSyntax = { parentCall: CALL };
export const csharpImplicitReceiverRules: ImplicitReceiverRules = {
  call: CALL,
  staticContext: true,
  namedMissHidesImports: true,
};

export function csharpWrittenType(name: SyntaxNodeLike): SyntaxNodeLike | null | undefined {
  const binding = name.parent;
  const declaration = binding?.type === "variable_declarator" ? binding.parent : binding;
  if (!declaration) return null;
  if (declaration.type === "foreach_statement" && declaration.childForFieldName("left")?.id !== name.id) return null;
  let type = declaration.childForFieldName("type");
  if (type?.type === "implicit_type") return binding?.type === "variable_declarator" ? undefined : null;
  if (type?.type === "nullable_type") type = type.namedChildren[0] ?? null;
  if (type?.type === "qualified_name" || type?.type === "alias_qualified_name") type = type.childForFieldName("name");
  if (type?.type === "generic_name") type = type.namedChildren[0] ?? null;
  return type?.type === "identifier" ? type : null;
}
