/** Types of the per-language member lookup policies in this directory. */
import type {
  CallResultBinding,
  ReceiverBinding,
  ReceiverMemberScope,
} from "../../graphs/symbol-graph-detailed/receiver-types.js";
import type { LanguageSupport } from "../../languages.js";
import type { CallableArity, CallableIdentity, GraphParameterShapes } from "../../languages/callable-arity.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../../languages/types.js";
import type { MemberAccessRow } from "../../util/member-access-tables.js";
import type { FileId, Range } from "../../types.js";
import type { MemberScope, MemberSelectionOptions } from "../member-selection-types.js";
import type { JvmTypeNameResolver, PositionedNameResolver } from "../name-resolution-types.js";
import type { ImportNameResolutionOptions } from "../import-name-types.js";
import type { ParsedFileContext } from "../parse-context.js";
import type { Binding, ScopeIndex } from "../scope-types.js";
import type { ParameterReferenceScanFilter } from "../reference-scan-types.js";
import type {
  GoToResult,
  ImportBinding,
  ModuleIndex,
  ParseErrorRange,
  ProjectIndex,
  Reference,
  ResolvedExport,
  SymbolDef,
  SymbolKind,
} from "../types.js";
import type { SharedOwnerRules } from "./owner-identity-types.js";
import type { ImplicitReceiverRules, MemberUseSyntax } from "./receiver-syntax-types.js";
import type { PhpObjectCreationKeyword } from "./receiver-operation-types.js";
type BoundedReceiverReferences = {
  keys: ReadonlySet<string>;
  findUnprovenFile?(this: void): FileId | undefined | Promise<FileId | undefined>;
};

export type ReceiverReferenceScan = {
  additionalSites?: ParameterReferenceScanFilter;
  candidates(
    index: ProjectIndex,
    definition: SymbolDef,
    definitionName: SyntaxNodeLike,
    support: LanguageSupport,
    references: readonly Reference[],
    counterpart: SymbolDef | undefined,
  ): BoundedReceiverReferences | Promise<BoundedReceiverReferences>;
};

/** The detailed-graph edge a resolved member call records. */
export type MemberCallEdge = "calls" | "instantiates";

/**
 * How a member name is used at its site. `unbound` is an unapplied `Type.member`, which can name a static member or
 * a method but not an instance property.
 */
export type MemberUse = "call" | "value" | "unbound" | "type";
/**
 * Whether a supertype outside the project, spelled `spelling` in `module`, is a known external type that lacks the
 * member being looked up. A hierarchy walk that meets such a supertype keeps going instead of giving up.
 */
export type ExternalBaseOmits = (spelling: string, module: ModuleIndex) => boolean;

/** What a typed implicit receiver, such as a Kotlin lambda's, says about a bare call named `member`. */
export type ReceiverTypeMember =
  | { status: "member"; member: SymbolDef }
  /** The type may declare it: an overload set the argument count does not settle, a hidden member, or an unindexed supertype. */
  | { status: "unproven"; blocksFallback?: true }
  /** The type and every supertype lack it, so lookup continues with the next receiver. */
  | { status: "omitted" };

/**
 * Navigation helpers a policy needs but cannot import: the modules that define them import this registry, and a policy
 * that imported them back would close a dependency cycle. Each consumer passes the helpers it already imports.
 */
export type MemberLookupDeps = {
  memberContainerForDefinition(index: ProjectIndex, definition: SymbolDef): SymbolDef | undefined;
  declarationReaches(
    this: void,
    index: ProjectIndex,
    from: SymbolDef,
    target: { file: FileId; containerStart: number },
    ignoreExternalBases?: true,
  ): Promise<"yes" | "no" | "unknown">;
  findReceiverTypeMember(
    index: ProjectIndex,
    module: ModuleIndex,
    use: SyntaxNodeLike,
    receiver: SymbolDef,
    member: string,
    argumentCount: number | undefined,
    externalBaseOmits?: ExternalBaseOmits,
    memberUse?: MemberUse,
  ): Promise<ReceiverTypeMember>;
  resolveQualifiedCppOwner(
    index: ProjectIndex,
    module: ModuleIndex,
    path: readonly string[],
  ): Promise<SymbolDef | null>;
  resolveJvmQualifiedPath(
    index: ProjectIndex,
    useFile: string,
    languageId: "java" | "kotlin",
    owner: SymbolDef | null,
    path: readonly string[],
    typeOnly: boolean,
  ): SymbolDef | null;
  getScopeIndex(
    index: ProjectIndex,
    module: ModuleIndex,
    source: string,
    support: LanguageSupport,
    tree: SyntaxTreeLike,
  ): ScopeIndex;
  pythonImportAtUse(
    module: ModuleIndex,
    node: SyntaxNodeLike,
    source: string,
    tree: SyntaxTreeLike,
    support: LanguageSupport,
    scope: ScopeIndex,
    name?: string,
  ): ImportBinding | null | undefined;
  pythonDottedPhraseAtUse(
    index: ProjectIndex,
    module: ModuleIndex,
    node: SyntaxNodeLike,
    phrase: string,
    source: string,
    tree: SyntaxTreeLike,
    support: LanguageSupport,
    scope: ScopeIndex,
    rootName?: string,
  ): string | null | undefined;
  resolveExportPath(
    index: ProjectIndex,
    file: string,
    path: readonly string[],
    support: LanguageSupport,
  ): SymbolDef | undefined;
  nameNodeForDef(context: ParsedFileContext, def: SymbolDef): SyntaxNodeLike | null;
  sameParameterTypes(index: ProjectIndex, left: SymbolDef, right: SymbolDef): Promise<boolean>;
  memberAcceptsCallAt(
    index: ProjectIndex,
    member: SymbolDef,
    callee: SyntaxNodeLike,
    source: string,
    languageId: string,
  ): boolean;
  /** The type `name` declared inside the body of the type `owner`, for a language that nests types. */
  nestedTypeOf(index: ProjectIndex, owner: SymbolDef, name: string, useFile: string): Promise<SymbolDef | undefined>;
  declaresMembers(def: SymbolDef): boolean;
  nearestMemberContainer(node: SyntaxNodeLike): SyntaxNodeLike | null;
  keywordClassRefFromDef(index: ProjectIndex, def: SymbolDef): Promise<MemberOwnerRef | null>;
  keywordClassRefFromNode(index: ProjectIndex, mod: ModuleIndex, node: SyntaxNodeLike): Promise<MemberOwnerRef | null>;
  /** The types `owner` inherits from or conforms to that the project declares. */
  baseOwnersOf(
    index: ProjectIndex,
    owner: MemberOwnerRef,
    options?: { classOnly: boolean; unresolved(this: void, spelling: string, simpleName?: string): void },
  ): Promise<readonly MemberOwnerRef[]>;
  /** Whether another part or a base may provide a header parameter's property instead of synthesizing it here. */
  headerParameterMayBeInherited(index: ProjectIndex, owner: MemberOwnerRef, name: string): Promise<boolean>;
  /** Existing C# partial-type lookup, including whether every source part can be inspected. */
  sharedOwnerParts(
    index: ProjectIndex,
    owner: MemberOwnerRef,
  ): Promise<{ parts: readonly MemberOwnerRef[]; complete: boolean }>;
  resolveSharedOwnerContainers(params: {
    index: ProjectIndex;
    ownerFile: string;
    ownerContainer: SyntaxNodeLike;
    ownerSource: string;
    languageId: string;
  }): Promise<MemberOwnerRef[]>;
  findDirectLocalsWithinNode(
    locals: readonly SymbolDef[],
    name: string | undefined,
    container: SyntaxNodeLike,
    context: ParsedFileContext,
    normalize: (name: string) => string,
  ): SymbolDef[];
  hasStaticModifier(local: SymbolDef, context: ParsedFileContext, container: SyntaxNodeLike): boolean;
  /** The type a typealias provably names, or the declaration itself when it is not an alias. */
  typeAliasTarget(index: ProjectIndex, def: SymbolDef): Promise<SymbolDef | undefined>;
  /** The type declaration (or typealias) a type name names in `mod`, when the project declares exactly one. */
  resolveTypeContainer(
    index: ProjectIndex,
    mod: ModuleIndex,
    name: string,
    normalize: (name: string) => string,
  ): SymbolDef | undefined;
  /** Appends to `matches` the locals named `name` that `container` declares directly, as keyword lookup reads them. */
  appendDirectKeywordMembers(
    locals: readonly SymbolDef[],
    name: string,
    container: SyntaxNodeLike,
    context: ParsedFileContext,
    normalize: (name: string) => string,
    predicate: ((local: SymbolDef) => boolean) | undefined,
    matches: SymbolDef[],
  ): void;
};

