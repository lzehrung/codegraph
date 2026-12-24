import { registerLanguage } from "../registry.js";
import type { SyntaxNodeLike } from "../types.js";
import { nodeTypeIn } from "./shared.js";
import {
  cFamilyBlock,
  cFamilyContainerClassifyDefinition,
  cFamilyFunctionBlock,
  cFamilyTypedefBlock,
  cFamilyTypeIdentifierBlock,
  cFamilyIsDeclarationName,
  createCFamilyLanguageDefinition,
  isInField,
  isSpecifierNameField,
} from "./c-family.js";

/** C tags share one namespace, separate from typedefs and ordinary identifiers. */
export function cTagRole(node: SyntaxNodeLike): "declaration" | "forward" | "reference" | undefined {
  if (!isSpecifierNameField(node, ["struct_specifier", "union_specifier", "enum_specifier"])) return undefined;
  const specifier = node.parent!;
  if (specifier.childForFieldName("body")) return "declaration";
  const statement = specifier.parent;
  if (
    statement?.type === "translation_unit" ||
    statement?.type === "compound_statement" ||
    statement?.type.startsWith("preproc_") ||
    (statement?.type === "declaration" && !statement.childForFieldName("declarator"))
  ) {
    return "forward";
  }
  return "reference";
}

export function cScopeName(name: string, namespace: "tag" | "ordinary"): string {
  return namespace === "tag" ? `c:tag\0${name}` : name;
}

/** Field access, initializer designators, and offsetof name members, not ordinary identifiers. */
export function cFieldSelector(node: SyntaxNodeLike): boolean {
  if (node.type !== "field_identifier") return false;
  const parent = node.parent;
  return (
    parent?.type === "field_designator" ||
    parent?.type === "offsetof_expression" ||
    (parent?.type === "field_expression" && parent.childForFieldName("field")?.id === node.id)
  );
}

/** The macro in `void (CALL *run)(void)`. Conditional directives often define it twice, so no lookup selects one. */
export function cCallingConvention(node: SyntaxNodeLike): boolean {
  return node.parent?.type === "ERROR" && node.parent.parent?.type === "parenthesized_declarator";
}

export const C_DEF = createCFamilyLanguageDefinition({
  id: "c",
  extensions: [".c", ".h", ".i"],
  includeFieldIdentifier: false,
  usesQueryDrivenLocals: true,
  blocks: (functionNameQuery) => [
    cFamilyFunctionBlock(functionNameQuery),
    cFamilyTypeIdentifierBlock("struct_specifier", "struct", "struct"),
    cFamilyTypeIdentifierBlock("union_specifier", "union", "struct"),
    cFamilyTypeIdentifierBlock("enum_specifier", "enum", "enum"),
    cFamilyTypedefBlock(),
    cFamilyBlock("preproc_def", "name: (identifier) @chunk.name", "macro", "macro"),
    cFamilyBlock("preproc_function_def", "name: (identifier) @chunk.name", "macro", "macro"),
  ],
  extraSymbolQueries: [
    `(union_specifier name: (type_identifier) @name)`,
    `(enumerator name: (identifier) @name)`,
    `(preproc_def name: (identifier) @name)`,
    `(preproc_function_def name: (identifier) @name)`,
  ],
  extraLocalQueries: [
    `(field_declaration declarator: [
      (pointer_declarator) (array_declarator) (function_declarator) (parenthesized_declarator)
    ] @field_declarator)`,
  ],
  nodeTypes: {
    identifier: ["identifier", "field_identifier", "type_identifier"],
    propertyIdentifier: ["field_identifier"],
    memberExpression: "field_expression",
  },
  classifyDefinition: (node) => {
    const parent = node.parent;
    if (!parent) return "variable";
    if (parent.type === "enum_specifier") return "type";
    if (parent.type === "struct_specifier" || parent.type === "union_specifier") return "class";
    if (node.type === "field_identifier") return "variable";
    if (parent.type === "type_definition" && isInField(node, parent, "declarator")) return "type";
    return cFamilyContainerClassifyDefinition(node);
  },
  isDeclarationName: (node) =>
    isSpecifierNameField(node, ["struct_specifier", "union_specifier", "enum_specifier"]) ||
    cFamilyIsDeclarationName(node),
  scopeDeclarationNames: (node) => node.type !== "field_identifier",
  createsFunctionScope: nodeTypeIn(["function_definition"]),
  createsBlockScope: nodeTypeIn(["compound_statement", "for_statement"]),
});

registerLanguage(C_DEF);
