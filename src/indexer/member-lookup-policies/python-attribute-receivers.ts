import type { LanguageSupport } from "../../languages.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../../languages/types.js";
import { collectMemberAccessChain } from "../../util/member-access.js";
import { fileIdentityKey } from "../../util/paths.js";
import { recordSyntaxRead } from "../dependency-recorder.js";
import { classSuite, declarationSuite } from "../name-lookup-policies/python-annotation-syntax.js";
import type { PositionedNameResolver } from "../name-resolution-types.js";
import { definitionIdentityKey } from "../reference-context.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import type { ScopeIndex } from "../scope-types.js";
import { RECEIVER_HIERARCHY_DEPTH } from "../shared.js";
import { bindsTypeParameter } from "../type-parameters.js";
import { SymbolKind, type ImportBinding, type ProjectIndex, type SymbolDef } from "../types.js";
import { pythonQualifiedPath } from "./python-owner.js";
import type { MemberLookupDeps, ReceiverClassRef, ReceiverSyntaxRules } from "./types.js";

function literalText(node: SyntaxNodeLike | undefined): SyntaxNodeLike | undefined {
  if (node?.type !== "string") return undefined;
  const [start, text, end] = node.namedChildren;
  if (start?.type !== "string_start" || text?.type !== "string_content" || text.namedChildren.length) return undefined;
  return end?.type === "string_end" && start.text === end.text ? text : undefined;
}

export function pythonAttributeReceiverClass(node: SyntaxNodeLike, scope: ScopeIndex, sup: LanguageSupport) {
  const spelling = sup.normalizeIdentifier(node.text);
  if (node.type !== "identifier" || (spelling !== "self" && spelling !== "cls")) return null;
  let method = node.parent;
  while (method && method.type !== "function_definition") {
    if (method.type === "class_definition" || method.type === "lambda") return null;
    method = method.parent;
  }
  if (!method) return null;
  const suite = declarationSuite(method);
  if (!classSuite(suite)) return null;
  const parameter = method.childForFieldName("parameters")?.namedChildren[0];
  const first = parameter?.type === "identifier" ? parameter : parameter?.namedChildren[0];
  const binding = findClosestScopeBinding(scope, spelling, node, sup);
  if (!first || !binding || binding.node?.id !== first.id || binding.mergedDeclarations?.length) return null;
  const decorated = method.parent;
  const staticMethod =
    decorated?.type === "decorated_definition" &&
    decorated.namedChildren.some((child) => {
      if (child.type !== "decorator") return false;
      const expression = child.namedChildren[0];
      return expression?.text === "staticmethod" || expression?.text === "builtins.staticmethod";
    });
  return staticMethod ? null : suite.parent;
}

const WRAPPERS: Readonly<Record<string, number>> = { Optional: 1, Final: 1, ClassVar: 1, Annotated: 2 };
type ImportAt = (node: SyntaxNodeLike) => ImportBinding | null | undefined;

function pythonWrittenType(node: SyntaxNodeLike, importAt: ImportAt, sup: LanguageSupport) {
  let current = node;
  for (let depth = 0; depth < RECEIVER_HIERARCHY_DEPTH; depth += 1) {
    if (current.type === "identifier" || current.type === "attribute" || current.type === "string") return current;
    let inner: SyntaxNodeLike | null | undefined;
    if (current.type === "type" || current.type === "parenthesized_expression") {
      inner = current.namedChildren[0];
    } else if (current.type === "binary_operator" && current.childForFieldName("operator")?.type === "|") {
      const left = current.childForFieldName("left");
      const right = current.childForFieldName("right");
      if (left?.type === "none") inner = right;
      else if (right?.type === "none") inner = left;
      if (inner?.type === "binary_operator") return null;
    } else if (current.type === "generic_type" || current.type === "subscript") {
      const [head, ...tail] = current.namedChildren;
      const args = current.type === "generic_type" ? tail[0]?.namedChildren : tail;
      const root = head?.type === "attribute" ? head.childForFieldName("object") : head;
      if (root?.type !== "identifier" || !args?.length) return null;
      const binding = importAt(root);
      if (binding?.from !== "typing" && binding?.from !== "typing_extensions") return null;
      if ((head === root) !== (binding.kind === "named")) return null;
      const wrapper = binding.kind === "named" ? binding.imported : head?.childForFieldName("attribute")?.text;
      const count = wrapper && WRAPPERS[sup.normalizeIdentifier(wrapper)];
      if (!count || args.length < count || (count === 1 && args.length !== 1)) return null;
      inner = args[0];
    }
    if (!inner) return null;
    current = inner;
  }
  return null;
}

