import type { SyntaxNodeLike } from "../../languages/types.js";

/**
 * The patterns an ECMAScript statement declares. A `catch` parameter and the left side of a `for` header that carries a
 * declaration keyword (`for (const x of xs)`) belong to the statement's own scope. `for (var x of xs)` declares in the
 * enclosing function, so only the hoisting pass asks for it. A header without a keyword (`for (x of xs)`,
 * `for ([x] of xs)`) assigns existing bindings and declares nothing.
 */
export function ecmaScriptStatementDeclarations(
  node: SyntaxNodeLike,
  hoisting: boolean,
): readonly SyntaxNodeLike[] | undefined {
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
