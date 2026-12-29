import {
  csharpGlobalNamespaceMayExport,
  csharpGlobalTypeFiles,
  csharpImportNamespace,
} from "./csharp-global-usings.js";
import {
  csharpGlobalUsingSource,
  csharpProjectUsingNamespaceFiles,
  withCsharpGlobalUsings,
} from "./csharp-global-usings.js";
import path from "node:path";
import { localsNamed as localsNamedIn } from "../engine/modules.js";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import { isJsTsLanguage } from "../languages/js-family.js";
import { isJvmPackageSymbolVisible, languageHasDeclarationVisibility } from "./declaration-visibility.js";
import { isJvmStaticWildcardMember, isJvmTypeWildcardMember, jvmWildcardTypeOwner } from "./expand-star-imports.js";
import type { FileId } from "../types.js";
import { appendToArrayMap } from "../util/collections.js";
import { foldPhpIdentifierCase, normalizeCsharpIdentifier, normalizeCsharpQualifiedName } from "../util/identifiers.js";
import { fileIdentityKey, normalizePath } from "../util/paths.js";
import {
  csharpNamespaceAt,
  csharpNamespaceChainDeclares,
  csharpUsingTargetShadowed,
  getCompilationUnitPeers,
  IMPLICIT_UNIT_LANGUAGES,
  isUnitBareNameVisible,
} from "./compilation-units.js";
import {
  ABSENT_DEPENDENCY_VALUE,
  beginSyncMemo,
  dependencyRecording,
  endSyncMemo,
  forgetMemoRecorders,
  isRecordingIndex,
  keepMemoRecorder,
  linkMemoEntry,
  recordDependencyDoubt,
  recordFileSystemProbe,
  recordLanguageFamilyRead,
  recordModuleRead,
  recordTableRead,
  registerDependencyTable,
  restoreSyncMemo,
  syncMemoSlot,
  unrecordedModules,
  withoutDependencyRecording,
} from "./dependency-recorder.js";
import { exportCutObserver } from "./export-cut-observer.js";
import { phpNamedImportRole } from "./import-types.js";
import { PHP_CLASS_LIKE_KINDS } from "./php-namespace-symbols.js";
import { coalesceEquivalentCsharpPartialExports } from "./member-lookup-policies/csharp-owner.js";
import {
  type ExportEntry,
  type ImportBinding,
  type ModuleIndex,
  type ProjectIndex,
  type ResolvedExport,
  type SymbolDef,
  SymbolKind,
} from "./types.js";
import { importNamePolicyFor, isModuleNameCandidate } from "./name-lookup-policies/imports.js";
import { selectFunctionOverloadByArity } from "./name-lookup-policies/jvm-imports.js";
import { IMPORT_RESOLUTION_ROWS } from "./import-resolution-tables.js";
import { isJvmLanguage } from "../util/syntax-tree.js";
import type { ImportNameDeps, ImportNameResolutionOptions, ImportNameRules } from "./import-name-types.js";

/**
 * Most `resolveExport` results one index keeps. A lookup that finds the cache at the limit drops the
 * whole cache first, so memory stays bounded by this many small entries no matter how many modules
 * and names a session queries; every entry is recomputed from the index on demand.
 */
const EXPORT_CACHE_MAX_ENTRIES = 1 << 19;
let exportCacheMaxEntries = EXPORT_CACHE_MAX_ENTRIES;

/** Test seam: lowers the export cache limit, or restores the default when called without one. */
export function setExportCacheLimitForTests(limit?: number): void {
  exportCacheMaxEntries = limit ?? EXPORT_CACHE_MAX_ENTRIES;
}

/** Top-level `resolveExport` calls in progress; the cache is only trimmed while none is. */
let activeExportLookups = 0;

type ModuleNameLookup = {
  /**
   * Process-unique id of this lookup. Export cache keys carry it instead of the module path, which keeps a
   * key short and keeps an index copy that shares its cache with another index from ever matching its ids.
   */
  id: number;
  /** `normalizePath(module.file)`. */
  file: string;
  languageId: string | undefined;
  imports: ImportNameRules;
  normalizeIdentifier: (name: string) => string;
  localExports: Map<string, SymbolDef[]>;
  namespaceReexports: Map<string, Extract<ExportEntry, { type: "namespaceReexport" }>[]>;
  reexports: Map<string, Extract<ExportEntry, { type: "reexport" }>[]>;
  /** The module has an `export *`, whose targets are searched for every name. */
  hasExportStar: boolean;
  module: ModuleIndex;
  /** What {@link localsNamed} asks. */
  locals?: (name: string) => SymbolDef[];
};

type ModuleNameLookups = {
  byFile: Map<string, ModuleNameLookup>;
  /** Some module has `export * as name from`, the only entry that makes a lookup answer with a namespace. */
  hasNamespaceReexport: boolean;
};

let nextModuleNameLookupId = 0;
const moduleNameLookups = new WeakMap<ProjectIndex, ModuleNameLookups>();

export type ResolveExportOptions = ImportNameResolutionOptions;

function moduleFor(index: ProjectIndex, file: FileId): ModuleIndex | undefined {
  return index.byFile.get(fileIdentityKey(file));
}

/**
 * Languages with a visibility row already omitted hidden declarations from `exports`.
 * Falling back to locals would re-bind those names across modules.
 *
 * Safe without a "was the export list computed?" check because locals and exports
 * come from the same `collectLocalsAndExportsFromSource` pass. If a local candidate
 * exists for the fallback to read, extraction ran and an absent name was filtered
 * on purpose, including the all-hidden file whose computed export list is empty.
 * If extraction did not run (reduced or graph-only, empty syntax tree), there are
 * no locals either, so the fallback finds nothing and this guard is irrelevant.
 * Reduced or graph-only extraction produces neither locals nor exports for rust,
 * java, csharp, kotlin, or swift, so this guard needs no reduced-mode branch.
 * Languages with no visibility row keep today's local fallback.
 */
function shouldSkipVisibilityLocalFallback(index: ProjectIndex, moduleEntry: ModuleIndex): boolean {
  const languageId = supportForFileWithoutHeaderSample(moduleEntry.file, index.languageExtensions)?.id;
  return languageId !== undefined && languageHasDeclarationVisibility(languageId);
}

function moduleNameLookupsFor(index: ProjectIndex): ModuleNameLookups {
  let lookups = moduleNameLookups.get(index);
  if (!lookups) {
    lookups = { byFile: new Map<string, ModuleNameLookup>(), hasNamespaceReexport: false };
    // Each lookup records the module it reads (`moduleNameLookup`), so building the tables records no scan.
    for (const moduleEntry of unrecordedModules(index)) {
      // Only the normalizer is needed, and C and C++ share the default one, so a `.h` header
      // never has to be sampled here.
      const support = supportForFileWithoutHeaderSample(moduleEntry.file, index.languageExtensions);
      const normalizeIdentifier = support?.normalizeIdentifier ?? ((name) => name);
      const file = normalizePath(moduleEntry.file);
      const normalizedSupport =
        file === moduleEntry.file ? support : supportForFileWithoutHeaderSample(file, index.languageExtensions);
      const localExports = new Map<string, SymbolDef[]>();
      const namespaceReexports = new Map<string, Extract<ExportEntry, { type: "namespaceReexport" }>[]>();
      const reexports = new Map<string, Extract<ExportEntry, { type: "reexport" }>[]>();
      let hasExportStar = false;
      for (const entry of moduleEntry.exports) {
        if (entry.type === "local") {
          appendToArrayMap(localExports, normalizeIdentifier(entry.exportedAs), entry.target);
        } else if (entry.type === "namespaceReexport") {
          appendToArrayMap(namespaceReexports, normalizeIdentifier(entry.exportedAs), entry);
          lookups.hasNamespaceReexport = true;
        } else if (entry.type === "reexport") {
          appendToArrayMap(reexports, normalizeIdentifier(entry.exportedAs), entry);
        } else {
          hasExportStar = true;
        }
      }
      lookups.byFile.set(fileIdentityKey(moduleEntry.file), {
        id: nextModuleNameLookupId++,
        file,
        languageId: normalizedSupport?.id,
        imports: importNamePolicyFor(normalizedSupport?.id),
        normalizeIdentifier,
        localExports,
        namespaceReexports,
        reexports,
        hasExportStar,
        module: moduleEntry,
      });
    }
    moduleNameLookups.set(index, lookups);
  }
  return lookups;
}

function moduleNameLookup(index: ProjectIndex, file: FileId): ModuleNameLookup | undefined {
  const fileKey = fileIdentityKey(file);
  if (dependencyRecording.enabled) recordModuleRead(index, fileKey);
  return moduleNameLookupsFor(index).byFile.get(fileKey);
}

