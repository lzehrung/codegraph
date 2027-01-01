import type { LanguageDefinition } from "../types.js";
import { registerLanguage } from "../registry.js";
import { hasParentType } from "./shared.js";
import { normalizeKotlinIdentifier } from "../../util/identifiers.js";

/** Parent types whose direct `identifier` child is a declared name. */
const KOTLIN_DECLARATION_NAME_PARENT_TYPES = [
  "class_declaration",
  "object_declaration",
  "function_declaration",
  "type_alias",
  "variable_declaration",
  "parameter",
  "class_parameter",
  "enum_entry",
  "type_parameter",
  "catch_block",
];

export const KOTLIN_DEF: LanguageDefinition = {
  id: "kotlin",
  rustEngineManifests: "none",
  extensions: [".kt", ".kts", ".ktm"],
  capturesDocstrings: true,
  identifierValidation: {
    engineSpelling(name) {
      if (/^[_\p{L}][_\p{L}\p{Nd}]*$/u.test(name) && !/^_+$/.test(name) && !this.reservedNames?.test(name)) return name;
      // JVM method and field names exclude punctuation that is legal inside Kotlin backticks.
      if (/^[^`.;[\]<>:\/\\\p{Cc}]+$/u.test(name)) return "`" + name + "`";
      return undefined;
    },
    reservedNames:
      /^\.?(?:_|as|break|class|continue|do|else|false|for|fun|if|in|interface|is|null|object|package|return|super|this|throw|true|try|typealias|typeof|val|var|when|while)$/,
    fixedNames: /^(?:equals|hashCode|main|toString)$/,
  },
  structure: {
    blocks: [
      {
        type: "class_declaration",
        nameQuery: "(identifier) @chunk.name",
        captureId: "class",
        kind: "class",
      },
      {
        type: "object_declaration",
        nameQuery: "(identifier) @chunk.name",
        captureId: "object",
        kind: "class",
      },
      {
        type: "function_declaration",
        nameQuery: "(identifier) @chunk.name",
        captureId: "function",
        kind: "function",
      },
      // Top-level and member properties; a local `val`/`var` belongs to its function's chunk.
      {
        type: "property_declaration",
        nameQuery: "(variable_declaration (identifier) @chunk.name)",
        captureId: "property",
        kind: "variable",
        parentType: ["source_file", "class_body", "enum_class_body"],
      },
      {
        type: "type_alias",
        nameQuery: "(identifier) @chunk.name",
        captureId: "type",
        kind: "type",
      },
    ],
    splitPoints: [
      "if_expression",
      "when_expression",
      "for_statement",
      "while_statement",
      "do_while_statement",
      "try_expression",
      "catch_block",
      "finally_block",
    ],
    comments: ["line_comment", "block_comment"],
  },
  graph: { imports: "", exports: "", locals: "", importBindings: "" },
  nodeTypes: {
    identifier: ["identifier"],
    propertyIdentifier: ["identifier"],
    memberExpression: "navigation_expression",
  },
  // The Kotlin grammar exposes no `name` field on these declarations, so the declared
  // name is identified by parent type with a plain `identifier` child.
  isDeclarationName: (node) => node.type === "identifier" && hasParentType(node, KOTLIN_DECLARATION_NAME_PARENT_TYPES),
  supportsCrossModuleSymbols: true,
  normalizeIdentifier: normalizeKotlinIdentifier,
};
registerLanguage(KOTLIN_DEF);
