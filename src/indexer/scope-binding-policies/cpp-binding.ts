import type { SyntaxNodeLike } from "../../languages/types.js";

/** A template argument names an existing type instead of declaring a new name. */
export function isCppTemplateArgumentName(node: SyntaxNodeLike): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "template_argument_list") return true;
  }
  return false;
}

/** A function or pointer's name is bound outside the scope of its own parameter list. */
export function cppDeclarationOutsidePrototype(name: SyntaxNodeLike, scope: SyntaxNodeLike): boolean {
  if (scope.type !== "function_declarator" && scope.type !== "abstract_function_declarator") return false;
  const parameters = scope.childForFieldName("parameters");
  return !!parameters && name.endIndex <= parameters.startIndex;
}

const CPP_USING_DIRECTIVE_NAME_TYPES: Record<string, true> = {
  identifier: true,
  namespace_identifier: true,
  type_identifier: true,
  qualified_identifier: true,
  nested_namespace_specifier: true,
};

const CPP_USING_DIRECTIVE_REJECT_SCOPES: Record<string, true> = {
  function_definition: true,
  lambda_expression: true,
  class_specifier: true,
  struct_specifier: true,
  union_specifier: true,
};

export function cppUsingDirectiveIsFileOrNamespaceScope(node: SyntaxNodeLike): boolean {
  let current: SyntaxNodeLike | null = node.parent;
  while (current) {
    if (CPP_USING_DIRECTIVE_REJECT_SCOPES[current.type]) return false;
    current = current.parent;
  }
  return true;
}

export function cppUsingDirectiveTarget(node: SyntaxNodeLike): SyntaxNodeLike | null {
  if (node.type !== "using_declaration") return null;
  let hasNamespaceKeyword = false;
  let target: SyntaxNodeLike | null = null;
  for (let index = 0; ; index += 1) {
    const child = node.child(index);
    if (!child) break;
    if (child.type === "namespace") hasNamespaceKeyword = true;
    else if (CPP_USING_DIRECTIVE_NAME_TYPES[child.type]) {
      if (!target || child.type === "qualified_identifier" || child.type === "nested_namespace_specifier") {
        target = child;
      }
    }
  }
  return hasNamespaceKeyword ? target : null;
}

/** Stops when the visitor accepts a file- or namespace-scope using-declaration. */
export function visitCppNamespaceUsingDeclarations(
  node: SyntaxNodeLike,
  visit: (declaration: SyntaxNodeLike) => boolean,
): boolean {
  if (CPP_USING_DIRECTIVE_REJECT_SCOPES[node.type]) return false;
  if (node.type === "using_declaration" && visit(node)) return true;
  for (const child of node.namedChildren) {
    if (visitCppNamespaceUsingDeclarations(child, visit)) return true;
  }
  return false;
}