/** A type that declares members: where it is written, and the syntax of its body. */
export type MemberWalkOwner = { file: string; context: ParsedFileContext; container: SyntaxNodeLike };

/** A type's owner record: where it is written, the syntax of its body, and its module's facts. */
export type MemberOwnerRef = MemberWalkOwner & { module: ModuleIndex };

/** The symbol graph facts a rename linkage check reads. */
export type RenameLinkageGraph = {
  nodes: ReadonlyMap<string, { name: string }>;
  edges: readonly { from: string; to: string; label?: string }[];
};

/** What one language decides inside a member lookup that visits every level of a type hierarchy. */
export type MemberWalkRules = {
  /** Overloads declared at different levels of the hierarchy compete, so the walk visits every level first. */
  spansHierarchy: boolean;
  /** Whether the use may name `member`, whose own file and syntax are `memberContext` (lexical access rules). */
  memberVisible(member: SymbolDef, memberContext: ParsedFileContext): boolean;
  /** Runs after one owner's matching members are collected; may remove members another one of them stands for. */
  afterOwnerMatches(
    owner: MemberWalkOwner,
    start: MemberWalkOwner,
    matches: readonly SymbolDef[],
    visible: Set<SymbolDef>,
    scopeByMember: ReadonlyMap<SymbolDef, MemberScope>,
  ): Promise<void>;
  /** Narrows `visible` to the members the use can name, and returns the use kind the selection may still prefer. */
  selectionUse(
    visible: Set<SymbolDef>,
    use: MemberUse | undefined,
    scopeByMember: ReadonlyMap<SymbolDef, MemberScope>,
  ): MemberUse | undefined;
  /** Whether a member of the type hides an inherited one without matching its signature. */
  hidesInherited(member: SymbolDef, inherited: SymbolDef): boolean;
  /** Whether the call's syntax accepts the member, labels included. */
  acceptsCall(member: SymbolDef): boolean;
  /** Whether the call's syntax fits the member when only its argument count may differ. */
  fitsCall(member: SymbolDef): boolean;
  /** Whether the first level of the hierarchy that declares the name offers the stand-in for a call it does not fit. */
  standInAtFirstDeclaringLevel: boolean;
  /** The bases one part of a type declares reach every other part: a Swift type and its extensions are one type. */
  partsShareBases: boolean;
  /** The owners that a constraint on the owner's own syntax adds as bases: a Swift `where Self: Q` extension. */
  constraintBases(owner: MemberOwnerRef): Promise<MemberOwnerRef[]>;
};

/** What one language decides for `receiver.member` once the receiver names a type or a value. */
export type MemberAccessRules = {
  /** An unapplied `Type.member` reads every member scope, not only the receiver's. */
  anyScope: boolean;
  use: MemberUse | undefined;
  /** Set when a failed hierarchy lookup is final: no by-name lookup may bind another declaration. */
  missReason: string | undefined;
  /** Why a member the lookup found cannot be what the use names, if it cannot. */
  unnameableMember(member: SymbolDef, isStatic: () => boolean): string | undefined;
};

/** Parsed class facts cached by the existing receiver-resolution path. */
export type ReceiverClassRef = {
  def: SymbolDef;
  container: SyntaxNodeLike;
  context: ParsedFileContext;
  module: ModuleIndex;
};

export type ReceiverResolutionCache = {
  classRefs: Map<string, Promise<ReceiverClassRef | null>>;
  members: Map<string, Promise<SymbolDef | undefined>>;
};

/** Arguments already available to positioned member access resolution. */
export type ReceiverAccessContext = {
  index: ProjectIndex;
  mod: ModuleIndex;
  node: SyntaxNodeLike;
  source: string;
  tree: SyntaxTreeLike;
  sup: LanguageSupport;
  scopeIndex?: ScopeIndex;
  resolveLexicalBinding?: (expression: SyntaxNodeLike) => SymbolDef | null;
  resolveJvmTypeName: JvmTypeNameResolver;
  loadParsedFile?: (file: string) => Promise<ParsedFileContext | null>;
  resolveWrittenOwner(receiver: SyntaxNodeLike): Promise<SymbolDef | null | undefined>;
  deps: MemberLookupDeps;
  pythonReceiverResolutionCache?: ReceiverResolutionCache;
};

