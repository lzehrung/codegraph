import type { SyntaxNodeLike } from "../../languages/types.js";
import { ensureParsedContextForIndex } from "../parsed-cache.js";
import type { ImplicitReceiverRules, MemberUseSyntax } from "./receiver-syntax-types.js";
import type { ReceiverSyntaxRules } from "./types.js";

const CALL = { nodeType: "invocation_expression", calleeField: "function" };
export const csharpMemberUseSyntax: MemberUseSyntax = { parentCall: CALL };
export const csharpImplicitReceiverRules: ImplicitReceiverRules = {
  call: CALL,
  staticContext: true,
  namedMissHidesImports: true,
};

function csharpWrittenType(name: SyntaxNodeLike): SyntaxNodeLike | null | undefined {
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

export const csharpReceiverSyntax: ReceiverSyntaxRules = {
  writtenType: csharpWrittenType,
  outerInstanceBoundary: () => true,
  nullableReceiver: (receiver) => (receiver.parent?.type === "conditional_access_expression" ? receiver : null),
  acceptsWrittenOwner(index, owner, type, nullableAccess) {
    if (nullableAccess) return true;
    let written = type;
    for (let parent = written.parent; parent; parent = parent.parent) {
      if (parent.type !== "generic_name" && parent.type !== "qualified_name" && parent.type !== "alias_qualified_name")
        break;
      written = parent;
    }
    if (written.parent?.type !== "nullable_type") return true;
    const start = owner.range.start.index;
    if (start === undefined) return false;
    return ensureParsedContextForIndex(index, owner.file).then(({ tree }) => {
      const declaration = tree.rootNode.descendantForIndex(start, start).parent;
      if (!declaration || declaration.type === "struct_declaration" || declaration.type === "enum_declaration")
        return false;
      if (declaration.type === "record_declaration") {
        for (let i = 0; ; i += 1) {
          const child = declaration.child(i);
          if (!child || child.type === "identifier") break;
          if (child.type === "struct") return false;
        }
      }
      return true;
    });
  },
};