type TypeSite = ReceiverClassRef["context"] & {
  index: ProjectIndex;
  mod: ReceiverClassRef["module"];
  resolvePositionedName: PositionedNameResolver;
};

export async function pythonNominalReceiver(
  { index, mod, source, tree, sup, resolvePositionedName }: TypeSite,
  scope: ScopeIndex,
  node: SyntaxNodeLike,
  deps: MemberLookupDeps,
  annotation = true,
): Promise<SymbolDef | null> {
  const importAt = (root: SyntaxNodeLike) => deps.pythonImportAtUse(mod, root, source, tree, sup, scope);
  let type = annotation ? pythonWrittenType(node, importAt, sup) : node;
  if (type?.type === "string") {
    type = literalText(type) ?? null;
    if (!type || !/^[_\p{ID_Start}][_\p{ID_Continue}]*(?:\.[_\p{ID_Start}][_\p{ID_Continue}]*)*$/u.test(type.text))
      return null;
  }
  if (!type) return null;
  const chain = type.type === "attribute" ? collectMemberAccessChain({ sup, source, chainNode: type }) : null;
  const root = chain?.base ?? type;
  if (root.type !== "identifier" && root.type !== "string_content") return null;
  const names = chain ? [root.text, ...chain.names.toReversed()] : root.text.split(".");
  if (bindsTypeParameter(names[0]!, node, source, sup)) return null;
  const owner =
    names.length === 1
      ? await resolvePositionedName(index, mod, { source, tree, sup }, scope, root, false)
      : pythonQualifiedPath(index, mod, root, names, { source, tree, node: root, scopeIndex: scope }, sup, deps);
  return owner?.kind === SymbolKind.Class ? owner : null;
}

type Expression = SyntaxNodeLike | null | undefined;
type Write = { at: SyntaxNodeLike; type?: Expression; value?: Expression };
const writesByTree = new WeakMap<SyntaxTreeLike, Map<string, Write[]>>();
const SEQUENCE_TARGETS: Readonly<Record<string, true>> = {
  pattern_list: true,
  tuple_pattern: true,
  list_pattern: true,
  list_splat_pattern: true,
  expression_list: true,
  as_pattern_target: true,
};
const WRITE_FIELDS: Readonly<Record<string, string>> = {
  assignment: "left",
  augmented_assignment: "left",
  for_statement: "left",
  for_in_clause: "left",
  as_pattern: "alias",
};

