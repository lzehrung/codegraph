/**
 * Per-language member-access, receiver, and ancestry tables for `./member-access.ts`, keyword
 * navigation, and the detailed graph passes. Rows are keyed by language id, following the
 * trivia-table precedent in `./trivia-tables.ts`: walkers keep the algorithms; this table keeps
 * the per-language node types, extraction shapes, receiver keywords, and ancestry forms.
 *
 * Every registered language has a row. A document, style, or data format row carries only
 * `omittedReason`; a source-language row declares each capability it has and names a one-line
 * reason for each capability it omits, so an omission cannot flip silently.
 * `tests/member-access-tables.test.ts` asserts both halves and re-derives every declared node
 * type from that language's pinned grammar.
 */

import type { SyntaxNodeLike } from "../languages/types.js";
import { javaQualifiedTypeSegments } from "./member-access/java-receiver.js";
import { kotlinQualifiedTypeSegments } from "./member-access/kotlin-receiver.js";

/** Receiver spellings that denote the type declaring the calling member, per language. */
export type ReceiverKeywords = {
  /** Keywords naming the type that declares the calling member. */
  own: readonly string[];
  /** Own-type keywords that name an instance rather than the type itself. */
  instanceOwn: readonly string[];
  /** Own-type keywords that can name only static or class members. */
  staticOwn?: readonly string[];
  /** Keywords naming a supertype of the declaring type. */
  supertype: readonly string[];
  /** A supertype keyword can retain both member scopes (PHP late static binding). */
  supertypeScope?: "instance" | "any";
};

/**
 * How one child of a member-access node is extracted: by field name with a positional fallback,
 * by plain child index, or by named-child index with a plain-child fallback.
 */
export type MemberAccessChild = { field: string; fallbackIndex: number } | { index: number } | { namedIndex: number };

export type MemberAccessShape = {
  /**
   * Member-access node types the shape applies to. A shape without `nodeTypes` is the language's
   * fallback for every other member-access node and must be the last shape in its row.
   */
  nodeTypes?: readonly string[];
  object: MemberAccessChild;
  /** A wrapper-specific selector can be extracted directly; navigation suffixes have a shared walker. */
  property: MemberAccessChild | { navigation: true } | ((node: SyntaxNodeLike) => SyntaxNodeLike | null);
};

export type ReceiverAncestryRelation = "extends" | "implements" | "trait" | "mixin";

export type ReceiverAncestorClause = {
  /** Syntax node that contains one or more declared ancestors. */
  nodeType: string;
  /** Detailed-graph edge label, or superclass-first classification for mixed base lists. */
  relation: ReceiverAncestryRelation | "superclass-first";
  /** Descend into this field before collecting ancestors. */
  field?: string;
  /** Treat every matching clause separately. */
  each?: boolean;
  /**
   * Which ancestors a `super`/`parent`/`base` receiver may address. Own-type receivers use every
   * declaration in the clause.
   */
  supertype?: "all" | "first-child" | "first-match";
};

export type ReceiverAncestorEmbed = {
  body: string;
  memberList?: string;
  member: string;
  typeField?: string;
  nameless?: boolean;
  /** Edge label for each embedded type: an interface embedding an interface extends it; a struct embedding a type implements it. */
  relation: ReceiverAncestryRelation;
};

export type ReceiverAncestry = {
  clauses: readonly ReceiverAncestorClause[];
  embeds?: readonly ReceiverAncestorEmbed[];
  /** Call names that add mixins to the declaring type, such as Ruby `include` and `prepend`. */
  mixinCalls?: readonly string[];
};

/**
 * An unnamed type whose body declares members and owns `this` and `super` for them: Java
 * `new Base() { ... }`, Kotlin `object : Base() { ... }`, PHP `new class extends Base { ... }`, and a
 * JavaScript or TypeScript class expression. Only code inside the body belongs to the unnamed type;
 * its heritage and constructor arguments belong to the enclosing owner.
 */
export type AnonymousOwnerForm = {
  /** Node type that declares the unnamed type. */
  nodeType: string;
  /** Child node type that holds its members. */
  bodyType: string;
  /**
   * Field of `nodeType` naming the one declared base when no `receiverAncestry` clause node holds it:
   * Java `new Base() { ... }` names its base in the creation's `type` field.
   */
  baseField?: string;
};

