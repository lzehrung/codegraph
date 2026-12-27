import type { LanguageDefinition, SyntaxNodeLike } from "../types.js";
import { registerLanguage } from "../registry.js";
import { ECMASCRIPT_IDENTIFIER_VALIDATION } from "./ecmascript-imports.js";
import { classifyByParentType, nodeTypeIn } from "./shared.js";
import { typescriptPropertySignatureOwner } from "./typescript-properties.js";
import {
  ECMASCRIPT_BINDING_STATEMENTS,
  ECMASCRIPT_BLOCK_SCOPE_TYPES,
  ECMASCRIPT_CALLBACKS,
  ECMASCRIPT_CONTROL_SPLIT_POINTS,
  ECMASCRIPT_CORE_FUNCTION_BLOCKS,
  ECMASCRIPT_DECLARATION_NAME_PARENTS,
  ECMASCRIPT_FUNCTION_SCOPE_TYPES,
  ECMASCRIPT_MODULE_VAR_BLOCKS,
  ECMASCRIPT_EXPORT_WRAPPER,
  ECMASCRIPT_REFERENCE_BLOCK_PRIORITIES,
  ecmaReferenceSpelling,
  ecmaScriptFunctionFieldBlock,
  isEcmaScriptSingleArrowParameter,
  isEcmaScriptTypeOnlyStatement,
} from "./js-family.js";