/** The declarations of a module with a name. Few lookups get here, because most that others ask for are exported. */
function localsNamed(names: ModuleNameLookup, name: string): SymbolDef[] {
  names.locals ??= localsNamedIn(names.module, names.normalizeIdentifier);
  return names.locals(name);
}

const NO_LOCAL_DEFINITIONS: readonly SymbolDef[] = [];

/** Own declarations of this normalized name, without copying or applying visibility/owner selection. */
export function moduleLocalDefinitionsNamed(index: ProjectIndex, file: FileId, name: string): readonly SymbolDef[] {
  const names = moduleNameLookup(index, file);
  if (!names) return NO_LOCAL_DEFINITIONS;
  return localsNamed(names, names.normalizeIdentifier(name));
}

/** Whether any module has `export * as name from`: one key, which any such re-export added or removed changes. */
const NAMESPACE_REEXPORT_TABLE = "namespace-reexport";
registerDependencyTable({
  id: NAMESPACE_REEXPORT_TABLE,
  category: "global",
  value: (index) => (moduleNameLookupsFor(index).hasNamespaceReexport ? "present" : ABSENT_DEPENDENCY_VALUE),
});

/**
 * Whether any module of the index has `export * as name from`. Without one, no `resolveExport`
 * answer is a namespace, so a caller that only collects namespace answers has nothing to find.
 */
export function hasNamespaceReexport(index: ProjectIndex): boolean {
  if (dependencyRecording.enabled) recordTableRead(index, NAMESPACE_REEXPORT_TABLE);
  return moduleNameLookupsFor(index).hasNamespaceReexport;
}

/**
 * Whether `file` exports one of its own import bindings under `exportedName` (`import { X } from "./x"; export { X }`).
 * The clause exports the binding without declaring anything, so a use inside `file` still resolves through the import.
 */
export function exportsOwnImportBinding(index: ProjectIndex, file: FileId, exportedName: string): boolean {
  const names = moduleNameLookup(index, file);
  const entries = names?.reexports.get(names.normalizeIdentifier(exportedName));
  return !!entries?.some((entry) => entry.forwardsImportBinding);
}

function sameSymbolDef(index: ProjectIndex, left: SymbolDef, right: SymbolDef): boolean {
  if (fileIdentityKey(left.file) !== fileIdentityKey(right.file) || left.kind !== right.kind) {
    return false;
  }
  // Same reasoning as `moduleNameLookup`: the normalizer is identical for C and C++.
  const normalizeIdentifier =
    supportForFileWithoutHeaderSample(left.file, index.languageExtensions)?.normalizeIdentifier ?? ((name) => name);
  if (normalizeIdentifier(left.localName) !== normalizeIdentifier(right.localName)) {
    return false;
  }

  const leftIndex = left.range.start.index;
  const rightIndex = right.range.start.index;
  if (typeof leftIndex === "number" && typeof rightIndex === "number") {
    return leftIndex === rightIndex;
  }

  return left.range.start.line === right.range.start.line && left.range.start.column === right.range.start.column;
}

/**
 * `definitions` in their order, each declaration once, as `sameSymbolDef` judges them. A merged declaration gives one
 * name thousands of definitions, so each is compared only with those that start at its place.
 */
function distinctDefinitions(index: ProjectIndex, definitions: SymbolDef[]): SymbolDef[] {
  if (definitions.length < 2) return definitions;
  const distinct: SymbolDef[] = [];
  const byPlace = new Map<string, SymbolDef[]>();
  for (const definition of definitions) {
    const place = `${definition.range.start.line}:${definition.range.start.column}`;
    const there = byPlace.get(place);
    if (there?.some((other) => sameSymbolDef(index, other, definition))) continue;
    if (there) there.push(definition);
    else byPlace.set(place, [definition]);
    distinct.push(definition);
  }
  return distinct;
}

function sameResolvedExport(index: ProjectIndex, left: ResolvedExport, right: ResolvedExport): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "resolved" && right.kind === "resolved") {
    return sameSymbolDef(index, left.def, right.def);
  }
  if (left.kind === "namespace" && right.kind === "namespace") {
    return fileIdentityKey(left.file) === fileIdentityKey(right.file);
  }
  return false;
}

/**
 * Unique same-compilation-unit match for a bare name. Go, the JVM languages, C#, and Swift can
 * name top-level declarations of their package, namespace, or module without an import;
 * candidates come from the same proven unit relation used for reference-candidate discovery
 * (`getCompilationUnitPeers`), never from a project-wide name scan. A name matching more than
 * one unit declaration is ambiguous and stays unresolved unless the language proves the matches are
 * equivalent. Members are excluded because they resolve by receiver/owner identity, not as bare unit names.
 */
function resolveImplicitUnitExport(
  index: ProjectIndex,
  file: FileId,
  exportedName: string,
  matchesOptions: (def: SymbolDef, namespace: ResolveExportOptions["cNamespace"]) => boolean,
  namespace: ResolveExportOptions["cNamespace"],
  useIndex?: number,
  qualification?: string,
): SymbolDef | "ambiguous" | null {
  // Only the implicit compilation-unit languages have bare-name unit visibility. C and C++
  // keep their include-scope tag precedence and PHP its case-folded namespaces; the unit
  // lookup must not preempt those established fallbacks.
  const languageId = supportForFileWithoutHeaderSample(file, index.languageExtensions)?.id;
  if (!languageId || !IMPLICIT_UNIT_LANGUAGES[languageId]) return null;
  const imports =
    moduleNameLookups.get(index)?.byFile.get(fileIdentityKey(file))?.imports ?? importNamePolicyFor(languageId);
  const namespaceLookup = imports.namespaceLookup;
  const candidates: SymbolDef[] = [];
  const peers = getCompilationUnitPeers(
    index,
    file,
    qualification !== undefined ? namespaceLookup?.qualifiedUnitOptions : undefined,
  );
  for (const peerFile of peers.files) {
    const names = moduleNameLookup(index, peerFile);
    if (!names) continue;
    for (const target of names.localExports.get(names.normalizeIdentifier(exportedName)) ?? []) {
      if (target.isMember || !matchesOptions(target, namespace)) continue;
      if (
        !isUnitBareNameVisible({
          index,
          declarationFile: target.file,
          declaration: target.range,
          useFile: file,
          ...(useIndex !== undefined ? { useIndex } : {}),
          ...(qualification !== undefined ? { qualification } : {}),
        })
      ) {
        continue;
      }
      candidates.push(target);
    }
  }
  const matches = distinctDefinitions(index, candidates);
  const unique = namespaceLookup?.coalesce(index, matches) ?? matches;
  if (unique.length > 1) {
    const selected = imports.selectUnitExport?.(index, unique, peers.files, peers.complete);
    if (selected) return selected;
  }
  // A Go import picks a representative file for a package, not a build-tag variant of the type.
  if (imports.rejectAmbiguousUnitTypes && unique.length > 1 && unique.some(declaresMemberKind)) return "ambiguous";
  return unique.length === 1 ? (unique[0] ?? null) : null;
}

function declaresMemberKind(def: SymbolDef): boolean {
  return def.kind === SymbolKind.Class || def.kind === SymbolKind.Interface || def.kind === SymbolKind.TypeAlias;
}

/**
 * `def` is one function of a Java or Kotlin overload set exported as `exportedName`.
 * A call chooses among them by argument count; the import itself names the whole set, so
 * reference search must still treat the import as able to reach each overload.
 */
export function javaKotlinFunctionOverloadIncludes(
  index: ProjectIndex,
  file: FileId,
  exportedName: string,
  def: SymbolDef,
): boolean {
  if (def.kind !== SymbolKind.Function) return false;
  const languageId = supportForFileWithoutHeaderSample(file, index.languageExtensions)?.id;
  if (!isJvmLanguage(languageId)) return false;
  const moduleEntry = moduleFor(index, file);
  if (!moduleEntry) return false;
  const names = moduleNameLookup(index, moduleEntry.file);
  if (!names) return false;
  const exported = names.localExports.get(names.normalizeIdentifier(exportedName)) ?? [];
  if (exported.length < 2 || exported.some((candidate) => candidate.kind !== SymbolKind.Function)) return false;
  return exported.some((candidate) => sameSymbolDef(index, candidate, def));
}

/**
 * A default-export wrapper keeps `SymbolKind.Default` so the export name stays `default`.
 * Member lookup needs the class, interface, or type alias that wrapper was copied from.
 */
