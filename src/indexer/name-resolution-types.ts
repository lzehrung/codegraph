/**
 * Types and small result helpers for shared bare-name lookup and its per-language policies.
 * A leaf module, so policies and member navigation can use them without a cycle.
 */
import type { LanguageSupport } from "../languages.js";
import type { PropertyKeyReceiver, SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import type { FileId, Range } from "../types.js";
import type { ParsedFileContext } from "./parse-context.js";
import type { ParsedFileProvider } from "./parsed-cache.js";
import type { Binding, ScopeIndex } from "./scope-types.js";
import type { GoToResult, ImportBinding, ModuleIndex, ProjectIndex, ReferenceCoverage, SymbolDef } from "./types.js";
import type { ImportNameRules } from "./import-name-types.js";
import type { NamedImportStage } from "./name-import-stage-types.js";
import type { ParameterReferenceScanFilter } from "./reference-scan-types.js";

/** A lookup step that needs async member resolution before its answer is known. */
export type DeferredNameRequest =
  /** A C++ constructor initializer names a direct field, never a parameter in scope. */
  | { kind: "cpp-member-initializer" }
  /** Inside a C++ member function, a member of its class (or a proven base) hides a namespace-scope name. */
  | { kind: "cpp-implicit-member" }
  /** A member of the enclosing type, found through `this`/`self`. */
  | { kind: "implicit-self-member"; lookupName: string }
  /**
   * Kotlin lambda and extension-body receivers between the call and its enclosing type, innermost first.
   */
  | { kind: "kotlin-lambda-receiver-member"; lookupName: string; receivers: readonly SyntaxNodeLike[]; value: boolean }
  /** A C# attribute name `Marker` names the type `Marker` or `MarkerAttribute`; both lookups settle together. */
  | { kind: "csharp-attribute-suffix" }
  /** An enclosing C# member (only a nested type in type positions) binds before a using alias of that name. */
  | { kind: "csharp-alias-member"; lookupName: string }
  /** A C# named argument selects a parameter of its uniquely resolved callable. */
  | { kind: "csharp-named-argument"; call: SyntaxNodeLike }
  /** A Java switch subject proves an enum owner, or leaves a potentially colliding constant unproven. */
  | { kind: "java-switch-case"; subject: SyntaxNodeLike | null; declaredType: SyntaxNodeLike | null }
  /** A C# initializer/pattern or Java annotation element names a member of an explicit type. */
  | {
      kind: "contextual-member";
      owner: SyntaxNodeLike;
      expectedKind: SymbolDef["kind"];
      jvmTypeOnly: boolean;
      ownerDeclarationType?: string;
      memberDeclarationType?: string;
    }
  /** A Go composite literal's type decides whether its key is a field or a value expression. */
  | { kind: "go-literal-key"; type: SyntaxNodeLike | "elided"; valueFallback: () => NameResolution | null }
  /**
   * A C# header parameter (a record's positional parameter or a primary-constructor parameter) read in a member body
   * binds after a member of another `partial` part or a project base class of the same name. `owner` is the declaration
   * whose header declares it.
   */
  | { kind: "csharp-header-parameter-member"; lookupName: string; owner: SyntaxNodeLike }
  /** A later segment of a dotted Swift type (`Base` in `Other.Base`) names a type nested in the segments before it. */
  | { kind: "swift-nested-type"; root: SyntaxNodeLike; names: readonly string[] }
  /**
   * A leading-dot Swift name needs its contextual type. Without one, only a static member the bare-name lookup finds
   * (`staticFallback`) stays the answer.
   */
  | { kind: "swift-enum-case"; staticFallback: NameResolution | null }
  /** Several included C/C++ declarations that may be one callable. */
  | { kind: "c-included-star"; lookupName: string; cNamespace: "tag" | "ordinary" | undefined };

export type NameResolution =
  | GoToResult
  | {
      status: "deferred";
      request: DeferredNameRequest;
      /** The answer when the deferred lookup finds nothing; `null` means no answer. */
      fallback: NameResolution | null;
      /** The answer when the lookup proves a hiding member that is not a valid target. */
      hidden?: GoToResult;
    };

/** Resolve a JVM type with the parsed files required by the shared name lookup. */
export type JvmTypeNameResolver = (
  index: ProjectIndex,
  mod: ModuleIndex,
  parsed: ParsedFileContext,
  scopeIndex: ScopeIndex,
  node: SyntaxNodeLike,
) => Promise<NameResolution | null>;

/** Positioned lookup used for both halves of a receiver proof, with deferred member steps settled. */
export type PositionedNameResolver = (
  index: ProjectIndex,
  mod: ModuleIndex,
  parsed: ParsedFileContext,
  scopeIndex: ScopeIndex,
  node: SyntaxNodeLike,
  typeOnly: boolean,
  resolveCallee?: (callee: SyntaxNodeLike) => Promise<SymbolDef | null>,
) => Promise<SymbolDef | null>;

/** The definition a resolution names without running deferred member steps. */
export function definitionWithoutDeferredSteps(resolution: NameResolution | null): SymbolDef | null {
  let current = resolution;
  while (current?.status === "deferred") current = current.fallback;
  return current?.status === "ok" ? current.definition : null;
}

/** Include positions depend on the index and the use tree. Do not carry them to another query. */
export type CppIncludeOffsetMemo = WeakMap<SyntaxTreeLike, ReadonlyMap<string, number>>;

export type BareNameUse = {
  index: ProjectIndex;
  mod: ModuleIndex;
  file: FileId;
  parsed: ParsedFileContext;
  scopeIndex: ScopeIndex;
  files: ParsedFileProvider;
  cppIncludeOffsets?: CppIncludeOffsetMemo | undefined;
  node: SyntaxNodeLike;
  name: string;
  /** PHP import role at the use, when the caller knows it. */
  phpImportType?: "class" | "function" | "const";
  /** PHP `use` binding when this position is on its source or alias token. */
  phpImport?: Extract<ModuleIndex["imports"][number], { kind: "named" }>;
  /** A C# attribute name whose `Attribute`-suffixed spelling is already part of this lookup. */
  attributeSuffixTried?: true;
};

/** What a lookup step knows about the use once the closest scope binding is found. */
export type NameLookupState = {
  use: BareNameUse;
  /** The name as scope and import tables spell it (C# drops alias qualifiers). */
  lookupName: string;
  closestBinding: Binding | null;
};

/** A specialized binding selector; undefined continues the generic selection. */
export type BindingHooks = Readonly<{
  select?: (
    binding: Binding,
    file: FileId,
    currentNode: SyntaxNodeLike,
    support: LanguageSupport,
    source?: string,
    tree?: SyntaxTreeLike,
  ) => SymbolDef | null | undefined;
}>;

/** Language-specific alias keys and import lookup stages. */
export type ImportNameHooks = ImportNameRules &
  Readonly<{
    resolveAlias?: (use: BareNameUse, binding: ImportBinding) => NameResolution | null | undefined;
    /** A named import may name a module its target declares (Rust `use crate::module`), checked before its exports. */
    moduleNamedImports?: true;
    /** A star-only name declared in another language's file takes that language's spelling as its alias key. */
    starNamesUseTargetSpelling?: true;
  }>;

/** Existing state needed to plan references to one definition. */
export type ReferencePlanContext = Readonly<{
  index: ProjectIndex;
  definition: SymbolDef;
  module: ModuleIndex;
  parsed: ParsedFileContext;
  exportedNames: readonly string[];
  scopeIndex?: ScopeIndex;
}>;

/** The already-owned sink for one file's named-node reference scan. */
export type NamedNodeReferenceCollection = {
  matched: Array<{ range: Range; node: SyntaxNodeLike }>;
  parsed: ParsedFileContext;
  nameEquivalenceUnavailable: boolean;
};

/**
 * What the verified reference scan found about the occurrences of the definition's name in a file it read in full: every
 * one resolved to a definition (`bound`, whether this one or another), or one resolved to none (`unresolved`). The key is
 * `fileIdentityKey` of the file. A file the scan did not read in full (a collection limit, a tree that could not be
 * built) has no entry.
 */
export type OccurrenceScanResults = ReadonlyMap<string, "bound" | "unresolved">;

export type SameFileParameterLabelLookup = {
  /** Positioned declaration lookup: null if unproven, undefined if it identifies another file. */
  owner(name: SyntaxNodeLike): Promise<SyntaxNodeLike | null | undefined>;
  enclosingMemberOwner(node: SyntaxNodeLike): SyntaxNodeLike | null;
  receiverTypeNode(node: SyntaxNodeLike): SyntaxNodeLike | null;
  hasBinding(name: SyntaxNodeLike): boolean;
  hasClassNamed(name: string): boolean;
};

type ParameterLabelTarget = SyntaxNodeLike | null | undefined;

/** A nonlexical label that could name a parameter declared in this file. */
export type SameFileParameterLabel = {
  couldName(owner: SyntaxNodeLike): boolean;
  /** Return the parameter token, null for an unproven candidate, or undefined for an unrelated label. */
  select(lookup: SameFileParameterLabelLookup): ParameterLabelTarget | Promise<ParameterLabelTarget>;
};

/** The syntax of a language's same-file label candidates and the declarations they can name. */
export type SameFileParameterLabels = {
  ownerOfParameter(name: SyntaxNodeLike): SyntaxNodeLike | undefined;
  /** The original parameter when a later declaration rebinds it. */
  reboundParameter?(binding: Binding): SyntaxNodeLike | undefined;
  callAt(label: SyntaxNodeLike, parsed: ParsedFileContext): SameFileParameterLabel | undefined;
};

/** Additional equivalents, candidates, and coverage for a references query. */
export type ReferenceHooks = Readonly<{
  /** A token outside the language's identifier node types that can spell a semantic name. */
  additionalName?: (node: SyntaxNodeLike) => string | undefined;
  /** Additional same-file name candidates that are not assigned lexical occurrences. */
  additionalSameFileReferences?: (name: SyntaxNodeLike) => ((node: SyntaxNodeLike) => boolean) | undefined;
  /** Select the complete specialized visitor once, rather than dispatching on every identifier. */
  namedNodeVisitor?: (
    parsed: ParsedFileContext,
    canonicalName: string,
    symbolKind: string | undefined,
    filter: ParameterReferenceScanFilter | undefined,
    importDeclarationKeys: ReadonlySet<string>,
    collection: NamedNodeReferenceCollection,
    rangeKey: (range: Range) => string,
  ) => (node: SyntaxNodeLike) => void;
  /** Literal tokens that participate only in declared-property reference scans. */
  literalPropertyNameTypes?: Readonly<Record<string, true>>;
  /** Undefined means not a key; null means unproven; "visible-owner" also requires the owner to be in scope. */
  unprovenPropertyKey?: (
    node: SyntaxNodeLike,
    structural?: boolean,
  ) => PropertyKeyReceiver | "visible-owner" | null | undefined;
  sameFileParameterLabels?: SameFileParameterLabels;
  /** A namespace-wide spelling scan and its candidate-file partition. */
  globalNameStrategy?: "php_qualified_name";
  /** Imported candidate names may use another language's quoted identifier syntax. */
  candidateName?: (name: string) => string;
  unitPeerOptions?: Readonly<{ csharpQualifiedName: true }>;
  namespaceBindingScope?: "effective-import" | "lexical-alias";
  exportedNameSeparator?: string;
  unprobeableNameScan?: "always" | "non-token";
  parseErrorCoverage?: "ignore";
  /** A known re-export of an unrelated symbol or namespace cannot seed a degraded-file name probe. */
  unprojectableExportProbes?: "reachable";
  /** Rechecking a lexical binding with unproven occurrence ownership cannot certify coverage. */
  partialOnUnprovenBinding?: true;
  /** Verify the site with positioned lookup; "required" reports partial coverage if it cannot be placed. */
  verifyLexicalOccurrence?: (node: SyntaxNodeLike) => boolean | "required";
  /** Require positioned proof for same-name receiver sites before renaming this declaration. */
  requiresRenameReceiverOccurrenceProof?: (declaration: SyntaxNodeLike) => boolean;
  /** Whether syntax rules the target out, or a positioned lookup can only answer one of its roles. */
  occurrenceRole?: (
    node: SyntaxNodeLike,
    target: SymbolDef,
    declaration: SyntaxNodeLike,
    inTargetFile: boolean,
  ) => "other" | "multiple" | undefined;
  /** Choose the identifier token from a normalized reference spelling bucket. */
  occurrenceNameNode?: (node: SyntaxNodeLike) => SyntaxNodeLike | undefined;
  /** Extra identifier tokens distinct from the spellings used by reference collection. */
  occurrenceTokenTypes?: readonly string[];
  /** A declaration no other file can name, even if the language allows a same-spelled use there. */
  occurrenceFileLocal?: (node: SyntaxNodeLike, parsed: ParsedFileContext, module: ModuleIndex) => boolean;
  /** A local or parameter receiver is not a module, and selector syntax cannot invoke a free function. */
  occurrenceLocalSelector?: true;
  /** Whether the declaration also names a file, which a rename would have to move. */
  namesFile?: (declaration: SyntaxNodeLike) => boolean;
  /** A proven named import may bind a use whose lexical ownership is unproven. */
  unprovenNamedImportReferences?: (
    binding: Extract<ImportBinding, { kind: "named" }>,
    parsed: ParsedFileContext,
    scope: ScopeIndex,
  ) => boolean;
  callableVerification?: "all" | "overloads" | "binding-collisions";
  callableEquivalence?: Readonly<{
    links: "includes" | "qualified-owners";
  }>;
  includedCallableMissReason?: string;
  extensionDeclaration?: Readonly<{
    receiverType: (node: SyntaxNodeLike) => SyntaxNodeLike | null;
    wrapperType: string;
  }>;
  memberDefinition?: Readonly<{
    functionType: string;
    containerTypes: Readonly<Record<string, true>>;
  }>;
  /**
   * Struct, union and enum tags are names apart from ordinary names: a definition is referenced only in its own
   * namespace, and an export lookup in a namespace also walks the files the starting file includes.
   */
  separateTagNamespace?: true;
  /**
   * A package exposes its submodules as attributes: an unaliased dotted import also names each parent package, a named
   * import from a package can bind a submodule, and an import of a package can reach a submodule's definitions through
   * the dotted path.
   */
  packageSubmodules?: true;
  /** A file's namespace import of itself can reach its own definitions. */
  sameFileNamespaceImports?: true;
  /** A namespace import names the directories that hold the namespace's files, rather than one resolved file. */
  namespaceImportDirectories?: true;
  /** A named import may bind a file-backed namespace re-export and reach its members. */
  namespaceReexportMembers?: true;
  /** Project-wide (global) imports can name a definition from any file of the compilation, like a unit peer. */
  globalImports?: true;
  /**
   * A same-named export that structurally reaches the definition makes an import a candidate even when export
   * resolution names another overload; goto still proves each use.
   */
  structuralOverloadExports?: true;
  /** A project-wide constant: search by the terminal name and verify uses against all its openings. */
  projectConstant?: (definition: SymbolDef, parsed: ParsedFileContext) => SyntaxNodeLike | undefined;
  /**
   * Mixins, functions and `$` variables can be scoped to a block: the stylesheet resolver decides which uses belong to
   * such a name and when its coverage stays partial.
   */
  scopedStylesheetNames?: true;
  /**
   * The files holding an import that the shared import rule binds to nothing while it spells what the definition
   * answers to: its own qualified name (PHP; Java and Kotlin, where two files declare it in one package), or the
   * module its file declares (C++ names a module that several files declare). A use that import names cannot be
   * proven, so each file makes coverage partial with `unresolved_import`.
   * `candidateFiles` is the scan's candidate list, which holds an importer that links a file; a language whose unbound
   * import links none reads the importers from the index instead. `equivalentDefinitions` are the declarations that
   * answer to the same name (a prototype beside its definition), which a reference to any of them also names.
   * `occurrences` is what the scan of the names in each candidate file it read in full found, so a language can leave
   * out a file whose uses of the name all bound.
   */
  unboundImportFiles?: (
    index: ProjectIndex,
    definition: SymbolDef,
    candidateFiles: readonly FileId[],
    equivalentDefinitions: readonly SymbolDef[],
    occurrences: OccurrenceScanResults,
  ) => readonly FileId[] | Promise<readonly FileId[]>;
  /**
   * Whether an import binds the definition's name in `file` to another declaration, so a use of the name that no lookup
   * step placed (`reason`) is that import's and never the definition's: Java and Kotlin let an explicit single-type import
   * shadow the names of the file's own package, even when the index holds nothing the import names. The scan then leaves
   * that use out of the unresolved files `occurrences` reports.
   */
  useBoundByOtherImport?: (
    index: ProjectIndex,
    file: FileId,
    definition: SymbolDef,
    reason: string | undefined,
  ) => boolean;
  equivalentDefinitions?: (context: ReferencePlanContext) => Promise<readonly SymbolDef[] | undefined>;
  candidateFiles?: (context: ReferencePlanContext) => Promise<readonly FileId[] | undefined>;
  coverage?: (context: ReferencePlanContext, current: ReferenceCoverage) => ReferenceCoverage | undefined;
}>;

/**
 * One language's additions to the shared lookup order. Each hook returns a resolution to stop
 * the lookup, or `undefined` to continue; the skeleton in {@link resolveBareName} fixes the
 * order in which hooks run. A language without special rules has an empty policy.
 */
export type NameLookupPolicy = {
  /** Specialized same-scope binding selection; absent keeps the generic selector. */
  bindingResolution?: BindingHooks;
  /** Language-specific import and alias lookup; absent keeps the generic stages. */
  imports?: ImportNameHooks;
  /** The cross-module local-export, import and star arbitration; absent keeps the generic named/import stage. */
  namedImports?: NamedImportStage;
  /** Reference planning additions; absent keeps the generic reference plan. */
  references?: ReferenceHooks;
  lookupName?(use: BareNameUse): string;
  /** Before scope lookup: qualified names, role namespaces, unparsed macro input. */
  beforeLexical?(
    use: BareNameUse,
    lookupName: string,
    resolveName: (use: BareNameUse) => NameResolution | null,
  ): NameResolution | null | undefined;
  /**
   * Whether the closest scope binding is in a different namespace than the use and must be
   * ignored (a Java variable cannot be called as a method).
   */
  ignoresBinding?(use: BareNameUse, binding: Binding): boolean;
  /** From the closest binding before anything else (a C++ `using` declaration). */
  fromClosestBinding?(state: NameLookupState): NameResolution | null | undefined;
  /** Wraps the rest of the lookup, for a deferred step whose fallback is that rest. */
  wrapRest?(state: NameLookupState, rest: () => NameResolution | null): NameResolution | null;
  /** Before the closest binding's definition is taken (C++ same-scope overload collisions). */
  beforeLocal?(state: NameLookupState): NameResolution | null | undefined;
  /** Adjusts a lexical hit (member precedence, role checks). */
  onLocal?(state: NameLookupState, local: SymbolDef): NameResolution | null | undefined;
  /** No lexical hit, before the shared later-local check. */
  onUnboundLocal?(state: NameLookupState): NameResolution | null | undefined;
  /** No lexical hit, before cross-module lookup (visible C++ callables, `using namespace`). */
  beforeCrossModule?(state: NameLookupState): NameResolution | null | undefined;
  /** Name for cross-module lookup (C# alias-qualified). */
  crossModuleName?(state: NameLookupState): string;
  /** C ordinary versus tag namespace. */
  cNamespace?(node: SyntaxNodeLike): "tag" | "ordinary" | undefined;
  /** Adjusts the cross-module result (arity, roles, member precedence, deferred recovery). */
  afterCrossModule?(state: NameLookupState, resolved: GoToResult | null): NameResolution | null | undefined;
  /** Whether a file import alias remains visible at this use, after lexical shadowing. */
  moduleAliasIsUnshadowed?(state: NameLookupState): boolean;
  /**
   * Whether a language rule hides a file import alias at this use (C#: a member of an enclosing namespace, or a
   * project file whose declarations are unknown).
   */
  shadowsModuleAlias?(use: BareNameUse): boolean;
  /** Files a synchronous consumer loads before resolving names in a module of this language. */
  preloadFiles?(index: ProjectIndex, mod: ModuleIndex): Iterable<FileId>;
};
