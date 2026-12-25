import type {
  BlockDefinition,
  ChunkBindingStatementDefinition,
  ChunkCallbackDefinition,
  ChunkWrapperDefinition,
  SyntaxNodeLike,
} from "../types.js";
import { CHUNK_BINDING_CAPTURE, CHUNK_DECLARED_BODY_CAPTURE } from "../query-generator.js";
import { stripJsLikeComments } from "../../util/comments.js";
import { isNameFieldOnParent, isNameOrPropertyFieldOnParent } from "./shared.js";
import { ecmaPrivateNameKey } from "../../util/identifiers.js";

/** Enclosing blocks preferred for reference context in ECMAScript sources. */
export const ECMASCRIPT_REFERENCE_BLOCK_PRIORITIES = {
  function_declaration: 2,
  method_definition: 2,
  class_declaration: 2,
  arrow_function: 2,
  function_expression: 2,
  statement_block: 1,
  class_body: 1,
} as const;

/** Private identifier escapes share one reference key without changing public identifier spelling. */
export function ecmaReferenceSpelling(name: string, node?: SyntaxNodeLike): string {
  return node?.type === "private_property_identifier" ? ecmaPrivateNameKey(name) : name;
}

function isStatementLevelTypeKeywordClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (!/^type(?:\s+|(?=\{))/.test(trimmed)) return false;
  return !trimmed.slice(4).trimStart().startsWith(",");
}

/**
 * Statement-level `import type` / `export type`. The JS grammar has no type-only syntax
 * (the keyword parses as an ERROR node), so this matches the statement text. A binding
 * literally named `type` (`import type from "./mod"`) is a runtime import.
 */
