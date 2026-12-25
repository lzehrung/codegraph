import type { SyntaxNodeLike } from "../../languages/types.js";
import type { DeclaredReturnRules, ReceiverSyntaxRules } from "./types.js";

function calleeName(call: SyntaxNodeLike): SyntaxNodeLike | null {
  if (call.type !== "call_expression" || call.childForFieldName("type_arguments")) return null;
  for (let i = 0; ; i++) {
    const child = call.child(i);
    if (!child) break;
    if (child.type === "?.") return null;
  }
  const fn = call.childForFieldName("function");
  if (fn?.type === "identifier") return fn;
  if (fn?.type !== "member_expression") return null;
  for (
    let part: SyntaxNodeLike | null = fn;
    part?.type === "member_expression";
    part = part.childForFieldName("object")
  ) {
    if (part.childForFieldName("optional_chain")) return null;
  }
  return fn.childForFieldName("property");
}

const DECLARATION_TYPES: Readonly<Record<string, true>> = {
  function_declaration: true,
  function_signature: true,
  method_definition: true,
  method_signature: true,
};

function annotatedCallable(name: SyntaxNodeLike, callee: SyntaxNodeLike): SyntaxNodeLike | null {
  const declaration = name.parent;
  if (!declaration) return null;
  if (declaration.type === "variable_declarator") {
    // A directly bound arrow writes its own signature. An alias or a separately typed function value does not.
    if (declaration.parent?.childForFieldName("kind")?.type !== "const" || declaration.childForFieldName("type")) {
      return null;
    }
    const arrow = declaration.childForFieldName("value");
    return arrow?.type === "arrow_function" ? arrow : null;
  }
  if (!DECLARATION_TYPES[declaration.type]) return null;
  // A bare name cannot call a method, even if a missing export leaves a same-named declaration in the module.
  if (
    (declaration.type === "method_definition" || declaration.type === "method_signature") &&
    callee.type === "identifier"
  ) {
    return null;
  }
  for (let i = 0; ; i++) {
    const child = declaration.child(i);
    if (!child || child.startIndex >= name.startIndex) break;
    if (child.type === "get" || child.type === "set") return null;
  }
  return declaration;
}

const declaredReturn: DeclaredReturnRules = {
  binding(node) {
    // `using x = call()` declares x as a `const` declarator does, though the grammar reads it as an assignment.
    const usingDeclaration = node.type === "assignment_expression" && node.child(0)?.type === "using";
    if (node.type !== "variable_declarator" && !usingDeclaration) return null;
    const target = node.childForFieldName(usingDeclaration ? "left" : "name");
    if (target?.type !== "identifier") return null;
    const value = node.childForFieldName(usingDeclaration ? "right" : "value");
    const callee = value && calleeName(value);
    return callee ? { callee, target, position: 0, count: 1 } : null;
  },
  type(declarationName, result) {
    const declaration = annotatedCallable(declarationName, result.callee);
    if (!declaration || declaration.childForFieldName("type_parameters")) return null;
    const annotation = declaration.childForFieldName("return_type");
    return annotation?.namedChildren.find((node) => node.type !== "comment") ?? null;
  },
  nominalType(nominal) {
    if (nominal.type === "type_identifier") return { name: nominal };
    if (nominal.type !== "nested_type_identifier") return null;
    const qualifier = nominal.childForFieldName("module");
    const name = nominal.childForFieldName("name");
    return qualifier?.type === "identifier" && name?.type === "type_identifier" ? { qualifier, name } : null;
  },
  acceptsOwner(name) {
    return name.parent?.type === "interface_declaration";
  },
};

export const typescriptReceiverSyntax: ReceiverSyntaxRules = { declaredReturn };
