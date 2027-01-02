import { registerLanguage } from "../registry.js";
import {
  cFamilyBlock,
  cFamilyFunctionBlock,
  cFamilyTypedefBlock,
  cFamilyTypeIdentifierBlock,
  cFamilyIsDeclarationName,
  createCFamilyLanguageDefinition,
  isSpecifierNameField,
} from "./c-family.js";

export const C_DEF = createCFamilyLanguageDefinition({
  id: "c",
  extensions: [".c", ".h", ".i"],
  includeFieldIdentifier: false,
  blocks: (functionNameQuery) => [
    cFamilyFunctionBlock(functionNameQuery),
    cFamilyTypeIdentifierBlock("struct_specifier", "struct", "struct"),
    cFamilyTypeIdentifierBlock("union_specifier", "union", "struct"),
    cFamilyTypeIdentifierBlock("enum_specifier", "enum", "enum"),
    cFamilyTypedefBlock(),
    cFamilyBlock("preproc_def", "name: (identifier) @chunk.name", "macro", "macro"),
    cFamilyBlock("preproc_function_def", "name: (identifier) @chunk.name", "macro", "macro"),
  ],
  nodeTypes: {
    identifier: ["identifier", "field_identifier", "type_identifier"],
    propertyIdentifier: ["field_identifier"],
    memberExpression: "field_expression",
  },
  isDeclarationName: (node) =>
    isSpecifierNameField(node, ["struct_specifier", "union_specifier", "enum_specifier"]) ||
    cFamilyIsDeclarationName(node),
});

registerLanguage(C_DEF);
