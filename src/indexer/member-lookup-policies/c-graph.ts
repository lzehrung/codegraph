import { cFieldSelector, cTagRole } from "../../languages/definitions/c.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { fieldIncludesNode } from "../../util/ast.js";
import { cFamilyAliasDeclarationName } from "./c-family-graph-declarations.js";
import type { GraphHooks } from "./types.js";

function introducesTag(name: SyntaxNodeLike): boolean {
  const role = cTagRole(name);
  return role === "declaration" || role === "forward";
}

/** The C grammar only exposes an identifier list for an old-style definition, not a prototype. */
function oldStyleParameter(name: SyntaxNodeLike, list: SyntaxNodeLike): boolean {
  if (name.type !== "identifier") return false;
  const declarator = list.parent;
  if (declarator?.type !== "function_declarator" || !fieldIncludesNode(declarator, "parameters", list)) return false;
  const definition = declarator.parent;
  return definition?.type === "function_definition" && fieldIncludesNode(definition, "declarator", declarator);
}

export const cGraphHooks: GraphHooks = {
  callableBindingGroups: "canonical-name",
  aliasExportOptions: { allowLocalFallback: false, cNamespace: "ordinary" },
  memberReadSelector: cFieldSelector,
  declarationShapes: {
    isAliasDeclarationName: (node, errors, targetKind) =>
      cFamilyAliasDeclarationName(node, errors, targetKind, introducesTag, oldStyleParameter),
  },
};
