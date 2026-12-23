import type { LanguageSupport } from "../languages.js";
import type { SyntaxNodeLike } from "../languages/types.js";
import { sliceText, unquote } from "./ast.js";
import {
  isKeywordReceiver,
  MEMBER_ACCESS_ROWS,
  type MemberAccessChild,
  type MemberAccessRow,
  type QualifiedAccessShapes,
} from "./member-access-tables.js";

export type MemberAccessParts = {
  object: SyntaxNodeLike | null;
  property: SyntaxNodeLike | null;
};

export type MemberAccessChain = {
  base: SyntaxNodeLike;
  names: string[];
};

/**
 * Member-access node types accepted for every language. The list is deliberately wider than any
 * one grammar: node types are language-scoped in practice, so an over-broad shared list cannot
 * cross-match between two parses.
 */
const GENERIC_MEMBER_ACCESS_TYPES: Record<string, true> = {
  member_access_expression: true,
  qualified_name: true,
  field_access: true,
  method_invocation: true,
  scoped_identifier: true,
  scoped_type_identifier: true,
  qualified_identifier: true,
  call: true,
  scope_resolution: true,
  field_expression: true,
  attribute: true,
  navigation_expression: true,
};

export function memberExpressionTypeFor(sup: LanguageSupport): string {
  if (sup.nodeTypes.memberExpression) return sup.nodeTypes.memberExpression;
  return MEMBER_ACCESS_ROWS[sup.id]?.memberExpressionType ?? "member_expression";
}

export function memberPropertyIdentifierTypes(sup: LanguageSupport): string[] {
  return [...(sup.nodeTypes.propertyIdentifier ?? ["property_identifier"])];
}

export function memberReferencePropertyIdentifierTypes(sup: LanguageSupport): string[] {
  return [...memberPropertyIdentifierTypes(sup), "field_identifier", "type_identifier", "identifier", "constant"];
}

export function memberAccessTraversalTypes(sup: LanguageSupport): Set<string> {
  const types = new Set<string>([
    memberExpressionTypeFor(sup),
    "optional_member_expression",
    "subscript_expression",
    "optional_chain",
  ]);
  for (const nodeType of MEMBER_ACCESS_ROWS[sup.id]?.extraTraversalTypes ?? []) types.add(nodeType);
  return types;
}

export function isMemberAccessNode(sup: LanguageSupport, node: SyntaxNodeLike): boolean {
  return (
    node.type === memberExpressionTypeFor(sup) ||
    (GENERIC_MEMBER_ACCESS_TYPES[node.type] && !MEMBER_ACCESS_ROWS[sup.id]?.namespacePathTypes?.[node.type]) ||
    (MEMBER_ACCESS_ROWS[sup.id]?.extraMemberAccessTypes?.includes(node.type) ?? false)
  );
}

export function isMemberObjectIdentifier(nodeType: string): boolean {
  return (
    nodeType === "identifier" ||
    nodeType === "type_identifier" ||
    nodeType === "package_identifier" ||
    nodeType === "constant" ||
    nodeType === "namespace_identifier" ||
    nodeType === "simple_identifier" ||
    nodeType === "instance_variable" ||
    nodeType === "class_variable"
  );
}

/** Identifier-like nodes that can name a receiver, including Ruby `@ivar`/`@@cvar`. */
export function isReceiverNameNode(sup: LanguageSupport, nodeType: string): boolean {
  return sup.nodeTypes.identifier.includes(nodeType) || isMemberObjectIdentifier(nodeType);
}

/** The qualified type containing a name, retaining its qualifier for receiver and import lookup. */
export function qualifiedTypeContaining(
  shapes: QualifiedAccessShapes | undefined,
  node: SyntaxNodeLike,
): SyntaxNodeLike | null {
  if (!shapes?.containingTypes) return null;
  let parent = node.parent;
  if (parent && shapes.unwrapNameTypes?.has(parent.type)) parent = parent.parent;
  if (!parent || !shapes.containingTypes.has(parent.type)) return null;
  if (!shapes.minimumSegments) return parent;
  let identifiers = 0;
  for (let index = 0; ; index += 1) {
    const child = parent.child(index);
    if (!child) break;
    if (shapes.segmentTypes?.has(child.type)) identifiers += 1;
    if (identifiers >= shapes.minimumSegments) return parent;
  }
  return null;
}

/** A later segment cannot use the bare-name binding of its own spelling. */
export function isQualifiedTypeSuffix(shapes: QualifiedAccessShapes | undefined, node: SyntaxNodeLike): boolean {
  const qualified = qualifiedTypeContaining(shapes, node);
  return !!qualified && node.startIndex > qualified.startIndex;
}

