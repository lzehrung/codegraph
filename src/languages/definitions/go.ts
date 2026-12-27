import type { LanguageDefinition, SyntaxNodeLike } from "../types.js";
import { fieldIncludesNode } from "../../util/ast.js";
import { registerLanguage } from "../registry.js";
import { classifyByParentType, isNameFieldOnParent, matchesParentTypePairs, nodeTypeIn } from "./shared.js";

const METHOD_DECLARATIONS = ["method_declaration", "method_elem"];
const NAMED_DECLARATIONS = ["function_declaration", "type_spec", "type_alias", ...METHOD_DECLARATIONS];
// Forwarding aliases can be build-tag alternatives to nominal types. Do not add unproven owners to package lookup.
const COLLECTION_ALIAS_NAME = "(type_alias name: (type_identifier) @name type: [(array_type) (slice_type) (map_type)])";

function isFieldDeclarationName(node: SyntaxNodeLike): boolean {
  return node.type === "field_identifier" && node.parent?.type === "field_declaration";
}

/** Variables declared by a control clause, excluding assignments to existing variables. */
export function goControlBinding(name: SyntaxNodeLike): SyntaxNodeLike | undefined {
  if (name.type !== "identifier") return;
  const list = name.parent;
  if (list?.type !== "expression_list") return;
  const clause = list.parent;
  if (!clause) return;
  if (clause.type === "type_switch_statement") return fieldIncludesNode(clause, "alias", list) ? clause : undefined;
  if (clause.type !== "range_clause" && clause.type !== "receive_statement") return;
  if (!fieldIncludesNode(clause, "left", list)) return;
  for (let i = 0, part; (part = clause.child(i)); i++) {
    if (part.type === ":=") return clause;
  }
}