export function memberContainerForDefinition(index: ProjectIndex, def: SymbolDef): SymbolDef | undefined {
  if (declaresMemberKind(def)) return def;
  if (def.kind !== SymbolKind.Default) return undefined;
  const moduleEntry = index.byFile.get(fileIdentityKey(def.file));
  if (!moduleEntry) return undefined;
  const sameRange = moduleEntry.locals.filter(
    (local) =>
      declaresMemberKind(local) &&
      local.range.start.line === def.range.start.line &&
      local.range.start.column === def.range.start.column,
  );
  if (sameRange.length === 1) return sameRange[0];
}

/** A directly declared default type that the export query did not capture (for example, an empty interface). */
export function directDefaultBase(index: ProjectIndex, binding: ImportBinding) {
  const isDefault = binding.kind === "default" || (binding.kind === "named" && binding.imported === "default");
  if (!isDefault || !binding.localRange || binding.resolvedType === "heuristic") return undefined;
  if (typeof binding.resolved !== "string") return undefined;
  const module = index.byFile.get(fileIdentityKey(binding.resolved));
  if (!module || module.parseErrorRanges?.length) return undefined;
  if (module.exports.some((entry) => entry.type !== "exportStar" && entry.exportedAs === "default")) return undefined;
  let localName: string | undefined;
  for (const owner of module.inheritedMethodOwners ?? []) {
    if (!owner.defaultExport || !owner.name) continue;
    if (localName) return undefined;
    localName = owner.name;
  }
  if (localName) return { module, file: module.file, localName };
}

/** The export entry that proves a direct CommonJS or TypeScript module value, whatever its public name. */
export function directModuleValueEntry(moduleEntry: ModuleIndex): Extract<ExportEntry, { type: "local" }> | undefined {
  return moduleEntry.exports.find(
    (entry): entry is Extract<ExportEntry, { type: "local" }> =>
      entry.type === "local" && (entry.mechanism === "cjs-module-value" || entry.mechanism === "ts-export-assignment"),
  );
}

/**
 * `require()` and `import x = require()` return a proven direct `module.exports = X` or
 * TypeScript `export = X` value. A default export accompanied by named exports instead returns
 * a namespace object, including non-local and star re-exports.
 */
export function cjsRequireValueBinding(index: ProjectIndex, targetFile: FileId): SymbolDef | undefined {
  const moduleEntry = index.byFile.get(fileIdentityKey(targetFile));
  const directValue = moduleEntry && directModuleValueEntry(moduleEntry);
  if (directValue) return memberContainerForDefinition(index, directValue.target) ?? directValue.target;

  const resolved = resolveExport(index, targetFile, "default");
  if (resolved?.kind !== "resolved") return undefined;
  const hasNamedExport = moduleEntry?.exports.some((entry) => {
    if (entry.type === "exportStar") return !entry.typeOnly;
    if (entry.type === "local") return entry.exportedAs !== "default" && !entry.target.isMember;
    return entry.exportedAs !== "default" && !entry.typeOnly;
  });
  if (hasNamedExport) return undefined;
  return memberContainerForDefinition(index, resolved.def) ?? resolved.def;
}

type FileEdgeTargets = { edges: ProjectIndex["graph"]["edges"]; length: number; targets: Map<string, FileId> };

const fileEdgeTargetsCache = new WeakMap<ProjectIndex, FileEdgeTargets>();

/** First resolved file target per importer and raw specifier; rebuilt when the edge list changes. */
function fileEdgeTargetsFor(index: ProjectIndex): ReadonlyMap<string, FileId> {
  const edges = index.graph.edges;
  const cached = fileEdgeTargetsCache.get(index);
  if (cached && cached.edges === edges && cached.length === edges.length) return cached.targets;
  const targets = new Map<string, FileId>();
  for (const edge of edges) {
    if (edge.to.type !== "file") continue;
    const key = `${fileIdentityKey(edge.from)}\0${edge.raw}`;
    if (!targets.has(key)) targets.set(key, edge.to.path);
  }
  fileEdgeTargetsCache.set(index, { edges, length: edges.length, targets });
  return targets;
}

/** One key per importer and raw specifier a `typeof import()` receiver reads: the file the index resolved it to. */
const FILE_EDGE_TABLE = "file-edge";
registerDependencyTable({
  id: FILE_EDGE_TABLE,
  category: "file-edge",
  value: (index, edgeKey) => fileEdgeTargetsFor(index).get(edgeKey) ?? ABSENT_DEPENDENCY_VALUE,
});

/**
 * A member of the module a `typeof import("spec")` receiver holds, resolved through the file
 * dependency edge the index recorded for that specifier.
 */
export function resolveImportTypeMember(
  index: ProjectIndex,
  fromFile: FileId,
  specifier: string,
  member: string,
): SymbolDef | null {
  const edgeKey = `${fileIdentityKey(fromFile)}\0${specifier}`;
  if (dependencyRecording.enabled) recordTableRead(index, FILE_EDGE_TABLE, edgeKey);
  const target = fileEdgeTargetsFor(index).get(edgeKey);
  if (!target) return null;
  const hit = resolveExport(index, target, member);
  return hit?.kind === "resolved" ? hit.def : null;
}