/** Kotlin's member token in a dotted expression, or the expression itself. */
export function kotlinQualifiedExpression(
  sup: LanguageSupport,
  row: MemberAccessRow | undefined,
  node: SyntaxNodeLike,
): SyntaxNodeLike | null {
  const expressionType = row?.qualifiedAccess?.expressionType;
  if (!expressionType) return null;
  if (node.type === expressionType) return node;
  const parent = node.parent;
  if (parent?.type !== expressionType) return null;
  const property = getMemberAccessParts(sup, parent, row).property;
  return property?.startIndex === node.startIndex && property.endIndex === node.endIndex ? parent : null;
}

export function isMemberReferencePropertyIdentifier(sup: LanguageSupport, nodeType: string): boolean {
  return memberReferencePropertyIdentifierTypes(sup).includes(nodeType);
}

/**
 * The method a member-access property invokes at its use site: its source spelling, unless the language says the
 * site invokes another method (Ruby `object.name = value` calls the writer `name=`).
 */
export function invokedMemberName(sup: LanguageSupport, property: SyntaxNodeLike, source: string): string {
  return sup.invokedMemberName?.(property) ?? sliceText(property, source);
}

const RECEIVER_KEYWORD_CALL_NODE_TYPES: Record<string, true> = { call: true, call_expression: true };

/**
 * The text used to classify a receiver as an own-type or supertype keyword. Ordinarily this is
 * the receiver node's own source spelling, but a language whose row sets `receiverKeywordCallShape`
 * may also spell a keyword receiver as a zero-argument call to that keyword - Python's `super()`,
 * which (unlike `self`/`cls`) has no bare-name form. Only unwrap that call when its callee is
 * not shadowed by a visible lexical binding.
 */
export function receiverKeywordText(
  sup: LanguageSupport,
  node: SyntaxNodeLike,
  source: string,
  hasLexicalBinding: (callee: SyntaxNodeLike) => boolean,
): string {
  const text = sliceText(node, source).trim();
  if (!MEMBER_ACCESS_ROWS[sup.id]?.receiverKeywordCallShape || !RECEIVER_KEYWORD_CALL_NODE_TYPES[node.type]) {
    return text;
  }
  const callee = node.childForFieldName("function") ?? node.namedChildren[0] ?? null;
  const args = node.childForFieldName("arguments") ?? node.childForFieldName("argument_list");
  if (!callee || (args && args.namedChildren.length)) return text;
  const calleeText = sliceText(callee, source).trim();
  return isKeywordReceiver(sup.id, calleeText) && !hasLexicalBinding(callee) ? calleeText : text;
}

export function getNavigationExpressionProperty(sup: LanguageSupport, expr: SyntaxNodeLike): SyntaxNodeLike | null {
  const suffix = expr.namedChildren.find((child) => child.type === "navigation_suffix") ?? expr.child(1);
  if (!suffix) return null;
  const fromSuffix =
    suffix.childForFieldName("suffix") ??
    suffix.childForFieldName("name") ??
    suffix.namedChildren[0] ??
    suffix.child(0);
  if (fromSuffix) return fromSuffix;
  if (MEMBER_ACCESS_ROWS[sup.id]?.navigationFallbackLastChild) {
    return expr.namedChildren[expr.namedChildren.length - 1] ?? expr.child(2);
  }
  return null;
}

/**
 * Extracts one member-access child by tree-sitter field name, falling back to a positional child
 * when the field is absent, or reading it directly by (named) child index.
 *
 * Most languages model member access as `<object>.<property>`, so per-language
 * rows in `./member-access-tables.ts` only supply their field names instead of
 * repeating this shape.
 */
function shapeChild(memberNode: SyntaxNodeLike, child: MemberAccessChild): SyntaxNodeLike | null {
  if ("field" in child) return memberNode.childForFieldName(child.field) ?? memberNode.child(child.fallbackIndex);
  if ("index" in child) return memberNode.child(child.index);
  return memberNode.namedChildren[child.namedIndex] ?? memberNode.child(child.namedIndex);
}

export function getMemberAccessParts(
  sup: LanguageSupport,
  memberNode: SyntaxNodeLike,
  row = MEMBER_ACCESS_ROWS[sup.id],
): MemberAccessParts {
  // A shape without `nodeTypes` is the language's catch-all and must be its row's last entry.
  const shape = row?.memberAccessShapes?.find(
    (candidate) => candidate.nodeTypes === undefined || candidate.nodeTypes.includes(memberNode.type),
  );
  if (shape) {
    if (typeof shape.property === "function") {
      return { object: shapeChild(memberNode, shape.object), property: shape.property(memberNode) };
    }
    const property =
      "navigation" in shape.property
        ? getNavigationExpressionProperty(sup, memberNode)
        : shapeChild(memberNode, shape.property);
    return { object: shapeChild(memberNode, shape.object), property };
  }
  return {
    object: memberNode.childForFieldName("object") ?? memberNode.child(0),
    property:
      memberNode.childForFieldName("property") ?? memberNode.childForFieldName("attribute") ?? memberNode.child(2),
  };
}

