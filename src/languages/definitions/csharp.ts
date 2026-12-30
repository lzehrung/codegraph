import type { LanguageDefinition } from "../types.js";
import { registerLanguage } from "../registry.js";
import { classifyByParentType, isNameFieldOnParent, nodeTypeIn } from "./shared.js";
import { normalizeCsharpIdentifier } from "../../util/identifiers.js";
import {
  isCsharpDiscardName,
  isCsharpIterationOrDeconstructionName,
  isCsharpMemberInitializer,
  isCsharpPointerExpression,
  isCsharpQueryVariable,
} from "../../util/csharp-bindings.js";

const SCOPED_DECLARATION_PARENTS = [
  "property_declaration",
  "declaration_expression",
  "recursive_pattern",
  "catch_declaration",
];
const DECLARATION_NAME_PARENTS = [
  "class_declaration",
  "record_declaration",
  "struct_declaration",
  "interface_declaration",
  "enum_declaration",
  "delegate_declaration",
  "enum_member_declaration",
  "method_declaration",
  "constructor_declaration",
  "destructor_declaration",
  "local_function_statement",
  "property_declaration",
  "variable_declarator",
  "parameter",
  "type_parameter",
  "declaration_pattern",
  "recursive_pattern",
  "declaration_expression",
  "catch_declaration",
];

const createsCsharpBlockScope = nodeTypeIn([
  "block",
  "declaration_list",
  "foreach_statement",
  "catch_clause",
  "for_statement",
  "using_statement",
  "fixed_statement",
  "while_statement",
  "switch_body",
  "switch_expression_arm",
  "query_expression",
]);

const ATTRIBUTE_SUFFIX = "Attribute";

