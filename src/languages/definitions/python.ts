import type { LanguageDefinition, SyntaxNodeLike } from "../types.js";
import { registerLanguage } from "../registry.js";
import { isNameFieldOnParent, nodeTypeIn } from "./shared.js";
import { PYTHON_COMPREHENSION_TYPES } from "../../util/python-comprehension.js";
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

// One match per statement so the native binding path that re-reads @stmt text
// does not duplicate. `@from` still sits on the path-bearing node.
const PYTHON_BINDING_QUERY = `
      (import_statement . (_) @from) @stmt
      (import_from_statement module_name: (dotted_name) @from) @stmt
      (import_from_statement (relative_import) @from) @stmt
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
  usesQueryDrivenLocals: true,
  rustEngineManifests: "python-project",
  isOnTrial: true,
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
    // The exact star list and the legacy exports query share the native extraction pass.
    exports: `
      ((identifier) @star_list_name (#eq? @star_list_name "__all__"))
      ;; __all__ = ["a", "b"] - simple list assignment
      (module (expression_statement (assignment left: (identifier) @left right: (list (string) @all_item)) @stmt))
      ;; __all__ = ("a", "b") - tuple assignment
      (module (expression_statement (assignment left: (identifier) @left right: (tuple (string) @all_item)) @stmt))
      ;; __all__ = ["a"] + ["b"] - concatenation (captures strings in both sides)
      (module (expression_statement (assignment left: (identifier) @left right: (binary_operator (list (string) @all_item))) @stmt))
      (module (expression_statement (assignment left: (identifier) @left right: (binary_operator right: (list (string) @all_item))) @stmt))
      ;; __all__.extend(["a"]) - extend pattern
      (module (expression_statement (call function: (attribute object: (identifier) @left attribute: (identifier) @method) arguments: (argument_list (list (string) @all_item)))) @stmt)
      ;; __all__.append("a") - append pattern
      (module (expression_statement (call function: (attribute object: (identifier) @left attribute: (identifier) @method) arguments: (argument_list (string) @all_item))) @stmt)
      ;; __all__ += ["a"] - augmented assignment
      (module (expression_statement (augmented_assignment left: (identifier) @left right: (list (string) @all_item)) @stmt))
      ;; An empty static list or tuple still defines an explicit export set.
      (module (expression_statement (assignment left: (identifier) @left right: [(list) (tuple)]) @stmt))
      (module (function_definition name: (identifier) @name))
      (module (class_definition name: (identifier) @name))
      (module (decorated_definition (function_definition name: (identifier) @name)))
      (module (decorated_definition (class_definition name: (identifier) @name)))
      (module (expression_statement (assignment left: (identifier) @name)))
      (module (expression_statement (assignment left: [(pattern_list [(identifier) @name (list_splat_pattern (identifier) @name)]) (tuple_pattern [(identifier) @name (list_splat_pattern (identifier) @name)]) (list_pattern [(identifier) @name (list_splat_pattern (identifier) @name)])])))
      (module (expression_statement (named_expression name: (identifier) @name)))
      (module (type_alias_statement left: (type [(identifier) @name (generic_type (identifier) @name)])))
      (class_definition body: (block (function_definition name: (identifier) @name)))
      (class_definition body: (block (class_definition name: (identifier) @name)))
      (class_definition body: (block (decorated_definition (function_definition name: (identifier) @name))))
      (class_definition body: (block (decorated_definition (class_definition name: (identifier) @name))))
      (class_definition body: (block (expression_statement (assignment left: (identifier) @name))))
      (class_definition body: (block (expression_statement (assignment left: [(pattern_list [(identifier) @name (list_splat_pattern (identifier) @name)]) (tuple_pattern [(identifier) @name (list_splat_pattern (identifier) @name)]) (list_pattern [(identifier) @name (list_splat_pattern (identifier) @name)])]))))
      (class_definition body: (block (expression_statement (named_expression name: (identifier) @name))))
      (class_definition body: (block (type_alias_statement left: (type [(identifier) @name (generic_type (identifier) @name)]))))
    `,
    locals: `
      (function_definition name: (identifier) @name)
      (class_definition name: (identifier) @name)
      (assignment left: (identifier) @name)
      ;; A loop variable: \`for item in rows\` and the \`for item in rows\` clause of a comprehension.
      (for_statement left: (identifier) @name)
      (for_in_clause left: (identifier) @name)
      ;; The names of a target list, at any depth: an assignment, a loop or a comprehension binds them all.
      (pattern_list [(identifier) @name (list_splat_pattern (identifier) @name)])
      (tuple_pattern [(identifier) @name (list_splat_pattern (identifier) @name)])
      (list_pattern [(identifier) @name (list_splat_pattern (identifier) @name)])
      ;; Instance / class attributes declared as \`self.x = ...\` or \`cls.x = ...\`.
      ((assignment
        left: (attribute object: (identifier) @receiver attribute: (identifier) @name)
        right: (_))
        (#eq? @receiver "self"))
      ((assignment
        left: (attribute object: (identifier) @receiver attribute: (identifier) @name)
        right: (_))
        (#eq? @receiver "cls"))
      (named_expression name: (identifier) @name)
      (type_alias_statement left: (type [(identifier) @name (generic_type (identifier) @name)]))
      ;; \`case Point(x=px, y=py):\` is case_pattern -> class_pattern ->
      ;; case_pattern -> keyword_pattern. The binding is the dotted_name child;
      ;; the left-hand attribute is a bare identifier and must not be captured.
      ;; Anchoring to the first and last (named) child restricts the match to a
      ;; single-segment dotted_name, so a qualified value like \`x=module.CONST\`
      ;; does not create locals for \`module\` or \`CONST\`.
      (keyword_pattern (dotted_name . (identifier) @name .))
      ;; A bare identifier in a case pattern is represented as a single-name
      ;; dotted_name inside a case_pattern. Nested tuple/list/or patterns
      ;; preserve this shape for each capture. The same anchor keeps a qualified
      ;; value pattern such as \`case module.CONST:\` from creating locals.
      (case_pattern (dotted_name . (identifier) @name .))
      ;; \`case value as alias:\` binds the direct identifier child as its alias.
      ;; \`except E as err\` / \`with ctx as handle\` put the binding in alias.
      (as_pattern !alias (identifier) @name)
      (as_pattern alias: (as_pattern_target (identifier) @name))
      ;; \`case [head, *tail]:\` binds the capture after the splat.
      (splat_pattern (identifier) @name)
    `,
    importBindings: PYTHON_BINDING_QUERY,
  },
  nodeTypes: {
    identifier: ["identifier"],
    propertyIdentifier: ["identifier"],
    memberExpression: "attribute",
  },
  classifyDefinition: (n) => {
    const t = n.parent?.type;
    if (t === "function_definition") return "function";
    if (t === "class_definition") return "class";
    if (isTypeAliasLeftName(n)) return "type";
    return "variable";
  },
  scopeDeclarationNames: (node) => {
    const parentType = node.parent?.type;
    return (
      parentType === "case_pattern" ||
      parentType === "as_pattern" ||
      parentType === "as_pattern_target" ||
      parentType === "splat_pattern" ||
      parentType === "dotted_name" ||
      parentType === "named_expression" ||
      parentType === "pattern_list" ||
      parentType === "tuple_pattern" ||
      parentType === "type" ||
      parentType === "generic_type" ||
      isLoopStarredOrListTarget(node)
    );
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
  createsBlockScope: nodeTypeIn(["module", "block"]),
  // A comprehension binds its loop variables in a scope of its own, as a nested function does.
  createsFunctionScope: nodeTypeIn(["function_definition", "lambda", ...PYTHON_COMPREHENSION_TYPES]),
  supportsCrossModuleSymbols: true,
  // A function body and a class body are both `block`, so only the function form blocks exports.
  exportScopeBlockers: ["function_definition>block"],
  normalizeIdentifier: normalizePythonIdentifier,
};
registerLanguage(PYTHON_DEF);