function attributeWrites(tree: SyntaxTreeLike, normalize: LanguageSupport["normalizeIdentifier"]) {
  const cached = writesByTree.get(tree);
  if (cached) return cached;
  const writes = new Map<string, Write[]>();
  const add = (name: string, write: Write): void => {
    const key = normalize(name);
    const prior = writes.get(key);
    if (prior) prior.push(write);
    else writes.set(key, [write]);
  };
  const target = (node: SyntaxNodeLike, assignment?: SyntaxNodeLike): void => {
    if (node.type === "attribute") {
      const receiver = node.childForFieldName("object");
      const name = node.childForFieldName("attribute");
      if (receiver && name)
        add(name.text, {
          at: receiver,
          type: assignment?.childForFieldName("type"),
          value: assignment?.childForFieldName("right"),
        });
    } else if (SEQUENCE_TARGETS[node.type] || node.type === "tuple" || node.type === "list") {
      for (const child of node.namedChildren) target(child);
    } else if (node.type === "identifier" && assignment) {
      const suite = assignment.parent?.parent ?? null;
      if (classSuite(suite) && suite.parent)
        add(node.text, { at: suite.parent, type: assignment.childForFieldName("type") });
    }
  };
  const visit = (node: SyntaxNodeLike): void => {
    const field = WRITE_FIELDS[node.type];
    const left = field && node.childForFieldName(field);
    if (left) target(left, node.type === "assignment" ? node : undefined);
    if (node.type === "delete_statement") {
      for (const child of node.namedChildren) target(child);
    } else if (node.type === "call" && node.childForFieldName("function")?.text === "setattr") {
      const [receiver, name, value] = node.childForFieldName("arguments")?.namedChildren ?? [];
      if (receiver && name && value) add(literalText(name)?.text ?? "", { at: receiver });
    }
    for (const child of node.namedChildren) visit(child);
  };
  visit(tree.rootNode);
  writesByTree.set(tree, writes);
  return writes;
}

export const pythonWrittenAttribute: NonNullable<ReceiverSyntaxRules["writtenAttribute"]> = async (
  index,
  { container, context, module },
  member,
  resolveName,
  deps,
  instance,
) => {
  const { sup, tree, source } = context;
  recordSyntaxRead(index, fileIdentityKey(module.file));
  const writes = attributeWrites(tree, sup.normalizeIdentifier);
  const named = writes.get(sup.normalizeIdentifier(member));
  if (!named) return undefined;
  const scope = deps.getScopeIndex(index, module, source, sup, tree);
  const ownerOf = ({ at }: Write): SyntaxNodeLike | null =>
    at.type === "class_definition" ? at : pythonAttributeReceiverClass(at, scope, sup);
  const site = { ...context, index, mod: module, resolvePositionedName: resolveName };
  let result: SymbolDef | null = null;
  let none = false;
  const nominal = (node: SyntaxNodeLike, annotation = true): Promise<SymbolDef | null> =>
    pythonNominalReceiver(site, scope, node, deps, annotation);
  const same = (candidate: SymbolDef): boolean =>
    !result || definitionIdentityKey(result) === definitionIdentityKey(candidate);
  let own = false;
  for (const write of named) {
    if (ownerOf(write)?.id !== container.id) continue;
    own = true;
    const { at, type } = write;
    if (!type || (at.type !== "class_definition" && !(instance && sup.normalizeIdentifier(at.text) === "self")))
      continue;
    const candidate = await nominal(type);
    if (!candidate || !same(candidate)) return null;
    result = candidate;
  }
  if (result || !own) return result ? { owner: result, inferred: false } : undefined;
  if (!instance) return null;
  for (const write of writes.get("") ?? []) {
    if (ownerOf(write)?.id === container.id) return null;
  }
  for (const write of named) {
    const other = ownerOf(write);
    if (!other) return null;
    if (other.id !== container.id) continue;
    const { at, value } = write;
    if (!value || sup.normalizeIdentifier(at.text) !== "self") return null;
    if (value.type === "none" && !none) {
      none = true;
      continue;
    }
    const callee = value.type === "call" ? value.childForFieldName("function") : null;
    const binding = value.type === "identifier" ? findClosestScopeBinding(scope, value.text, value, sup) : null;
    const parameter = binding?.kind === "param" && !binding.mergedDeclarations?.length ? binding.node?.parent : null;
    const type = parameter?.childForFieldName("type");
    const candidate = callee ? await nominal(callee, false) : type && (await nominal(type));
    if (!candidate || !same(candidate)) return null;
    result = candidate;
  }
  return result && { owner: result, inferred: true };
};
