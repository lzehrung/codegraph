import type { FileId } from "../types.js";
import type { ExportEntry, ImportBinding, ModuleIndex, ProjectIndex, ResolvedExport, SymbolDef } from "./types.js";

export type LocalExportRef = {
  readonly module: ModuleIndex;
  readonly entry: Extract<ExportEntry, { type: "local" }>;
};

export type LocalExportTable = ReadonlyMap<string, readonly LocalExportRef[]>;

export type ImportNameResolutionOptions = Readonly<{
  preferredKind?: SymbolDef["kind"];
  allowLocalFallback?: boolean;
  cNamespace?: "tag" | "ordinary";
  referenceIndex?: number;
  csharpGenericArity?: number;
  argumentCount?: number;
  isCallableUse?: boolean;
  typeOnly?: boolean;
  starImport?: true;
  positionedNamespace?: Extract<ImportBinding, { kind: "namespace" }>;
}>;

export type ImportNameResult = SymbolDef | { namespace: FileId } | null;
export type ReopenedImportParts = { parts: SymbolDef[]; incomplete: boolean };
export type ImportStarCandidate = { imp: Extract<ImportBinding, { kind: "star" }>; def: SymbolDef };

/** Exact views of the existing export/import operations; never a second resolver. */
export type ImportNameDeps = Readonly<{
  resolveExport: (
    index: ProjectIndex,
    file: FileId,
    name: string,
    options?: ImportNameResolutionOptions,
  ) => ResolvedExport | null;
  csharpShadowedImports: (index: ProjectIndex) => WeakSet<ImportBinding>;
  resolveCsharpNamespaceImport: (
    index: ProjectIndex,
    binding: ImportBinding,
    file: string,
    name: string,
    options: ImportNameResolutionOptions | undefined,
  ) => ImportNameResult;
  resolvePhpExportByImportType: (
    index: ProjectIndex,
    file: FileId,
    name: string,
    role: "class" | "function" | "const",
  ) => ResolvedExport | null;
  directModuleValueEntry: (module: ModuleIndex) => Extract<ExportEntry, { type: "local" }> | undefined;
  sameResolvedExport: (index: ProjectIndex, left: ResolvedExport, right: ResolvedExport) => boolean;
}>;

export type StarExpansionRules = Readonly<{
  localFallback?: "exports-only";
  excludeMembers?: true;
  allowsName?: (module: ModuleIndex, name: string) => boolean;
  /** A declaration inside a function, lambda, or comprehension is no name a star import brings in. */
  excludeFunctionScoped?: true;
  namespaceKinds?: Readonly<Partial<Record<SymbolDef["kind"], true>>>;
  classifierKinds?: Readonly<Partial<Record<SymbolDef["kind"], true>>>;
  normalizeTypeName?: (name: string) => string;
}>;

export type StarImportRules = Readonly<{
  localFallback?: "exports-only";
  excludeMembers?: true;
  sameIdentity?: (index: ProjectIndex, left: SymbolDef, right: SymbolDef) => boolean;
  representative?: (index: ProjectIndex, group: readonly SymbolDef[], useFile: string) => SymbolDef | undefined;
  blocksCandidates?: (
    index: ProjectIndex,
    candidates: readonly ImportStarCandidate[],
    isCallableUse: boolean,
    useFile: string | undefined,
  ) => boolean;
  reopenedParts?: (index: ProjectIndex, definition: SymbolDef, table: LocalExportTable) => ReopenedImportParts;
}>;

/** Language-owned import and export stages, selected once for the module or outer lookup. */
export type ImportNameRules = Readonly<{
  aliasKey?: (name: string) => string;
  resolveTarget?: (
    index: ProjectIndex,
    binding: ImportBinding,
    targetFile: string,
    exportedName: string,
    options: ImportNameResolutionOptions | undefined,
    namespace: ImportNameResolutionOptions["cNamespace"],
    deps: ImportNameDeps,
  ) => ImportNameResult | undefined;
  resolveMissingTarget?: (
    index: ProjectIndex,
    binding: ImportBinding,
    targetFile: string,
    lookupName: string,
    deps: ImportNameDeps,
  ) => ImportNameResult;
  submoduleMechanism?: "python";
  resolveSubmodule?: (file: string, name: string, module: ModuleIndex | undefined) => string | undefined;
  namespaceLookup?: Readonly<{
    separator: string;
    globalPrefix: string;
    normalizeQualifier: (name: string) => string;
    qualifiedUnitOptions: { csharpQualifiedName: boolean };
    coalesce: (index: ProjectIndex, candidates: SymbolDef[]) => SymbolDef[];
  }>;
  includedAmbiguity?: "continue";
  /** A representative package file cannot select one of several type declarations in that package. */
  rejectAmbiguousUnitTypes?: true;
  /** Resolve or reject competing compilation-unit declarations before the file-local export fallback. */
  selectUnitExport?: (
    index: ProjectIndex,
    candidates: readonly SymbolDef[],
    peers: ReadonlySet<FileId>,
    complete: boolean,
  ) => SymbolDef | "ambiguous" | undefined;
  selectOverload?: (candidates: readonly SymbolDef[], argumentCount: number) => SymbolDef | null;
  /** A named forward may read only the written source export, not locals or the public alias. */
  reexportSource?: "exports-only";
  exportStars?: "last-wins";
  starExpansion?: StarExpansionRules;
  /** Which locals of a module a lookup by name falls back to when the module exports nothing by that name. */
  moduleLocals?: Readonly<{ excludeMembers?: true; explicitName?: string }>;
  /** A failed explicit lookup does not prove that a star or raw local owns this name. */
  exportFallbackUnproven?: (module: ModuleIndex, canonicalName: string) => boolean;
  /** Whether an import between a loaded child and `end` can bind the child's name to another module. */
  childMayBeReplaced?: (
    imports: readonly ImportBinding[],
    child: Extract<ImportBinding, { kind: "namespace" }>,
    end?: number,
  ) => boolean;
  star?: StarImportRules;
}>;