export function isEcmaScriptTypeOnlyStatement(stmtText: string): boolean {
  const text = stripJsLikeComments(stmtText).trim();
  const fromMatch = /^(?:import|export)\b\s*([\s\S]*?)\bfrom\s*["']/.exec(text);
  if (fromMatch) return isStatementLevelTypeKeywordClause(fromMatch[1] ?? "");
  return /^(?:import|export)\b\s+type(?:\s+|(?=\{|$))/.test(text);
}

/** Declaration parents whose direct name child declares a name in both the JS and TS grammars. */
export const ECMASCRIPT_DECLARATION_NAME_PARENTS = [
  "function_declaration",
  "generator_function_declaration",
  "class_declaration",
  "import_specifier",
  "namespace_import",
  "import_clause",
  // Method names in classes: needed so that editing a method name is
  // classified as a definition change, not an unrecognised node.
  "method_definition",
  // A named function expression binds its own name; `$scope.x = function x() {}` and
  // `const f = function inner() {}` are the common shapes.
  "function_expression",
] as const;

/** Statements and bodies that open a scope. A `catch` clause and a `for` statement hold what their header declares. */
export const ECMASCRIPT_BLOCK_SCOPE_TYPES = [
  "program",
  "statement_block",
  "block",
  "class_body",
  "class_static_block",
  "catch_clause",
  "for_in_statement",
  "for_statement",
] as const;

export const ECMASCRIPT_FUNCTION_SCOPE_TYPES = [
  "function_declaration",
  "generator_function_declaration",
  "function_expression",
  "arrow_function",
  "method_definition",
] as const;

/** A `variable_declarator`'s declared name (field identity; `const x = y` must not match `y`). */
export function isEcmaScriptVariableDeclaratorName(node: SyntaxNodeLike): boolean {
  return isNameFieldOnParent(node, ["variable_declarator"]);
}

/** An unparenthesized arrow parameter uses `parameter`, not `parameters`. */
export function isEcmaScriptSingleArrowParameter(node: SyntaxNodeLike): boolean {
  const parent = node.parent;
  return parent?.type === "arrow_function" && parent.childForFieldName("parameter")?.id === node.id;
}

/** A class field's declared name; the grammar spells the field `name` or `property`. */
export function isEcmaScriptFieldDefinitionName(node: SyntaxNodeLike, parentType: string): boolean {
  return isNameOrPropertyFieldOnParent(node, [parentType]);
}

export const ECMASCRIPT_CONTROL_SPLIT_POINTS = [
  "if_statement",
  "else_clause",
  "switch_statement",
  "for_statement",
  "for_in_statement",
  "while_statement",
  "do_statement",
  "try_statement",
  "catch_clause",
  "finally_clause",
] as const;

/**
 * The value of a declaration that names a function. The capture marks the function's body as the declaration's, so
 * the function is never also an anonymous callback.
 */
const DECLARED_FUNCTION = `[(function_expression body: (_) @${CHUNK_DECLARED_BODY_CAPTURE}) (arrow_function body: (_) @${CHUNK_DECLARED_BODY_CAPTURE})]`;

/**
 * Where a variable is a module-level declaration: at the top of the file, directly or under `export`. A variable
 * declared anywhere else is a local and belongs to the chunk around it.
 */
const MODULE_SCOPE = ["program", "export_statement"] as const;

export const ECMASCRIPT_CORE_FUNCTION_BLOCKS: BlockDefinition[] = [
  {
    type: "class_declaration",
    nameQuery: "name: (identifier) @chunk.name",
    captureId: "class",
    kind: "class",
  },
  {
    type: "function_declaration",
    nameQuery: "name: (identifier) @chunk.name",
    captureId: "function",
    kind: "function",
  },
  {
    type: "generator_function_declaration",
    nameQuery: "name: (identifier) @chunk.name",
    captureId: "function",
    kind: "function",
  },
  // Whole declarations: the chunk holds the signature, modifiers and body, never only the body.
  {
    type: "method_definition",
    nameQuery: "name: (_) @chunk.name",
    captureId: "method",
    kind: "method",
  },
  // A variable whose value is a function; a statement that binds several names is one `module_var` chunk of them all
  // (see `ECMASCRIPT_BINDING_STATEMENTS`).
  {
    type: "lexical_declaration",
    nameQuery: `(variable_declarator name: (identifier) @chunk.name value: ${DECLARED_FUNCTION}) @${CHUNK_BINDING_CAPTURE}`,
    captureId: "function",
    kind: "function",
    parentType: MODULE_SCOPE,
  },
  {
    type: "variable_declaration",
    nameQuery: `(variable_declarator name: (identifier) @chunk.name value: ${DECLARED_FUNCTION}) @${CHUNK_BINDING_CAPTURE}`,
    captureId: "function",
    kind: "function",
    parentType: MODULE_SCOPE,
  },
  {
    type: "assignment_expression",
    nameQuery: `left: (_) @chunk.name right: ${DECLARED_FUNCTION}`,
    captureId: "function",
    kind: "function",
  },
  // `export default function () {}` and `export default () => {}`: the whole statement, without a name.
  {
    type: "export_statement",
    nameQuery: `value: ${DECLARED_FUNCTION}`,
    captureId: "function",
    kind: "function",
  },
  // A function under an object key, block-bodied or concise; anonymous callbacks get no chunk of their own.
  {
    type: "pair",
    nameQuery: `key: [(property_identifier) @chunk.name (string (string_fragment) @chunk.name)] value: ${DECLARED_FUNCTION}`,
    captureId: "function",
    kind: "function",
  },
];

/** `export` and decorators before `export` belong to the chunk of the declaration they export. */
export const ECMASCRIPT_EXPORT_WRAPPER: ChunkWrapperDefinition = { type: "export_statement", field: "declaration" };

/** A class field whose value is a function; the TypeScript grammar names the field `name`, JavaScript `property`. */
export function ecmaScriptFunctionFieldBlock(fieldType: string, nameField: string): BlockDefinition {
  return {
    type: fieldType,
    nameQuery: `${nameField}: (_) @chunk.name value: ${DECLARED_FUNCTION}`,
    captureId: "method",
    kind: "method",
  };
}

/**
 * Anonymous functions with a block body, such as `it("...", () => {...})`: chunk output keeps them, and the comments
 * inside them, in the chunk around them.
 */
export const ECMASCRIPT_CALLBACKS: ChunkCallbackDefinition[] = [
  { type: "arrow_function", body: "statement_block" },
  { type: "function_expression", body: "statement_block" },
];

/** Imports, and variables declared at module scope (`MODULE_SCOPE`). */
export const ECMASCRIPT_MODULE_VAR_BLOCKS: BlockDefinition[] = [
  { type: "import_statement", captureId: "imports", kind: "import" },
  {
    type: "lexical_declaration",
    nameQuery: `(variable_declarator name: (identifier) @chunk.name) @${CHUNK_BINDING_CAPTURE}`,
    captureId: "module_var",
    kind: "variable",
    parentType: MODULE_SCOPE,
  },
  {
    type: "variable_declaration",
    nameQuery: `(variable_declarator name: (identifier) @chunk.name) @${CHUNK_BINDING_CAPTURE}`,
    captureId: "module_var",
    kind: "variable",
    parentType: MODULE_SCOPE,
  },
];

/** The name of a declarator that is one identifier, optional so that the statement pattern counts every declarator. */
const DECLARATOR_NAME = "name: (identifier)? @chunk.name";

/**
 * The names a declarator's destructuring pattern binds, one level deep (shorthand, renamed, defaulted and rest
 * properties and elements). A name nested deeper in a pattern is not listed.
 */
const DESTRUCTURED_NAMES = `name: [
  (object_pattern [
    (shorthand_property_identifier_pattern) @chunk.name
    (pair_pattern value: [(identifier) @chunk.name (assignment_pattern left: (identifier) @chunk.name)])
    (object_assignment_pattern left: (shorthand_property_identifier_pattern) @chunk.name)
    (rest_pattern (identifier) @chunk.name)
  ])
  (array_pattern [
    (identifier) @chunk.name
    (assignment_pattern left: (identifier) @chunk.name)
    (rest_pattern (identifier) @chunk.name)
  ])
]`;

/**
 * The declaration statements of module-scope variables, function-valued or not. Every declarator counts as a binding,
 * a destructuring pattern as much as an identifier, so a statement that binds several names is one `module_var` chunk
 * that lists each name and takes none as its `name`.
 */
export const ECMASCRIPT_BINDING_STATEMENTS: ChunkBindingStatementDefinition[] = [
  {
    type: "lexical_declaration",
    declarator: "variable_declarator",
    parentType: MODULE_SCOPE,
    captureId: "module_var",
    nameQuery: DECLARATOR_NAME,
    patternNameQuery: DESTRUCTURED_NAMES,
  },
  {
    type: "variable_declaration",
    declarator: "variable_declarator",
    parentType: MODULE_SCOPE,
    captureId: "module_var",
    nameQuery: DECLARATOR_NAME,
    patternNameQuery: DESTRUCTURED_NAMES,
  },
];