/** Node and field shapes for qualified names and member-access segments. */
export type QualifiedAccessShapes = Readonly<{
  containingTypes?: ReadonlySet<string>;
  parentFields?: Readonly<Record<string, string>>;
  baseFields?: Readonly<Record<string, Readonly<{ owner: string; name: string }>>>;
  segmentTypes?: ReadonlySet<string>;
  unwrapNameTypes?: ReadonlySet<string>;
  quotedSegments?: boolean;
  /** Keep the terminal declared type name instead of restoring its containing qualifier. */
  declaredTypeName?: "terminal";
  /** Type receiver capitalization reads identifier equality rather than the source prefix. */
  staticReceiverSpelling?: "normalized";
  /** A qualified type contains at least this many direct name segments. */
  minimumSegments?: number;
  /** Segment kinds allowed in constant-string lookup, in addition to plain identifiers. */
  constantSegmentTypes?: ReadonlySet<string>;
  /** These segments are literal member names even without a constant-string binding. */
  literalSegmentTypes?: ReadonlySet<string>;
  /** Expression shape whose selected property is a qualified-expression token. */
  expressionType?: string;
  /** Complex grammar-specific segment traversal, selected once by the caller. */
  typeSegments?: (node: SyntaxNodeLike) => SyntaxNodeLike[] | null;
}>;

export type MemberAccessRow = {
  /** Why the language has no member-access capability at all; only document, style, and data formats set it. */
  omittedReason?: string;
  /** Member-expression node type for a support whose `nodeTypes.memberExpression` capability is absent. */
  memberExpressionType?: string;
  /** Qualified access syntax; absent keeps the generic access rules. */
  qualifiedAccess?: QualifiedAccessShapes;
  /** Node types added to the shared traversal base set in `memberAccessTraversalTypes`. */
  extraTraversalTypes?: readonly string[];
  /** Node types added to the shared generic member-access list in `isMemberAccessNode`. */
  extraMemberAccessTypes?: readonly string[];
  /** Generic member-access types that are namespace paths in this grammar instead. */
  namespacePathTypes?: Readonly<Record<string, true>>;
  /** Extraction shapes for `getMemberAccessParts`, tried in order before the shared generic default. */
  memberAccessShapes?: readonly MemberAccessShape[];
  /** Why the language declares no shapes of its own: the shared generic default is its extraction. */
  memberAccessOmittedReason?: string;
  /** Kotlin fallback: a degraded `navigation_suffix` leaves the property as the expression's last named child. */
  navigationFallbackLastChild?: true;
  /**
   * Node that wraps a member's name inside its member access (`navigation_suffix`). Goto at a wrapped name checks the
   * access for an unresolved receiver, as it does a name that is the access's own child.
   */
  memberNameWrapperType?: string;
  /**
   * Goto reports a member of an unresolved receiver as not found instead of reading it as a bare name, as in every
   * language with receiver keywords, though this language has none.
   */
  unresolvedMemberMiss?: true;
  /** Identifiers that name the type declaring the calling member. */
  receiverKeywords?: ReceiverKeywords;
  /**
   * A receiver keyword may also be spelled as a zero-argument call to that keyword identifier
   * (Python's `super()`, which has no bare-name form unlike `self`/`cls`). Absent for every
   * language whose receiver keywords are always bare names.
   */
  receiverKeywordCallShape?: true;
  /** Why the language declares no receiver keywords. */
  receiverKeywordsOmittedReason?: string;
  /** Language syntax that declares ancestors visible to own-type and supertype receivers. */
  receiverAncestry?: ReceiverAncestry;
  /** Unnamed type bodies that own `this` and `super` for the members declared in them. */
  anonymousOwners?: readonly AnonymousOwnerForm[];
  /**
   * Member syntax can name a free function (`!isMember`): Kotlin extensions
   * (`fun Widget.describe()`) and Go methods, which are indexed as free functions.
   * Swift extensions, Rust methods, and C# extension methods are `isMember`, so they
   * stay on the member path and do not set this flag.
   */
  memberCallNamesFreeFunction?: true;
  /** Why a member call cannot name a free function in this language. */
  memberCallNamesFreeFunctionOmittedReason?: string;
};

/** C models dotted access as `field_expression`; C++ also exposes scoped `qualified_identifier`. */
const C_FIELD_ACCESS_SHAPE: MemberAccessShape = {
  nodeTypes: ["field_expression"],
  object: { field: "argument", fallbackIndex: 0 },
  property: { field: "field", fallbackIndex: 2 },
};

