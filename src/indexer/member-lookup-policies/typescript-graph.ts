import type { SyntaxNodeLike } from "../../languages/types.js";
import { typescriptCollapsedOverloadTarget, typescriptSplitMethodName } from "../ts-callables.js";
import type { GraphHooks } from "./types.js";

/** Type arguments belong to the superclass's value; they are not another entry in the extends list. */
function invalidClassHeritage(declaration: SyntaxNodeLike): boolean {
  if (declaration.type !== "class_declaration") return false;
  const heritage = declaration.namedChildren.find((child) => child.type === "class_heritage");
  const clause = heritage?.namedChildren.find((child) => child.type === "extends_clause");
  if (!clause) return false;
  const base = clause.childForFieldName("value");
  return (
    !base ||
    clause.namedChildren.some(
      (child) => child.startIndex !== base.startIndex && child.type !== "type_arguments" && child.type !== "comment",
    )
  );
}

function fieldInitializerMatchesTypeQuery(
  field: SyntaxNodeLike,
  value: SyntaxNodeLike,
  normalizeIdentifier: (name: string) => string,
): boolean {
  if (field.type !== "public_field_definition" || value.type !== "identifier") return false;
  const annotation = field.childForFieldName("type");
  const query = annotation?.namedChildren.find((child) => child.type !== "comment");
  if (query?.type !== "type_query") return false;
  const queried = query.namedChildren.find((child) => child.type !== "comment");
  const target =
    queried?.type === "instantiation_expression"
      ? queried.namedChildren.find((child) => child.type !== "comment")
      : queried;
  return target?.type === "identifier" && normalizeIdentifier(target.text) === normalizeIdentifier(value.text);
}

export const typescriptGraphHooks: GraphHooks = {
  collapseLocalAliases: typescriptCollapsedOverloadTarget,
  invalidClassHeritage,
  declarationShapes: {
    splitMethodName: typescriptSplitMethodName,
    fieldInitializerMatchesTypeQuery,
    objectTypeAlias: { declarationType: "type_alias_declaration", valueType: "object_type" },
  },
  namespaceDeclarationMembers: true,
  overloadSignaturesGateCalls: true,
};