export function collectMemberAccessChain(args: {
  sup: LanguageSupport;
  source: string;
  chainNode: SyntaxNodeLike;
  constStringOf?: Map<string, string>;
}): MemberAccessChain | null {
  const names: string[] = [];
  let current: SyntaxNodeLike | null = args.chainNode;
  let base: SyntaxNodeLike | null = null;
  const traversalTypes = memberAccessTraversalTypes(args.sup);
  const propertyTypes = memberPropertyIdentifierTypes(args.sup);
  const qualified = MEMBER_ACCESS_ROWS[args.sup.id]?.qualifiedAccess;

  const pushPropertyName = (propNode: SyntaxNodeLike | null): void => {
    if (!propNode) return;
    if (propertyTypes.includes(propNode.type)) {
      names.push(sliceText(propNode, args.source));
      return;
    }
    if (propNode.type === "string") {
      names.push(unquote(sliceText(propNode, args.source)));
      return;
    }
    let nameNode = propNode;
    if (qualified?.unwrapNameTypes?.has(nameNode.type)) {
      nameNode = nameNode.childForFieldName("name") ?? nameNode.namedChildren[0] ?? nameNode;
    }
    if (nameNode.type !== "identifier" && !qualified?.constantSegmentTypes?.has(nameNode.type)) return;
    const keyName = sliceText(nameNode, args.source);
    const value = args.constStringOf?.get(keyName);
    if (typeof value === "string") names.push(value);
    // C#/Java qualified names, Rust's `mod::item` path, and Ruby's `receiver.method` call node
    // all spell every segment as a plain `identifier`, with no dedicated property-identifier
    // node type to tell a name from a value.
    else if (qualified?.literalSegmentTypes?.has(nameNode.type)) names.push(keyName);
  };

  while (current && traversalTypes.has(current.type)) {
    if (current.type === "subscript_expression") {
      base = current.child(0) ?? base;
      pushPropertyName(current.child(2));
      current = base;
      continue;
    }
    if (current.type === "optional_chain") {
      current = current.child(0);
      continue;
    }
    const parts = getMemberAccessParts(args.sup, current);
    base = parts.object ?? base;
    pushPropertyName(parts.property);
    current = base;
  }

  if (!current || !names.length) return null;
  return { base: current, names };
}

const RUST_COMMENT_NODE_TYPES = new Set(["line_comment", "block_comment"]);

/**
 * Whether a name inside a Rust macro token tree follows a `.` or `::` separator, ignoring comments:
 * `counter.bump()` with a comment after the dot is still a member call, and `m::run()` with a comment
 * after `::` is still a path call. A caller may restrict the check to one separator.
 */
export function rustTokenTreeNameFollowsSeparator(name: SyntaxNodeLike, separator?: "." | "::"): boolean {
  const tree = name.parent;
  if (tree?.type !== "token_tree") return false;
  let previous = name.previousSibling;
  while (previous && RUST_COMMENT_NODE_TYPES.has(previous.type)) previous = previous.previousSibling;
  if (previous === undefined) {
    const start = name.startIndex;
    for (let index = 0; ; index += 1) {
      const child = tree.child(index);
      if (!child || child.startIndex >= start) break;
      if (!RUST_COMMENT_NODE_TYPES.has(child.type)) previous = child;
    }
  }
  const type = previous?.type;
  return separator ? type === separator : type === "." || type === "::";
}

/**
 * Standard Rust macros whose arguments are ordinary expressions (after an optional format string
 * or target). Any other macro, and every `macro_rules!` definition, takes raw tokens whose meaning
 * depends on its expansion, so `name(...)` inside them is not a proven call.
 */
const RUST_EXPRESSION_ARGUMENT_MACROS = new Set([
  "assert",
  "assert_eq",
  "assert_ne",
  "debug_assert",
  "debug_assert_eq",
  "debug_assert_ne",
  "dbg",
  "eprint",
  "eprintln",
  "format",
  "format_args",
  "panic",
  "print",
  "println",
  "todo",
  "unimplemented",
  "unreachable",
  "vec",
  "write",
  "writeln",
]);

const RUST_STANDARD_CRATES = new Set(["std", "core", "alloc"]);

/** Whether a Rust token tree is (nested in) the arguments of a standard expression macro. */
export function rustTokenTreeHoldsExpressions(tokenTree: SyntaxNodeLike): boolean {
  let current: SyntaxNodeLike | null = tokenTree;
  while (current?.type === "token_tree") current = current.parent;
  if (current?.type !== "macro_invocation") return false;
  const macro = current.childForFieldName("macro");
  if (!macro) return false;
  // `my_dsl::println!` is a custom macro that only shares a name; a path proves a standard macro
  // only when it is rooted at a standard crate (`std::println!`, `::core::assert!`).
  const segments = macro.text.replace(/\s+/g, "").replace(/^::/, "").split("::");
  const name = segments.pop()!;
  const standardPath = !segments.length || (segments.length === 1 && RUST_STANDARD_CRATES.has(segments[0]!));
  return standardPath && RUST_EXPRESSION_ARGUMENT_MACROS.has(name);
}