export function resolveExport(
  index: ProjectIndex,
  file: FileId,
  exportedName: string,
  opts?: ResolveExportOptions,
): ResolvedExport | null {
  // Trim only between top-level lookups, so a walk can reuse every context-independent
  // answer it has already proved, even when it crosses the cache limit.
  if (!activeExportLookups && index.exportCache.size >= exportCacheMaxEntries) {
    index.exportCache.clear();
    if (dependencyRecording.enabled) forgetMemoRecorders(index.exportCache);
  }
  // On a recording index each computed entry keeps the recorder of its walk, and a hit links it (`linkMemoEntry`).
  const recording = dependencyRecording.enabled && isRecordingIndex(index);
  const fileKey = fileIdentityKey(file);
  const visited = new Set<string>();
  // A repeated visit cuts a route. Every lookup enclosing that cut is context-dependent:
  // its result must not become a cache hit inside a later walk from another module.
  let cycleCuts = 0;
  // Ambiguity is not absence: a sibling export must never turn a conflict into a unique target.
  type ExportResolution = ResolvedExport | "ambiguous" | null;
  const matchesOptions = (def: SymbolDef, namespace: ResolveExportOptions["cNamespace"]): boolean =>
    (!opts?.preferredKind || def.kind === opts.preferredKind) &&
    (!opts?.typeOnly || declaresMemberKind(def)) &&
    (namespace === undefined || (def.cTag ? "tag" : "ordinary") === namespace) &&
    (opts?.csharpGenericArity === undefined || (def.csharpGenericArity ?? 0) === opts.csharpGenericArity);
  const allowLocalFallback = opts?.allowLocalFallback ?? true;

  function resolveFromFile(
    fileInner: FileId,
    name: string,
    namespace = opts?.cNamespace,
    allowCurrentLocalFallback = allowLocalFallback,
    isRoot = false,
    fromStar = false,
  ): ExportResolution {
    const innerKey = fileIdentityKey(fileInner);
    const moduleEntry = index.byFile.get(innerKey);
    if (!moduleEntry) return null;
    const names = moduleNameLookup(index, moduleEntry.file);
    if (!names) return null;
    const normalizedFile = names.file;
    const referenceIndex = innerKey === fileKey ? opts?.referenceIndex : undefined;
    const languageId = names.languageId;
    const importRules = names.imports;
    const namespaceLookup = importRules.namespaceLookup;
    // A dotted name is a namespace path even when the caller has no source position
    // (`using PT = N.Inner.Point` resolves through the bound file, not a use site).
    // A bare name still needs a source position before namespace visibility applies.
    const filtersUseNamespace =
      namespaceLookup &&
      (referenceIndex !== undefined ||
        name.includes(namespaceLookup.separator) ||
        name.startsWith(namespaceLookup.globalPrefix));
    const separator = filtersUseNamespace ? name.lastIndexOf(namespaceLookup.separator) : -1;
    let qualification: string | undefined;
    let unqualifiedName = name;
    if (separator >= 0) {
      // `@P.Target` and `P.Target` name the same namespace path.
      qualification = namespaceLookup!.normalizeQualifier(name.slice(0, separator));
      unqualifiedName = name.slice(separator + namespaceLookup!.separator.length);
    } else if (filtersUseNamespace && name.startsWith(namespaceLookup.globalPrefix)) {
      qualification = namespaceLookup.globalPrefix;
      unqualifiedName = name.slice(namespaceLookup.globalPrefix.length);
    }
    const canonicalName = names.normalizeIdentifier(unqualifiedName);
    const starAllowsName = fromStar ? importRules.starExpansion?.allowsName : undefined;
    if (starAllowsName && !starAllowsName(moduleEntry, canonicalName)) return null;
    if (starAllowsName && Array.isArray(moduleEntry.pythonStarNames)) allowCurrentLocalFallback = true;
    const positioned = isRoot ? opts?.positionedNamespace : undefined;
    // A module with nothing under this name, no `export *`, and no fallback local answers null from its
    // own tables. That costs less to recompute than to cache, and one entry per module and absent name
    // is what made the cache grow with the project. Unit languages search their peers, so they keep theirs.
    if (
      !namespace &&
      !positioned &&
      !(languageId && IMPLICIT_UNIT_LANGUAGES[languageId]) &&
      !names.hasExportStar &&
      !names.localExports.has(canonicalName) &&
      !names.namespaceReexports.has(canonicalName) &&
      !names.reexports.has(canonicalName) &&
      !(allowCurrentLocalFallback && localsNamed(names, canonicalName).length)
    ) {
      return null;
    }
    const argumentCountKey = opts?.argumentCount === undefined ? "" : String(opts.argumentCount);
    // The current file's export-only mode and the enclosing lookup's fallback mode are separate:
    // a Python star excludes private locals, but an explicit re-export can still name one.
    const positionedKey = positioned ? `child:${positioned.pythonStatementStartIndex}|` : "";
    const key = `${positionedKey}${names.id}|${opts?.preferredKind ?? ""}|${opts?.typeOnly ? 1 : 0}|${namespace ?? ""}|${allowLocalFallback ? 1 : 0}|${allowCurrentLocalFallback ? 1 : 0}|${referenceIndex ?? ""}|${argumentCountKey}|${opts?.csharpGenericArity ?? ""}|${names.normalizeIdentifier(name)}`;
    const cached = index.exportCache.get(key);
    if (cached !== undefined) {
      if (recording) linkMemoEntry(index, index.exportCache, key);
      return cached;
    }
    // A root answer is safe for the same top-level query even when its walk cut a cycle.
    // Interior walks must never consult it, because their excluded paths can differ.
    const rootCacheKey = isRoot ? `root|${key}` : undefined;
    if (rootCacheKey) {
      const rootCached = index.exportCache.get(rootCacheKey);
      if (rootCached !== undefined) {
        if (recording) linkMemoEntry(index, index.exportCache, rootCacheKey);
        return rootCached;
      }
    }

    if (visited.has(key)) {
      cycleCuts += 1;
      exportCutObserver?.(fileKey, exportedName);
      // What the walk cut depends on what earlier lookups cached (hazard 7): never reuse what read it.
      if (recording) recordDependencyDoubt(index, "export-cycle-cut");
      return null;
    }
    // Keep visits for the entire lookup, not just the current path. Each module/name is
    // expanded at most once, including densely connected cycles with many alternate routes.
    visited.add(key);
    const frame = recording ? beginSyncMemo(index) : undefined;
    const cutsAtEntry = cycleCuts;
    const remember = (result: ExportResolution): ExportResolution => {
      const isUncut = cycleCuts === cutsAtEntry;
      let cachedKey: string | undefined;
      if (isUncut && result !== "ambiguous") {
        index.exportCache.set(key, result);
        cachedKey = key;
      } else if (rootCacheKey) {
        index.exportCache.set(rootCacheKey, result === "ambiguous" ? null : result);
        cachedKey = rootCacheKey;
      }
      if (frame) {
        endSyncMemo(frame);
        if (cachedKey !== undefined) keepMemoRecorder(index.exportCache, cachedKey, frame.recorder);
      }
      return result;
    };

    const implicitUnitExport = resolveImplicitUnitExport(
      index,
      normalizedFile,
      canonicalName,
      matchesOptions,
      namespace,
      referenceIndex,
      qualification,
    );
    if (implicitUnitExport === "ambiguous") return remember(implicitUnitExport);
    if (implicitUnitExport) {
      const result: ResolvedExport = { kind: "resolved", def: implicitUnitExport };
      return remember(result);
    }

    const exported: SymbolDef[] = [];
    for (const target of (positioned ? NO_LOCAL_DEFINITIONS : names.localExports.get(canonicalName)) ?? []) {
      if (
        matchesOptions(target, namespace) &&
        isModuleNameCandidate(target, languageId) &&
        // Nested types resolve through their owner, not as bare namespace names.
        (!filtersUseNamespace ||
          (!target.isMember &&
            isUnitBareNameVisible({
              index,
              declarationFile: target.file,
              declaration: target.range,
              useFile: file,
              ...(referenceIndex !== undefined ? { useIndex: referenceIndex } : {}),
              ...(qualification !== undefined ? { qualification } : {}),
            })))
      ) {
        exported.push(target);
      }
    }
    const localCandidates = distinctDefinitions(index, exported);
    // A bodyless C tag use can introduce an incomplete tag, but must reuse a tag
    // already brought into scope by an include. Do not let that use hide its header.
    if (
      namespace &&
      (!localCandidates.length ||
        localCandidates.every((candidate) => candidate.cTag === "reference" || candidate.cTag === "forward"))
    ) {
      const included: ResolvedExport[] = [];
      for (const imp of moduleEntry.imports) {
        if (typeof imp.resolved !== "string") continue;
        if (imp.kind !== "star" && !(imp.kind === "named" && imp.local === name)) continue;
        if (imp.kind === "named" && (imp.cNamespace ?? "ordinary") !== namespace) continue;
        const downstream = resolveFromFile(imp.resolved, imp.kind === "named" ? imp.imported : name, namespace);
        if (downstream === "ambiguous") {
          // C include lookup retains its existing declaration recovery: an unresolved
          // intermediate header must not hide another included definition.
          if (importRules.includedAmbiguity === "continue") continue;
          return remember("ambiguous");
        }
        if (downstream && !included.some((candidate) => sameResolvedExport(index, candidate, downstream))) {
          included.push(downstream);
        }
      }
      if (included.length) {
        const result = included.length === 1 ? included[0]! : "ambiguous";
        return remember(result);
      }
    }
    if (localCandidates.length === 1) {
      const target = localCandidates[0]!;
      const result: ResolvedExport = { kind: "resolved", def: target };
      return remember(result);
    }
    if (localCandidates.length) {
      // Several same-named functions are an overload set, not a failed lookup. Java static
      // imports and Kotlin package imports both land here; arity picks the unique acceptor.
      const selected =
        opts?.argumentCount !== undefined && importRules.selectOverload
          ? importRules.selectOverload(localCandidates, opts.argumentCount)
          : null;
      if (selected) {
        const result: ResolvedExport = { kind: "resolved", def: selected };
        return remember(result);
      }
      return remember("ambiguous");
    }

    let namespaceFile = typeof positioned?.resolved === "string" ? positioned.resolved : undefined;
    for (const entry of (positioned ? undefined : names.namespaceReexports.get(canonicalName)) ?? []) {
      const file = normalizePath(entry.fromModule);
      if (namespaceFile && fileIdentityKey(namespaceFile) !== fileIdentityKey(file)) return remember("ambiguous");
      namespaceFile = file;
    }
    if (namespaceFile) {
      const allowsName = importRules.starExpansion?.allowsName;
      const child =
        allowsName &&
        (positioned ??
          moduleEntry.imports.findLast(
            (binding) => binding.kind === "namespace" && names.normalizeIdentifier(binding.localNS) === canonicalName,
          ));
      const start = child?.pythonStatementStartIndex;
      // Loading the child binds its attribute before that statement's star names, not after later stars.
      if (start !== undefined && allowsName) {
        const end = referenceIndex ?? Infinity;
        const laterLocal =
          positioned &&
          localsNamed(names, canonicalName).some((local) => {
            const write = local.range.start.index ?? -1;
            return write > start && write < end && isModuleNameCandidate(local, languageId);
          });
        if (laterLocal) return remember("ambiguous");
        if (positioned && importRules.childMayBeReplaced?.(moduleEntry.imports, positioned, end))
          return remember("ambiguous");
        let maybeSameChild = false;
        for (let at = moduleEntry.imports.length - 1; at >= 0; at--) {
          const star = moduleEntry.imports[at]!;
          if (star.kind !== "star" || star.typeOnly) continue;
          const position = star.pythonStatementStartIndex ?? start;
          if (position < start || (referenceIndex !== undefined && position >= referenceIndex)) continue;
          const target = typeof star.resolved === "string" && moduleFor(index, star.resolved);
          if (!target || target.parserDegraded || target.nativeOutcome === "skipped" || target.parseErrorRanges?.length)
            return remember("ambiguous");
          if (!allowsName(target, canonicalName)) continue;
          if (!star.moduleLevel || star.pythonAmbiguousFiles?.length) return remember("ambiguous");
          const overwrite = resolveFromFile(target.file, canonicalName, namespace, true, false, true);
          if (overwrite) {
            const dynamic = target.pythonStarNames === "dynamic";
            if (!dynamic && !maybeSameChild) return remember(overwrite);
            const sameNamespace = overwrite !== "ambiguous" && overwrite.kind === "namespace";
            if (!sameNamespace || fileIdentityKey(overwrite.file) !== fileIdentityKey(namespaceFile))
              return remember("ambiguous");
            if (!dynamic) return remember(overwrite);
            maybeSameChild = true;
            continue;
          }
          if (Array.isArray(target.pythonStarNames)) return remember("ambiguous");
          const unchecked = target.imports.some((imp) => {
            if (!imp.moduleLevel || imp.typeOnly) return false;
            if (imp.kind === "star") return true;
            return names.normalizeIdentifier(imp.kind === "namespace" ? imp.localNS : imp.local) === canonicalName;
          });
          if (unchecked || target.locals.some((local) => local.localName === "__getattr__"))
            return remember("ambiguous");
        }
      }
      return remember({ kind: "namespace", file: namespaceFile });
    }

    const reexportCandidates: ResolvedExport[] = [];
    const explicitReexports = names.reexports.get(canonicalName) ?? [];
    const explicitExportsTakePrecedence = !!languageId && isJsTsLanguage(languageId);
    const exactReexportSource = importRules.reexportSource === "exports-only";
    for (const entry of explicitReexports) {
      let downstream = resolveFromFile(
        entry.fromModule,
        entry.sourceSpecifier || canonicalName,
        namespace,
        !exactReexportSource && allowLocalFallback,
      );
      // A qualified using target cannot fall back to an unrelated bare export. An ES named
      // re-export likewise names its source spelling, not another export with its alias.
      const mayTryBareName =
        !explicitExportsTakePrecedence && !exactReexportSource && !entry.sourceSpecifier.includes("::");
      if (!downstream && mayTryBareName) downstream = resolveFromFile(entry.fromModule, canonicalName, namespace);
      if (downstream === "ambiguous") return remember("ambiguous");
      if (downstream && !reexportCandidates.some((candidate) => sameResolvedExport(index, candidate, downstream))) {
        reexportCandidates.push(downstream);
      }
    }
    if (reexportCandidates.length === 1) {
      const result = reexportCandidates[0]!;
      return remember(result);
    }
    if (reexportCandidates.length) return remember("ambiguous");
    if (explicitExportsTakePrecedence && explicitReexports.length) return remember(null);
    if (importRules.exportFallbackUnproven?.(moduleEntry, canonicalName)) return remember("ambiguous");

    if (importRules.exportStars === "last-wins") {
      for (let entryIndex = moduleEntry.exports.length - 1; entryIndex >= 0; entryIndex -= 1) {
        const entry = moduleEntry.exports[entryIndex]!;
        if (entry.type !== "exportStar") continue;
        const downstream = resolveFromFile(entry.fromModule, canonicalName, namespace, false, false, true);
        if (downstream) return remember(downstream);
      }
    } else {
      const starCandidates: ResolvedExport[] = [];
      for (const entry of moduleEntry.exports) {
        if (entry.type !== "exportStar") continue;
        const downstream = resolveFromFile(entry.fromModule, canonicalName, namespace);
        if (downstream === "ambiguous") return remember("ambiguous");
        if (downstream && !starCandidates.some((candidate) => sameResolvedExport(index, candidate, downstream))) {
          starCandidates.push(downstream);
        }
      }
      const [onlyStarCandidate] = starCandidates;
      if (starCandidates.length === 1 && onlyStarCandidate) return remember(onlyStarCandidate);
      if (starCandidates.length) return remember("ambiguous");
    }

    const localDeclarations: SymbolDef[] = [];
    // C# lexical bindings have already been checked. Only namespace-level types
    // can remain visible from another region without a shared lexical scope.
    const canUseLocalFallback =
      allowCurrentLocalFallback && (filtersUseNamespace || !shouldSkipVisibilityLocalFallback(index, moduleEntry));
    if (canUseLocalFallback) {
      for (const local of localsNamed(names, canonicalName)) {
        // A declaration inside a function, lambda or comprehension is no name of the module, nor is a class member
        // where the language says so.
        if (!isModuleNameCandidate(local, languageId)) continue;
        if (
          filtersUseNamespace &&
          (local.isMember ||
            (local.kind !== SymbolKind.Class &&
              local.kind !== SymbolKind.Interface &&
              local.kind !== SymbolKind.TypeAlias) ||
            !isUnitBareNameVisible({
              index,
              declarationFile: local.file,
              declaration: local.range,
              useFile: file,
              ...(referenceIndex !== undefined ? { useIndex: referenceIndex } : {}),
              ...(qualification !== undefined ? { qualification } : {}),
            }))
        ) {
          continue;
        }
        if (matchesOptions(local, namespace)) localDeclarations.push(local);
      }
    }
    // Hidden same-file C# types are omitted from exports, so equivalent internal
    // `partial` parts both land here. Collapse them with the same shared-owner
    // identity used for exported candidates before uniqueness is judged.
    const localFallbackCandidates = distinctDefinitions(index, localDeclarations);
    const uniqueLocalFallback = filtersUseNamespace
      ? coalesceEquivalentCsharpPartialExports(index, localFallbackCandidates)
      : localFallbackCandidates;
    if (uniqueLocalFallback.length === 1) {
      const local = uniqueLocalFallback[0]!;
      const result: ResolvedExport = { kind: "resolved", def: local };
      return remember(result);
    }
    if (uniqueLocalFallback.length) return remember("ambiguous");

    return remember(null);
  }

  activeExportLookups += 1;
  const slotAtEntry = recording ? syncMemoSlot() : undefined;
  let completed = false;
  try {
    const result = resolveFromFile(file, exportedName, opts?.cNamespace, allowLocalFallback, true, opts?.starImport);
    completed = true;
    return result === "ambiguous" ? null : result;
  } finally {
    activeExportLookups -= 1;
    // A walk that threw left its frames open and their keys unlinked.
    if (recording && !completed) {
      restoreSyncMemo(slotAtEntry);
      recordDependencyDoubt(index, "unkeyed-read");
    }
  }
}

