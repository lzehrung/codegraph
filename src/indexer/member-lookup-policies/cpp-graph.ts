import type { SyntaxNodeLike } from "../../languages/types.js";
import { fieldIncludesNode } from "../../util/ast.js";
import { cFamilyAliasDeclarationName } from "./c-family-graph-declarations.js";
import type { GraphHooks } from "./types.js";

function introducesTag(_name: SyntaxNodeLike, specifier: SyntaxNodeLike): boolean {
  if (specifier.childForFieldName("body")) return true;
  const statement = specifier.parent;
  switch (statement?.type) {
    case "translation_unit":
    case "compound_statement":
    case "declaration_list":
    case "field_declaration_list":
    case "preproc_if":
    case "preproc_ifdef":
    case "preproc_elif":
    case "preproc_elifdef":
    case "preproc_else":
      return true;
    case "declaration":
    case "field_declaration":
      return !statement.childForFieldName("declarator") && fieldIncludesNode(statement, "type", specifier);
    default:
      return false;
  }
}

export const cppGraphHooks: GraphHooks = {
  callableBindingGroups: "equivalent-signature",
  aliasExportOptions: { allowLocalFallback: false },
  declarationShapes: {
    isAliasDeclarationName: (node, errors, targetKind) =>
      cFamilyAliasDeclarationName(node, errors, targetKind, introducesTag),
  },
  namedNodeTypes: { operator_name: true, destructor_name: true },
  preservedBaseSpecifierTypes: { qualified_identifier: true },
  scopePathType: "qualified_identifier",
  memberOwnerSyntax: "qualified-declarator",
};
