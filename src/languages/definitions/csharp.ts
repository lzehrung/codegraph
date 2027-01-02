import type { LanguageDefinition } from "../types.js";
import { registerLanguage } from "../registry.js";
import { isNameFieldOnParent } from "./shared.js";
import { normalizeCsharpIdentifier } from "../../util/identifiers.js";
import {
  isCsharpIterationOrDeconstructionName,
  isCsharpPointerExpression,
  isCsharpQueryVariable,
} from "../../util/csharp-bindings.js";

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

const ATTRIBUTE_SUFFIX = "Attribute";

export const CSHARP_DEF: LanguageDefinition = {
  id: "csharp",
  extensions: [".cs", ".csx"],
  capturesDocstrings: true,
  rustEngineManifests: "csharp-project",
  identifierValidation: {
    reservedNames:
      /^\.?(?:abstract|as|base|bool|break|byte|case|catch|char|checked|class|const|continue|decimal|default|delegate|do|double|else|enum|event|explicit|extern|false|finally|fixed|float|for|foreach|goto|if|implicit|in|int|interface|internal|is|lock|long|namespace|new|null|object|operator|out|override|params|private|protected|public|readonly|ref|return|sbyte|sealed|short|sizeof|stackalloc|static|string|struct|switch|this|throw|true|try|typeof|uint|ulong|unchecked|unsafe|ushort|using|virtual|void|volatile|while)$/,
    fixedNames: /^(?:Equals|GetHashCode|Main|ToString)$/,
  },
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
  graph: { imports: "", exports: "", locals: "", importBindings: "" },
  nodeTypes: {
    identifier: ["identifier", "implicit_parameter"],
    memberExpression: "member_access_expression",
  },
  supportsCrossModuleSymbols: true,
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
