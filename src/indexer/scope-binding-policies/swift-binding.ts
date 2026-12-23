import type { SyntaxNodeLike } from "../../languages/types.js";
import { fieldIncludesNode, isCommentNode } from "../../util/ast.js";
import { normalizeSwiftIdentifier } from "../../util/identifiers.js";

const CONDITIONS: Readonly<Record<string, true>> = {
  if_statement: true,
  guard_statement: true,
  while_statement: true,
};
const STATEMENT_SCOPES: Readonly<Record<string, true>> = {
  function_body: true,
  class_body: true,
  protocol_body: true,
  enum_class_body: true,
  willset_didset_block: true,
  if_statement: true,
  while_statement: true,
  for_statement: true,
  switch_entry: true,
  catch_block: true,
};
const SEPARATE_BODIES: Readonly<Record<string, true>> = {
  if_statement: true,
  guard_statement: true,
  do_statement: true,
  repeat_while_statement: true,
  computed_property: true,
  computed_getter: true,
  computed_setter: true,
  computed_modify: true,
  willset_clause: true,
  didset_clause: true,
};

export const swiftConditionalBindingParents: ReadonlySet<string> = new Set([...Object.keys(CONDITIONS), "pattern"]);

/** Each `statements` body keeps its locals out of sibling branches and accessors. */
export function swiftBindingBlockScope(node: SyntaxNodeLike): boolean {
  if (STATEMENT_SCOPES[node.type]) return true;
  return node.type === "statements" && !!SEPARATE_BODIES[node.parent?.type ?? ""];
}

function swiftCaptureItem(name: SyntaxNodeLike): SyntaxNodeLike | null {
  if (name.type !== "simple_identifier" && name.type !== "self_expression") return null;
  const item = name.parent;
  return item?.type === "capture_list_item" && item.childForFieldName("name")?.id === name.id ? item : null;
}

function hasCaptureHeaderError(list: SyntaxNodeLike): boolean {
  for (let index = 0, child; (child = list.child(index)); index += 1) {
    if (child.type === "ERROR" || child.startIndex === child.endIndex) return true;
    if (child.type !== "capture_list_item") continue;
    if (child.namedChildren.some((part) => part.type === "ERROR" || part.startIndex === part.endIndex)) return true;
  }
  return false;
}

/** A capture item binds its name, even when the name is also an outer read. */
export function isSwiftCaptureBindingName(name: SyntaxNodeLike): boolean {
  const list = swiftCaptureItem(name)?.parent;
  return list?.type === "capture_list" && name.text !== "_" && !hasCaptureHeaderError(list);
}

export function isSwiftCaptureRead(name: SyntaxNodeLike): boolean {
  const capture = swiftCaptureItem(name);
  return !!capture && !capture.childForFieldName("value");
}

/** Every capture initializer reads outside its closure; only an explicit alias token names itself there. */
export function swiftCaptureBindingHidden(declaration: SyntaxNodeLike, use: SyntaxNodeLike): boolean {
  const item = declaration.parent;
  if (item?.type !== "capture_list_item") return false;
  if (use.type === "type_identifier") return true;
  const list = item.parent;
  if (!list || use.startIndex >= list.endIndex) return false;
  return declaration.id !== use.id || !item.childForFieldName("value");
}

function firstPatternToken(pattern: SyntaxNodeLike): SyntaxNodeLike | null {
  for (let index = 0, child; (child = pattern.child(index)); index += 1) {
    if (!isCommentNode(child) && child.type !== "case") return child;
  }
  return null;
}

/** A comma inside a flattened tuple pattern has the `condition` field; a clause separator does not. */
function isClauseSeparator(condition: SyntaxNodeLike, child: SyntaxNodeLike): boolean {
  return child.type === "," && !fieldIncludesNode(condition, "condition", child);
}

/** A top-level leading-dot case pattern matched against `self`, not a lexical name or a nested payload selector. */
export function swiftConditionalSelfCaseSubject(name: SyntaxNodeLike): SyntaxNodeLike | null {
  const condition = name.parent;
  if (name.type !== "simple_identifier" || !condition || !CONDITIONS[condition.type]) return null;
  const dot = name.previousSibling;
  if (dot?.type !== ".") return null;
  let introducer = dot.previousSibling;
  while (introducer && (introducer.type === "value_binding_pattern" || isCommentNode(introducer))) {
    introducer = introducer.previousSibling;
  }
  if (introducer?.type !== "case") return null;
  let nextIsSubject = false;
  for (let index = 0, child; (child = condition.child(index)); index += 1) {
    if (child.startIndex < name.endIndex || isCommentNode(child)) continue;
    if (child.type === "{" || child.type === "else" || child.type === "ERROR" || isClauseSeparator(condition, child)) {
      return null;
    }
    if (nextIsSubject) return child.type === "self_expression" ? child : null;
    nextIsSubject = child.type === "=";
  }
  return null;
}