export const GO_DEF: LanguageDefinition = {
  id: "go",
  extensions: [".go"],
  rustEngineManifests: "go-module",
  capturesDocstrings: true,
  // Only cross-package member lookups use this; package peers can read unexported names.
  exportedNamePattern: /^\p{Lu}/u,
  usesQueryDrivenLocals: true,
  identifierValidation: {
    reservedNames:
      /^\.?(?:_|break|case|chan|const|continue|default|defer|else|fallthrough|for|func|go|goto|if|import|interface|map|package|range|return|select|struct|switch|type|var)$/,
    fixedNames: /^(?:init|main)$/,
    discoveredTestNames: [
      { files: /_test\.go$/, functions: /^(?:TestMain$|(?:Test|Benchmark|Fuzz|Example)(?!\p{Ll}))/u },
    ],
  },
  structure: {
    blocks: [
      {
        type: "function_declaration",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "function",
        kind: "function",
      },
      {
        type: "method_declaration",
        nameQuery: "name: (field_identifier) @chunk.name",
        captureId: "method",
        kind: "method",
      },
      {
        type: "type_declaration",
        // A `type` declaration binds the names of its specs and aliases (`Alias = T` names `Alias`, never `T`).
        nameQuery: "[(type_spec name: (type_identifier) @chunk.name) (type_alias name: (type_identifier) @chunk.name)]",
        captureId: "type",
        kind: "type",
      },
    ],
    splitPoints: [
      "if_statement",
      "for_statement",
      "expression_switch_statement",
      "type_switch_statement",
      "select_statement",
    ],
    comments: ["comment"],
  },
  graph: {
    imports: `
      (import_spec path: (interpreted_string_literal) @from) @stmt
    `,
    exports: `
      (function_declaration name: (identifier) @name)
      (method_declaration name: (field_identifier) @name)
      (source_file (type_declaration [(type_spec name: (type_identifier) @name) ${COLLECTION_ALIAS_NAME}]))
      (source_file (const_declaration (const_spec (identifier) @name)))
      (source_file (var_declaration [(var_spec (identifier) @name) (var_spec_list (var_spec (identifier) @name))]))
    `,
    locals: `
      (function_declaration name: (identifier) @name)
      (method_declaration name: (field_identifier) @name)
      (method_elem name: (field_identifier) @name)
      (type_spec name: (type_identifier) @name)
      (type_alias name: (type_identifier) @name)
      (parameter_declaration name: (identifier) @name)
      (variadic_parameter_declaration name: (identifier) @name)
      (type_parameter_declaration name: (identifier) @name)
      (short_var_declaration left: (expression_list (identifier) @name))
      (var_spec (identifier) @name)
      (const_spec (identifier) @name)
      (type_spec type: (struct_type (field_declaration_list (field_declaration name: (field_identifier) @name))))
      (range_clause left: (expression_list (identifier) @name) ":=" (#not-eq? @name "_"))
      (receive_statement left: (expression_list (identifier) @name) ":=" (#not-eq? @name "_"))
      (type_switch_statement alias: (expression_list (identifier) @name) (#not-eq? @name "_"))
    `,
    importBindings: `
      (import_spec name: (dot) @wild path: (interpreted_string_literal) @from) @stmt
      (import_spec name: (package_identifier) @alias path: (interpreted_string_literal) @from) @stmt
      (import_spec name: (blank_identifier) @alias path: (interpreted_string_literal) @from) @stmt
      (import_spec path: (interpreted_string_literal) @from) @stmt
    `,
  },
  nodeTypes: {
    identifier: ["identifier", "field_identifier", "type_identifier", "package_identifier"],
    // Selectors use `field_identifier`; qualified types use `type_identifier`. The shared
    // member-chain walker needs both to resolve `pkg.Symbol` and `pkg.T{}` through imports.
    propertyIdentifier: ["field_identifier", "type_identifier"],
    memberExpression: "selector_expression",
  },
  supportsCrossModuleSymbols: true,
  classifyDefinition: classifyByParentType({
    function_declaration: "function",
    method_declaration: "function",
    method_elem: "function",
    type_spec: { kind: "type", nameField: "name" },
    type_alias: { kind: "type", nameField: "name" },
    type_parameter_declaration: "type",
  }),
  createsFunctionScope: nodeTypeIn(["function_declaration", "func_literal", ...METHOD_DECLARATIONS]),
  createsBlockScope: nodeTypeIn([
    "block",
    "for_statement",
    "if_statement",
    "expression_switch_statement",
    "type_switch_statement",
    "expression_case",
    "type_case",
    "default_case",
    "communication_case",
  ]),
  isDeclarationSpelling: (node) =>
    isFieldDeclarationName(node) ||
    (node.type === "field_identifier" && isNameFieldOnParent(node, METHOD_DECLARATIONS)),
  isDeclarationName: (node) =>
    isFieldDeclarationName(node) ||
    isNameFieldOnParent(node, NAMED_DECLARATIONS) ||
    matchesParentTypePairs(node, [
      ["var_spec", "identifier"],
      ["const_spec", "identifier"],
      ["type_parameter_declaration", "identifier"],
      // Only parameter *names* — never type-position identifiers (e.g. builtin `int` or type param `T`).
      ["parameter_declaration", "identifier"],
      ["variadic_parameter_declaration", "identifier"],
    ]) ||
    (node.parent?.type === "expression_list" &&
      node.parent.parent?.type === "short_var_declaration" &&
      node.type === "identifier") ||
    !!goControlBinding(node),
  scopeDeclarationNames(node) {
    if (isFieldDeclarationName(node) || goControlBinding(node)) return true;
    if (node.parent?.parent?.type === "var_spec_list" && fieldIncludesNode(node.parent, "name", node)) return true;
    const parameter = node.parent;
    const list = parameter?.parent;
    const fn = list?.parent;
    if (node.type !== "identifier" || parameter?.type !== "parameter_declaration" || !list || !fn) return false;
    if (fn.type === "method_declaration" && fieldIncludesNode(fn, "receiver", list)) return true;
    return !!fn.childForFieldName("body") && fieldIncludesNode(fn, "result", list);
  },
};
registerLanguage(GO_DEF);
