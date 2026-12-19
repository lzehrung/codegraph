import type { LanguageSupport } from "../languages.js";
import type { SyntaxNodeLike } from "../languages/types.js";
import { sliceText } from "../util/ast.js";
import { normalizePythonIdentifier } from "../util/python-targets.js";

/** Type-parameter list nodes across the TypeScript, Java, Rust, Swift, C#, Kotlin, Go, and C++ grammars. */
const TYPE_PARAMETER_LIST_TYPES: Readonly<Record<string, true>> = {
  type_parameters: true,
  type_parameter_list: true,
  template_parameter_list: true,
};

const NAME_NODE_TYPES: Readonly<Record<string, true>> = {
  identifier: true,
  type_identifier: true,
};

function isNameNode(node: SyntaxNodeLike): boolean {
  return !!NAME_NODE_TYPES[node.type];
}

/** Generic parameter names: Go `[K, V I]` declares two; C++ also has template value parameters. */
export function declaredNameNodes(parameter: SyntaxNodeLike): SyntaxNodeLike[] {
  if (parameter.type === "template_template_parameter_declaration") {
    return parameter.namedChildren
      .filter((child) => child.type === "type_parameter_declaration")
      .flatMap((child) => declaredNameNodes(child));
  }
  if (parameter.type === "type_parameter_declaration") return parameter.namedChildren.filter(isNameNode);
  const declarator = parameter.childForFieldName("declarator");
  if (declarator) {
    let current: SyntaxNodeLike | null = declarator;
    while (current) {
      if (isNameNode(current)) return [current];
      current = current.childForFieldName("declarator") ?? current.namedChildren[0] ?? null;
    }
    return [];
  }
  if (
    parameter.type === "parameter_declaration" ||
    parameter.type === "optional_parameter_declaration" ||
    parameter.type === "variadic_parameter_declaration"
  ) {
    return [];
  }
  const name = parameter.namedChildren.find(isNameNode) ?? parameter.childForFieldName("name");
  if (!name) return [];
  const holder = varianceRecoveryHolder(parameter, name);
  if (!holder) return [name];
  // The real name is the last word the recovery node holds: `in out T` holds both `out` and `T`.
  const realName = holder.namedChildren.filter(isNameNode).at(-1);
  return realName ? [realName] : [];
}

/**
 * The pinned TypeScript grammar has no variance modifiers: `in T` parses as a parameter named `in`, and the ERROR node
 * that follows holds the real name `T`, inside the parameter when a constraint or default follows and after it
 * otherwise. A parameter that is really named `out` has no such node.
 */
function varianceRecoveryHolder(parameter: SyntaxNodeLike, name: SyntaxNodeLike): SyntaxNodeLike | null {
  // `in` and `out` are two and three characters, so most names are told apart without reading their text.
  const length = name.endIndex - name.startIndex;
  if (length !== 2 && length !== 3) return null;
  const word = name.text;
  if (word !== "in" && word !== "out") return null;
  const inside = parameter.namedChildren.find((child) => child.type === "ERROR");
  if (inside) return inside;
  const siblings = parameter.parent?.namedChildren ?? [];
  const position = siblings.findIndex((sibling) => sibling.startIndex === parameter.startIndex);
  const next = position >= 0 ? siblings[position + 1] : undefined;
  return next?.type === "ERROR" ? next : null;
}

/** Whether `node` is the real name a recovered variance keyword leaves in an ERROR node of a type-parameter list. */
export function isRecoveredTypeParameterName(node: SyntaxNodeLike, typeParameterTypes: ReadonlySet<string>): boolean {
  const holder = node.parent;
  if (holder?.type !== "ERROR") return false;
  const inside = holder.parent;
  const owner = inside && typeParameterTypes.has(inside.type) ? inside : holder.previousNamedSibling;
  if (!owner || !typeParameterTypes.has(owner.type)) return false;
  return declaredNameNodes(owner).some(
    (candidate) => candidate.startIndex === node.startIndex && candidate.endIndex === node.endIndex,
  );
}

/** Go receiver type parameters: the type arguments of `func (b Box[T]) M()` declare `T`. */
export function goReceiverNameNodes(method: SyntaxNodeLike): SyntaxNodeLike[] | undefined {
  if (method.type !== "method_declaration") return undefined;
  const receiver = method.childForFieldName("receiver");
  const parameter = receiver?.namedChildren.find((child) => child.type === "parameter_declaration");
  let type = parameter?.childForFieldName("type") ?? null;
  while (type && (type.type === "pointer_type" || type.type === "parenthesized_type")) {
    type = type.namedChildren[0] ?? null;
  }
  if (type?.type !== "generic_type") return undefined;
  const argumentList = type.namedChildren.find((child) => child.type === "type_arguments");
  if (!argumentList) return undefined;
  let names: SyntaxNodeLike[] | undefined;
  for (const element of argumentList.namedChildren) {
    const name = element.type === "type_elem" ? element.namedChildren[0] : element;
    if (name?.type === "type_identifier") (names ??= []).push(name);
  }
  return names;
}