/** The statement that declares this name, not a case designator, pattern label or expression pattern. */
function swiftBindingOwner(name: SyntaxNodeLike): SyntaxNodeLike | null {
  const parent = name.parent;
  if (!parent || name.type !== "simple_identifier") return null;
  if (CONDITIONS[parent.type]) {
    return fieldIncludesNode(parent, "bound_identifier", name) && name.text !== "_" ? parent : null;
  }
  if (parent.type !== "pattern" || name.text === "_") return null;
  // An inherited `let`/`var` leaves a plain identifier in a nested pattern without a field. The leading dot of an
  // enum case, or an unfielded label next to its colon, is not that identifier.
  if (parent.childForFieldName("bound_identifier")?.id !== name.id && firstPatternToken(parent)?.id !== name.id) {
    return null;
  }
  let part = parent;
  let hasBindingKeyword = false;
  for (;;) {
    hasBindingKeyword ||= firstPatternToken(part)?.type === "value_binding_pattern";
    const outer = part.parent;
    if (!outer) return null;
    if (outer.type === "pattern") {
      part = outer;
      continue;
    }
    // A destructured local shadows like any other declaration, but its element type is not written here.
    if (outer.type === "property_declaration" && outer.parent?.type === "statements" && part.id !== parent.id) {
      return firstPatternToken(part)?.type === "(" && fieldIncludesNode(outer, "name", part) ? outer : null;
    }
    if (outer.type === "switch_pattern") {
      return hasBindingKeyword && outer.parent?.type === "switch_entry" ? outer.parent : null;
    }
    if (outer.type === "for_statement" && outer.childForFieldName("item")?.id === part.id) {
      return hasBindingKeyword || part.child(0)?.type !== "case" ? outer : null;
    }
    if (outer.type === "catch_block" && outer.childForFieldName("error")?.id === part.id) {
      return hasBindingKeyword ? outer : null;
    }
    if (!CONDITIONS[outer.type] || !fieldIncludesNode(outer, "condition", part)) return null;
    if (hasBindingKeyword) return outer;
    // `if case let .some(x)` and `if let (a, b)` flatten their outer `let` into the statement.
    for (let sibling = part.previousSibling; sibling; sibling = sibling.previousSibling) {
      if (sibling.type === "=" || isClauseSeparator(outer, sibling)) return null;
      if (sibling.type === "value_binding_pattern") return outer;
    }
    return null;
  }
}

export function isSwiftVariableBindingName(node: SyntaxNodeLike): boolean {
  const parent = node.parent;
  if (parent?.type === "pattern") {
    const declaration = parent.parent?.type;
    if (declaration === "property_declaration" || declaration === "protocol_property_declaration") {
      return fieldIncludesNode(parent, "bound_identifier", node);
    }
  }
  return swiftBindingOwner(node) !== null;
}

/** A shorthand token declares the new name and implicitly reads the outer one. Neither token can be renamed alone. */
export function isSwiftShorthandBindingName(node: SyntaxNodeLike): boolean {
  const parent = node.parent;
  if (!parent || !CONDITIONS[parent.type] || !fieldIncludesNode(parent, "bound_identifier", node)) return false;
  for (let index = 0, child; (child = parent.child(index)); index += 1) {
    if (child.startIndex < node.endIndex) continue;
    if (child.type === "=" || child.type === "?") return false;
    if (child.type === "{" || child.type === "else" || isClauseSeparator(parent, child)) return true;
  }
  return false;
}

/** The right-hand side of an optional binding, or its `let`/`var` token for a shorthand lookup before the binding. */
export function swiftOptionalBindingSubject(name: SyntaxNodeLike): SyntaxNodeLike | null {
  const owner = name.parent;
  if (!owner || !CONDITIONS[owner.type]) return null;
  let binder = name.previousSibling;
  while (binder && isCommentNode(binder)) binder = binder.previousSibling;
  if (binder?.type !== "value_binding_pattern") return null;
  let introducer = binder.previousSibling;
  while (introducer && isCommentNode(introducer)) introducer = introducer.previousSibling;
  if (introducer?.type === "case") return null;
  let hasEquals = false;
  for (let index = 0, child; (child = owner.child(index)); index += 1) {
    if (child.startIndex < name.endIndex || isCommentNode(child)) continue;
    if (child.type === "{" || child.type === "else" || isClauseSeparator(owner, child)) {
      return hasEquals ? null : binder;
    }
    if (hasEquals) return child;
    if (child.type !== "=") return null;
    hasEquals = true;
  }
  return null;
}

/** The pinned grammar can recover alternatives in one catch as nested patterns with ERROR nodes. */
function hasPatternError(node: SyntaxNodeLike): boolean {
  for (const child of node.namedChildren) {
    if (child.type === "ERROR" || (child.type === "pattern" && hasPatternError(child))) return true;
  }
  return false;
}

function hasCatchHeaderError(catchBlock: SyntaxNodeLike): boolean {
  for (const child of catchBlock.namedChildren) {
    if (child.type === "statements") return false;
    if (child.type === "ERROR" || (child.type === "pattern" && hasPatternError(child))) return true;
  }
  return false;
}

