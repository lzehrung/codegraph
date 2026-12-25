import type { SyntaxNodeLike } from "../../languages/types.js";

function firstExpression(node: SyntaxNodeLike): SyntaxNodeLike | undefined {
  return node.namedChildren.find((child) => child.type !== "comment");
}

/**
 * The names `using x = v` and `await using x = v` declare. The TypeScript grammar reads them as assignments whose
 * first token is `using`; further declarators of the statement are the later assignments of its sequence.
 */
function usingDeclarationNames(expression: SyntaxNodeLike | null | undefined): SyntaxNodeLike[] | undefined {
  if (!expression) return undefined;
  const sequence = expression.type === "sequence_expression";
  const declarators = sequence ? expression.namedChildren : [expression];
  const head = sequence ? firstExpression(expression) : expression;
  const first = head?.type === "await_expression" ? firstExpression(head) : head;
  if (first?.type !== "assignment_expression" || first.child(0)?.type !== "using") return undefined;
  const names: SyntaxNodeLike[] = [];
  for (const declarator of declarators) {
    const assignment = declarator === head ? first : declarator;
    const name = assignment.type === "assignment_expression" ? assignment.childForFieldName("left") : null;
    if (name?.type === "identifier") names.push(name);
  }
  return names;
}

/**
 * The patterns an ECMAScript statement declares. A `catch` parameter and the left side of a `for` header that carries a
 * declaration keyword (`for (const x of xs)`) belong to the statement's own scope. `for (var x of xs)` declares in the
 * enclosing function, so only the hoisting pass asks for it. A header without a keyword (`for (x of xs)`,
 * `for ([x] of xs)`) assigns existing bindings and declares nothing. A `using` statement or `for` initializer declares
 * in the scope that holds it.
 */
export function ecmaScriptStatementDeclarations(
  node: SyntaxNodeLike,
  hoisting: boolean,
): readonly SyntaxNodeLike[] | undefined {
  if (node.type === "expression_statement" || node.type === "for_statement") {
    if (hoisting) return undefined;
    const expression = node.type === "for_statement" ? node.childForFieldName("initializer") : firstExpression(node);
    return usingDeclarationNames(expression);
  }
  let pattern: SyntaxNodeLike | null;
  if (node.type === "catch_clause") {
    if (hoisting) return undefined;
    pattern = node.childForFieldName("parameter");
  } else if (node.type === "for_in_statement") {
    const keyword = node.childForFieldName("kind");
    if (!keyword || (keyword.type === "var") !== hoisting) return undefined;
    pattern = node.childForFieldName("left");
  } else {
    return undefined;
  }
  // A pattern the grammar recovered as an empty node names nothing.
  return pattern && pattern.startIndex !== pattern.endIndex ? [pattern] : undefined;
}

/**
 * The JavaScript grammar reads `using`, a newline, and `x = v` as a declaration, where the language reads two
 * statements. Such a declaration declares nothing. A later declarator can stand on a line of its own.
 */
export function ecmaScriptDeclaratorNames(declarator: SyntaxNodeLike): readonly SyntaxNodeLike[] | undefined {
  const declaration = declarator.parent;
  if (declaration?.type !== "using_declaration") return undefined;
  const keyword = declaration.child(declaration.child(0)?.type === "await" ? 1 : 0);
  const first = declaration.namedChildren.find((child) => child.type === "variable_declarator");
  return keyword && first && keyword.startPosition.row !== first.startPosition.row ? [] : undefined;
}
