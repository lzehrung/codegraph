import type { LanguageSupport } from "../../languages.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { fieldIncludesNode, sliceText } from "../../util/ast.js";
import type { CallResultBinding } from "../../graphs/symbol-graph-detailed/receiver-types.js";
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

function construction(
  node: SyntaxNodeLike,
  receiverName: string,
  source: string,
  sup: LanguageSupport,
  syntax: ReceiverSyntaxContext,
  deps: ReceiverSyntaxDeps,
): SyntaxNodeLike | null {
  if (node.type === "short_var_declaration") {
    const left = node.childForFieldName("left");
    const right = node.childForFieldName("right");
    if (!left || !right) return null;
    const names = (left.namedChildren ?? []).filter((child) => child.type === "identifier");
    const values = right.namedChildren ?? [];
    const index = names.findIndex((name) => sliceText(name, source) === receiverName);
    if (index < 0) return null;
    const value = values[index] ?? null;
    return value ? deps.constructionTypeName(value, source, sup, syntax) : null;
  }
  if (node.type === "assignment_statement") {
    const first = node.childForFieldName("left")?.namedChildren[0];
    if (!first || sup.normalizeIdentifier(first.text) !== sup.normalizeIdentifier(receiverName)) return null;
    const value = node.childForFieldName("right")?.namedChildren[0];
    return value ? deps.constructionTypeName(value, source, sup, syntax) : null;
  }
  if (node.type !== "var_spec") return null;
  const values = node.childForFieldName("value");
  if (values) {
    const targets = bindingNames(node);
    const position = receiverPosition(targets, receiverName, sup);
    let value: SyntaxNodeLike | undefined;
    let count = 0;
    for (const child of values.namedChildren) {
      if (child.type === "comment") continue;
      if (count === position) value = child;
      count++;
    }
    if (value && count === targets.length) return deps.constructionTypeName(value, source, sup, syntax);
  }
  const typeNode = node.childForFieldName("type");
  return typeNode ? deps.unwrapNamedType(typeNode, sup) : null;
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
  nominalType(type) {
    const pointer = type.type === "pointer_type";
    const nominal = pointer ? type.namedChildren.find((child) => child.type !== "comment") : type;
    const name = nominal?.type === "qualified_type" ? nominal.childForFieldName("name") : nominal;
    if (name?.type !== "type_identifier") return null;
    const qualifier = nominal?.childForFieldName("package");
    return { name, ...(qualifier ? { qualifier } : {}), ...(pointer ? { pointer: true } : {}) };
  },
  acceptsOwner(name, pointer) {
    const declaration = name.parent;
    if (declaration?.type !== "type_spec") return false;
    return !pointer || declaration.childForFieldName("type")?.type !== "interface_type";
  },
};

const PARALLEL_BINDING = { names: bindingNames, construction };
export const goReceiverSyntax: ReceiverSyntaxRules = {
  declaredReturn: goDeclaredReturn,
  parallelBindings: {
    short_var_declaration: PARALLEL_BINDING,
    var_spec: PARALLEL_BINDING,
    assignment_statement: { ...PARALLEL_BINDING, assignment: true },
  },
};
