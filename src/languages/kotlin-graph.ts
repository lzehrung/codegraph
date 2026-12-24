import { isCommentNode } from "../util/ast.js";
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

/** The platform role of a declaration that belongs to a package, not a class or local scope. */
export function kotlinPlatformRole(declaration: SyntaxNodeLike): "expect" | "actual" | undefined {
  if (declaration.parent?.type !== "source_file") return undefined;
  const modifiers = declaration.namedChildren.find((child) => child.type === "modifiers");
  const role = modifiers?.namedChildren.find((child) => child.type === "platform_modifier")?.text;
  return role === "expect" || role === "actual" ? role : undefined;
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

/** Whether a primary-constructor parameter declares a property: `val` or `var` before its name. */
export function kotlinClassParameterIsProperty(parameter: SyntaxNodeLike): boolean {
  for (let index = 0; ; index += 1) {
    const child = parameter.child(index);
    if (!child || child.type === "identifier") return false;
    if (child.type === "val" || child.type === "var") return true;
  }
}

/** Class-body declarations whose code runs after construction, where a constructor parameter is out of scope. */
const KOTLIN_POST_CONSTRUCTION_TYPES: Readonly<Record<string, true>> = {
  function_declaration: true,
  getter: true,
  setter: true,
  secondary_constructor: true,
  class_declaration: true,
  object_declaration: true,
  companion_object: true,
};

/** Class-body declarations whose expressions run during construction: property initializers and `init` blocks. */
const KOTLIN_INITIALIZER_TYPES: Readonly<Record<string, true>> = {
  property_declaration: true,
  anonymous_initializer: true,
};

/**
 * Whether the primary-constructor parameter named at `declaration` is in scope at `use`. A parameter with `val` or
 * `var` is a property that every member reads. One without them declares no property: only its class header and the
 * property initializers and `init` blocks of its own class read it, never a function, accessor, or nested type.
 */
function kotlinConstructorParameterVisibleAt(parameter: SyntaxNodeLike, use: SyntaxNodeLike): boolean {
  const owner = parameter.parent?.parent?.parent;
  for (let current = use.parent; current; current = current.parent) {
    if (owner && current.startIndex === owner.startIndex && current.endIndex === owner.endIndex) return true;
    if (KOTLIN_POST_CONSTRUCTION_TYPES[current.type] || kotlinIsClassBody(current)) return false;
    if (!KOTLIN_INITIALIZER_TYPES[current.type] || !kotlinIsClassBody(current.parent)) continue;
    const initializedClass = current.parent?.parent;
    return !!owner && initializedClass?.startIndex === owner.startIndex && initializedClass.endIndex === owner.endIndex;
  }
  return false;
}

/** Kotlin header initializers read the enclosing binding before introducing their own name. */
function kotlinHeaderBindingVisibleAt(parent: SyntaxNodeLike | null, use: SyntaxNodeLike): boolean {
  if (parent?.type === "when_subject") return use.startIndex >= parent.endIndex;
  const loop = parent?.type === "multi_variable_declaration" ? parent.parent : parent;
  if (loop?.type !== "for_statement") return true;
  for (let index = 0; ; index += 1) {
    const child = loop.child(index);
    if (!child) return false;
    if (child.type === ")") return use.startIndex >= child.endIndex;
  }
}

/** Header bindings start after their input, and companion objects cannot read outer instance properties. */
export function kotlinBindingVisibleAt(declaration: SyntaxNodeLike, use: SyntaxNodeLike): boolean {
  const binding = declaration.parent;
  let owner: SyntaxNodeLike | null | undefined;
  if (binding?.type === "class_parameter") {
    if (!kotlinClassParameterIsProperty(binding)) return kotlinConstructorParameterVisibleAt(binding, use);
    owner = binding.parent?.parent?.parent;
  } else if (binding?.type === "variable_declaration") {
    const parent = binding.parent;
    if (parent?.type === "property_declaration") {
      if (kotlinIsClassBody(parent.parent)) owner = parent.parent?.parent;
    } else if (declaration.startIndex !== use.startIndex && !kotlinHeaderBindingVisibleAt(parent, use)) return false;
  }
  if (owner?.type !== "class_declaration") return true;
  for (let current = use.parent; current && current.id !== owner.id; current = current.parent) {
    if (current.type === "companion_object" && current.parent?.parent?.id === owner.id) return false;
  }
  return true;
}

/** A named argument has a direct `=` after its unfielded identifier, possibly with comments between. */
export function kotlinArgumentLabel(argument: SyntaxNodeLike): SyntaxNodeLike | null {
  if (argument.type !== "value_argument") return null;
  const name = argument.child(0);
  if (name?.type !== "identifier") return null;
  for (let index = 1; ; index++) {
    const child = argument.child(index);
    if (child?.type === "=") return name;
    if (!child || !isCommentNode(child)) return null;
  }
}
