import type { LanguageDefinition, SyntaxNodeLike } from "../types.js";
import { fieldIncludesNode } from "../../util/ast.js";
import { registerLanguage } from "../registry.js";
import { isNameFieldOnParent, matchesParentTypePairs } from "./shared.js";

const METHOD_DECLARATIONS = ["method_declaration", "method_elem"];
const NAMED_DECLARATIONS = ["function_declaration", "type_spec", "type_alias", ...METHOD_DECLARATIONS];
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
    exports: "",
    locals: "",
    importBindings: "",
  },
  nodeTypes: {
    identifier: ["identifier", "field_identifier", "type_identifier", "package_identifier"],
    // Selectors use `field_identifier`; qualified types use `type_identifier`. The shared
    // member-chain walker needs both to resolve `pkg.Symbol` and `pkg.T{}` through imports.
    propertyIdentifier: ["field_identifier", "type_identifier"],
    memberExpression: "selector_expression",
  },
  supportsCrossModuleSymbols: true,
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
};
registerLanguage(GO_DEF);
