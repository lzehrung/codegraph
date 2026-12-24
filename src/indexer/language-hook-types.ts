import type { LanguageSupport } from "../languages.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import type { NativeQueryResults } from "../native/contracts.js";
import type { ProjectFactsPolicy } from "../util/project-file-facts-types.js";
import type { Edge, FileId } from "../types.js";
import type { PreparedFileContextWithWorkerBloomFilter } from "./build-file-types.js";
import type { PublicSurfaceHooks } from "./public-surface-types.js";
import type { BuildOptions, ExportEntry, ImportBinding, ModuleIndex, SymbolDef } from "./types.js";
import type { InheritedMethodSyntax } from "./inherited-method-facts.js";

/**
 * One nearest-manifest lookup that a language's import resolution makes from each file's directory: the nearest
 * directory, up to the project root, that holds a file of one of `names` decides how the files below it resolve.
 */
export type ScopeManifestGroup = Readonly<{
  names: readonly string[];
  /** The resolver reads the manifest, so its contents count, not only which directory holds it. */
  readsContent?: true;
  /** Manifests at or below the governing one whose contents the resolver also reads, such as a workspace's modules. */
  readsManifestsBelow?: readonly string[];
  /** Resolve other directories that can hold those same member manifests, from the governing manifest's source. */
  referencedMemberDirectories?: (file: string, source: string) => readonly string[];
  /**
   * The resolver also reads every manifest of the group above the governing one, up to the project root, for names the
   * governing one does not map, so each file depends on all of them.
   */
  readsManifestsAbove?: true;
}>;

/** Optional file preparation and module-fact operations. */
export type ModuleIndexHooks = Readonly<{
  /** Resolve source-module paths with the nearest tsconfig when building or invalidating imports. */
  tsconfigPaths?: true;
  /** Facts needed to resolve declarations across files of this compilation unit. */
  projectFacts?: ProjectFactsPolicy;
  /** Own-file module declarations, collected before cached importers are selected. */
  moduleResolutionSignature?: (prepared: PreparedFileContextWithWorkerBloomFilter) => string | undefined;
  /**
   * The manifests that decide how a file resolves its imports. A module's cache signature records the manifests that
   * govern it, and a warm build extracts the files below a manifest again when it is edited, added, or deleted.
   */
  scopeManifests?: readonly ScopeManifestGroup[];
  /** Per-file declarations that imports can name independently of a file stem. */
  declaredContainers?: (source: string) => string[];
  /** Whether an occurrence must be re-extracted because its stored edge lacks resolution inputs. */
  specifierNeedsSource?: (edge: Edge, projectRoot: string) => boolean;
  /**
   * The cached `importers` of the language that an added file of the language joins without a specifier or edge
   * naming it, such as a file a manifest imports into every source it governs. A warm build extracts them again.
   * `importers` is read only when an added file can be such a file.
   */
  implicitImportersOfAddedFiles?: (
    projectRoot: string,
    addedFiles: readonly string[],
    importers: Iterable<string>,
  ) => Promise<string[]>;
  /** Build declarations directly from source, without parser-query imports or a fallback tree. */
  sourceModule?: (file: FileId, source: string) => ModuleIndex;
  /** Complete a prepared file before cross-file declaration lookup starts. */
  prepare?: (
    prepared: PreparedFileContextWithWorkerBloomFilter,
    options: BuildOptions | undefined,
    collectModule: (
      file: string,
      source: string,
      support: LanguageSupport,
      imports: ImportBinding[],
      options: {
        tree: SyntaxTreeLike;
        nativeQueries: NativeQueryResults;
        logLevel?: NonNullable<BuildOptions["logLevel"]>;
      },
    ) => ModuleIndex,
  ) => void;
  /** Complete persisted file facts after module construction. */
  collectFacts?: (
    file: FileId,
    source: string,
    tree: SyntaxTreeLike | undefined,
    support: LanguageSupport,
    nativeQueries: NativeQueryResults | null | undefined,
    module: ModuleIndex,
  ) => void;
}>;

/** The existing local/export extraction inputs for one file. */
export type DeclarationHookContext = {
  file: FileId;
  source: string;
  support: LanguageSupport;
  imports: ImportBinding[];
  tree?: SyntaxTreeLike;
  nativeQueries?: NativeQueryResults | null;
};