const CPP_QUALIFIED_ACCESS_SHAPE: MemberAccessShape = {
  nodeTypes: ["qualified_identifier"],
  object: { field: "scope", fallbackIndex: 0 },
  property: { field: "name", fallbackIndex: 2 },
};

const THIS_SUPER_RECEIVERS: ReceiverKeywords = { own: ["this"], instanceOwn: ["this"], supertype: ["super"] };

/** A JavaScript or TypeScript class expression (`const X = class extends Base { ... }`) is a value, not a declaration. */
const JS_TS_ANONYMOUS_OWNERS: readonly AnonymousOwnerForm[] = [{ nodeType: "class", bodyType: "class_body" }];

export const MEMBER_ACCESS_ROWS: Record<string, MemberAccessRow> = {
  adoc: { omittedReason: "AsciiDoc document format; embedded code blocks parse as their own language." },
  astro: { omittedReason: "Astro document format; scripts parse as js/ts and templates as html." },
  c: {
    memberAccessShapes: [C_FIELD_ACCESS_SHAPE],
    receiverKeywordsOmittedReason:
      "C has no receiver keyword; member access always names an explicit object or pointer.",
    memberCallNamesFreeFunctionOmittedReason: "A member expression names a field of an object, not a free function.",
    unresolvedMemberMiss: true,
  },
  cpp: {
    memberAccessShapes: [C_FIELD_ACCESS_SHAPE, CPP_QUALIFIED_ACCESS_SHAPE],
    receiverKeywords: { own: ["this"], instanceOwn: ["this"], supertype: [] },
    receiverAncestry: { clauses: [{ nodeType: "base_class_clause", relation: "extends" }] },
    memberCallNamesFreeFunctionOmittedReason:
      "A member call on an object or parameter cannot name a namespace free function.",
  },
  css: { omittedReason: "Style language; no member-access concept." },
  csharp: {
    qualifiedAccess: {
      containingTypes: new Set(["qualified_name"]),
      parentFields: { alias_qualified_name: "alias" },
      unwrapNameTypes: new Set(["generic_name"]),
      literalSegmentTypes: new Set(["identifier"]),
      quotedSegments: true,
      declaredTypeName: "terminal",
      staticReceiverSpelling: "normalized",
    },
    extraTraversalTypes: ["qualified_name", "alias_qualified_name"],
    extraMemberAccessTypes: ["alias_qualified_name", "conditional_access_expression"],
    memberAccessShapes: [
      {
        nodeTypes: ["conditional_access_expression"],
        object: { field: "condition", fallbackIndex: 0 },
        property: (node) => {
          const call = node.parent;
          if (call?.type !== "invocation_expression" || call.childForFieldName("function")?.id !== node.id) return null;
          const binding = node.namedChildren.find((child) => child.type === "member_binding_expression");
          return binding?.namedChildren[0] ?? null;
        },
      },
      {
        nodeTypes: ["alias_qualified_name"],
        object: { field: "alias", fallbackIndex: 0 },
        property: { field: "name", fallbackIndex: 2 },
      },
      { object: { index: 0 }, property: { index: 2 } },
    ],
    receiverKeywords: { own: ["this"], instanceOwn: ["this"], supertype: ["base"] },
    receiverAncestry: {
      clauses: [{ nodeType: "base_list", relation: "superclass-first", supertype: "first-child" }],
    },
    memberCallNamesFreeFunctionOmittedReason:
      "Extension methods are members; a free function is not called with member syntax.",
  },
  go: {
    qualifiedAccess: { baseFields: { qualified_type: { owner: "package", name: "name" } } },
    extraTraversalTypes: ["qualified_type"],
    extraMemberAccessTypes: ["qualified_type"],
    memberAccessShapes: [{ nodeTypes: ["qualified_type"], object: { namedIndex: 0 }, property: { namedIndex: 1 } }],
    // Go has no receiver keyword: a method call's receiver is an ordinary value. The row still
    // exists so go receivers must be proven rather than falling back to a bare name.
    receiverKeywords: { own: [], instanceOwn: [], supertype: [] },
    receiverAncestry: {
      clauses: [],
      embeds: [
        { body: "interface_type", member: "type_elem", relation: "extends" },
        {
          body: "struct_type",
          memberList: "field_declaration_list",
          member: "field_declaration",
          typeField: "type",
          nameless: true,
          relation: "implements",
        },
      ],
    },
    memberCallNamesFreeFunction: true,
  },
  hbs: { omittedReason: "Handlebars document format; embedded scripts parse as their own language." },
  html: { omittedReason: "Document format; embedded scripts parse as their own language." },
  java: {
    qualifiedAccess: {
      containingTypes: new Set(["scoped_type_identifier"]),
      constantSegmentTypes: new Set(["type_identifier"]),
      literalSegmentTypes: new Set(["identifier", "type_identifier"]),
      typeSegments: javaQualifiedTypeSegments,
    },
    extraTraversalTypes: ["field_access", "scoped_identifier", "scoped_type_identifier"],
    memberAccessShapes: [
      {
        nodeTypes: ["method_invocation"],
        object: { field: "object", fallbackIndex: 0 },
        property: { field: "name", fallbackIndex: 2 },
      },
      {
        nodeTypes: ["scoped_identifier", "scoped_type_identifier"],
        object: { field: "scope", fallbackIndex: 0 },
        property: { field: "name", fallbackIndex: 2 },
      },
    ],
    receiverKeywords: THIS_SUPER_RECEIVERS,
    receiverAncestry: {
      clauses: [
        { nodeType: "superclass", relation: "extends", supertype: "all" },
        { nodeType: "super_interfaces", relation: "implements" },
        { nodeType: "extends_interfaces", relation: "extends" },
      ],
    },
    anonymousOwners: [{ nodeType: "object_creation_expression", bodyType: "class_body", baseField: "type" }],
    memberCallNamesFreeFunctionOmittedReason: "A method call names a member of the receiver type, not a free function.",
  },
  js: {
    memberAccessOmittedReason:
      "The shared generic default already reads member_expression's object and property fields.",
    receiverKeywords: THIS_SUPER_RECEIVERS,
    receiverAncestry: { clauses: [{ nodeType: "class_heritage", relation: "extends", supertype: "all" }] },
    anonymousOwners: JS_TS_ANONYMOUS_OWNERS,
    memberCallNamesFreeFunctionOmittedReason:
      "Member syntax names an object property; a free function is not called that way.",
  },
  kotlin: {
    qualifiedAccess: {
      containingTypes: new Set(["user_type"]),
      segmentTypes: new Set(["identifier"]),
      minimumSegments: 2,
      expressionType: "navigation_expression",
      typeSegments: kotlinQualifiedTypeSegments,
      quotedSegments: true,
    },
    memberAccessShapes: [
      { nodeTypes: ["navigation_expression"], object: { namedIndex: 0 }, property: { navigation: true } },
    ],
    navigationFallbackLastChild: true,
    receiverKeywords: THIS_SUPER_RECEIVERS,
    receiverAncestry: {
      // Kotlin does not require the class to come first (`class C : I, Base()`); the declaration keyword picks it.
      clauses: [{ nodeType: "delegation_specifiers", relation: "superclass-first", supertype: "all" }],
    },
    anonymousOwners: [{ nodeType: "object_literal", bodyType: "class_body" }],
    memberCallNamesFreeFunction: true,
  },
  less: { omittedReason: "Style language; no member-access concept." },
  markdown: { omittedReason: "Document format; fenced code blocks parse as their own language." },
  mdx: { omittedReason: "MDX document format; scripts parse as js/ts and templates as html." },
  php: {
    namespacePathTypes: { qualified_name: true },
    extraMemberAccessTypes: [
      "member_call_expression",
      "nullsafe_member_call_expression",
      "scoped_call_expression",
      "class_constant_access_expression",
    ],
    memberAccessShapes: [
      {
        nodeTypes: ["member_call_expression", "nullsafe_member_call_expression"],
        object: { field: "object", fallbackIndex: 0 },
        property: { field: "name", fallbackIndex: 2 },
      },
      {
        nodeTypes: ["scoped_call_expression"],
        object: { field: "scope", fallbackIndex: 0 },
        property: { field: "name", fallbackIndex: 2 },
      },
      {
        nodeTypes: ["class_constant_access_expression"],
        object: { namedIndex: 0 },
        property: { namedIndex: 1 },
      },
    ],
    receiverKeywords: {
      own: ["$this", "self", "static"],
      instanceOwn: ["$this"],
      supertype: ["parent"],
      supertypeScope: "any",
    },
    receiverAncestry: {
      clauses: [
        { nodeType: "base_clause", relation: "extends", supertype: "all" },
        { nodeType: "class_interface_clause", relation: "implements" },
        { nodeType: "use_declaration", relation: "trait", each: true },
      ],
    },
    anonymousOwners: [{ nodeType: "anonymous_class", bodyType: "declaration_list" }],
    memberCallNamesFreeFunctionOmittedReason: "A member or scoped call names a class member, not a free function.",
  },
  python: {
    memberExpressionType: "attribute",
    memberAccessShapes: [
      { object: { field: "object", fallbackIndex: 0 }, property: { field: "attribute", fallbackIndex: 2 } },
    ],
    receiverKeywords: { own: ["self", "cls"], instanceOwn: ["self"], supertype: ["super"] },
    receiverKeywordCallShape: true,
    receiverAncestry: { clauses: [{ nodeType: "argument_list", relation: "extends" }] },
    memberCallNamesFreeFunctionOmittedReason:
      "Attribute access names a member; a free function is not called that way.",
  },
  rst: { omittedReason: "reStructuredText document format; embedded code blocks parse as their own language." },
  ruby: {
    qualifiedAccess: { literalSegmentTypes: new Set(["identifier"]) },
    memberExpressionType: "call",
    memberAccessShapes: [
      {
        nodeTypes: ["scope_resolution"],
        object: { field: "scope", fallbackIndex: 0 },
        property: { field: "name", fallbackIndex: 2 },
      },
      // Ruby models every other member access as a `call` node with receiver and method fields.
      { object: { field: "receiver", fallbackIndex: 0 }, property: { field: "method", fallbackIndex: 2 } },
    ],
    receiverKeywords: { own: ["self"], instanceOwn: ["self"], supertype: [] },
    receiverAncestry: {
      clauses: [{ nodeType: "superclass", relation: "extends", supertype: "all" }],
      mixinCalls: ["include", "extend", "prepend"],
    },
    memberCallNamesFreeFunctionOmittedReason: "A call with a receiver names a method, not a free function.",
  },
  rust: {
    qualifiedAccess: {
      containingTypes: new Set(["scoped_type_identifier"]),
      literalSegmentTypes: new Set(["identifier"]),
    },
    extraTraversalTypes: ["scoped_identifier"],
    memberAccessShapes: [
      {
        nodeTypes: ["scoped_identifier"],
        object: { field: "path", fallbackIndex: 0 },
        property: { field: "name", fallbackIndex: 2 },
      },
    ],
    receiverKeywords: { own: ["self", "Self"], instanceOwn: ["self"], supertype: [] },
    memberCallNamesFreeFunctionOmittedReason: "Methods are members; a free function is not invoked with member syntax.",
  },
  scss: { omittedReason: "Style language; no member-access concept." },
  svelte: { omittedReason: "Svelte component format; script blocks parse as js/ts and templates as html." },
  sql: { omittedReason: "Data language; no member-access concept." },
  terraform: {
    omittedReason:
      "Configuration language; `var.x`, `module.m.out`, and resource addresses resolve in src/languages/terraform/, not through member access.",
  },
  swift: {
    memberAccessShapes: [
      { nodeTypes: ["navigation_expression"], object: { namedIndex: 0 }, property: { navigation: true } },
    ],
    memberNameWrapperType: "navigation_suffix",
    receiverKeywords: { own: ["self", "Self"], instanceOwn: ["self"], staticOwn: ["Self"], supertype: ["super"] },
    receiverAncestry: {
      clauses: [
        {
          nodeType: "inheritance_specifier",
          relation: "superclass-first",
          each: true,
          supertype: "first-match",
        },
      ],
    },
    memberCallNamesFreeFunctionOmittedReason:
      "Extension methods are members; a free function is not called with member syntax.",
  },
  ts: {
    memberAccessOmittedReason:
      "The shared generic default already reads member_expression's object and property fields.",
    receiverKeywords: THIS_SUPER_RECEIVERS,
    receiverAncestry: {
      clauses: [
        { nodeType: "extends_clause", relation: "extends", field: "value", supertype: "all" },
        { nodeType: "implements_clause", relation: "implements" },
        { nodeType: "extends_type_clause", relation: "extends" },
      ],
    },
    anonymousOwners: JS_TS_ANONYMOUS_OWNERS,
    memberCallNamesFreeFunctionOmittedReason:
      "Member syntax names an object property; a free function is not called that way.",
  },
  tsx: {
    memberAccessOmittedReason:
      "The shared generic default already reads member_expression's object and property fields.",
    receiverKeywords: THIS_SUPER_RECEIVERS,
    receiverAncestry: {
      clauses: [
        { nodeType: "extends_clause", relation: "extends", field: "value", supertype: "all" },
        { nodeType: "implements_clause", relation: "implements" },
        { nodeType: "extends_type_clause", relation: "extends" },
      ],
    },
    anonymousOwners: JS_TS_ANONYMOUS_OWNERS,
    memberCallNamesFreeFunctionOmittedReason:
      "Member syntax names an object property; a free function is not called that way.",
  },
  vue: { omittedReason: "Vue component format; script blocks parse as js/ts and templates as html." },
  zig: {
    memberAccessOmittedReason: "No per-language extraction today; the shared generic default is zig's behavior.",
    receiverKeywords: { own: ["self"], instanceOwn: ["self"], supertype: [] },
    memberCallNamesFreeFunctionOmittedReason: "A member call names a container member, not a free function.",
  },
};

