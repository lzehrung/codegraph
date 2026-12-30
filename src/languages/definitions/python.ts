import type { LanguageDefinition, SyntaxNodeLike } from "../types.js";
import { registerLanguage } from "../registry.js";
import { isNameFieldOnParent } from "./shared.js";
import {
  isLoopStarredOrListTarget,
  normalizePythonIdentifier,
  pythonTargetDirective,
} from "../../util/python-targets.js";

function isTypeAliasLeftName(node: SyntaxNodeLike): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === "type") {
    const stmt = parent.parent;
    return stmt?.type === "type_alias_statement" && stmt.childForFieldName("left")?.id === parent.id;
  }
  if (parent.type === "generic_type") {
    const typeNode = parent.parent;
    const stmt = typeNode?.parent;
    return (
      typeNode?.type === "type" &&
      stmt?.type === "type_alias_statement" &&
      stmt.childForFieldName("left")?.id === typeNode.id
    );
  }
  return false;
}

function isPythonImplicitReceiverName(name: string): boolean {
  return name === "self" || name === "cls";
}

/** Assignment target `self.x` / `cls.x`, the usual Python instance-attribute declaration. */
export function isPythonReceiverAttributeAssignmentName(node: SyntaxNodeLike): boolean {
  const attr = node.parent;
  if (attr?.type !== "attribute") return false;
  if (attr.childForFieldName("attribute")?.id !== node.id) return false;
  const object = attr.childForFieldName("object");
  if (!object || !isPythonImplicitReceiverName(object.text)) return false;
  const assignment = attr.parent;
  if (assignment?.type !== "assignment") return false;
  return assignment.childForFieldName("left")?.id === attr.id && !!assignment.childForFieldName("right");
}

/** `self.x = ...` / `cls.x = ...` inside a `class_definition`, treated as a type member. */
export function isPythonInstanceAttributeDeclaration(node: SyntaxNodeLike): boolean {
  if (!isPythonReceiverAttributeAssignmentName(node)) return false;
  let current = node.parent;
  while (current) {
    if (current.type === "class_definition") return true;
    current = current.parent;
  }
  return false;
}

const PYTHON_GRAPH_IMPORT_QUERY = `
      (import_statement name: (dotted_name) @from) @stmt
      (import_statement name: (aliased_import name: (dotted_name) @from alias: (identifier) @alias)) @stmt
      (import_from_statement module_name: (dotted_name) @from (wildcard_import)* @wild) @stmt
      (import_from_statement (relative_import) @from (wildcard_import)* @wild) @stmt
      ;; tree-sitter-python's future_import_statement has no named node for the
      ;; \`__future__\` module; only the imported names are named children.
      (future_import_statement) @stmt
    `;

export const PYTHON_DEF: LanguageDefinition = {
  id: "python",
  extensions: [".py", ".pyi", ".pyw"],
  referenceBlockPriorities: {
    function_definition: 2,
    class_definition: 2,
    suite: 1,
  },
  rustEngineManifests: "python-project",
  identifierValidation: {
    reservedNames:
      /^\.?(?:False|None|True|and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield)$/,
    fixedNames: /^\.?__\w+__$/,
    discoveredTestNames: [
      { files: /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/, functions: /^test/, classes: /^Test/ },
      // Both runners collect `test` methods, and pytest also runs unittest fixtures.
      {
        files: /(?:^|\/)(?:test[^/]*|[^/]*_test)\.py$/,
        functions: /^(?:setUpModule|tearDownModule)$/,
        methods: /^(?:(?:setUp|tearDown)(?:Class)?$|asyncSetUp$|asyncTearDown$|runTest$|test)/,
      },
    ],
  },
  structure: {
    blocks: [
      {
        type: "class_definition",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "class",
        kind: "class",
      },
      {
        type: "function_definition",
        nameQuery: "name: (identifier) @chunk.name",
        captureId: "function",
        kind: "function",
      },

      // Docstrings - only capture top-level module docstrings as standalone chunks
      {
        type: "expression_statement",
        nameQuery: "(string) @chunk.docstring",
        isBlock: false,
        parentType: "module",
      },

      // Module-level assignments; an assignment in a class or function belongs to that declaration's chunk. A target
      // list binds its names and its starred name (`head, *tail = items`).
      {
        type: "expression_statement",
        nameQuery:
          "(assignment left: [(identifier) @chunk.name (pattern_list [(identifier) @chunk.name (list_splat_pattern (identifier) @chunk.name)]) (tuple_pattern [(identifier) @chunk.name (list_splat_pattern (identifier) @chunk.name)])])",
        captureId: "module_var",
        kind: "variable",
        parentType: "module",
      },
      {
        type: "type_alias_statement",
        nameQuery: "left: (type [(identifier) @chunk.name (generic_type (identifier) @chunk.name)])",
        captureId: "type",
        kind: "type",
      },

      // Imports
      { type: "import_statement", captureId: "imports", kind: "import" },
      { type: "import_from_statement", captureId: "imports", kind: "import" },
    ],
    splitPoints: [
      "if_statement",
      "for_statement",
      "while_statement",
      "try_statement",
      "with_statement",
      "match_statement",
    ],
    comments: ["comment"],
    // A decorated function or class chunks with its decorators.
    wrappers: [{ type: "decorated_definition", field: "definition" }],
  },
  graph: {
    imports: PYTHON_GRAPH_IMPORT_QUERY,
    exports: "",
    locals: "",
    importBindings: "",
  },
  nodeTypes: {
    identifier: ["identifier"],
    propertyIdentifier: ["identifier"],
    memberExpression: "attribute",
  },
  isDeclarationName: (node) => {
    const parent = node.parent;
    const t = parent?.type;
    if (
      t === "dotted_name" &&
      parent &&
      parent.namedChildren.length === 1 &&
      (parent.parent?.type === "keyword_pattern" || parent.parent?.type === "case_pattern")
    )
      return true;
    if (t === "as_pattern") return parent?.childForFieldName("alias") == null;
    if (t === "splat_pattern") return true;
    if (t === "named_expression") {
      return isNameFieldOnParent(node, ["named_expression"]) && !pythonTargetDirective(node);
    }
    if (t === "as_pattern_target" || t === "pattern_list" || t === "tuple_pattern" || isLoopStarredOrListTarget(node)) {
      return !pythonTargetDirective(node);
    }
    // `assignment` exposes the target via the `left` field; a bare-identifier
    // initializer (`x = y`) makes `y` a direct namedChild too, so field
    // identity is required to avoid classifying the right-hand read as a
    // declaration.
    if (isPythonReceiverAttributeAssignmentName(node)) return true;
    if (t === "assignment") {
      return parent?.childForFieldName("left")?.id === node.id && !pythonTargetDirective(node);
    }
    // `aliased_import` (`import foo as bar`) exposes the imported path via
    // `name` and the local binding via `alias`; only `alias` declares a name.
    if (t === "aliased_import") return parent?.childForFieldName("alias")?.id === node.id;
    if (isTypeAliasLeftName(node)) return true;
    return !!t && ["function_definition", "class_definition"].includes(t);
  },
  supportsCrossModuleSymbols: true,
  normalizeIdentifier: normalizePythonIdentifier,
};
registerLanguage(PYTHON_DEF);