/** Receiver facts and dependencies already available to member navigation. */
export type ReceiverResolutionContext = {
  index: ProjectIndex;
  object: SyntaxNodeLike;
  source: string;
  support: LanguageSupport;
  resolveExpression: (expression: SyntaxNodeLike) => Promise<ResolvedExport | null>;
  module: ModuleIndex;
  getScopeIndex: () => ScopeIndex;
  proof?: ReceiverBinding | null;
  resolvedDirect?: ResolvedExport | null;
  tree?: SyntaxTreeLike;
};

export type ResolvedReceiver = {
  def: SymbolDef;
  memberScope: ReceiverMemberScope;
  runtimeTypeOnly?: true;
};

/**
 * How a constructed receiver (`new T()`, `T()`, `T.new`) names its type where the language departs from the generic
 * local, expression, and named lookup.
 */
export type ReceiverConstructionRules = Readonly<{
  /** A qualified type resolves through namespace-aware qualified lookup, any other through the receiver expression. */
  namespaceQualifiedTypes?: true;
  /** A scope path (`a::B`) names the owner the qualified owner lookup proves, before any other lookup. */
  scopePathTypes?: true;
  /** The type resolves through the namespace symbol table before any other lookup. */
  namespaceSymbolTypes?: true;
}>;

/**
 * How a member access (`a.b.c`) resolves its receiver chain and member where the language departs from the generic
 * lexical, import, local, star, receiver, and member path of `resolveMemberAccessDefinition`.
 */
export type AccessTraversalRules = Readonly<{
  /** A name that ends a constant path (`Outer::Tool`) names that constant first; an unproven or undeclared qualifier misses. */
  constantPaths?: true;
  /** The last name of a qualified type in a type position is decided by the JVM type-name lookup. */
  qualifiedTypeNames?: true;
  /** A receiver of this node type is a type name (`Outer.Inner` as a user type), resolved by the JVM type-name lookup. */
  typeNameType?: string;
  /**
   * Names follow enclosing-namespace lookup: a nearer lexical name or enclosing member hides an alias, aliases and
   * `using` directives apply per namespace block, `X::` reads aliases only, and an unbound dotted root is a namespace.
   */
  namespaceScopes?: true;
  /** The import binding in force at a use decides it, in source order; a local value never falls back to an import. */
  positionedImports?: true;
  /** Resolve a bare receiver in expression scope, including through the implicit receiver. */
  positionedReceiverNames?: true;
  /** An unaliased dotted import (`import a.b`) binds the package `a`, and its dotted phrases name the modules. */
  dottedImports?: true;
  /** The innermost namespace import of a name binds it first, then a named or default import. */
  innermostNamespaceImports?: true;
  /** A named import of a module (`use crate::util`) names that module's namespace. */
  moduleNamedImports?: true;
  /** An unbound name may name a declaration of the same package or module. */
  unitPeerNames?: true;
  /** A proven anonymous receiver body can declare a member without an indexed type owner. */
  anonymousBodyMember?(
    type: SyntaxNodeLike,
    receiver: SyntaxNodeLike,
    member: string,
    file: FileId,
    support: LanguageSupport,
    scopeIndex: () => ScopeIndex,
  ): SymbolDef | undefined;
  /** A member of a named type resolves on the type, then among the type file's functions that its name reaches. */
  typeFileMembers?: true;
  /** Node types of a scoped name (`a.b.C`) whose scope and name fields read as a receiver chain. */
  scopedNameTypes?: Readonly<Record<string, true>>;
  /**
   * A receiver member resolves through the class hierarchy, where instance attributes and properties take part. A
   * receiver attribute assignment (`self.x = ...`) stands for the member goto proves, and a property's accessors keep
   * its references partial.
   */
  classAttributeMembers?: true;
  /** A property access of this node type inside a trait may name a property that a class using the trait declares. */
  traitPropertyAccessType?: string;
  /**
   * A scope-qualified member of this node type (`Owner::member`) resolves on the owner its qualifier names. Goto at a
   * name inside nested paths reads the outermost one, which resolves as a qualified name when its owner is no type.
   */
  scopedMemberType?: string;
  /**
   * A receiver the declaration lookups leave untyped has the class written for it: `this`, a data member named through
   * the implicit `this`, a variable, a dereference or subscript of a pointer or array, or a data member chain. The
   * access must match the written pointer levels (`->` needs a pointer).
   */
  writtenMemberTypes?: true;
}>;

/** An extension belongs to the call site's scope, not the nominal receiver's member table. */
export type ReceiverExtensionRules = {
  mayDeclare(index: ProjectIndex, mod: ModuleIndex, name: string): boolean;
  isDeclaration(definition: SymbolDef, name: SyntaxNodeLike): boolean;
  resolve(
    site: Pick<ReceiverAccessContext, "index" | "mod" | "node" | "resolveJvmTypeName"> & {
      deps: MemberLookupDeps;
      resolveType: (mod: ModuleIndex, parsed: ParsedFileContext, type: SyntaxNodeLike) => Promise<SymbolDef | null>;
    },
    receiver: SymbolDef,
    member: string,
    argumentCount: number | undefined,
  ): Promise<SymbolDef | undefined>;
};

/** Language-specific receiver paths; undefined continues the generic lookup. */
export type ReceiverHooks = Readonly<{
  ownMemberMissReason?: string;
  namedOwnMemberMissReason?: string;
  callablePropertyArity?: (name: SyntaxNodeLike) => CallableArity | null | undefined;
  implicit?: ImplicitReceiverRules;
  memberUse?: MemberUseSyntax;
  syntax?: ReceiverSyntaxRules;
  extensions?: ReceiverExtensionRules;
  /** Scope reachable through a named instance of a proven type. */
  valueMemberScope?: (owner: SymbolDef, use: MemberUse | undefined) => ReceiverMemberScope;
  /** A value name can also be a type name when both readings name the same type. */
  sameNameTypeQualifier?: true;
  construction?: ReceiverConstructionRules;
  access?: AccessTraversalRules;
  /** A call's trailing lambda must fit a callable's last parameter, so a member that cannot take one rejects the call. */
  trailingLambdaCalls?: true;
  /**
   * `this` inside a lambda that may have a receiver, or labeled (`this@label`), can name that receiver rather than the
   * enclosing type, which only the lambda-receiver lookup proves. A bare call inside such a lambda, or inside an
   * extension body, may likewise name a member of the implicit receiver.
   */
  lambdaReceiverThis?: true;
  resolveAccess?: (context: ReceiverAccessContext) => Promise<GoToResult | null | undefined>;
  resolveReceiver?: (context: ReceiverResolutionContext) => Promise<ResolvedReceiver | null | undefined>;
}>;

