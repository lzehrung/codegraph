import type { LanguageSupport } from "../../languages.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { fieldIncludesNode } from "../../util/ast.js";
import type { CallResultBinding } from "../../graphs/symbol-graph-detailed/receiver-types.js";
import { goRangeBinding } from "../scope-binding-policies/go-binding.js";
import type { DeclaredReturnRules, ReceiverSyntaxContext, ReceiverSyntaxDeps, ReceiverSyntaxRules } from "./types.js";

function bindingNames(node: SyntaxNodeLike): SyntaxNodeLike[] {
  if (node.type === "var_spec") {
    return node.namedChildren.filter((child) => fieldIncludesNode(node, "name", child));
  }
  return node.childForFieldName("left")?.namedChildren.filter((child) => child.type === "identifier") ?? [];
}

function receiverPosition(targets: readonly SyntaxNodeLike[], receiverName: string, sup: LanguageSupport): number {
  const normalized = sup.normalizeIdentifier(receiverName);
  return targets.findIndex(
    (target) =>
      target.type === "identifier" && target.text !== "_" && sup.normalizeIdentifier(target.text) === normalized,
  );
}

function goInitializerBinding(parent: SyntaxNodeLike): SyntaxNodeLike {
  return parent.type === "expression_list" ? (parent.parent ?? parent) : parent;
}

function goInitializer(node: SyntaxNodeLike, position: number, targets: number): SyntaxNodeLike | undefined {
  if (position < 0) return;
  const values = node.childForFieldName(node.type === "var_spec" ? "value" : "right");
  if (!values) return;
  let value: SyntaxNodeLike | undefined;
  let count = 0;
  for (const child of values.namedChildren) {
    if (child.type === "comment") continue;
    if (count === position) value = child;
    count++;
  }
  return count === targets ? value : undefined;
}

function construction(
  node: SyntaxNodeLike,
  receiverName: string,
  source: string,
  sup: LanguageSupport,
  syntax: ReceiverSyntaxContext,
  deps: ReceiverSyntaxDeps,
): SyntaxNodeLike | null {
  if (node.type === "assignment_statement") {
    const first = node.childForFieldName("left")?.namedChildren[0];
    if (!first || sup.normalizeIdentifier(first.text) !== sup.normalizeIdentifier(receiverName)) return null;
    const value = node.childForFieldName("right")?.namedChildren[0];
    return value ? deps.constructionTypeName(value, source, sup, syntax) : null;
  }
  const names = bindingNames(node);
  const value = goInitializer(node, receiverPosition(names, receiverName, sup), names.length);
  return value ? deps.constructionTypeName(value, source, sup, syntax) : null;
}

function resultBinding(node: SyntaxNodeLike, receiverName: string, sup: LanguageSupport): CallResultBinding | null {
  const assignment = node.type === "assignment_statement";
  const spec = node.type === "var_spec";
  if (!assignment && !spec && node.type !== "short_var_declaration") return null;
  if (assignment && node.childForFieldName("operator")?.type !== "=") return null;
  const values = node.childForFieldName(spec ? "value" : "right");
  if (!values) return null;
  const targets = spec
    ? bindingNames(node)
    : node.childForFieldName("left")?.namedChildren.filter((child) => child.type !== "comment");
  if (!targets) return null;
  const position = receiverPosition(targets, receiverName, sup);
  const target = targets[position];
  if (!target) return null;
  const expressions = values.namedChildren.filter((child) => child.type !== "comment");
  const soleCall = expressions.length === 1;
  if (!soleCall && expressions.length !== targets.length) return null;
  const expression = expressions[soleCall ? 0 : position];
  if (expression?.type !== "call_expression") return null;
  const fn = expression.childForFieldName("function");
  // A field chain can now name the method, but it is not existing call-result evidence.
  if (fn?.childForFieldName("operand")?.type === "selector_expression") return null;
  const callee = fn?.type === "identifier" ? fn : fn?.childForFieldName("field");
  if (!callee) return null;
  return {
    callee,
    target,
    position: soleCall ? position : 0,
    count: soleCall ? targets.length : 1,
    ...(assignment ? { assignment: true } : {}),
  };
}