function resolvePhpCaseInsensitiveExport(
  index: ProjectIndex,
  targetFile: FileId,
  exportedName: string,
  preferredKind: SymbolKind,
): ResolvedExport | null {
  const exactExport = resolveExport(index, targetFile, exportedName, { preferredKind, allowLocalFallback: false });
  if (exactExport) return exactExport;

  const moduleEntry = moduleFor(index, targetFile);
  if (!moduleEntry) return null;
  const foldedName = foldPhpIdentifierCase(exportedName);
  const resolveUnique = (sourceSpellings: Set<string>, allowLocalFallback: boolean): ResolvedExport | null => {
    const matches: ResolvedExport[] = [];
    for (const sourceSpelling of sourceSpellings) {
      const hit = resolveExport(index, targetFile, sourceSpelling, { preferredKind, allowLocalFallback });
      if (hit && !matches.some((candidate) => sameResolvedExport(index, candidate, hit))) {
        matches.push(hit);
      }
    }
    return matches.length === 1 ? matches[0]! : null;
  };

  const exportSpellings = new Set<string>();
  for (const entry of moduleEntry.exports) {
    if (
      entry.type === "local" &&
      entry.target.kind === preferredKind &&
      foldPhpIdentifierCase(entry.exportedAs) === foldedName
    ) {
      exportSpellings.add(entry.exportedAs);
    }
  }
  if (exportSpellings.size) return resolveUnique(exportSpellings, false);

  const exactLocal = resolveExport(index, targetFile, exportedName, { preferredKind });
  if (exactLocal) return exactLocal;
  const localSpellings = new Set<string>();
  for (const local of moduleEntry.locals) {
    if (local.kind === preferredKind && foldPhpIdentifierCase(local.localName) === foldedName) {
      localSpellings.add(local.localName);
    }
  }
  return resolveUnique(localSpellings, true);
}