type OwnerMemberHidden = (useFile: string, member: SymbolDef, context: ParsedFileContext) => boolean;

/** Owners of one kind, by their declaration node type in navigation and their node kind in the detailed graph. */
type OwnerDeclarationKinds = Readonly<{
  nodeTypes: Readonly<Record<string, true>>;
  graphKinds: Readonly<Record<string, true>>;
}>;

/** Language-specific shared-owner, qualified-owner, and base lookup. */
export type OwnerHooks = Readonly<{
  shared?: SharedOwnerRules;
  /** Reject a keyword member name only if no indexed declaration could supply it. */
  mayDeclareKeywordMember?: (index: ProjectIndex, name: string, use?: MemberUse) => boolean;
  supertypeEntry?: (name: SyntaxNodeLike) => "invoked" | "bare" | null;
  implicitBase?: Readonly<{ clauseType: string; members: Readonly<Record<string, number>> }>;
  lookup?: Readonly<{
    hierarchy?: boolean;
    directFallback?: boolean;
    namespaceContainers?: Readonly<Record<string, true>>;
  }>;
  /** The body a non-type definition itself declares, never the surrounding statement. */
  valueMemberBody?: (name: SyntaxNodeLike) => SyntaxNodeLike | undefined;
  /** The declaration owning a named property whose non-dot uses may need a coverage check. */
  declaredPropertyOwner?: (name: SyntaxNodeLike) => SyntaxNodeLike | null;
  parameterTypeScope?: "namespace-region";
  /** Plain written type names whose bindings must be resolved at the annotation, not by module-wide spelling. */
  positionedTypeName?: string;
  /** A type alias that does not directly declare its own member body. */
  unrepresentedHeritageAlias?: (declaration: SyntaxNodeLike) => boolean;
  structuralPropertyOwner?: (name: SyntaxNodeLike) => SyntaxNodeLike | null;
  structuralPropertyMayBeGlobal?: (owner: SyntaxNodeLike) => boolean;
  /** A concrete member may supply an independently named structural property at runtime. */
  possibleStructuralImplementation?: (name: SyntaxNodeLike) => boolean;
  /** A collision check for a nonlexical structural property. */
  structuralRenameCollision?: (
    modules: Iterable<ModuleIndex>,
    definition: SymbolDef,
    newName: string,
    support: LanguageSupport,
  ) => SymbolDef | undefined;
  otherParts?: (
    locals: readonly SymbolDef[],
    container: SyntaxNodeLike,
    parsed: ParsedFileContext,
  ) => Iterable<SyntaxNodeLike>;
  inheritsMember?: (
    root: SyntaxNodeLike,
    ancestor: SyntaxNodeLike,
    memberName: () => SyntaxNodeLike | null | undefined,
  ) => boolean;
  /** Represent same-file merged interface declarations at a module's directly exported name. */
  mergedInterfaceExport?: (
    name: string,
    locals: readonly SymbolDef[],
    parsed: ParsedFileContext,
  ) => SymbolDef | undefined;
  memberHidden?: OwnerMemberHidden;
  sharedMemberHidden?: OwnerMemberHidden;
  nonInheritedStaticOwners?: OwnerDeclarationKinds;
  /**
   * Owners that declare members for the classes implementing them and never supply one (PHP interfaces). Member
   * selection reads them only when no class or composed owner of the receiver's hierarchy declares the name, so a method
   * a class inherits from its parent wins over the same method declared by an interface it implements. Reference
   * coverage of that inherited method and of the interface's method stays partial
   * (`inheritedContractImplementationFiles`): no rename links the two.
   */
  contractOwners?: OwnerDeclarationKinds;
  /** Methods whose names in an indexed inheritance family are not linked by reference collection. */
  inheritedMethodFamily?: "jvm" | "typescript";
  /** Packages that can supply an unqualified base without an explicit import. */
  inheritedMethodDefaultPackages?: ReadonlySet<string>;
  parts?: (args: {
    index: ProjectIndex;
    ownerFile: string;
    ownerContainer: SyntaxNodeLike;
    ownerSource: string;
    languageId: string;
  }) => Promise<readonly MemberOwnerRef[] | undefined>;
  qualified?: (
    index: ProjectIndex,
    mod: ModuleIndex,
    baseName: string,
    path: readonly string[],
    normalize: (name: string) => string,
    sup: LanguageSupport,
    use: { node: SyntaxNodeLike; source: string; tree: SyntaxTreeLike; scopeIndex?: ScopeIndex } | undefined,
    deps: MemberLookupDeps,
  ) => SymbolDef | null | undefined | Promise<SymbolDef | null | undefined>;
  bases?: (
    index: ProjectIndex,
    owner: MemberOwnerRef,
    deps: MemberLookupDeps,
  ) => Promise<readonly MemberOwnerRef[] | undefined>;
  /** A typealias names the declaration it provably reaches, so a base or receiver that names one reads that type. */
  aliasesReachDeclarations?: true;
  /** How a base clause spells its bases, where the grammar departs from the generic name and member-access walk. */
  heritage?: Readonly<{
    /** Base lists hold scope paths (`a::B`) behind access and `virtual` specifiers; each path names a qualified owner. */
    scopePaths?: true;
    /** Node type of a base spelled as a constant path (`Outer::Base`), read through the lexical constant scopes. */
    constantPathType?: string;
  }>;
  /** A qualified owner (`Outer.Inner`) is the type declared in the body of the type its first segment names. */
  nestedTypePaths?: true;
  /** A type's bases come from all of its parts; an interface offers its base interfaces only to an own receiver. */
  basesFromParts?: true;
  /** A simple base's named lookup reads the module scope, whose bindings depend on where the class body runs. */
  scopedBaseNames?: true;
  /**
   * Declaration type of an owner composed into a class body (a trait): selection reads composed owners, to any depth,
   * before the parent, and a supertype walk reads them only past its first, class-only level. A composed owner that is
   * not indexed may declare any member, so it keeps the references of a same-named member partial.
   */
  composedOwnerType?: string;
  /**
   * The member of the receiver type `receiverDef` that its own body does not declare: a method of a Rust `impl` block,
   * a Go method or embedded member across the package. `context`
   * and `locals` belong to the type's file, and the lookup runs once the body and its parts declare no such member.
   */
  receiverMembers?: (
    index: ProjectIndex,
    receiverDef: SymbolDef,
    member: string,
    context: ParsedFileContext,
    locals: readonly SymbolDef[],
    normalizeIdentifier: (name: string) => string,
    knownArgumentCount: number | undefined,
    deps: MemberLookupDeps,
  ) => SymbolDef | undefined | Promise<SymbolDef | undefined>;
  /** Project a syntax-only field onto its public declaration; null leaves its name unresolved. */
  receiverMemberTarget?: (
    index: ProjectIndex,
    member: SymbolDef,
    context: ParsedFileContext,
  ) => SymbolDef | null | undefined | Promise<SymbolDef | null | undefined>;
  /** A syntax hierarchy cannot rule out members declared outside the owner's body. */
  hierarchyOmissionUnproven?: true;
  /**
   * Why a member in the receiver file's package cannot be ruled out: a peer has no syntax tree. The unread file may
   * declare a method on the outer type that hides a promoted member. Neither navigation nor the graph guesses it.
   */
  unreadableReceiverPackage?: {
    (index: ProjectIndex, receiverFile: FileId): Promise<string | undefined>;
    (index: ProjectIndex, receiverFile: FileId, isUnreadable: (file: FileId) => boolean): string | undefined;
  };
}>;

