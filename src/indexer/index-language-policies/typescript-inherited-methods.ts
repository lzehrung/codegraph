import type { SyntaxNodeLike } from "../../languages/types.js";
import type { InheritedMethodSyntax, ObjectTypeContext } from "../inherited-method-facts.js";

const CALLABLE_BOUNDARIES: Readonly<Record<string, true>> = {
  arrow_function: true,
  function_declaration: true,
  function_expression: true,
  generator_function: true,
  generator_function_declaration: true,
  method_definition: true,
};

function parameterType(declaration: SyntaxNodeLike, position: number): SyntaxNodeLike | undefined {
  const parameters = declaration.childForFieldName("parameters");
  if (!parameters) return undefined;
  for (const parameter of parameters.namedChildren) {
    if (parameter.type === "comment") continue;
    if (parameter.childForFieldName("pattern")?.type === "this") continue;
    if (parameter.childForFieldName("pattern")?.type === "rest_pattern") return undefined;
    if (position-- === 0) return parameter.childForFieldName("type") ?? undefined;
  }
  return undefined;
}

function argumentType(argument: SyntaxNodeLike, list: SyntaxNodeLike): ObjectTypeContext | undefined {
  const call = list.parent;
  if (call?.type !== "call_expression") return undefined;
  let callee = call.childForFieldName("function");
  while (callee?.type === "parenthesized_expression") {
    callee = callee.namedChildren.find((child) => child.type !== "comment") ?? null;
  }
  if (!callee) return undefined;
  let position = 0;
  for (const sibling of list.namedChildren) {
    if (sibling.id === argument.id) {
      if (callee.type === "identifier") return { callee, position };
      if (callee.type === "arrow_function" || callee.type === "function_expression")
        return parameterType(callee, position);
      return undefined;
    }
    if (sibling.type === "spread_element") return undefined;
    if (sibling.type !== "comment") position += 1;
  }
  return undefined;
}

/** Only explicit, local annotations; do not infer a contextual type from an expression. */
function objectType(object: SyntaxNodeLike): ObjectTypeContext | undefined {
  let expression = object;
  while (expression.parent?.type === "parenthesized_expression") expression = expression.parent;
  const context = expression.parent;
  if (!context) return undefined;
  switch (context.type) {
    case "variable_declarator":
    case "public_field_definition":
      if (context.childForFieldName("value")?.id === expression.id)
        return context.childForFieldName("type") ?? undefined;
      break;
    case "satisfies_expression":
    case "as_expression": {
      const parts = context.namedChildren.filter((child) => child.type !== "comment");
      if (parts[0]?.id === expression.id) return parts[1];
      break;
    }
    case "arrow_function":
      if (context.childForFieldName("body")?.id === expression.id)
        return context.childForFieldName("return_type") ?? undefined;
      break;
    case "return_statement":
      for (let ancestor = context.parent; ancestor; ancestor = ancestor.parent) {
        if (CALLABLE_BOUNDARIES[ancestor.type]) return ancestor.childForFieldName("return_type") ?? undefined;
      }
      break;
    case "arguments":
      return argumentType(expression, context);
  }
  return undefined;
}

/** The ordinary export table does not include directly exported default interfaces. */
function isDirectDefaultExport(node: SyntaxNodeLike): boolean {
  if (node.type !== "interface_declaration") return false;
  const statement = node.parent;
  if (statement?.type !== "export_statement" || statement.parent?.type !== "program") return false;
  let token = node.previousSibling;
  while (token?.type === "comment") token = token.previousSibling;
  return token?.type === "default";
}

export const typescriptInheritedMethodSyntax: InheritedMethodSyntax = {
  owners: new Set([
    "class_declaration",
    "abstract_class_declaration",
    "interface_declaration",
    "type_alias_declaration",
  ]),
  methods: {
    method_definition: true,
    method_signature: true,
    abstract_method_signature: true,
    public_field_definition: true,
    property_signature: true,
  },
  bodies: { class_body: true, interface_body: true, object_type: true, object: true },
  objectBody: "object",
  heritageWrapper: "class_heritage",
  isDirectDefaultExport,
  objectType,
  parameterType,
};
