import type { SyntaxNodeLike } from "./types.js";

/** Receiver spellings before an extension's name: a type, a nullable type, or a parenthesized type. */
const EXTENSION_RECEIVER_TYPES: Readonly<Record<string, true>> = {
  user_type: true,
  nullable_type: true,
  parenthesized_type: true,
};

/** The receiver type before an extension or anonymous function's name/parameters. */
export function kotlinExtensionReceiverType(node: SyntaxNodeLike): SyntaxNodeLike | null {
  let name: SyntaxNodeLike | null | undefined;
  if (node.type === "function_declaration") name = node.childForFieldName("name");
  else if (node.type === "property_declaration") {
    name = node.namedChildren.find((child) => child.type === "variable_declaration");
  } else if (node.type === "anonymous_function") {
    name = node.namedChildren.find((child) => child.type === "function_value_parameters");
  } else return null;
  if (!name) return null;
  return (
    node.namedChildren.find((child) => child.startIndex < name.startIndex && EXTENSION_RECEIVER_TYPES[child.type]) ??
    null
  );
}

/** A class body ends the receiver scopes that sit between a call and its enclosing type's members. */
export function kotlinIsClassBody(node: SyntaxNodeLike | null): boolean {
  return node?.type === "class_body" || node?.type === "enum_class_body";
}

/** The lambdas between a use and the class body (or file) whose members it reaches, innermost first. */
export function kotlinEnclosingLambdas(node: SyntaxNodeLike): SyntaxNodeLike[] {
  const lambdas: SyntaxNodeLike[] = [];
  for (let current = node.parent; current; current = current.parent) {
    if (kotlinIsClassBody(current)) break;
    if (current.type === "lambda_literal") lambdas.push(current);
  }
  return lambdas;
}

/** Children of receiver-carrying declarations whose expressions run with that receiver in scope. */
const RECEIVER_SCOPE_PARTS: Readonly<Record<string, Readonly<Record<string, true>>>> = {
  function_declaration: { function_body: true, function_value_parameters: true },
  anonymous_function: { function_body: true },
  property_declaration: { getter: true, setter: true },
};

function extensionReceiverReaches(owner: SyntaxNodeLike, part: SyntaxNodeLike): boolean {
  if (!Object.hasOwn(RECEIVER_SCOPE_PARTS, owner.type)) return false;
  if (!RECEIVER_SCOPE_PARTS[owner.type]?.[part.type]) return false;
  return !!kotlinExtensionReceiverType(owner);
}

/** Lambdas and declared receiver scopes between a use and its enclosing class, innermost first. */
export function kotlinEnclosingReceiverScopes(node: SyntaxNodeLike): SyntaxNodeLike[] {
  const receivers: SyntaxNodeLike[] = [];
  let child = node;
  for (let current = node.parent; current; child = current, current = current.parent) {
    if (kotlinIsClassBody(current)) break;
    if (current.type === "lambda_literal") receivers.push(current);
    else if (extensionReceiverReaches(current, child)) receivers.push(current);
  }
  return receivers;
}

/** The primary constructor's parameter list, if the class declares one. */
export function kotlinPrimaryConstructorParameters(owner: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const primary = owner.namedChildren.find((child) => child.type === "primary_constructor");
  return primary?.namedChildren.find((child) => child.type === "class_parameters");
}

/** Every declared constructor's parameter list, primary then secondary. */
export function* kotlinConstructorParameterLists(owner: SyntaxNodeLike): Iterable<SyntaxNodeLike> {
  const primary = kotlinPrimaryConstructorParameters(owner);
  if (primary) yield primary;
  const body = owner.namedChildren.find((child) => child.type === "class_body");
  for (const member of body?.namedChildren ?? []) {
    if (member.type !== "secondary_constructor") continue;
    const list = member.namedChildren.find((child) => child.type === "function_value_parameters");
    if (list) yield list;
  }
}

/** A named argument has a direct `=` after its unfielded identifier, possibly with comments between. */
export function kotlinArgumentLabel(argument: SyntaxNodeLike): SyntaxNodeLike | null {
  if (argument.type !== "value_argument") return null;
  const name = argument.child(0);
  if (name?.type !== "identifier") return null;
  for (let index = 1; ; index++) {
    const child = argument.child(index);
    if (child?.type === "=") return name;
    if (child?.type !== "line_comment" && child?.type !== "block_comment") return null;
  }
}