/** Existing graph-pass state used by language-specific graph additions. */
export type GraphHookContext = {
  index: ProjectIndex;
  sup: LanguageSupport;
  source: string;
  tree: SyntaxTreeLike;
  moduleEntry: ModuleIndex;
  scopeIndex: ScopeIndex;
  deps: MemberLookupDeps;
  recordEdge: (fromId: string, toId: string, label?: string, site?: { file: FileId; range: Range }) => boolean;
};

/** Language-specific graph facts at declaration, owner, and resolved-call events. */
export type GraphHooks = Readonly<{
  callableBindingGroups?: "canonical-name" | "equivalent-signature";
  callableNameForm?: "case-folded" | "normalized";
  aliasExportOptions?: ImportNameResolutionOptions;
  /** The import resolver enforces this language's member visibility, so a named import of its declarations uses it. */
  importResolverVisibility?: true;
  collapseLocalAliases?: <T>(
    group: readonly T[],
    identityOf: (entry: T) => CallableIdentity | undefined,
  ) => T | undefined;
  namedNodeTypes?: Readonly<Record<string, true>>;
  abstractMemberOwnerType?: string;
  memberVisibility?: "file-hidden" | "not-exported";
  ignoredBaseSpecifierTypes?: Readonly<Record<string, true>>;
  preservedBaseSpecifierTypes?: Readonly<Record<string, true>>;
  invalidClassHeritage?: (declaration: SyntaxNodeLike) => boolean;
  /** Declaration-only grammar shapes, selected before the graph's syntax traversal. */
  declarationShapes?: Readonly<{
    /** Exact declaration-name proof for the detailed graph's resolved alias uses. */
    isAliasDeclarationName?: (
      node: SyntaxNodeLike,
      errors: readonly ParseErrorRange[] | undefined,
      targetKind: SymbolKind,
    ) => boolean;
    splitMethodName?: (node: SyntaxNodeLike) => SyntaxNodeLike | undefined;
    /** A field initialized from the same bare name as its declared type query. */
    fieldInitializerMatchesTypeQuery?: (
      field: SyntaxNodeLike,
      value: SyntaxNodeLike,
      normalizeIdentifier: LanguageSupport["normalizeIdentifier"],
    ) => boolean;
    propertyAccessors?: Readonly<{
      declarationType: string;
      receiverType: (node: SyntaxNodeLike) => SyntaxNodeLike | null;
      variableType: string;
      nameType: string;
      accessorTypes: Readonly<Record<string, true>>;
    }>;
    objectTypeAlias?: Readonly<{ declarationType: string; valueType: string }>;
    assignedFactoryType?: Readonly<{
      assignmentType: string;
      targetType: string;
      callType: string;
      receiverName: string;
      methodName: string;
    }>;
  }>;
  /**
   * Node type of a scope path (`ns::Type::name`). The shared lookup resolves one by its joined segments, a base spelled
   * with one names the owner the qualified-owner lookup proves, and a call whose callee carries a `::` qualifier names a
   * type-scoped member or a free function.
   */
  scopePathType?: string;
  /** A member is never called by its bare name, even inside its own type: the call needs a receiver (`Self.helper()`). */
  membersNeedReceiver?: true;
  /** A selector whose proven member is recorded as a detailed uses edge, not a call target. */
  memberReadSelector?: (node: SyntaxNodeLike) => boolean;
  /**
   * Where a member declared outside its type's own body names its owner: the receiver parameter of a method declaration
   * (`func (t T) m()`, read before any enclosing body), a qualified declarator (`void T::m()`), an extension receiver
   * (`fun T.m()`), the self type of an `impl` block, or the declaration a struct body is assigned to
   * (`const T = struct { ... }`).
   */
  memberOwnerSyntax?:
    | "receiver-parameter"
    | "qualified-declarator"
    | "extension-receiver"
    | "impl-self-type"
    | "assigned-struct";
  /** A qualified type name (`pkg.Type{}`, `ns.Type{}`) names the declaration its member chain reaches. */
  qualifiedTypeChains?: true;
  /** A call or construction through the name of a same-file namespace (`N.f()`, `new N.C()`) names its member. */
  namespaceDeclarationMembers?: true;
  /**
   * The file-wide alias tables answer for a name only where the positioned lookup agrees: a value hides an alias only in
   * an expression, a deferred lookup settles first, and a star import of an incomplete package may bind any other name.
   */
  positionedAliasProof?: true | "lookup";
  /** A qualified occurrence must not use a file-wide bare alias if its qualifier cannot be placed. */
  rejectAliasAt?: (node: SyntaxNodeLike, bindingAt: (qualifier: SyntaxNodeLike) => Binding | null) => boolean;
  /** A call of a type's name constructs it, so a deferred call that settles on a type records `instantiates`. */
  typeCallsInstantiate?: true;
  /** A receiver call of an implementation that has overload signatures must fit the argument count of one of them. */
  overloadSignaturesGateCalls?: true;
  declaration?: (context: GraphHookContext, node: SyntaxNodeLike, definition: SymbolDef) => void | Promise<void>;
  owner?: (context: GraphHookContext, owner: MemberOwnerRef) => void | Promise<void>;
  call?: (context: GraphHookContext, node: SyntaxNodeLike, definition: SymbolDef) => void | Promise<void>;
}>;

