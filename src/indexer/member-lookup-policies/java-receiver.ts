import { declarationNodeIsStatic } from "../../graphs/symbol-graph-detailed/receiver-calls.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import type { ImplicitReceiverRules, MemberUseSyntax } from "./receiver-syntax-types.js";
import type { ReceiverSyntaxRules } from "./types.js";

export const javaMemberUseSyntax: MemberUseSyntax = {
  callMemberType: "method_invocation",
  separateMethodNames: true,
  callReferenceTypes: { method_reference: true },
};

function javaWrittenType(name: SyntaxNodeLike): SyntaxNodeLike | null | undefined {
  const binding = name.parent;
  if (!binding || binding.childForFieldName("dimensions")) return null;
  if (binding.type === "catch_formal_parameter") {
    const types = binding.namedChildren.find((child) => child.type === "catch_type")?.namedChildren;
    return types?.length === 1 ? types[0] : null;
  }
  const declaration = binding.type === "variable_declarator" ? binding.parent : binding;
  if (!declaration || declaration.type === "spread_parameter") return null;
  const typeField = declaration.type === "instanceof_expression" ? "right" : "type";
  let type = declaration.childForFieldName(typeField);
  if (type?.type === "generic_type") type = type.namedChildren[0] ?? null;
  if (type?.type !== "type_identifier" && type?.type !== "scoped_type_identifier") return null;
  if (type.text !== "var") return type;
  return binding.type === "variable_declarator" || binding.type === "resource" ? undefined : null;
}

export const javaReceiverSyntax: ReceiverSyntaxRules = {
  writtenType: javaWrittenType,
  outerInstanceBoundary: (container, source) => declarationNodeIsStatic(container, source),
};

export const javaImplicitReceiverRules: ImplicitReceiverRules = {
  call: { nodeType: "method_invocation", calleeField: "name", receiverField: "object" },
  memberRoot: (name) => name.parent?.childForFieldName("object")?.id === name.id,
  staticContext: true,
  namedMissHidesImports: true,
  staticMissChecksInstance: true,
};