function switchHasAlternatives(entry: SyntaxNodeLike): boolean {
  let found = false;
  for (const child of entry.namedChildren) {
    if (child.type === "statements") break;
    if (child.type !== "switch_pattern") continue;
    if (found) return true;
    found = true;
  }
  return false;
}

/** Binding starts after its clause or matched expression, never in its own initializer or in a failed branch. */
export function swiftPatternBindingVisibleAt(declaration: SyntaxNodeLike, use: SyntaxNodeLike): boolean {
  const useStart = use.startIndex;
  if (useStart === declaration.startIndex && use.endIndex === declaration.endIndex) return true;
  const owner = swiftBindingOwner(declaration);
  if (!owner) return true; // Ordinary Swift properties also have a `pattern` parent.
  // Point declarations are also checked for module bindings, which otherwise cover the whole file.
  if (useStart < declaration.endIndex) return false;
  if (use.type === "type_identifier") return false;
  if (owner.type === "property_declaration") return useStart >= owner.endIndex;
  if (owner.type === "for_statement") {
    const collection = owner.childForFieldName("collection");
    return !!collection && useStart >= collection.endIndex;
  }
  if (owner.type === "catch_block") {
    const pattern = owner.childForFieldName("error");
    return !!pattern && useStart >= pattern.endIndex && !hasCatchHeaderError(owner);
  }
  if (owner.type === "switch_entry") {
    const pattern = owner.namedChildren.find((child) => child.type === "switch_pattern");
    return !!pattern && useStart >= pattern.endIndex && !switchHasAlternatives(owner);
  }
  if (useStart >= owner.endIndex) return owner.type === "guard_statement";
  let afterClause = false;
  for (let index = 0, child; (child = owner.child(index)); index += 1) {
    if (child.startIndex > useStart) break;
    if (child.startIndex < declaration.endIndex) continue;
    if (child.type === "else") return false;
    if (child.type === "{" || isClauseSeparator(owner, child)) afterClause = true;
  }
  return afterClause;
}

/** A bare catch shadows an outer `error` without putting a declaration in the index. */
export function swiftImplicitErrorScope(use: SyntaxNodeLike, name: string): SyntaxNodeLike | null {
  if (name !== "error" || use.type !== "simple_identifier" || use.parent?.type === "navigation_suffix") return null;
  for (let parent = use.parent; parent; parent = parent.parent) {
    if (parent.type === "catch_block" && !parent.childForFieldName("error") && !hasCatchHeaderError(parent)) {
      return parent;
    }
  }
  return null;
}

function patternNamesBinding(node: SyntaxNodeLike, name: string): boolean {
  for (const child of node.namedChildren) {
    if (child.type === "pattern" && patternNamesBinding(child, name)) return true;
    if (
      child.type === "simple_identifier" &&
      normalizeSwiftIdentifier(child.text) === name &&
      swiftBindingOwner(child)
    ) {
      return true;
    }
  }
  return false;
}

/** An unsupported joined pattern cannot select one binder or let the use fall back to an outer name. */
export function swiftUnprovenPatternScope(
  use: SyntaxNodeLike,
  name: string,
  hasParseErrors = true,
): SyntaxNodeLike | null {
  const bindsName = use.type === "simple_identifier" || use.type === "self_expression";
  if (!bindsName || use.parent?.type === "navigation_suffix") return null;
  for (let parent = use.parent; parent; parent = parent.parent) {
    if (hasParseErrors && parent.type === "catch_block" && hasCatchHeaderError(parent)) return parent;
    if (hasParseErrors && parent.type === "lambda_literal") {
      const list = parent.childForFieldName("captures");
      if (list && (use.startIndex >= list.endIndex || swiftCaptureItem(use)) && hasCaptureHeaderError(list)) {
        for (const item of list.namedChildren) {
          const capture = item.type === "capture_list_item" ? item.childForFieldName("name") : null;
          if (capture && normalizeSwiftIdentifier(capture.text) === name) return parent;
        }
      }
    }
    if (parent.type !== "switch_entry" || !switchHasAlternatives(parent)) continue;
    for (const child of parent.namedChildren) {
      if (child.type === "switch_pattern" && patternNamesBinding(child, name)) return parent;
    }
  }
  return null;
}

/** Shorthand reads the outer name as well; recovered bindings and `self` only mark their own declaration unsafe. */
export function swiftUnprovenBindingRead(node: SyntaxNodeLike): "shorthand" | "own" | undefined {
  if (node.type !== "simple_identifier") return undefined;
  const parentType = node.parent?.type ?? "";
  if (parentType !== "pattern" && !CONDITIONS[parentType]) return undefined;
  if (isSwiftShorthandBindingName(node)) return "shorthand";
  const owner = swiftBindingOwner(node);
  if (!owner) return undefined;
  const isUnproven =
    (owner.type === "catch_block" && hasCatchHeaderError(owner)) ||
    (owner.type === "switch_entry" && switchHasAlternatives(owner));
  // `self` expressions keep the receiver semantics of the surrounding type, not those of a renameable local.
  return isUnproven || normalizeSwiftIdentifier(node.text) === "self" ? "own" : undefined;
}
