import type { LanguageDefinition, SyntaxNodeLike } from "../types.js";
import { registerLanguage } from "../registry.js";
import { ECMASCRIPT_IDENTIFIER_VALIDATION } from "./ecmascript-imports.js";
import { typescriptPropertySignatureOwner } from "./typescript-properties.js";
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
  isEcmaScriptSingleArrowParameter,
  isEcmaScriptTypeOnlyStatement,
} from "./js-family.js";

const NATIVE: LanguageDefinition["native"] = {
  normalizeQuery: (_kind, query) =>
    query.replace(/\(class_declaration name: \(identifier\) @/g, "(class_declaration name: (type_identifier) @"),
};

const TYPESCRIPT_CLASS_BLOCK = {
  type: "class_declaration",
  nameQuery: "name: (type_identifier) @chunk.name",
  captureId: "class",
  kind: "class",
} as const;

const BASE_STRUCTURE: LanguageDefinition["structure"] = {
  blocks: [
    TYPESCRIPT_CLASS_BLOCK,
    { ...TYPESCRIPT_CLASS_BLOCK, type: "abstract_class_declaration" },
    ...ECMASCRIPT_CORE_FUNCTION_BLOCKS.filter((block) => block.type !== "class_declaration"),
    ecmaScriptFunctionFieldBlock("public_field_definition", "name"),
    // TS Specifics
    {
      type: "interface_declaration",
      nameQuery: "name: (type_identifier) @chunk.name",
      captureId: "interface",
      kind: "interface",
    },
    {
      type: "enum_declaration",
      nameQuery: "name: [ (identifier) (type_identifier) ] @chunk.name",
      captureId: "enum",
      kind: "enum",
    },
    {
      type: "type_alias_declaration",
      nameQuery: "name: (type_identifier) @chunk.name",
      captureId: "type_alias",
      kind: "type",
    },
    {
      type: "internal_module",
      nameQuery: "name: (identifier) @chunk.name body: (statement_block)",
      captureId: "namespace",
      kind: "module",
    },
    {
      type: "module",
      nameQuery: "name: [ (identifier) (string) ] @chunk.name body: (statement_block)",
      captureId: "namespace",
      kind: "module",
    },

    // Top level vars. Object literals and JSX elements are expressions, not declarations, so they get no chunk.
    ...ECMASCRIPT_MODULE_VAR_BLOCKS.map((block) =>
      block.type === "import_statement" ? { ...block, parentType: "program" as const } : block,
    ),
  ],
  splitPoints: [...ECMASCRIPT_CONTROL_SPLIT_POINTS, "switch_case", "switch_default"],
  comments: ["comment"],
  // `declare` belongs to the declaration it modifies, as `export` does.
  wrappers: [ECMASCRIPT_EXPORT_WRAPPER, { type: "ambient_declaration" }],
  // Member decorators are siblings of the member in a class body.
  leading: ["decorator"],
  callbacks: ECMASCRIPT_CALLBACKS,
  bindingStatements: ECMASCRIPT_BINDING_STATEMENTS,
};

const BASE_GRAPH = {
  imports: `
    (import_statement (string) @from) @stmt
    ;; import x = require("...") is represented via import_require_clause
    (import_statement (import_require_clause (string) @from)) @stmt
    (export_statement (string) @from) @stmt
    (call_expression function: (import) arguments: (arguments (string) @from)) @stmt
    ;; declare module "foo" {} — ambient module augmentations create a type-only
    ;; dependency on the named module and must appear in the file graph so that
    ;; changes to "foo" propagate to augmenting files (and vice-versa).
    ;; The inner node type is "module" (not "module_declaration"); its string
    ;; child uses field-name "name".
    (ambient_declaration (module name: (string) @from)) @stmt
  `,
  exports: "",
  locals: "",
  importBindings: "",
};

/** Declaration parents whose direct identifier children declare a name. */
const DECLARATION_NAME_PARENT_TYPES: ReadonlySet<string> = new Set([
  ...ECMASCRIPT_DECLARATION_NAME_PARENTS,
  "abstract_class_declaration",
  "interface_declaration",
  "enum_declaration",
  "function_signature",
  "internal_module",
  "module",
  "import_equals_declaration",
  // Method names in classes and abstract method signatures: needed so
  // that editing a method name is classified as a definition change.
  "method_signature",
  "abstract_method_signature",
  // A named function expression binds its own name inside its body:
  // `const f = function inner() {}` and `$scope.refresh = function refresh() {}`.
  "generator_function",
]);

const BASE_HELPERS = {
  capturesDocstrings: true,
  referenceBlockPriorities: ECMASCRIPT_REFERENCE_BLOCK_PRIORITIES,
  nodeTypes: {
    identifier: ["identifier", "type_identifier"],
    propertyIdentifier: ["property_identifier", "private_property_identifier"],
    shorthandPropertyIdentifier: ["shorthand_property_identifier", "shorthand_property_identifier_pattern"],
    memberExpression: "member_expression",
  },
  isDeclarationName: (node: SyntaxNodeLike) => {
    const parent = node.parent;
    const parentType = parent?.type;
    if (!parent || !parentType) return false;
    if (parentType === "variable_declarator") return parent.childForFieldName("name")?.id === node.id;
    if (parentType === "arrow_function") return isEcmaScriptSingleArrowParameter(node);
    if (parentType === "property_signature") return !!typescriptPropertySignatureOwner(node);
    if (parentType === "public_field_definition" || parentType === "enum_assignment") {
      const name = parent.childForFieldName("name") ?? parent.childForFieldName("property");
      return name?.id === node.id;
    }
    if (parentType === "enum_body") return node.type === "property_identifier";
    // The aliased type of `type B = A` is a child of the declaration as well; only its name field declares.
    // A type parameter's name declares, and its constraint and default are reads.
    if (parentType === "type_alias_declaration" || parentType === "type_parameter") {
      return parent.childForFieldName("name")?.id === node.id;
    }
    // `export { X as Y }` declares the export name `Y`; it is not a read of a binding named `Y`.
    if (parentType === "export_specifier") return parent.childForFieldName("alias")?.id === node.id;
    return DECLARATION_NAME_PARENT_TYPES.has(parentType);
  },
  identifierValidation: {
    ...ECMASCRIPT_IDENTIFIER_VALIDATION,
    reservedTypeNames: /^(?:any|bigint|boolean|never|number|object|string|symbol|undefined|unknown)$/,
  },
  supportsCrossModuleSymbols: true,
};

export const TYPESCRIPT_DEF: LanguageDefinition = {
  id: "ts",
  extensions: [".ts", ".mts", ".cts"],
  rustEngineManifests: "node-package",
  structure: BASE_STRUCTURE,
  graph: BASE_GRAPH,
  ...BASE_HELPERS,
  isTypeOnly: isEcmaScriptTypeOnlyStatement,
  native: NATIVE,
};
registerLanguage(TYPESCRIPT_DEF);

export const TSX_DEF: LanguageDefinition = {
  id: "tsx",
  extensions: [".tsx"],
  rustEngineManifests: "node-package",
  structure: BASE_STRUCTURE,
  graph: BASE_GRAPH,
  ...BASE_HELPERS,
  isTypeOnly: isEcmaScriptTypeOnlyStatement,
  native: NATIVE,
};
registerLanguage(TSX_DEF);