export type UnprovenReferenceContext = {
  index: ProjectIndex;
  definition: SymbolDef;
  /** Whether the scanned file declares the definition. */
  sameFile: boolean;
  resolve: (at: SyntaxNodeLike) => Promise<SymbolDef | undefined>;
  deps: MemberLookupDeps;
};

export type MemberLookupPolicy = {
  /**
   * A class name resolves through the file's class-role `use` aliases and the namespace symbol table, never through the
   * generic import, local, and named lookup. Goto prepares that table first, and a reference scan compares the
   * definition's namespace-qualified names.
   */
  namespaceClassNames?: true;
  /**
   * Names live in roles (class, function, or constant): an import binds its name in one role, a use takes the role of
   * its syntax or of the import that covers it, and an alias or scope binding names a declaration of its own role only.
   * A namespace-qualified use resolves its path in that role.
   */
  roleQualifiedImports?: true;
  /** Member scopes are distinct for this language; absent means false. */
  separateMemberScopes?: boolean;
  /** Existing selector options shared by navigation and graph consumers. */
  selection?: Readonly<
    Pick<
      MemberSelectionOptions,
      "inheritOverloads" | "firstDeclarationWins" | "caseInsensitiveCallableNames" | "normalizeIdentifier" | "callSite"
    >
  >;
  /** Specialized receiver lookup; absent keeps the generic member path. */
  receiverResolution?: ReceiverHooks;
  /** Specialized owner and ancestry lookup; absent keeps generic owner lookup. */
  ownerResolution?: OwnerHooks;
  /** Additional graph facts; absent adds none. */
  graph?: GraphHooks;
  /**
   * The declaration of a type is not one of its members: a member lookup skips the type's own name token. A language
   * sets this where member names fold case, so a method called `deep` would otherwise match `class Deep`.
   */
  excludesContainerNameFromMembers?: boolean;
  /** Superset key for normalized member names; final selection still checks symbol-specific name equality. */
  memberNameKey?: (normalizedName: string) => string;
  /** Equality key for class/type names, separate from callable and data member names. */
  typeNameKey?: (name: string) => string;
  /** Symbol-kind-aware equality where methods and data members use different name namespaces. */
  compareMemberNames?: (
    reference: string,
    symbol: string,
    options?: { symbolKind?: string },
  ) => "equivalent" | "different" | "unverified";
  /** Node kinds that are static declarations without a modifier. */
  staticDeclarationTypes?: Readonly<Record<string, true>>;
  /** Later assignments cannot change a value's explicitly declared receiver type. */
  receiverDeclaredTypeSurvivesAssignment?: boolean;
  /** A nominal receiver's members are resolved on that receiver, not through its source file's exports. */
  membersBeforeFileExports?: boolean;
  /**
   * The ones among `candidates`, the same-named members one type declares, that a call through the type's name runs,
   * where the language keeps one of them: a Ruby class method over an instance method, and a later `def` over an
   * earlier one, unless the call at `sameFileUse` runs before the later `def` does.
   */
  typeNameMembers?(
    this: void,
    candidates: readonly SymbolDef[],
    context: ParsedFileContext,
    sameFileUse: SyntaxNodeLike | undefined,
  ): readonly SymbolDef[];
  /**
   * Whether a call through the name of the type declared at `ownerName` may run a member that the type's file declares
   * under the member's name: one of the type, of a body reopening it, or of a type its heritage names, never one of a
   * type that merely encloses it.
   */
  typeNameMayReachFileMember?(this: void, ownerName: SyntaxNodeLike, memberName: SyntaxNodeLike): boolean;
  /** A source-declared stand-in for a generated instance property, after explicit members have been checked. */
  implicitMember?(
    index: ProjectIndex,
    owner: MemberOwnerRef,
    name: string,
    deps: MemberLookupDeps,
  ): Promise<SymbolDef | undefined>;
  /**
   * The edge a resolved dotted member call records, or `null` when its target cannot be the callee. Without this
   * hook, a target that accepts the call's argument count records `calls`.
   */
  callEdge?(
    this: void,
    index: ProjectIndex,
    member: SymbolDef,
    callee: SyntaxNodeLike,
    source: string,
    deps: MemberLookupDeps,
  ): MemberCallEdge | null | Promise<MemberCallEdge | null>;
  /** Dotted calls use member lookup; "receivers" keeps the established package import path. */
  dottedCallsUseMemberLookup?: boolean | "receivers";
  /** A dotted callee (`Outer.Inner(...)`) can name the constructed type, so it is read as a type name. */
  qualifiedConstruction?: boolean;
  /** The file holds no reference to `expected` at all: a member another file hides from it (Swift `fileprivate`). */
  hidesMemberFromFile?(
    index: ProjectIndex,
    file: string,
    expected: SymbolDef,
    hasEquivalents: boolean,
  ): Promise<boolean>;
  /** Whether `file` sees the owned declaration token's definitions through its unit, beside imports. */
  visibleThroughUnit?(
    index: ProjectIndex,
    file: string,
    definitions: readonly SymbolDef[],
    definitionName: SyntaxNodeLike,
  ): boolean;
  /** Whether a same-named use the lookup could not place makes the references of `expected` partial. */
  uncertaintyRelevant?(
    index: ProjectIndex,
    expected: SymbolDef,
    equivalents: readonly SymbolDef[],
    definitionVisible: () => boolean,
  ): boolean;
  /** Whether the lookup's `reason` for an unplaced `node` leaves a reference possible. */
  unprovenReference?(
    node: SyntaxNodeLike,
    reason: string | undefined,
    definitionName: SyntaxNodeLike,
    context: UnprovenReferenceContext,
  ): boolean | Promise<boolean>;
  /** A coverage-only probe run after an otherwise complete reference scan. It does not add sites. */
  findUnprovenReferenceFile?(
    this: void,
    index: ProjectIndex,
    definition: SymbolDef,
    definitionName: SyntaxNodeLike,
    context: ParsedFileContext,
    hasReference: (file: FileId, range: Range) => boolean,
  ): Promise<FileId | undefined>;
  /** An import token excluded from the ordinary occurrence walk may itself name the member. */
  unprovenMemberImport?(index: ProjectIndex, file: FileId, definition: SymbolDef, name: SyntaxNodeLike): boolean;
  /** A bounded receiver scan, including extra sites of a declaration that is otherwise lexical. */
  receiverReferenceSyntax?(definitionName: SyntaxNodeLike): ReceiverReferenceScan | undefined;
  /** An unproven reference family can only make the definition's own reference coverage partial. */
  referenceFamilyUnproven?(
    definitionNameNode: SyntaxNodeLike,
    module: ModuleIndex,
    context: ParsedFileContext,
  ): boolean;
  /** An alternate declaration that shares this name, or an unproven declaration that prevents complete coverage. */
  declarationCounterpart?(
    index: ProjectIndex,
    definition: SymbolDef,
    definitionName: SyntaxNodeLike,
    context: ParsedFileContext,
    mode?: "tagged-only",
  ):
    | Promise<{ definition?: SymbolDef; unprovenFile?: FileId } | undefined>
    | { definition?: SymbolDef; unprovenFile?: FileId }
    | undefined;
  /** A same-spelled declaration might need a rename edit, even when its token also proves a reference. */
  unprovenDeclarationCounterpart?(
    index: ProjectIndex,
    file: FileId,
    node: SyntaxNodeLike,
    definition: SymbolDef,
    definitionName: SyntaxNodeLike,
    deps: MemberLookupDeps,
  ): boolean | "shared-reference" | Promise<boolean | "shared-reference">;
  /** Callables that are alternatives for one name; the first is the representative in call edges. */
  callableDeclarationPairs?(
    index: ProjectIndex,
    module: ModuleIndex,
    support: LanguageSupport,
  ): Iterable<readonly [representative: SymbolDef, alternate: SymbolDef]> | undefined;
  /** Apply receiver exclusions before retaining an unresolved member reference marked by this policy. */
  unprovenMembersRespectReceiverProof?: boolean;
  /** Whether an unplaced use can name the target, with positioned lexical proof available on demand. */
  unprovenReferenceCandidate?(
    node: SyntaxNodeLike,
    definitionName: SyntaxNodeLike,
    isLexicalReference: (node: SyntaxNodeLike) => boolean,
  ): boolean;
  /**
   * A function's name inside a struct field declaration names a function-pointer field, not the function, so a
   * reference scan of a free function skips it.
   */
  functionPointerFields?: true;
  /** The enum case or static member a leading-dot use selects in the type `target` names (or in the type around a node). */
  contextualMember?(
    index: ProjectIndex,
    target: { owner: SymbolDef } | { mod: ModuleIndex; node: SyntaxNodeLike },
    use: { node: SyntaxNodeLike; name: string; optionSet: boolean },
    deps: MemberLookupDeps,
  ): Promise<SymbolDef | undefined>;
  /** Whether the static member a bare lookup found can be what a context-free leading-dot use at `node` names. */
  staticFallbackFits?(
    index: ProjectIndex,
    definition: SymbolDef,
    node: SyntaxNodeLike,
    deps: MemberLookupDeps,
  ): Promise<boolean>;
  /** Set when renaming `target` may break a requirement or default the graph cannot link to it. */
  renameLinkageUnproven?(
    graph: RenameLinkageGraph,
    target: SymbolDef,
    targetId: string,
  ): { unsupportedReason: string; ambiguityReason: string } | undefined;
  /** Member namespace collisions implied by a declaration or by one of its proven rename references. */
  renameMemberCollisions?(
    this: void,
    index: ProjectIndex,
    target: SymbolDef,
    newName: string,
    references: readonly Reference[],
  ): AsyncIterable<{ file: FileId; range: Range }>;
  /**
   * The declarations the language requires to share `target`'s name (the witnesses of a protocol requirement), and why
   * one of them cannot be proven. A rename edits every definition returned with the uses `usesOf` proves for each;
   * `unprovenReason` makes it unsafe.
   */
  renameCompanions?(args: {
    index: ProjectIndex;
    target: SymbolDef;
    /** The proved in-class declaration when the selected member is defined out of line. */
    declaration?: SymbolDef;
    deps: MemberLookupDeps;
    /** Existing project type-hierarchy lookup; incomplete ancestry or descendants cannot prove a rename independent. */
    relatedTypes(
      owner: SymbolDef,
      direction: "super" | "sub",
    ): { definitions: readonly SymbolDef[]; complete: boolean; directCount: number } | undefined;
    /** Whether the existing implementation lookup finds project implementers of a type. */
    hasImplementers(owner: SymbolDef): boolean;
    /** Every use of `def` that rename collection proves, or null when that collection is incomplete or failed. */
    usesOf(def: SymbolDef): Promise<readonly Reference[] | null>;
  }): Promise<RenameCompanions | undefined>;
  /** Whether a declaration node declares a static member without a `static` modifier (an enum case). */
  isStaticDeclaration?(this: void, node: SyntaxNodeLike): boolean;
  /** Whether a callable declaration lists its parameters as its own children, with no parameter-list node. */
  parametersAreDirectChildren?(declaration: SyntaxNodeLike): boolean;
  /**
   * Whether a member that overrides or implements `inherited` fills the parameter position the inherited member spells
   * `inheritedType`, when that spelling names a type its implementer chooses (an associated type, `Self`, a generic
   * parameter): the member spells `derivedType` there. `undefined` when it names none, so the spellings decide.
   */
  genericParameterFit?(args: {
    index: ProjectIndex;
    inherited: SymbolDef;
    inheritedType: string;
    derivedType: string;
    /** The generic parameters the inherited member and the types enclosing it declare. */
    typeParameters: ReadonlySet<string>;
    deps: MemberLookupDeps;
  }): Promise<boolean | undefined>;
  /** A reference scan of a callable verifies each candidate through navigation, because overloads differ in labels. */
  verifiesCallableReferences?: boolean;
  /** Callable name for a named parameter, empty for an unprobeable constructor, or null for other bindings. */
  parameterNamedAtCall?(definition: SymbolDef, context: ParsedFileContext): string | null;
  /** Other files can refer to a parameter only through their named-argument syntax. */
  parameterReferenceScanFilter?: ParameterReferenceScanFilter;
  /** The type `name` that a resolved type nests, if the language nests types. */
  nestedMember?(
    index: ProjectIndex,
    owner: SymbolDef,
    name: string,
    useFile: string,
    deps: MemberLookupDeps,
  ): Promise<SymbolDef | undefined>;
  /** How the member access `memberNode` is used, where the language separates calls from value reads. */
  useOf?(memberNode: SyntaxNodeLike): MemberUse;
  memberAccessRules?(args: { memberNode: SyntaxNodeLike; receiverIsStaticType: boolean }): MemberAccessRules;
  memberWalk?(args: {
    index: ProjectIndex;
    mod: ModuleIndex;
    node: SyntaxNodeLike;
    member: string;
    start: MemberWalkOwner;
    deps: MemberLookupDeps;
  }): MemberWalkRules | Promise<MemberWalkRules>;
  /** The declaration a bare receiver name binds, where the language checks the lexical scopes first. */
  lexicalBinding?(
    this: void,
    lookup: { scopeBindingIsImport(): boolean; binding(): SymbolDef | null },
  ): SymbolDef | null;
};