/** Resolves a PHP symbol through its separate class, function, or constant import namespace. */
export function resolvePhpExportByImportType(
  index: ProjectIndex,
  targetFile: FileId,
  exportedName: string,
  importType: "class" | "function" | "const" | undefined,
): ResolvedExport | null {
  if (importType === "class") {
    for (const preferredKind of PHP_CLASS_LIKE_KINDS) {
      const hit = resolvePhpCaseInsensitiveExport(index, targetFile, exportedName, preferredKind);
      if (hit) return hit;
    }
    return null;
  }
  if (importType === "function") {
    return resolvePhpCaseInsensitiveExport(index, targetFile, exportedName, SymbolKind.Function);
  }
  if (importType === "const") {
    return resolveExport(index, targetFile, exportedName, { preferredKind: SymbolKind.Variable });
  }
  return resolveExport(index, targetFile, exportedName);
}

function collectExportedNames(
  index: ProjectIndex,
  file: FileId,
  includeLocalFallback: boolean,
  names: Set<string>,
  visited: Set<FileId>,
): void {
  const fileKey = fileIdentityKey(file);
  if (visited.has(fileKey)) return;
  visited.add(fileKey);

  const moduleEntry = moduleFor(index, file);
  if (!moduleEntry) return;
  for (const entry of moduleEntry.exports) {
    if (entry.type === "exportStar") {
      collectExportedNames(index, entry.fromModule, includeLocalFallback, names, visited);
    } else {
      names.add(entry.exportedAs);
    }
  }
  if (includeLocalFallback) {
    for (const local of moduleEntry.locals) {
      names.add(local.localName);
    }
  }
}

/** Upper bound on the resolved names one index keeps memoized across modules; the memo is dropped past it. */
const MODULE_EXPORTS_MEMO_MAX_NAMES = 262_144;

const moduleExportsMemo = new WeakMap<
  ProjectIndex,
  { names: number; byKey: Map<string, ReadonlyMap<string, ResolvedExport>> }
>();

/** Whether a lookup sets an option that changes what a module's exports resolve to, which no memo may share. */
function hasExportLookupContext(opts: ResolveExportOptions | undefined): boolean {
  if (!opts) return false;
  return (
    opts.preferredKind !== undefined ||
    opts.cNamespace !== undefined ||
    opts.referenceIndex !== undefined ||
    opts.csharpGenericArity !== undefined ||
    opts.argumentCount !== undefined ||
    opts.isCallableUse !== undefined ||
    opts.typeOnly !== undefined ||
    opts.starImport !== undefined ||
    opts.positionedNamespace !== undefined
  );
}

function computeModuleExports(
  index: ProjectIndex,
  file: FileId,
  includeLocalFallback: boolean,
  opts: ResolveExportOptions | undefined,
): Map<string, ResolvedExport> {
  const names = new Set<string>();
  const listed = !includeLocalFallback && moduleFor(index, file)?.pythonStarNames;
  if (Array.isArray(listed)) {
    for (const name of listed) names.add(name);
  } else {
    collectExportedNames(index, file, includeLocalFallback, names, new Set<FileId>());
  }

  const resolved = new Map<string, ResolvedExport>();
  for (const name of names) {
    const hit = resolveExport(index, file, name, opts);
    if (hit) resolved.set(name, hit);
  }
  return resolved;
}

/**
 * Every name a module exports and what it resolves to. With no option beyond local fallback the answer depends only on
 * the index, so a reference scan that meets the same barrel from many files computes it once per index.
 */
export function resolveModuleExports(
  index: ProjectIndex,
  file: FileId,
  opts?: ResolveExportOptions,
): ReadonlyMap<string, ResolvedExport> {
  const includeLocalFallback = opts?.allowLocalFallback ?? true;
  if (hasExportLookupContext(opts)) return computeModuleExports(index, file, includeLocalFallback, opts);
  let memo = moduleExportsMemo.get(index);
  if (!memo) {
    memo = { names: 0, byKey: new Map() };
    moduleExportsMemo.set(index, memo);
  }
  const key = `${fileIdentityKey(file)}|${includeLocalFallback ? 1 : 0}`;
  const cached = memo.byKey.get(key);
  if (cached) {
    if (dependencyRecording.enabled) linkMemoEntry(index, memo.byKey, key);
    return cached;
  }
  // On a recording index the entry keeps the recorder of its walks, which every later hit links.
  const frame = dependencyRecording.enabled && isRecordingIndex(index) ? beginSyncMemo(index) : undefined;
  let resolved: Map<string, ResolvedExport>;
  try {
    resolved = computeModuleExports(index, file, includeLocalFallback, opts);
  } finally {
    if (frame) endSyncMemo(frame);
  }
  if (memo.names + resolved.size > MODULE_EXPORTS_MEMO_MAX_NAMES) {
    memo.byKey.clear();
    if (dependencyRecording.enabled) forgetMemoRecorders(memo.byKey);
    memo.names = 0;
  }
  memo.byKey.set(key, resolved);
  if (frame) keepMemoRecorder(memo.byKey, key, frame.recorder);
  memo.names += resolved.size;
  return resolved;
}

const csharpNamespaceImportDirectoryFiles = new WeakMap<ProjectIndex, Map<ImportBinding, FileId[]>>();

/**
 * For each C# `using N;` binding, one declaring file per directory. The file graph links each
 * directive to every file that declares `N` within the importer's own project, so the set is
 * kept per binding: two importers in different projects never share one. A qualified lookup from
 * one file reaches the rest of its directory, so one file per directory covers every declaration
 * of `N`. Built once per index.
 */
export function csharpNamespaceImportDirectories(index: ProjectIndex): Map<ImportBinding, FileId[]> {
  // Built from every C# module and the file graph (project facts join the base identity): keyed by the language, which
  // every read records, so the build records nothing and charges no unit that happens to read first.
  if (dependencyRecording.enabled) recordLanguageFamilyRead(index, "csharp");
  const cached = csharpNamespaceImportDirectoryFiles.get(index);
  if (cached) return cached;
  const result = withoutDependencyRecording(() => buildCsharpNamespaceImportDirectories(index));
  csharpNamespaceImportDirectoryFiles.set(index, result);
  return result;
}

function buildCsharpNamespaceImportDirectories(index: ProjectIndex): Map<ImportBinding, FileId[]> {
  const edgesByImporter = new Map<string, Map<string, Map<string, FileId>>>();
  for (const edge of index.graph.edges) {
    if (edge.to.type !== "file") continue;
    const targetRules =
      moduleNameLookups.get(index)?.byFile.get(fileIdentityKey(edge.to.path))?.imports ??
      importNamePolicyFor(supportForFileWithoutHeaderSample(edge.to.path, index.languageExtensions)?.id);
    if (!targetRules.namespaceLookup) continue;
    const importerKey = fileIdentityKey(edge.from);
    let byRaw = edgesByImporter.get(importerKey);
    if (!byRaw) edgesByImporter.set(importerKey, (byRaw = new Map()));
    const raw = normalizeCsharpQualifiedName(edge.raw);
    let byDirectory = byRaw.get(raw);
    if (!byDirectory) byRaw.set(raw, (byDirectory = new Map()));
    const directoryKey = fileIdentityKey(path.posix.dirname(normalizePath(edge.to.path)));
    if (!byDirectory.has(directoryKey)) byDirectory.set(directoryKey, edge.to.path);
  }
  const result = new Map<ImportBinding, FileId[]>();
  for (const mod of index.byFile.values()) {
    let moduleNamespaceLookup: ImportNameRules["namespaceLookup"] | null | undefined;
    for (const imp of mod.imports) {
      let isNamespaceAlias = false;
      if (imp.kind === "namespace") {
        if (moduleNamespaceLookup === undefined) {
          const imports =
            moduleNameLookups.get(index)?.byFile.get(fileIdentityKey(mod.file))?.imports ??
            importNamePolicyFor(supportForFileWithoutHeaderSample(mod.file, index.languageExtensions)?.id);
          moduleNamespaceLookup = imports.namespaceLookup ?? null;
        }
        isNamespaceAlias = !!moduleNamespaceLookup;
      }
      if (!isNamespaceAlias && (imp.kind !== "star" || imp.staticMembersOf || typeof imp.resolved !== "string"))
        continue;
      const boundFile = typeof imp.resolved === "string" ? imp.resolved : undefined;
      if (boundFile) {
        const boundRules =
          moduleNameLookups.get(index)?.byFile.get(fileIdentityKey(boundFile))?.imports ??
          importNamePolicyFor(supportForFileWithoutHeaderSample(boundFile, index.languageExtensions)?.id);
        if (!boundRules.namespaceLookup) continue;
      }
      const files = new Map<string, FileId>();
      if (boundFile) files.set(fileIdentityKey(path.posix.dirname(normalizePath(boundFile))), boundFile);
      const targets = edgesByImporter.get(fileIdentityKey(mod.file))?.get(normalizeCsharpQualifiedName(imp.from));
      for (const [directoryKey, file] of targets ?? []) if (!files.has(directoryKey)) files.set(directoryKey, file);
      if (files.size) result.set(imp, [...files.values()]);
    }
  }
  return result;
}