/** Every language that declares receiver keywords, guarded by the registry-consistency test. */
export const receiverKeywordLanguageIds: readonly string[] = Object.keys(MEMBER_ACCESS_ROWS).filter(
  (languageId) => MEMBER_ACCESS_ROWS[languageId]!.receiverKeywords !== undefined,
);

/**
 * Body child type per unnamed-type node type. Languages that declare the same node type agree on its
 * body, so a language-agnostic ancestor walk can ask by node type alone.
 */
const ANONYMOUS_OWNER_BODY_TYPES: ReadonlyMap<string, string> = new Map(
  Object.values(MEMBER_ACCESS_ROWS).flatMap((row) =>
    (row.anonymousOwners ?? []).map((form): [string, string] => [form.nodeType, form.bodyType]),
  ),
);

/** Child node type holding the members of an unnamed type node, or undefined when `nodeType` is no unnamed type. */
export function anonymousOwnerBodyType(nodeType: string): string | undefined {
  return ANONYMOUS_OWNER_BODY_TYPES.get(nodeType);
}

/** The unnamed-type form that `nodeType` takes in `languageId`, when the language has one. */
export function anonymousOwnerForm(languageId: string, nodeType: string): AnonymousOwnerForm | undefined {
  return MEMBER_ACCESS_ROWS[languageId]?.anonymousOwners?.find((form) => form.nodeType === nodeType);
}