/** The declarations that must be renamed with a target, and the reason one of them could not be proven. */
export type RenameCompanions = {
  definitions: readonly SymbolDef[];
  unprovenReason?: string;
  /** An outside or unproven supertype contract that can keep a member rename unsafe. */
  supertypeReason?: string;
};

/** File/query-owned facts passed through receiver and binding walks. */
export type ReceiverSyntaxContext = Readonly<{
  skipDeclaredReturn?: boolean;
  policy: MemberLookupPolicy | undefined;
  access: MemberAccessRow | undefined;
}>;

/** Existing syntax helpers supplied by the receiver consumer, without a graph-to-policy cycle. */
export type ReceiverSyntaxDeps = {
  constructionTypeName(
    node: SyntaxNodeLike,
    source: string,
    support: LanguageSupport,
    syntax: ReceiverSyntaxContext,
  ): SyntaxNodeLike | null;
  unwrapNamedType(node: SyntaxNodeLike, support: LanguageSupport): SyntaxNodeLike | null;
  sameSyntaxNode(left: SyntaxNodeLike | null, right: SyntaxNodeLike): boolean;
  constructorNameNode(node: SyntaxNodeLike, support: LanguageSupport): SyntaxNodeLike | null;
  nearestMemberContainer(node: SyntaxNodeLike): SyntaxNodeLike | null;
  qualifiedNameSegments(node: SyntaxNodeLike, source: string): string[];
  declarationMemberArity(node: SyntaxNodeLike, shapes?: GraphParameterShapes): number | undefined;
  findFirstNodeByType(node: SyntaxNodeLike, type: string): SyntaxNodeLike | null;
  isIdentifierType(support: LanguageSupport, type: string): boolean;
};