/** Capture supplements, declaration facts, and export completion for one language. */
export type DeclarationHooks = Readonly<{
  /** Key and replacement role for duplicate local export declarations. */
  localExportKey?: (entry: Extract<ExportEntry, { type: "local" }>) => string;
  preferredTagRole?: "declaration";
  /** Reconcile declarations sharing one language-level namespace. */
  mergeLocals?: (locals: SymbolDef[]) => SymbolDef[];
  /** Extra complexity keywords beyond the shared set. */
  complexityKeywords?: readonly RegExp[];
  /** Recover a parser-split method name only for a matching declaration candidate. */
  splitMethodName?: (node: SyntaxNodeLike) => SyntaxNodeLike | undefined;
  /** Proof for shallow @candidate_name matches. `native.queryWithoutTree` serves a file without a projected tree. */
  acceptCandidateName?: (node: SyntaxNodeLike) => boolean;
  /** Owns a nonlexical member name captured separately from ordinary locals and exports. */
  memberName?: (capture: SyntaxNodeLike) => SyntaxNodeLike | null;
  /** The projected pointer declarator survives an unparsed calling-convention prefix. */
  recoverPointerDeclaratorPrefix?: true;
  /** Native captures for a language's explicit module export list. */
  explicitExportList?: {
    updateStarNames?: (current: ModuleIndex["pythonStarNames"], name: SyntaxNodeLike) => ModuleIndex["pythonStarNames"];
    targetCapture: string;
    methodCapture: string;
    itemCapture: string;
    declarationCapture: string;
    /** Start an export correction when a module declaration's name first matched a nested binding. */
    preferCapturedDeclaration?: (name: SyntaxNodeLike) => boolean;
    targetName: string;
    additiveMethods: ReadonlySet<string>;
    privatePrefix: string;
  };
  /** Qualify an extracted export and, when distinct, add a second visible spelling. */
  qualifyExport?: (node: SyntaxNodeLike, source: string, entry: Extract<ExportEntry, { type: "local" }>) => void;
  alternateExportName?: (node: SyntaxNodeLike, source: string, name: string) => string;
  /** Emit exports for a use declaration captured as @using_export. */
  capturedUsingExport?: (
    node: SyntaxNodeLike,
    source: string,
    imports: readonly ImportBinding[],
    exports: ExportEntry[],
    support: LanguageSupport,
  ) => void;
  /** Complete syntax-specific export declarations once the native export query has run. */
  completeUsingExports?: (
    tree: SyntaxTreeLike | null,
    source: string,
    imports: ImportBinding[],
    exports: ExportEntry[],
    support: LanguageSupport,
    matchesBlocker: (node: SyntaxNodeLike, blocker: string) => boolean,
  ) => void;
  /** Extra declaration facts and specialized property-promotion syntax. */
  nominalArity?: (declaration: SyntaxNodeLike) => number;
  tagRole?: (name: SyntaxNodeLike) => SymbolDef["cTag"];
  extensionOwner?: (name: SyntaxNodeLike) => SyntaxNodeLike | null;
  inheritedMethods?: InheritedMethodSyntax;
  /** Declaration kinds and owner syntax whose membership is stored on indexed definitions. */
  ownerFacts?: {
    ownerTypes: ReadonlySet<string>;
    declarationKinds: ReadonlySet<SymbolDef["kind"]>;
    includeMembers?: true;
    complete?: (node: SyntaxNodeLike, definition: SymbolDef, owner: SyntaxNodeLike | undefined) => void;
  };
  promotedProperties?: {
    parameter?: (node: SyntaxNodeLike) => SyntaxNodeLike | null;
    variable: (node: SyntaxNodeLike, source?: string) => SyntaxNodeLike | null;
  };
  supplementLocals?: (context: DeclarationHookContext, module: ModuleIndex) => void;
  definitionFacts?: (context: DeclarationHookContext, node: SyntaxNodeLike, definition: SymbolDef) => void;
  completeExports?: (
    imports: readonly ImportBinding[],
    exports: ExportEntry[],
    locals: readonly SymbolDef[],
    explicitNames: ReadonlySet<string>,
    hasExplicitList: boolean,
    starNames: ModuleIndex["pythonStarNames"],
  ) => void;
}>;

/** Indexing additions; an absent field retains the existing generic path. */
export type IndexLanguagePolicy = Readonly<{
  module?: ModuleIndexHooks;
  declarations?: DeclarationHooks;
  publicSurface?: PublicSurfaceHooks;
}>;