const csharpShadowedImportCache = new WeakMap<ProjectIndex, WeakSet<ImportBinding>>();

/**
 * The C# alias and `using N;` bindings of `index` whose directive an enclosing namespace shadows: a namespace the
 * directive sits in declares the first segment of its target, so C# means that nearer declaration, and the binding
 * resolves nothing instead of the global one. Decided from the index's own declarations when the lookup first
 * runs, never from a flag a cached module holds. Built once per index.
 */
export function csharpShadowedImports(index: ProjectIndex): WeakSet<ImportBinding> {
  // Every read records the language key, so the build records nothing and charges no unit that happens to read first.
  if (dependencyRecording.enabled) recordLanguageFamilyRead(index, "csharp");
  const cached = csharpShadowedImportCache.get(index);
  if (cached) return cached;
  const shadowed = withoutDependencyRecording(() => {
    const built = new WeakSet<ImportBinding>();
    for (const mod of index.byFile.values()) {
      if (!mod.csharpNamespaceFacts) continue;
      for (const imp of mod.imports) {
        let directiveStart: number | undefined;
        if (imp.kind === "star") directiveStart = imp.csharpDirectiveStartIndex;
        else if (imp.kind === "named") directiveStart = imp.localRange?.start.index;
        if (csharpUsingTargetShadowed(index, mod, directiveStart, imp.from)) built.add(imp);
      }
    }
    return built;
  });
  csharpShadowedImportCache.set(index, shadowed);
  return shadowed;
}

/**
 * Whether a C# `using N;` of `mod` that an enclosing namespace shadows may still bring `name` in. The directive then
 * names the nearer namespace, which no lookup here resolves, so `name` may be a type of that namespace: a name that
 * other star imports supply is not the only candidate, and a namespace of that name must not stand in for it. A nearer
 * namespace that declares no such name, and a directive nothing shadows, never block.
 */
export function csharpShadowedStarsMayHold(index: ProjectIndex, mod: ModuleIndex, name: string): boolean {
  const declared = normalizeCsharpQualifiedName(name);
  return mod.imports.some((imp) => {
    if (imp.kind !== "star" || imp.staticMembersOf || imp.csharpDirectiveStartIndex === undefined) return false;
    if (!csharpShadowedImports(index).has(imp)) return false;
    const enclosing = csharpNamespaceAt(index, mod.file, imp.csharpDirectiveStartIndex);
    return (
      !!enclosing &&
      csharpNamespaceChainDeclares(index, mod, enclosing, `${normalizeCsharpQualifiedName(imp.from)}.${declared}`)
    );
  });
}

/**
 * A name imported by C# `using N;`, looked up as `N.Name` from one declaring file per
 * directory. Distinct declarations (other than parts of one partial type) are ambiguous. Only
 * exported types count: local fallback would expose an `internal` type the exports omit, for
 * both the bare name and the qualified `N.Name` form.
 */
function resolveCsharpNamespaceImport(
  index: ProjectIndex,
  imp: ImportBinding,
  boundFile: string,
  lookupName: string,
  opts: ResolveExportOptions | undefined,
): SymbolDef | { namespace: FileId } | null {
  imp = csharpGlobalUsingSource(imp);
  // A binding that is not one of the index's own (a copy) falls back to the bound file's directory.
  const files = csharpGlobalTypeFiles(imp, lookupName, opts?.csharpGenericArity) ??
    csharpProjectUsingNamespaceFiles(imp) ??
    csharpNamespaceImportDirectories(index).get(imp) ?? [boundFile];
  const resolved: SymbolDef[] = [];
  let namespaceHit: FileId | undefined;
  for (const file of files) {
    const hit = resolveExport(index, file, lookupName, { ...opts, allowLocalFallback: false });
    if (hit?.kind === "namespace") namespaceHit ??= hit.file;
    if (hit?.kind === "resolved") resolved.push(hit.def);
  }
  const unique = coalesceEquivalentCsharpPartialExports(index, distinctDefinitions(index, resolved));
  if (unique.length === 1) return unique[0]!;
  if (unique.length) return null;
  return namespaceHit ? { namespace: namespaceHit } : null;
}

/**
 * A C# namespace-qualified type name (`N.Type`) used in `mod`. Qualified export lookup from the
 * use file covers its own directory; a `using N;` reaches all directories declaring `N`,
 * and `using X = N.Type;` also supplies a bound file for that exact type.
 */
export function resolveCsharpQualifiedName(
  index: ProjectIndex,
  mod: ModuleIndex,
  qualifiedName: string,
  referenceIndex: number,
  csharpGenericArity?: number,
): ResolvedExport | null {
  mod = withCsharpGlobalUsings(index, mod);
  const options = { referenceIndex, ...(csharpGenericArity !== undefined ? { csharpGenericArity } : {}) };
  const direct = resolveExport(index, mod.file, qualifiedName, options);
  if (direct) return direct;
  const normalized = normalizeCsharpQualifiedName(qualifiedName).replace(/^global::/u, "");
  const separator = normalized.lastIndexOf(".");
  if (separator <= 0) return null;
  const namespaceName = normalized.slice(0, separator);
  const typeName = normalized.slice(separator + 1);
  for (const imp of mod.imports) {
    if (imp.kind === "named" && normalizeCsharpIdentifier(imp.imported) === typeName) {
      // A type alias resolved across namespace files records just the namespace in `from`.
      const from = csharpImportNamespace(imp);
      if (from !== normalized && from !== namespaceName) continue;
      const hit = resolveImported(index, imp, qualifiedName, { ...options, allowLocalFallback: false });
      if (hit && !("namespace" in hit)) return { kind: "resolved", def: hit };
    }
    if (imp.kind !== "namespace") continue;
    if (csharpImportNamespace(imp) !== namespaceName) continue;
    const files = csharpNamespaceImportDirectories(index).get(imp);
    const boundFile = (typeof imp.resolved === "string" ? imp.resolved : undefined) ?? files?.[0];
    if (!boundFile) continue;
    const hit = resolveCsharpNamespaceImport(index, imp, boundFile, qualifiedName, options);
    if (hit) return "namespace" in hit ? { kind: "namespace", file: hit.namespace } : { kind: "resolved", def: hit };
  }
  for (const imp of mod.imports) {
    if (imp.kind !== "star" || imp.staticMembersOf || typeof imp.resolved !== "string") continue;
    if (csharpImportNamespace(imp) !== namespaceName) continue;
    const hit = resolveImported(index, imp, typeName, options);
    if (!hit) return null;
    return "namespace" in hit ? { kind: "namespace", file: hit.namespace } : { kind: "resolved", def: hit };
  }
  return null;
}

/** Select from the entire wildcard package before any representative file can win. */
function resolveJvmPackageExport(
  index: ProjectIndex,
  files: readonly FileId[],
  name: string,
  argumentCount?: number,
  importerLanguageId?: "java" | "kotlin",
  samePackage?: boolean,
  incomplete = false,
  isCallableUse = argumentCount !== undefined,
  typeOnly = false,
): SymbolDef | null {
  const visible: SymbolDef[] = [];
  for (const file of files) {
    const targetLanguage = supportForFileWithoutHeaderSample(file, index.languageExtensions)?.id;
    if (!isJvmLanguage(targetLanguage)) continue;
    const names = moduleNameLookup(index, file);
    if (!names) continue;
    for (const target of names.localExports.get(names.normalizeIdentifier(name)) ?? []) {
      if (
        target.isMember ||
        (typeOnly && !declaresMemberKind(target)) ||
        !isJvmPackageSymbolVisible(target, targetLanguage, importerLanguageId ?? targetLanguage, !!samePackage)
      )
        continue;
      visible.push(target);
    }
  }
  const candidates = distinctDefinitions(index, visible);
  // An unread declaration can overload any Kotlin call or callable reference, including a class name with a factory
  // function. Class type navigation remains safe: another class cannot redeclare the proven type.
  const importerSyntax = importerLanguageId ? IMPORT_RESOLUTION_ROWS[importerLanguageId]?.packageSyntax : undefined;
  if (
    incomplete &&
    importerSyntax?.importKind !== "type" &&
    (isCallableUse || candidates.some((candidate) => candidate.kind === SymbolKind.Function))
  )
    return null;
  if (candidates.length === 1) return candidates[0]!;
  return argumentCount === undefined ? null : selectFunctionOverloadByArity(candidates, argumentCount);
}
/** Whether a Java named static import can expose this exact direct member. */
export function javaStaticNamedImportIncludes(index: ProjectIndex, imp: ImportBinding, def: SymbolDef): boolean {
  if (imp.kind !== "named" || !imp.jvmStaticWildcardName) return false;
  const targetFile = typeof imp.resolved === "string" ? imp.resolved : undefined;
  if (!targetFile || fileIdentityKey(targetFile) !== fileIdentityKey(def.file)) return false;
  const target = moduleFor(index, targetFile);
  if (!target) return false;
  const owner = jvmWildcardTypeOwner(target, imp.jvmStaticWildcardName, "java");
  if (!owner || owner.range.start.index === undefined || (owner.javaPackagePrivate && !imp.jvmSamePackage))
    return false;
  if (!isJvmStaticWildcardMember(def, owner.range.start.index) || (def.javaPackagePrivate && !imp.jvmSamePackage))
    return false;
  const names = moduleNameLookup(index, targetFile);
  if (!names || names.normalizeIdentifier(imp.imported) !== names.normalizeIdentifier(def.localName)) return false;
  return (
    names.localExports
      .get(names.normalizeIdentifier(imp.imported))
      ?.some((candidate) => sameSymbolDef(index, candidate, def)) ?? false
  );
}