/** Results count each written name in a grouped declaration, or one for a nameless declaration. */
function goResultType(list: SyntaxNodeLike, { position, count }: CallResultBinding): SyntaxNodeLike | null {
  let slots = 0;
  let type: SyntaxNodeLike | null = null;
  for (const entry of list.namedChildren) {
    if (entry.type === "comment") continue;
    if (entry.type !== "parameter_declaration") return null;
    let names = 0;
    for (const child of entry.namedChildren) {
      if (fieldIncludesNode(entry, "name", child)) names++;
    }
    const end = slots + Math.max(names, 1);
    if (position >= slots && position < end) type = entry.childForFieldName("type");
    slots = end;
  }
  return slots === count ? type : null;
}

export function goWrittenType(name: SyntaxNodeLike): SyntaxNodeLike | null | undefined {
  if (goRangeBinding(name)) return name;
  const parent = name.parent;
  if (
    name.type === "type_identifier" &&
    parent?.type === "qualified_type" &&
    parent.parent?.type === "field_declaration"
  )
    return parent;
  switch (parent?.type) {
    case "field_declaration":
    case "parameter_declaration":
      return parent.childForFieldName("type");
    case "var_spec":
      return parent.childForFieldName("type") ?? undefined;
    case "variadic_parameter_declaration":
      return null;
    default:
      return undefined;
  }
}

/** Inline bodies are owners themselves, not nominal type names. */
export function goValueMemberBody(name: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const written = goWrittenType(name);
  if (written?.type === "struct_type" || written?.type === "interface_type") return written;
  if (written !== undefined || !name.parent) return;
  const declaration = goInitializerBinding(name.parent);
  const names = bindingNames(declaration);
  let value = goInitializer(
    declaration,
    names.findIndex((candidate) => candidate.id === name.id),
    names.length,
  );
  if (value?.type === "unary_expression" && value.childForFieldName("operator")?.type === "&") {
    value = value.childForFieldName("operand") ?? undefined;
  }
  const body = value?.type === "composite_literal" && value.childForFieldName("type");
  return body && body.type === "struct_type" ? body : undefined;
}

type GoNominalReceiver = { name: SyntaxNodeLike; qualifier?: SyntaxNodeLike; pointer?: true };

export function goNominalReceiverType(type: SyntaxNodeLike, allowGenerics = false): GoNominalReceiver | null {
  const pointer = type.type === "pointer_type";
  let nominal = pointer ? type.namedChildren.find((child) => child.type !== "comment") : type;
  if (allowGenerics && nominal?.type === "generic_type") {
    nominal = nominal.childForFieldName("type") ?? undefined;
    if (nominal?.type !== "type_identifier") return null;
  }
  const name = nominal?.type === "qualified_type" ? nominal.childForFieldName("name") : nominal;
  if (name?.type !== "type_identifier") return null;
  const qualifier = nominal?.childForFieldName("package");
  return { name, ...(qualifier ? { qualifier } : {}), ...(pointer ? { pointer: true } : {}) };
}

export function acceptsGoNominalReceiver(declaration: SyntaxNodeLike | null, pointer: boolean): boolean {
  return (
    declaration?.type === "type_spec" && (!pointer || declaration.childForFieldName("type")?.type !== "interface_type")
  );
}

const goDeclaredReturn: DeclaredReturnRules = {
  binding: resultBinding,
  type(nameNode, result) {
    const declaration = nameNode.parent;
    if (
      declaration?.type !== "function_declaration" &&
      declaration?.type !== "method_declaration" &&
      declaration?.type !== "method_elem"
    ) {
      return null;
    }
    if (nameNode.startIndex !== declaration.childForFieldName("name")?.startIndex) return null;
    if (declaration.childForFieldName("type_parameters")) return null;
    const written = declaration.childForFieldName("result");
    if (!written) return null;
    const single = result.count === 1 ? written : null;
    return written.type === "parameter_list" ? goResultType(written, result) : single;
  },
  nominalType: goNominalReceiverType,
  acceptsOwner: (name, pointer) => acceptsGoNominalReceiver(name.parent, pointer),
};

const PARALLEL_BINDING = { names: bindingNames, construction };
export const goReceiverSyntax: ReceiverSyntaxRules = {
  initializerBinding: goInitializerBinding,
  writtenType: goWrittenType,
  declaredReturn: goDeclaredReturn,
  parallelBindings: {
    short_var_declaration: PARALLEL_BINDING,
    var_spec: PARALLEL_BINDING,
    assignment_statement: { ...PARALLEL_BINDING, assignment: true },
  },
};