/** Syntax that proves a local takes a call's result and the callee writes a nominal result type. */
export type DeclaredReturnRules = Readonly<{
  binding(node: SyntaxNodeLike, receiverName: string, support: LanguageSupport): CallResultBinding | null;
  type(declarationName: SyntaxNodeLike, result: CallResultBinding): SyntaxNodeLike | null;
  nominalType?(type: SyntaxNodeLike): { name: SyntaxNodeLike; qualifier?: SyntaxNodeLike; pointer?: true } | null;
  /** A local's direct initializer fixes its type; later writes cannot replace that proof. */
  atDeclaration?: true;
  /** Accept a named declaration when the index's type kind alone cannot prove it is nominal. */
  acceptsOwner?(name: SyntaxNodeLike, pointer: boolean): boolean;
}>;
export type WrittenAttributeOwner = { owner: SymbolDef; inferred: boolean };

export type ReceiverSyntaxRules = Readonly<{
  declaredReturn?: DeclaredReturnRules;
  /** Read one class's attribute type, or undefined when this class does not declare the attribute. */
  writtenAttribute?(
    index: ProjectIndex,
    ref: ReceiverClassRef,
    member: string,
    resolveName: PositionedNameResolver,
    deps: MemberLookupDeps,
    instance: boolean,
  ): Promise<WrittenAttributeOwner | null | undefined>;
  /** Exact declaration's nominal type; null blocks inference, undefined permits direct construction. */
  writtenType?(
    name: SyntaxNodeLike,
    nullableAccess: boolean,
    /** The declaration's file. Absent in a syntax-only check. */
    at?: { parsed: ParsedFileContext; index: ProjectIndex; mod: ModuleIndex },
  ): SyntaxNodeLike | null | undefined;
  /** Resolve a written type whose wrappers or declaration affect its member-bearing identity. */
  writtenTypeOwner?(
    index: ProjectIndex,
    mod: ModuleIndex,
    parsed: ParsedFileContext,
    type: SyntaxNodeLike,
  ): Promise<SymbolDef | null>;
  /** The nominal declaration may still be hidden by a wrapper such as `Nullable<T>`. */
  acceptsWrittenOwner?(
    index: ProjectIndex,
    owner: SymbolDef,
    type: SyntaxNodeLike,
    nullableAccess: boolean,
  ): boolean | Promise<boolean>;
  /** A bare type spelling that can also name the unindexed owner of an extension. */
  externalExtensionName?(name: SyntaxNodeLike, typeOnly: boolean): boolean;
  /** Check intervening type hierarchies before using an outer field. Return true for a type with no outer instance. */
  outerInstanceBoundary?(container: SyntaxNodeLike, source: string): boolean;
  /** An untyped binding whose initializer is on an enclosing declaration. */
  initializerBinding?(binding: SyntaxNodeLike): SyntaxNodeLike;
  /** The underlying expression where a safe access or assertion admits a nullable receiver. */
  nullableReceiver?(receiver: SyntaxNodeLike): SyntaxNodeLike | null;
  /** The nominal hierarchy alone cannot rule out a use when member lookup fails. */
  receiverOmissionsUnproven?: true;
  parallelBindings?: Readonly<
    Record<
      string,
      Readonly<{
        assignment?: true;
        names: (node: SyntaxNodeLike) => SyntaxNodeLike[];
        construction: (
          node: SyntaxNodeLike,
          receiverName: string,
          source: string,
          support: LanguageSupport,
          syntax: ReceiverSyntaxContext,
          deps: ReceiverSyntaxDeps,
        ) => SyntaxNodeLike | null;
      }>
    >
  >;
  /** Node type of a bare `super`, which calls the enclosing method's implementation in a supertype. */
  superCallType?: string;
  keywordConstruction?: (
    node: SyntaxNodeLike,
    source: string,
    support: LanguageSupport,
    deps: ReceiverSyntaxDeps,
  ) => PhpObjectCreationKeyword | null;
}>;
