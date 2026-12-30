import type { LanguageDefinition } from "../types.js";
import { registerLanguage } from "../registry.js";
import { ECMASCRIPT_IDENTIFIER_VALIDATION } from "./ecmascript-imports.js";
import { hasParentType } from "./shared.js";
import {
  ECMASCRIPT_BINDING_STATEMENTS,
  ECMASCRIPT_CALLBACKS,
  ECMASCRIPT_CONTROL_SPLIT_POINTS,
  ECMASCRIPT_CORE_FUNCTION_BLOCKS,
  ECMASCRIPT_DECLARATION_NAME_PARENTS,
  ECMASCRIPT_MODULE_VAR_BLOCKS,
  ECMASCRIPT_EXPORT_WRAPPER,
  ECMASCRIPT_REFERENCE_BLOCK_PRIORITIES,
  ecmaScriptFunctionFieldBlock,
  isEcmaScriptFieldDefinitionName,
  isEcmaScriptSingleArrowParameter,
  isEcmaScriptTypeOnlyStatement,
  isEcmaScriptVariableDeclaratorName,
} from "./js-family.js";

export const JAVASCRIPT_DEF: LanguageDefinition = {
  id: "js",
  extensions: [".js", ".jsx", ".mjs", ".cjs"],
  rustEngineManifests: "node-package",
  capturesDocstrings: true,
  referenceBlockPriorities: ECMASCRIPT_REFERENCE_BLOCK_PRIORITIES,
  identifierValidation: ECMASCRIPT_IDENTIFIER_VALIDATION,
  structure: {
    blocks: [
      ...ECMASCRIPT_CORE_FUNCTION_BLOCKS,
      ecmaScriptFunctionFieldBlock("field_definition", "property"),
      ...ECMASCRIPT_MODULE_VAR_BLOCKS,
    ],
    splitPoints: [...ECMASCRIPT_CONTROL_SPLIT_POINTS],
    comments: ["comment"],
    wrappers: [ECMASCRIPT_EXPORT_WRAPPER],
    callbacks: ECMASCRIPT_CALLBACKS,
    bindingStatements: ECMASCRIPT_BINDING_STATEMENTS,
  },
  graph: {
    imports: `
      (import_statement (string) @from) @stmt
      (export_statement (string) @from) @stmt
      (call_expression function: (import) arguments: (arguments (string) @from)) @stmt
      ((call_expression function: (identifier) @fn arguments: (arguments (string) @from)) @stmt
        (#eq? @fn "require"))
    `,
    exports: "",
    locals: "",
    importBindings: "",
  },
  nodeTypes: {
    identifier: ["identifier"],
    propertyIdentifier: ["property_identifier", "private_property_identifier"],
    shorthandPropertyIdentifier: ["shorthand_property_identifier", "shorthand_property_identifier_pattern"],
    memberExpression: "member_expression",
  },
  isDeclarationName: (node) =>
    isEcmaScriptVariableDeclaratorName(node) ||
    isEcmaScriptFieldDefinitionName(node, "field_definition") ||
    isEcmaScriptSingleArrowParameter(node) ||
    // `function` is the JS grammar's function-expression node; the TS grammar spells it
    // `function_expression` instead.
    hasParentType(node, [...ECMASCRIPT_DECLARATION_NAME_PARENTS, "function"]),
  supportsCrossModuleSymbols: true,
  // JSDoc-typed `.js` files use `import type` / `export type`; the JS grammar has no type-only
  // syntax, so classification matches statement text. A binding named `type` stays runtime.
  isTypeOnly: isEcmaScriptTypeOnlyStatement,
  native: {
    normalizeQuery: (_kind, query) => query.replace(/\(function\)/g, "(function_expression)"),
    notes: ["normalizes function node compatibility for native javascript grammar"],
  },
};
registerLanguage(JAVASCRIPT_DEF);