export const CSHARP_DEF: LanguageDefinition = {
  id: "csharp",
  extensions: [".cs", ".csx"],
  capturesDocstrings: true,
  usesQueryDrivenLocals: true,
  rustEngineManifests: "csharp-project",
  hasOlderRules: true,
  identifierValidation: {
    reservedNames:
      /^\.?(?:abstract|as|base|bool|break|byte|case|catch|char|checked|class|const|continue|decimal|default|delegate|do|double|else|enum|event|explicit|extern|false|finally|fixed|float|for|foreach|goto|if|implicit|in|int|interface|internal|is|lock|long|namespace|new|null|object|operator|out|override|params|private|protected|public|readonly|ref|return|sbyte|sealed|short|sizeof|stackalloc|static|string|struct|switch|this|throw|true|try|typeof|uint|ulong|unchecked|unsafe|ushort|using|virtual|void|volatile|while)$/,
    fixedNames: /^(?:Equals|GetHashCode|Main|ToString)$/,
  },
  bloomUnprobeableIdentifiers: true,
  structure: {
    blocks: [
      {
        type: "class_declaration",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "class",
        kind: "class",
      },
      {
        type: "struct_declaration",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "struct",
        kind: "struct",
      },
      {
        type: "record_declaration",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "class",
        kind: "class",
      },
      {
        type: "interface_declaration",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "interface",
        kind: "interface",
      },
      {
        type: "enum_declaration",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "enum",
        kind: "enum",
      },
      {
        type: "method_declaration",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "method",
        kind: "method",
      },
      {
        type: "constructor_declaration",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "constructor",
        kind: "method",
      },
      {
        type: "property_declaration",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "property",
        kind: "property",
      },
      {
        type: "namespace_declaration",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "namespace",
        kind: "module",
      },
      {
        type: "file_scoped_namespace_declaration",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "namespace",
        kind: "module",
      },
    ],
    splitPoints: [
      "if_statement",
      "for_statement",
      "foreach_statement",
      "while_statement",
      "switch_statement",
      "try_statement",
    ],
    comments: ["comment"],
  },
  graph: {
    // C# using directives are read from the syntax tree (src/util/csharp-tree.ts), so no imports query runs.
    imports: "",
    exports: `
      (class_declaration name: (identifier) @name)
      (record_declaration name: (identifier) @name)
      (struct_declaration name: (identifier) @name)
      (interface_declaration name: (identifier) @name)
      (enum_declaration name: (identifier) @name)
      (enum_member_declaration name: (identifier) @name)
      (method_declaration name: (identifier) @name)
      (delegate_declaration name: (identifier) @name)
      (property_declaration name: (identifier) @name)
      (field_declaration (variable_declaration (variable_declarator name: (identifier) @name)))
      (event_field_declaration (variable_declaration (variable_declarator name: (identifier) @name)))
    `,
    locals: `
      (class_declaration name: (identifier) @name)
      (record_declaration name: (identifier) @name)
      (record_declaration (parameter_list (parameter name: (identifier) @name)))
      (method_declaration (parameter_list (parameter name: (identifier) @name)))
      (constructor_declaration (parameter_list (parameter name: (identifier) @name)))
      (local_function_statement (parameter_list (parameter name: (identifier) @name)))
      (lambda_expression parameters: (implicit_parameter) @name)
      (lambda_expression parameters: (parameter_list (parameter name: (identifier) @name)))
      (anonymous_method_expression (parameter_list (parameter name: (identifier) @name)))
      (struct_declaration name: (identifier) @name)
      (interface_declaration name: (identifier) @name)
      (enum_declaration name: (identifier) @name)
      (enum_member_declaration name: (identifier) @name)
      (method_declaration name: (identifier) @name)
      (delegate_declaration name: (identifier) @name)
      (local_function_statement name: (identifier) @name)
      (property_declaration name: (identifier) @name)
      (variable_declarator name: (identifier) @name)
      (foreach_statement left: (identifier) @name)
      (catch_declaration name: (identifier) @name)
      (declaration_pattern name: (identifier) @name)
      (from_clause name: (identifier) @name)
      (let_clause . (identifier) @name)
      (join_clause !type . (identifier) @name)
      (join_clause type: (_) . (identifier) @name)
      (join_into_clause . (identifier) @name)
      (query_expression (identifier) @name)
      (declaration_expression name: (identifier) @name)
    `,
    // C# using and extern-alias directives are read from the syntax tree (src/util/csharp-tree.ts), so no
    // import-binding query runs.
    importBindings: "",
  },
  nodeTypes: {
    identifier: ["identifier", "implicit_parameter"],
    memberExpression: "member_access_expression",
  },
  supportsCrossModuleSymbols: true,
  membersAreImplicitlyInScope: true,
  classifyDefinition: classifyByParentType({
    method_declaration: "method",
    constructor_declaration: "method",
    destructor_declaration: "method",
    local_function_statement: "method",
    class_declaration: "class",
    record_declaration: "class",
    struct_declaration: "class",
    interface_declaration: "interface",
    enum_declaration: "type",
    delegate_declaration: "type",
    type_parameter: "type",
  }),
  createsFunctionScope: nodeTypeIn([
    "method_declaration",
    "constructor_declaration",
    "destructor_declaration",
    "operator_declaration",
    "conversion_operator_declaration",
    "local_function_statement",
    "anonymous_method_expression",
    "lambda_expression",
  ]),
  createsBlockScope: (node) => createsCsharpBlockScope(node) || isCsharpMemberInitializer(node),
  scopeDeclarationNames: (node) =>
    !isCsharpDiscardName(node) &&
    !isCsharpPointerExpression(node) &&
    (isNameFieldOnParent(node, SCOPED_DECLARATION_PARENTS) ||
      isCsharpIterationOrDeconstructionName(node) ||
      isCsharpQueryVariable(node)),
  isDeclarationName: (node) =>
    !isCsharpPointerExpression(node) &&
    (node.type === "implicit_parameter" ||
      isCsharpIterationOrDeconstructionName(node) ||
      isCsharpQueryVariable(node) ||
      isNameFieldOnParent(node, DECLARATION_NAME_PARENTS)),
  normalizeIdentifier: normalizeCsharpIdentifier,
  renameMatchesNormalizedIdentifiers: true,
  // An attribute list writes the class `MarkerAttribute` as `Marker`.
  alternateUseNames: (declared) =>
    declared.length > ATTRIBUTE_SUFFIX.length && declared.endsWith(ATTRIBUTE_SUFFIX)
      ? [declared.slice(0, -ATTRIBUTE_SUFFIX.length)]
      : [],
};
registerLanguage(CSHARP_DEF);
