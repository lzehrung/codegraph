import type { LanguageDefinition } from "../types.js";
import { registerLanguage } from "../registry.js";
import { isNameFieldOnParent } from "./shared.js";
import { hasNonAsciiCodePoint, JAVA_IDENTIFIER_IGNORABLE_SOURCE } from "../../util/identifiers.js";
import { isJavaPatternVariableName } from "../../util/java-patterns.js";
import { JAVA_UNICODE_ESCAPE_BLOOM_TOKEN } from "../../util/bloom-filter.js";

const JAVA_IDENTIFIER_IGNORABLE_PATTERN = new RegExp(`[${JAVA_IDENTIFIER_IGNORABLE_SOURCE}]`, "gu");

export const JAVA_DEF: LanguageDefinition = {
  id: "java",
  rustEngineManifests: "none",
  extensions: [".java"],
  bloomSourceTokens: (source, add) => {
    if (source.includes("\\u")) add(JAVA_UNICODE_ESCAPE_BLOOM_TOKEN);
  },
  capturesDocstrings: true,
  // Java identifiers also take currency and connector characters, such as `$`.
  identifierValidation: {
    writtenPattern: /^[\p{ID_Start}\p{Sc}\p{Pc}][\p{ID_Continue}\p{Sc}]*$/u,
    reservedNames:
      /^\.?(?:_|abstract|assert|boolean|break|byte|case|catch|char|class|const|continue|default|do|double|else|enum|extends|false|final|finally|float|for|goto|if|implements|import|instanceof|int|interface|long|native|new|null|package|private|protected|public|return|short|static|strictfp|super|switch|synchronized|this|throw|throws|transient|true|try|void|volatile|while)$/,
    fixedNames: /^(?:equals|finalize|hashCode|main|toString)$/,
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
        type: "annotation_type_declaration",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "interface",
        kind: "interface",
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
        captureId: "method",
        kind: "method",
      },
    ],
    splitPoints: ["if_statement", "for_statement", "while_statement", "try_statement", "switch_expression"],
    comments: ["line_comment", "block_comment"],
  },
  graph: { imports: "", exports: "", locals: "", importBindings: "" },
  nodeTypes: {
    identifier: ["identifier", "type_identifier"],
    memberExpression: "field_access",
  },
  supportsCrossModuleSymbols: true,
  isDeclarationName: (node) =>
    isNameFieldOnParent(node, [
      "class_declaration",
      "record_declaration",
      "interface_declaration",
      "annotation_type_declaration",
      "enum_declaration",
      "enum_constant",
      "method_declaration",
      "annotation_type_element_declaration",
      "constructor_declaration",
      "variable_declarator",
      "formal_parameter",
      "enhanced_for_statement",
      "catch_formal_parameter",
      "resource",
    ]) ||
    (node.parent?.type === "lambda_expression" && node.parent.childForFieldName("parameters")?.id === node.id) ||
    (node.parent?.type === "inferred_parameters" && node.type === "identifier") ||
    isJavaPatternVariableName(node) ||
    // `spread_parameter` (`int... rest`) has no `name` field; its declared name is the
    // `variable_declarator` child, so that node is the declaration name.
    (node.type === "variable_declarator" && node.parent?.type === "spread_parameter") ||
    (node.parent?.type === "receiver_parameter" && node.type === "identifier"),
  normalizeIdentifier: (name) =>
    hasNonAsciiCodePoint(name, true) ? name.replace(JAVA_IDENTIFIER_IGNORABLE_PATTERN, "") : name,
  renameMatchesNormalizedIdentifiers: true,
};
registerLanguage(JAVA_DEF);
