import type { LanguageDefinition } from "../types.js";
import { registerLanguage } from "../registry.js";
import { isNameFieldOnParent, nodeTypeIn } from "./shared.js";
import { normalizeSwiftIdentifier } from "../../util/identifiers.js";
import { swiftExtensionOwnerType } from "../../util/swift-tree.js";
import {
  isSwiftCaptureBindingName,
  isSwiftCaptureRead,
  isSwiftVariableBindingName,
  swiftBindingBlockScope,
} from "../../indexer/scope-binding-policies/swift-binding.js";

export const SWIFT_DEF: LanguageDefinition = {
  id: "swift",
  extensions: [".swift"],
  usesQueryDrivenLocals: true,
  structure: {
    blocks: [
      {
        type: "class_declaration",
        nameQuery: 'declaration_kind: "class" name: (_) @chunk.name',
        captureId: "class",
        kind: "class",
      },
      {
        type: "class_declaration",
        nameQuery: 'declaration_kind: "struct" name: (_) @chunk.name',
        captureId: "struct",
        kind: "struct",
      },
      {
        type: "class_declaration",
        nameQuery: 'declaration_kind: "enum" name: (_) @chunk.name',
        captureId: "enum",
        kind: "enum",
      },
      // `extension Outer.Inner` names its first type, as one declaration.
      {
        type: "class_declaration",
        nameQuery: 'declaration_kind: "extension" name: (user_type . (type_identifier) @chunk.name)',
        captureId: "extension",
        kind: "impl",
      },
      {
        type: "class_declaration",
        nameQuery: 'declaration_kind: "actor" name: (_) @chunk.name',
        captureId: "actor",
        kind: "class",
      },
      {
        type: "protocol_declaration",
        nameQuery: "name: (type_identifier) @chunk.name",
        captureId: "protocol",
        kind: "interface",
      },
      {
        type: "function_declaration",
        nameQuery: "name: (simple_identifier) @chunk.name",
        captureId: "function",
        kind: "function",
      },
      // Top-level and member properties; a local `let`/`var` belongs to its function's chunk.
      {
        type: "property_declaration",
        nameQuery: "name: (pattern bound_identifier: (simple_identifier) @chunk.name)",
        captureId: "property",
        kind: "variable",
        parentType: ["source_file", "class_body", "enum_class_body"],
      },
      {
        type: "typealias_declaration",
        nameQuery: "name: (type_identifier) @chunk.name",
        captureId: "type",
        kind: "type",
      },
      {
        type: "init_declaration",
        captureId: "initializer",
        kind: "method",
      },
      {
        type: "deinit_declaration",
        captureId: "deinitializer",
        kind: "method",
      },
      {
        type: "subscript_declaration",
        captureId: "subscript",
        kind: "method",
      },
    ],
    splitPoints: [
      "if_statement",
      "guard_statement",
      "for_statement",
      "while_statement",
      "repeat_while_statement",
      "switch_statement",
      "do_statement",
      "catch_block",
    ],
    comments: ["comment", "multiline_comment"],
  },
  graph: {
    // Pinned tree-sitter-swift: the path is always one `identifier` node, including
    // dotted paths (`Foundation.NSString`). Kind keywords (`class`, `struct`, `func`,
    // `enum`, `typealias`) are anonymous. `simple_identifier` is not a child of
    // `import_declaration` (Impossible pattern). No alias or wildcard node.
    imports: `
      (import_declaration (identifier) @from) @stmt
    `,
    exports: `
      (source_file (class_declaration declaration_kind: "class" name: (_) @name))
      (class_body (class_declaration declaration_kind: "class" name: (_) @name))
      (enum_class_body (class_declaration declaration_kind: "class" name: (_) @name))
      (source_file (class_declaration declaration_kind: "struct" name: (_) @name))
      (class_body (class_declaration declaration_kind: "struct" name: (_) @name))
      (enum_class_body (class_declaration declaration_kind: "struct" name: (_) @name))
      (source_file (class_declaration declaration_kind: "enum" name: (_) @name))
      (class_body (class_declaration declaration_kind: "enum" name: (_) @name))
      (enum_class_body (class_declaration declaration_kind: "enum" name: (_) @name))
      (source_file (class_declaration declaration_kind: "actor" name: (_) @name))
      (class_body (class_declaration declaration_kind: "actor" name: (_) @name))
      (enum_class_body (class_declaration declaration_kind: "actor" name: (_) @name))
      (enum_class_body (enum_entry name: (simple_identifier) @name))
      (source_file (protocol_declaration name: (type_identifier) @name))
      (class_body (protocol_declaration name: (type_identifier) @name))
      (enum_class_body (protocol_declaration name: (type_identifier) @name))
      (source_file (function_declaration name: (simple_identifier) @name))
      (class_body (function_declaration name: (simple_identifier) @name))
      (enum_class_body (function_declaration name: (simple_identifier) @name))
      (source_file (typealias_declaration name: (type_identifier) @name))
      (class_body (typealias_declaration name: (type_identifier) @name))
      (enum_class_body (typealias_declaration name: (type_identifier) @name))
      (protocol_body (typealias_declaration name: (type_identifier) @name))
      (source_file (property_declaration name: (pattern bound_identifier: (simple_identifier) @name)))
      (class_body (property_declaration name: (pattern bound_identifier: (simple_identifier) @name)))
      (enum_class_body (property_declaration name: (pattern bound_identifier: (simple_identifier) @name)))
      (protocol_body (protocol_function_declaration name: (simple_identifier) @name))
      (protocol_body (protocol_property_declaration name: (pattern bound_identifier: (simple_identifier) @name)))
      (source_file (associatedtype_declaration name: (type_identifier) @name))
      (protocol_body (associatedtype_declaration name: (type_identifier) @name))
      (class_body (associatedtype_declaration name: (type_identifier) @name))
      (enum_class_body (associatedtype_declaration name: (type_identifier) @name))
      (source_file (macro_declaration (simple_identifier) @name))
      (source_file (operator_declaration [(custom_operator) (simple_identifier) (bang)] @name))
      (class_body (operator_declaration [(custom_operator) (simple_identifier) (bang)] @name))
      (enum_class_body (operator_declaration [(custom_operator) (simple_identifier) (bang)] @name))
    `,
    locals: `
      (class_declaration declaration_kind: "class" name: (_) @name)
      (class_declaration declaration_kind: "struct" name: (_) @name)
      (class_declaration declaration_kind: "enum" name: (_) @name)
      (class_declaration declaration_kind: "extension" name: (user_type) @name)
      (class_declaration declaration_kind: "actor" name: (_) @name)
      (enum_entry name: (simple_identifier) @name)
      (protocol_declaration name: (type_identifier) @name)
      (function_declaration name: (simple_identifier) @name)
      (typealias_declaration name: (type_identifier) @name)
      ; Match binders by field without expanding the if/guard/while parent patterns.
      bound_identifier: (simple_identifier) @name
      (pattern !bound_identifier . (simple_identifier) @name .)
      (parameter name: (simple_identifier) @name)
      (lambda_parameter name: (simple_identifier) @name)
      (capture_list_item name: [(simple_identifier) (self_expression)] @name)
      (protocol_function_declaration name: (simple_identifier) @name)
      (associatedtype_declaration name: (type_identifier) @name)
      (macro_declaration (simple_identifier) @name)
      (operator_declaration [(custom_operator) (simple_identifier) (bang)] @name)
    `,
    // Same path node as `imports`; Swift has no import alias or star token.
    importBindings: `
      (import_declaration (identifier) @from) @stmt
    `,
  },
  nodeTypes: {
    // A captured or rebound `self` still needs lexical lookup at reads outside the capture list.
    identifier: ["identifier", "simple_identifier", "type_identifier", "self_expression"],
    propertyIdentifier: ["simple_identifier", "type_identifier"],
    memberExpression: "navigation_expression",
  },
  classifyDefinition: (node) => {
    const parent = node.parent;
    if (!parent) return "variable";
    if (
      parent.type === "function_declaration" ||
      parent.type === "protocol_function_declaration" ||
      parent.type === "init_declaration" ||
      parent.type === "deinit_declaration" ||
      parent.type === "subscript_declaration" ||
      parent.type === "macro_declaration" ||
      parent.type === "operator_declaration"
    )
      return "function";
    if (parent.type === "class_declaration") {
      const declarationKind = parent.childForFieldName("declaration_kind")?.text;
      if (declarationKind === "enum") return "type";
      return "class";
    }
    // Native query enrichment may return the identifier inside a captured user_type.
    if (swiftExtensionOwnerType(node)) return "class";
    if (
      parent.type === "protocol_declaration" ||
      parent.type === "typealias_declaration" ||
      parent.type === "associatedtype_declaration"
    )
      return "type";
    return "variable";
  },
  isDeclarationName: (node) => {
    const parent = node.parent;
    if (!parent) return false;
    if (parent.type === "capture_list_item") return isSwiftCaptureBindingName(node) && !isSwiftCaptureRead(node);
    if (isNameFieldOnParent(node, ["class_declaration"])) return true;
    if (
      isNameFieldOnParent(node, [
        "protocol_declaration",
        "enum_entry",
        "function_declaration",
        "typealias_declaration",
        "associatedtype_declaration",
        "parameter",
        "lambda_parameter",
        "protocol_function_declaration",
        "protocol_property_declaration",
      ])
    )
      return true;
    if (parent.type === "macro_declaration" && node.type === "simple_identifier") return true;
    if (
      parent.type === "operator_declaration" &&
      (node.type === "custom_operator" || node.type === "simple_identifier" || node.type === "bang")
    )
      return true;
    if (parent.type === "init_declaration" && node.type === "init") return true;
    if (parent.type === "deinit_declaration" && node.type === "deinit") return true;
    if (parent.type === "subscript_declaration" && node.type === "subscript") return true;
    return isSwiftVariableBindingName(node);
  },
  // The capture-list walk declares both aliases and shorthand names before it reads the initializers.
  scopeDeclarationNames: (node) => node.parent?.type !== "capture_list_item",
  createsFunctionScope: nodeTypeIn([
    "function_declaration",
    "init_declaration",
    "deinit_declaration",
    "subscript_declaration",
    "lambda_literal",
  ]),
  createsBlockScope: swiftBindingBlockScope,
  supportsCrossModuleSymbols: true,
  membersAreImplicitlyInScope: true,
  exportScopeBlockers: ["function_body", "lambda_literal"],
  normalizeIdentifier: normalizeSwiftIdentifier,
};
registerLanguage(SWIFT_DEF);
