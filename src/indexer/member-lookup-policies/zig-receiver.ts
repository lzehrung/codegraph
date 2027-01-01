import { constructionTypeName } from "../../graphs/symbol-graph-detailed/receiver-calls.js";
import {
  zigContainerOfReceiver,
  zigInitializer,
  zigSelectorObject,
  zigVariableDeclarationName,
} from "../../languages/definitions/zig.js";
import type { LanguageSupport } from "../../languages.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { containsNode } from "../../util/ast.js";
import { okGoToResult } from "../navigation-provenance.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import type { ScopeIndex } from "../scope-types.js";
import { SymbolKind } from "../types.js";
import type { ReceiverHooks } from "./types.js";

const TYPE_WRAPPERS = new Set(["pointer_type", "nullable_type", "slice_type", "error_union_type"]);
const CONSTRUCTION_SYNTAX = { policy: undefined, access: undefined };
type ReceiverSite = { source: string; sup: LanguageSupport; scope: ScopeIndex };

function typeOwner(type: SyntaxNodeLike | null | undefined, site: ReceiverSite): SyntaxNodeLike | undefined {
  while (type && TYPE_WRAPPERS.has(type.type)) {
    type = type.namedChildren.findLast((child) => child.type !== "comment");
  }
  if (!type) return undefined;
  return zigContainerOfReceiver(type, (node) => binding(node, site));
}

function binding(node: SyntaxNodeLike, { scope, sup }: ReceiverSite): SyntaxNodeLike | undefined {
  return findClosestScopeBinding(scope, node.text, node, sup)?.node;
}

function initializerType(value: SyntaxNodeLike, site: ReceiverSite): SyntaxNodeLike | null | undefined {
  if (value.type === "builtin_function" && value.child(0)?.text === "@as") {
    const args = value.namedChildren.find((child) => child.type === "arguments");
    return args?.namedChildren.find((child) => child.type !== "comment");
  }
  if (value.type !== "call_expression") return undefined;
  const callee = value.childForFieldName("function");
  const member = callee?.childForFieldName("member");
  const object = member?.text === "init" ? zigSelectorObject(member) : null;
  const owner = object && zigContainerOfReceiver(object, (node) => binding(node, site));
  const method = owner?.namedChildren.find(
    (node) => node.type === "function_declaration" && node.childForFieldName("name")?.text === "init",
  );
  // A factory's spelling alone does not tell us what it returns.
  return method?.childForFieldName("type");
}

/** The source of a single capture in the body it binds, not in its else arm or in a sibling branch. */
function captureSource(use: SyntaxNodeLike, declaration: SyntaxNodeLike | undefined, site: ReceiverSite) {
  const name = site.sup.normalizeIdentifier(use.text);
  for (let node = use.parent; node && node.type !== "function_declaration"; node = node.parent) {
    if (node.type !== "if_statement" && node.type !== "for_statement" && node.type !== "if_expression") continue;
    const body = node.childForFieldName("body");
    if (!body || !containsNode(body, use)) continue;
    const payload = node.namedChildren.find((child) => child.type === "payload");
    if (!payload || payload.namedChildren.length !== 1) continue;
    const [binder] = payload.namedChildren;
    if (binder?.type !== "identifier" || site.sup.normalizeIdentifier(binder.text) !== name) continue;
    if (declaration && declaration.startIndex > binder.startIndex) return undefined;
    if (node.type !== "for_statement") return node.childForFieldName("condition");
    const inputs = node.namedChildren.filter(
      (child) => child.endIndex <= payload.startIndex && child.type !== "comment",
    );
    return inputs.length === 1 ? inputs[0] : undefined;
  }
}

function writtenTypeOf(expression: SyntaxNodeLike, site: ReceiverSite): SyntaxNodeLike | null | undefined {
  const declared = expression.type === "identifier" ? binding(expression, site) : undefined;
  const type = declared?.parent?.childForFieldName("type");
  if (type) return type;
  const value = declared?.parent && zigVariableDeclarationName(declared) ? zigInitializer(declared.parent) : expression;
  return value && initializerType(value, site);
}

function receiverType(receiver: SyntaxNodeLike, declaration: SyntaxNodeLike | undefined, site: ReceiverSite) {
  const captured = receiver.type === "identifier" ? captureSource(receiver, declaration, site) : undefined;
  if (captured) return { type: writtenTypeOf(captured, site), additional: true };
  const written = declaration?.parent?.childForFieldName("type");
  if (written) return { type: written, additional: false };
  const value =
    declaration?.parent && zigVariableDeclarationName(declaration) ? zigInitializer(declaration.parent) : receiver;
  if (value) {
    const type = initializerType(value, site);
    if (type) return { type, additional: true };
    const constructed = constructionTypeName(value, site.source, site.sup, CONSTRUCTION_SYNTAX);
    if (constructed) return { type: constructed, additional: false };
  }
}

export function zigReceiverOwner(receiver: SyntaxNodeLike, site: ReceiverSite): SyntaxNodeLike | undefined {
  const declaration = receiver.type === "identifier" ? binding(receiver, site) : undefined;
  const evidence = receiverType(receiver, declaration, site);
  if (evidence) return typeOwner(evidence.type, site);
  return zigContainerOfReceiver(receiver, (node) => binding(node, site));
}

export function zigReceiverFallbackOwner(receiver: SyntaxNodeLike, site: ReceiverSite): SyntaxNodeLike | undefined {
  const declaration = receiver.type === "identifier" ? binding(receiver, site) : undefined;
  const evidence = receiverType(receiver, declaration, site);
  if (!evidence) return undefined;
  const owner = typeOwner(evidence.type, site);
  return evidence.additional || owner?.type === "source_file" ? owner : undefined;
}

/** Keep the existing positioned resolver for ordinary typed calls; supply its missing local receiver forms. */
export const resolveZigReceiverAccess: NonNullable<ReceiverHooks["resolveAccess"]> = (context) => {
  const { index, mod, source, sup, tree, node, deps } = context;
  const receiver = zigSelectorObject(node);
  if (!receiver) return undefined;
  const scope = context.scopeIndex ?? deps.getScopeIndex(index, mod, source, sup, tree);
  const owner = zigReceiverFallbackOwner(receiver, { source, sup, scope });
  if (!owner) return undefined;
  const members = deps.findDirectLocalsWithinNode(mod.locals, node.text, owner, context, sup.normalizeIdentifier);
  const [member] = members;
  if (members.length !== 1 || member?.kind !== SymbolKind.Function) return undefined;
  return okGoToResult(index, member, {
    via: { exportedName: node.text },
    resolution: "member-access",
    confidence: "medium",
  });
};