function normalizeTypeScriptNativeQuery(kind: string, query: string): string {
  let normalized = query.replace(
    /\(class_declaration name: \(identifier\) @/g,
    "(class_declaration name: (type_identifier) @",
  );
  if (kind !== "exports") {
    return normalized;
  }
  normalized = normalized.replace(/^\s*\(export_assignment \(identifier\) @ts_export_assign\)\s*$/gm, "");
  return normalized;
}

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
  exports: `
    (export_statement) @stmt
    (export_statement declaration: (function_declaration name: (identifier) @name)) @stmt
    (export_statement declaration: (function_signature name: (identifier) @name)) @stmt
    (export_statement declaration: (generator_function_declaration name: (identifier) @name)) @stmt
    (export_statement declaration: (class_declaration name: (type_identifier) @name)) @stmt
    (export_statement declaration: (abstract_class_declaration name: (type_identifier) @name)) @stmt
    (export_statement declaration: (enum_declaration name: [ (identifier) (type_identifier) ] @name)) @stmt
    (export_statement declaration: (internal_module name: (identifier) @name)) @stmt
    (export_statement declaration: (module name: (identifier) @name)) @stmt
    (export_statement declaration: (ambient_declaration (function_signature name: (identifier) @name))) @stmt
    (export_statement declaration: (ambient_declaration (internal_module name: (identifier) @name))) @stmt
    (export_statement declaration: (ambient_declaration (module name: (identifier) @name))) @stmt
    (export_statement declaration: (function_declaration) @anon_default) @stmt
    (export_statement declaration: (generator_function_declaration) @anon_default) @stmt
    (export_statement declaration: (class_declaration) @anon_default) @stmt
    (export_statement declaration: (abstract_class_declaration) @anon_default) @stmt
    (export_statement declaration: (lexical_declaration (variable_declarator name: (identifier) @name))) @stmt
    (export_statement (export_clause (export_specifier "type"? @type_kw name: (identifier) @src alias: (identifier) @alias)) (string) @from) @stmt
    (export_statement (export_clause (export_specifier "type"? @type_kw name: (identifier) @src !alias)) (string) @from) @stmt
    (export_statement (export_clause (export_specifier "type"? @type_kw name: (identifier) @src alias: (identifier) @alias))) @stmt
    (export_statement (export_clause (export_specifier "type"? @type_kw name: (identifier) @src !alias))) @stmt
    (export_statement "*" @wild (string) @from) @stmt
    (export_statement (string) @from) @stmt
    (export_assignment (identifier) @ts_export_assign)
    ;; CJS whole-module value: module.exports = Widget (shared by TypeScript and TSX).
    ((expression_statement (assignment_expression
      left: (member_expression object: (identifier) @mod property: (property_identifier) @prop)
      right: (identifier) @cjs_module_value))
      (#eq? @mod "module") (#eq? @prop "exports"))
  `,
  locals: `
    (function_declaration name: (identifier) @name)
    (generator_function_declaration name: (identifier) @name)
    (method_definition name: (property_identifier) @name)
    (public_field_definition name: (property_identifier) @name)
    (property_signature name: (property_identifier) @member_name)
    (method_signature name: (property_identifier) @name)
    (abstract_method_signature name: (property_identifier) @name)
    (function_signature name: (identifier) @name)
    (class_declaration name: (type_identifier) @name)
    (abstract_class_declaration name: (type_identifier) @name)
    (variable_declarator name: (identifier) @name)
    ;; \`using x = v\` declares x; the grammar reads it as an assignment that starts with a \`using\` token.
    (assignment_expression "using" left: (identifier) @name)
    (sequence_expression
      [(assignment_expression "using") (await_expression (assignment_expression "using"))]
      (assignment_expression left: (identifier) @name))
    (interface_declaration name: (type_identifier) @name)
    (type_alias_declaration name: (type_identifier) @name)
    (enum_body (property_identifier) @name)
    (enum_assignment name: (property_identifier) @name)
    (enum_declaration name: [ (identifier) (type_identifier) ] @name)
    (internal_module name: (identifier) @name)
    (module name: (identifier) @name)
  `,
  importBindings: `
    (import_statement) @stmt
    (import_statement (string) @from) @stmt
    (import_statement (import_require_clause (identifier) @ns (string) @from) @cjs) @stmt
    ((lexical_declaration (variable_declarator name: (identifier) @ns value: (await_expression (call_expression function: (import) arguments: (arguments (string) @from))))) @stmt)
    ((variable_declaration (variable_declarator name: (identifier) @ns value: (await_expression (call_expression function: (import) arguments: (arguments (string) @from))))) @stmt)
    (import_statement (import_clause (identifier) @def) (string) @from) @stmt
    (import_statement (import_clause (named_imports (import_specifier "type"? @type_kw name: (identifier) @iname alias: (identifier) @alias))) (string) @from) @stmt
    (import_statement (import_clause (named_imports (import_specifier "type"? @type_kw name: (identifier) @iname !alias))) (string) @from) @stmt
    (import_statement (import_clause (namespace_import (identifier) @ns)) (string) @from) @stmt
  `,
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
  // A named function expression's own name is a function-kind binding, matching the
  // declaration forms; the grammar spells the expression forms without the `_declaration`
  // suffix (`function_expression`, `generator_function`).
  classifyDefinition: classifyByParentType({
    function_declaration: "function",
    generator_function_declaration: "function",
    function_expression: "function",
    generator_function: "function",
    method_definition: "function",
    method_signature: "function",
    abstract_method_signature: "function",
    property_signature: "variable",
    function_signature: "function",
    class_declaration: "class",
    abstract_class_declaration: "class",
    interface_declaration: "interface",
    type_alias_declaration: "type",
    enum_declaration: "type",
    internal_module: "type",
    module: "type",
  }),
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
  // Scope construction has structural handling for the ordinary declaration forms. Ambient
  // overload signatures, `namespace X {}`, and a named function expression's own name are not
  // in it, so opt their name nodes in here; `isDeclarationName` already accepts every parent.
  // The function-expression name is registered after the function scope is pushed, so it lands
  // in that scope: visible to the body (and recursive calls) but never to the module.
  scopeDeclarationNames: (node: SyntaxNodeLike) => {
    const parent = node.parent?.type;
    return (
      parent === "function_signature" ||
      parent === "internal_module" ||
      parent === "module" ||
      parent === "function_expression" ||
      parent === "generator_function"
    );
  },
  createsBlockScope: nodeTypeIn([...ECMASCRIPT_BLOCK_SCOPE_TYPES, "enum_body"]),
  // A generator function expression has its own body scope: without this, its own name
  // (registered above) and its parameters would land in the enclosing scope.
  createsFunctionScope: nodeTypeIn([...ECMASCRIPT_FUNCTION_SCOPE_TYPES, "generator_function"]),
  referenceSpelling: ecmaReferenceSpelling,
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
  supportsExportFromReferences: true,
  ...BASE_HELPERS,
  isTypeOnly: isEcmaScriptTypeOnlyStatement,
  native: {
    normalizeQuery: normalizeTypeScriptNativeQuery,
    authoritativeKinds: ["exports"],
    notes: ["drops unsupported TypeScript export-assignment nodes while keeping native export results authoritative"],
  },
};
registerLanguage(TYPESCRIPT_DEF);

export const TSX_DEF: LanguageDefinition = {
  id: "tsx",
  extensions: [".tsx"],
  rustEngineManifests: "node-package",
  structure: BASE_STRUCTURE,
  graph: BASE_GRAPH,
  supportsExportFromReferences: true,
  ...BASE_HELPERS,
  isTypeOnly: isEcmaScriptTypeOnlyStatement,
  native: {
    normalizeQuery: normalizeTypeScriptNativeQuery,
    authoritativeKinds: ["exports"],
    notes: ["drops unsupported TypeScript export-assignment nodes while keeping native export results authoritative"],
  },
};
registerLanguage(TSX_DEF);