/** Languages that emit proven receiver `calls` edges from the shared keyword table. */
export function supportsReceiverCallEdges(languageId: string): boolean {
  return MEMBER_ACCESS_ROWS[languageId]?.receiverKeywords !== undefined;
}

/** Languages where goto and references require proven receivers and do not fall back to a bare name. */
export function supportsReceiverMemberNavigation(languageId: string): boolean {
  return MEMBER_ACCESS_ROWS[languageId]?.receiverKeywords !== undefined;
}

export function keywordReceiverKind(languageId: string, receiverName: string): "own" | "supertype" | null {
  const keywords = MEMBER_ACCESS_ROWS[languageId]?.receiverKeywords;
  if (!keywords) return null;
  if (keywords.own.includes(receiverName)) return "own";
  if (keywords.supertype.includes(receiverName)) return "supertype";
  return null;
}

/**
 * Instance-own keywords (`this`, `$this`) require instance members.
 * Other own keywords name the declaring type and may still bind instance members
 * (PHP `self::` / `static::` late static binding), so they do not force a static-only filter.
 */
export function ownReceiverMemberScope(languageId: string, receiverName: string): "instance" | "static" | "any" | null {
  const keywords = MEMBER_ACCESS_ROWS[languageId]?.receiverKeywords;
  if (!keywords?.own.includes(receiverName)) return null;
  if (keywords.staticOwn?.includes(receiverName)) return "static";
  return keywords.instanceOwn.includes(receiverName) ? "instance" : "any";
}

export function isKeywordReceiver(languageId: string, receiverName: string): boolean {
  return keywordReceiverKind(languageId, receiverName) !== null;
}

/** Whether `receiver.name()` can refer to a free function rather than only a member. */
export function memberSyntaxNamesFreeFunction(languageId: string): boolean {
  return !!MEMBER_ACCESS_ROWS[languageId]?.memberCallNamesFreeFunction;
}