const IMPORT_NAME_DEPS: ImportNameDeps = {
  resolveExport,
  csharpShadowedImports,
  resolveCsharpNamespaceImport,
  resolvePhpExportByImportType,
  directModuleValueEntry,
  sameResolvedExport,
};

export function resolveImported(
  index: ProjectIndex,
  imp: ImportBinding,
  exportedName: string,
  opts?: ResolveExportOptions,
): SymbolDef | { namespace: FileId } | null {
  if (!csharpGlobalNamespaceMayExport(imp, exportedName, opts?.csharpGenericArity)) return null;
  const targetFile = typeof imp.resolved === "string" ? imp.resolved : undefined;
  if (!targetFile) return null;
  const packageSyntax =
    imp.kind === "named" && imp.jvmPackageLanguageId
      ? IMPORT_RESOLUTION_ROWS[imp.jvmPackageLanguageId]?.packageSyntax
      : undefined;
  if (imp.kind === "named" && imp.jvmPackageIncomplete && packageSyntax?.importKind === "declaration") {
    if (opts?.isCallableUse || opts?.argumentCount !== undefined) return null;
    const hit = resolveExport(index, targetFile, exportedName, opts);
    return hit?.kind === "resolved" && hit.def.kind !== SymbolKind.Function ? hit.def : null;
  }
  if (imp.kind === "star" && imp.jvmPackageFiles) {
    return resolveJvmPackageExport(
      index,
      imp.jvmPackageFiles,
      exportedName,
      opts?.argumentCount,
      imp.jvmPackageLanguageId,
      imp.jvmSamePackage,
      imp.jvmPackageIncomplete,
      opts?.isCallableUse ?? opts?.argumentCount !== undefined,
      opts?.typeOnly,
    );
  }
  if (
    (imp.kind === "star" && (imp.jvmTypeWildcardName || imp.jvmStaticWildcardName)) ||
    (imp.kind === "named" && (imp.jvmTypeOwnerStartIndex !== undefined || imp.jvmStaticWildcardName !== undefined))
  ) {
    const target = moduleFor(index, targetFile);
    if (!target) return null;
    const targetLanguageId = supportForFileWithoutHeaderSample(targetFile, index.languageExtensions)?.id;
    let ownerStartIndex: number | undefined;
    if (imp.kind === "star" || imp.jvmTypeOwnerStartIndex === undefined) {
      const ownerName =
        imp.kind === "star" ? (imp.jvmTypeWildcardName ?? imp.jvmStaticWildcardName) : imp.jvmStaticWildcardName;
      const owner = ownerName && jvmWildcardTypeOwner(target, ownerName, targetLanguageId);
      if (!owner || (owner.javaPackagePrivate && !imp.jvmSamePackage)) return null;
      ownerStartIndex = owner.range.start.index;
    } else {
      ownerStartIndex = imp.jvmTypeOwnerStartIndex;
    }
    if (ownerStartIndex === undefined) return null;
    const names = moduleNameLookup(index, targetFile);
    if (!names) return null;
    let match: SymbolDef | undefined;
    let overloads: SymbolDef[] | undefined;
    for (const candidate of names.localExports.get(names.normalizeIdentifier(exportedName)) ?? []) {
      if (
        (imp.jvmStaticWildcardName
          ? !isJvmStaticWildcardMember(candidate, ownerStartIndex)
          : !isJvmTypeWildcardMember(candidate, ownerStartIndex, targetLanguageId)) ||
        (candidate.javaPackagePrivate && !imp.jvmSamePackage)
      )
        continue;
      if (match && !sameSymbolDef(index, candidate, match)) {
        if (imp.kind !== "named" || !imp.jvmStaticWildcardName || opts?.argumentCount === undefined) return null;
        if (!overloads) overloads = [match];
        overloads.push(candidate);
      } else {
        match = candidate;
      }
    }
    if (overloads && opts?.argumentCount !== undefined)
      return selectFunctionOverloadByArity(overloads, opts.argumentCount);
    if (match && imp.kind === "named" && imp.jvmStaticWildcardName && opts?.argumentCount !== undefined) {
      const arity = match.callable?.arity;
      if (
        arity &&
        (opts.argumentCount < arity.minArgs || (arity.maxArgs !== null && opts.argumentCount > arity.maxArgs))
      )
        return null;
    }
    return match ?? null;
  }
  const namespace = opts?.cNamespace ?? (imp.kind === "named" ? imp.cNamespace : undefined);
  if (opts?.cNamespace && imp.kind === "named" && (imp.cNamespace ?? "ordinary") !== opts.cNamespace) return null;

  const importRules =
    moduleNameLookups.get(index)?.byFile.get(fileIdentityKey(targetFile))?.imports ??
    importNamePolicyFor(supportForFileWithoutHeaderSample(targetFile, index.languageExtensions)?.id);
  if (importRules.resolveTarget) {
    const specialized = importRules.resolveTarget(
      index,
      imp,
      targetFile,
      exportedName,
      opts,
      namespace,
      IMPORT_NAME_DEPS,
    );
    if (specialized !== undefined) return specialized;
  }
  const lookupName = importRules.aliasKey?.(exportedName) ?? exportedName;
  const phpRole = phpNamedImportRole(imp);
  const hit = phpRole
    ? resolvePhpExportByImportType(index, targetFile, exportedName, phpRole)
    : resolveExport(index, targetFile, lookupName, {
        ...opts,
        ...(imp.kind === "star" && importRules.starExpansion?.allowsName ? { starImport: true } : {}),
        ...(namespace ? { cNamespace: namespace } : {}),
      });
  if (hit?.kind === "resolved") {
    if (imp.kind === "named" && hit.def.javaPackagePrivate && !imp.jvmSamePackage) return null;
    return hit.def;
  }
  if (hit?.kind === "namespace") return { namespace: hit.file };

  if (imp.kind === "default" && exportedName === "default") {
    const moduleEntry = moduleFor(index, targetFile);
    const directValue = moduleEntry && directModuleValueEntry(moduleEntry);
    if (directValue) return directValue.target;
  }

  if (importRules.resolveMissingTarget) {
    return importRules.resolveMissingTarget(index, imp, targetFile, lookupName, IMPORT_NAME_DEPS);
  }

  // A named `from pkg import child` may load child as a submodule. A plain
  // namespace import of pkg cannot gain child solely because child.py exists.
  if (
    importRules.resolveSubmodule &&
    imp.kind === "named" &&
    !imp.pythonPackaged &&
    imp.mechanism === importRules.submoduleMechanism
  ) {
    if (dependencyRecording.enabled) recordSubmoduleProbes(targetFile, exportedName);
    const submodule = importRules.resolveSubmodule(targetFile, exportedName, moduleFor(index, targetFile));
    if (submodule) return { namespace: submodule };
  }

  return null;
}

/** The submodule check reads the disk, not the index: the target, its directory, and the named child under each. */
function recordSubmoduleProbes(targetFile: string, name: string): void {
  const directory = path.dirname(targetFile);
  for (const probed of [targetFile, directory, path.join(targetFile, name), path.join(directory, name)]) {
    recordFileSystemProbe(probed);
  }
}
