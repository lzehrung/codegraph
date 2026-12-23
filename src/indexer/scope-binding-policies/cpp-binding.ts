import { cppUsingQualifiedName } from "../../languages/definitions/cpp.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import type { Binding } from "../scope-types.js";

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

/** Where a type spelling can still read a value or call a constructor: `new T(...)`, `T{...}`, `C<N>`. */
const CPP_VALUE_CAPABLE_TYPE_OWNERS: Readonly<Record<string, true>> = {
  new_expression: true,
  compound_literal_expression: true,
  template_argument_list: true,
};

/**
 * Whether a name reads only types and namespaces, never a function, constructor or variable: a name before `::`, or a
 * type the grammar spells with `type_identifier`. The grammar also spells a name as a type where a declaration and an
 * expression look alike, so the lone parameter type of `T x(y);`, `T(args)` read as a function type, a template
 * argument, the type of `new T(...)` or `T{...}`, and a declaration without a declarator keep reading every binding.
 */
export function cppTypeOnlyName(node: SyntaxNodeLike): boolean {
  if (node.type === "namespace_identifier") return true;
  if (node.type !== "type_identifier") return false;
  let type = node;
  for (
    let parent = type.parent;
    (parent?.type === "qualified_identifier" || parent?.type === "template_type") &&
    parent.childForFieldName("name")?.id === type.id;
    parent = parent.parent
  ) {
    type = parent;
  }
  const owner = type.parent;
  if (!owner || owner.type === "qualified_identifier") return true;
  const declarator = owner.childForFieldName("declarator");
  // A name in a declarator declares that name; `T(args)` reads like a call.
  if (declarator?.id === type.id || declarator?.type === "abstract_function_declarator") return false;
  const declares =
    owner.type === "parameter_declaration" || owner.type === "declaration" || owner.type === "field_declaration";
  if (declares) {
    if (declarator?.type !== "init_declarator" || owner.parent?.type !== "labeled_statement") return !!declarator;
    // A recovered constructor head can leave `field(arg) {}` in a declaration after its colon.
    const head = owner.previousSibling;
    const recovered =
      head?.type === "ERROR" && head.child(0)?.type === "call_expression" && head.child(1)?.type === ":";
    return !recovered || declarator.childForFieldName("declarator")?.type !== "parenthesized_declarator";
  }
  const context = owner.type === "type_descriptor" && !declarator ? owner.parent : owner;
  const list = context?.type === "parameter_pack_expansion" ? context.parent : context;
  return !list || !CPP_VALUE_CAPABLE_TYPE_OWNERS[list.type];
}

/**
 * A written type or qualifier skips the variables, parameters and functions of its name. A using-declaration may name a
 * type, and so may a template parameter or concept that the grammar reads as a value (`template <Sortable T>`) and a
 * decorated forward declaration that it reads as an object (`class API W;`).
 */
export function cppTypeUseSkipsBinding(binding: Pick<Binding, "kind" | "node">, use: SyntaxNodeLike): boolean {
  const node = binding.node;
  const value = binding.kind === "local" || binding.kind === "param" || binding.kind === "function";
  if (!value || !node || cppUsingQualifiedName(node) || cppNamesTypeAsValue(node, binding.kind === "param"))
    return false;
  return cppTypeOnlyName(use);
}

function cppNamesTypeAsValue(node: SyntaxNodeLike, parameter: boolean): boolean {
  const parent = node.parent;
  if (parent?.type === "concept_definition") return true;
  // `class API W;` and, with an empty macro, `class API W {};` read as an object of an incomplete class type.
  const holder = parent?.type === "init_declarator" ? parent.parent : parent;
  const specifier = holder?.type === "declaration" ? holder.childForFieldName("type") : null;
  if (specifier && CPP_RECORD_SPECIFIERS[specifier.type] && !specifier.childForFieldName("body")) return true;
  let declaration = parameter ? parent : null;
  while (declaration && !declaration.type.endsWith("parameter_declaration")) declaration = declaration.parent;
  return declaration?.parent?.type === "template_parameter_list";
}

const CPP_RECORD_SPECIFIERS: Readonly<Record<string, true>> = {
  class_specifier: true,
  struct_specifier: true,
  union_specifier: true,
};

/** Whether a name follows `::` (`Box` in `ns::Box<T>` or `ns::Box<T>::value`): unqualified lookup never reaches it. */
export function cppNameAfterScope(node: SyntaxNodeLike): boolean {
  let part = node.parent?.type === "template_type" ? node.parent : node;
  const path = part.parent;
  if (path?.type === "qualified_identifier" && path.childForFieldName("scope")?.id === part.id) part = path;
  return part.parent?.type === "qualified_identifier" && part.parent.childForFieldName("name")?.id === part.id;
}

/** Whether a name calls a constructor: `T(args)`, `ns::T(args)`, `new T(...)`, `T{...}`, or a base initializer `: T(args)`. */
export function cppConstructorCallName(node: SyntaxNodeLike): boolean {
  let callee = node;
  for (
    let parent = callee.parent;
    (parent?.type === "qualified_identifier" ||
      parent?.type === "template_type" ||
      parent?.type === "template_function") &&
    parent.childForFieldName("name")?.id === callee.id;
    parent = parent.parent
  ) {
    callee = parent;
  }
  const owner = callee.parent;
  if (owner?.type === "call_expression") return owner.childForFieldName("function")?.id === callee.id;
  if (owner?.type === "field_initializer") return owner.namedChildren[0]?.id === callee.id;
  const constructs = owner?.type === "new_expression" || owner?.type === "compound_literal_expression";
  return constructs && owner.childForFieldName("type")?.id === callee.id;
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
