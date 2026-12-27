import type { LanguageDefinition, SyntaxNodeLike } from "../types.js";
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

const swiftTypeContainers = ["source_file", "class_body", "enum_class_body"];
const swiftContainers = [...swiftTypeContainers, "protocol_body"];

/**
 * Each exported declaration type, the containers whose direct declarations are exports, and its name pattern. The hook
 * checks the container, because a query that nests these patterns under the containers is several times slower to
 * compile.
 */
const swiftExportDeclarations: ReadonlyArray<readonly [type: string, containers: readonly string[], name: string]> = [
  // A `type_identifier` name declares a class, struct, enum or actor; an extension's name is a written type.
  ["class_declaration", swiftTypeContainers, "name: (type_identifier) @candidate_name"],
  ["enum_entry", ["enum_class_body"], "name: (simple_identifier) @candidate_name"],
  ["protocol_declaration", swiftTypeContainers, "name: (type_identifier) @candidate_name"],
  ["function_declaration", swiftTypeContainers, "name: (simple_identifier) @candidate_name"],
  ["typealias_declaration", swiftContainers, "name: (type_identifier) @candidate_name"],
  [
    "property_declaration",
    swiftTypeContainers,
    "name: (pattern bound_identifier: (simple_identifier) @candidate_name)",
  ],
  ["protocol_function_declaration", ["protocol_body"], "name: (simple_identifier) @candidate_name"],
  [
    "protocol_property_declaration",
    ["protocol_body"],
    "name: (pattern bound_identifier: (simple_identifier) @candidate_name)",
  ],
  ["associatedtype_declaration", swiftContainers, "name: (type_identifier) @candidate_name"],
  ["macro_declaration", ["source_file"], "(simple_identifier) @candidate_name"],
  ["operator_declaration", swiftTypeContainers, "[(custom_operator) (simple_identifier) (bang)] @candidate_name"],
];

const swiftExportContainers = new Map(swiftExportDeclarations.map(([type, containers]) => [type, containers]));
const swiftExportQuery = swiftExportDeclarations.map(([type, , name]) => `(${type} ${name})`).join("\n");
// The exact query for a file without a projected tree: each pattern under each of its containers.
const swiftExportQueryWithoutTree = swiftExportDeclarations
  .flatMap(([type, containers, name]) =>
    containers.map((container) => `(${container} (${type} ${name.replace("@candidate_name", "@name")}))`),
  )
  .join("\n");

/** Whether a `@candidate_name` export capture is declared directly in a container that exports it. */
export function swiftAcceptExportName(name: SyntaxNodeLike): boolean {
  // A property name sits in a `pattern` inside its declaration; every other name is a child of its declaration.
  const declaration = name.parent?.type === "pattern" ? name.parent.parent : name.parent;
  if (!declaration?.parent) return false;
  return !!swiftExportContainers.get(declaration.type)?.includes(declaration.parent.type);
}

export const SWIFT_DEF: LanguageDefinition = {
  id: "swift",
  extensions: [".swift"],
  usesQueryDrivenLocals: true,
  identifierValidation: {
    reservedNames:
      /^\.?(?:Any|Self|_|as|associatedtype|break|case|catch|class|continue|default|defer|deinit|do|else|enum|extension|fallthrough|false|fileprivate|for|func|guard|if|import|in|init|inout|internal|is|let|nil|operator|precedencegroup|private|protocol|public|repeat|rethrows|return|self|static|struct|subscript|super|switch|throw|throws|true|try|typealias|var|where|while)$/,
    fixedNames: /^main$/,
    discoveredTestNames: [{ files: /(?:^|\/)Tests\/.*\.swift$|Tests\.swift$/, methods: /^test/ }],
  },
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
    exports: swiftExportQuery,
    locals: `
      ; Every type declaration names a type_identifier; an extension names the user_type it extends.
      (class_declaration name: [(type_identifier) (user_type)] @name)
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
  native: {
    queryWithoutTree: (query, kind) => (kind === "exports" ? swiftExportQueryWithoutTree : query),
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