/** Python PEP 695 `[T, T: I, *Ts, **P]`: the list is one `type_parameter` node whose `type` children name the parameters. */
function pythonListEntryName(entry: SyntaxNodeLike): SyntaxNodeLike | undefined {
  let name: SyntaxNodeLike | undefined = entry.namedChildren[0];
  if (name?.type === "constrained_type") name = name.namedChildren[0]?.namedChildren[0];
  else if (name?.type === "splat_type") name = name.namedChildren[0];
  return name?.type === "identifier" ? name : undefined;
}

const PYTHON_HEADER_TYPE_WRAPPERS: Readonly<Record<string, true>> = {
  type: true,
  type_parameter: true,
  generic_type: true,
  constrained_type: true,
  splat_type: true,
  typed_parameter: true,
  typed_default_parameter: true,
  parameters: true,
};

/** Skip a type parameter's declaration and bare type names in its header or alias, without opening a scope for it. */
export function pythonTypeParameterInHeader(node: SyntaxNodeLike): boolean {
  let owner = node.parent;
  if (owner?.type !== "type" && owner?.type !== "splat_type") return false;
  while (owner && PYTHON_HEADER_TYPE_WRAPPERS[owner.type]) owner = owner.parent;

  let list: SyntaxNodeLike | null | undefined;
  if (owner?.type === "class_definition" || owner?.type === "function_definition") {
    list = owner.childForFieldName("type_parameters");
  } else if (owner?.type === "type_alias_statement") {
    const declaration = owner.childForFieldName("left")?.namedChildren[0];
    if (declaration?.type === "generic_type") {
      list = declaration.namedChildren.find((child) => child.type === "type_parameter");
    }
  }
  if (list?.type !== "type_parameter") return false;
  const name = normalizePythonIdentifier(node.text);
  return list.namedChildren.some((entry) => {
    if (entry.type !== "type") return false;
    const declared = pythonListEntryName(entry);
    return !!declared && normalizePythonIdentifier(declared.text) === name;
  });
}

function isPythonTypeParameterList(node: SyntaxNodeLike): boolean {
  return node.type === "type_parameter" && node.namedChildren.every((child) => child.type === "type");
}

/** Name nodes of the type parameters `declaration` itself declares. */
function declarationNameNodes(declaration: SyntaxNodeLike, use: SyntaxNodeLike): SyntaxNodeLike[] {
  const names: SyntaxNodeLike[] = [];
  for (const child of declaration.namedChildren) {
    // A declaration's parameter list precedes everything inside it, so later siblings cannot hold it.
    if (child.startIndex > use.startIndex) break;
    if (isPythonTypeParameterList(child)) {
      for (const entry of child.namedChildren) {
        const name = pythonListEntryName(entry);
        if (name) names.push(name);
      }
      continue;
    }
    if (!TYPE_PARAMETER_LIST_TYPES[child.type]) continue;
    for (const parameter of child.namedChildren) names.push(...declaredNameNodes(parameter));
  }
  if (declaration.type === "method_declaration") {
    const receiverParameters = goReceiverNameNodes(declaration);
    if (receiverParameters) names.push(...receiverParameters);
  }
  return names;
}

/**
 * Generic type parameters visible at `node`: those declared by the enclosing declarations (function, method, type,
 * `template`). A type parameter is a type variable, never a nominal type, whatever a same-named class declares.
 */
export function typeParameterNamesInScope(node: SyntaxNodeLike, source: string): Set<string> {
  const names = new Set<string>();
  for (let current: SyntaxNodeLike | null = node; current?.parent; current = current.parent) {
    for (const name of declarationNameNodes(current, node)) names.add(sliceText(name, source));
  }
  return names;
}

/** Whether `name` at `node` is a generic type parameter of an enclosing declaration. */
export function bindsTypeParameter(
  name: string,
  node: SyntaxNodeLike,
  source: string,
  support: LanguageSupport,
): boolean {
  const normalized = support.normalizeIdentifier(name);
  for (let current: SyntaxNodeLike | null = node; current?.parent; current = current.parent) {
    for (const declared of declarationNameNodes(current, node)) {
      if (support.normalizeIdentifier(sliceText(declared, source)) === normalized) return true;
    }
  }
  return false;
}

/** A Kotlin type parameter's one declared upper bound, never an intersection or an inferred constraint. */
export function kotlinSingleUpperBound(
  node: SyntaxNodeLike,
  source: string,
  support: LanguageSupport,
): SyntaxNodeLike | null {
  const name = support.normalizeIdentifier(sliceText(node, source));
  for (let owner: SyntaxNodeLike | null = node; owner?.parent; owner = owner.parent) {
    for (const declared of declarationNameNodes(owner, node)) {
      if (support.normalizeIdentifier(sliceText(declared, source)) !== name) continue;
      const parameter = declared.parent;
      if (parameter?.type !== "type_parameter") return null;
      let bound = parameter.namedChildren.find((child) => child.type === "user_type") ?? null;
      const constraints = owner.namedChildren.find((child) => child.type === "type_constraints");
      for (const constraint of constraints?.namedChildren ?? []) {
        const constrained = constraint.namedChildren.find((child) => child.type === "identifier");
        if (!constrained || support.normalizeIdentifier(sliceText(constrained, source)) !== name) continue;
        if (bound) return null;
        bound = constraint.namedChildren.find((child) => child.type === "user_type") ?? null;
        if (!bound) return null;
      }
      return bound;
    }
  }
  return null;
}
