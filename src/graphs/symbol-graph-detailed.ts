import { withCsharpGlobalUsings } from "../indexer/csharp-global-usings.js";
import {
  ABSENT_DEPENDENCY_VALUE,
  dependencyRecording,
  dependencyFamilyOf,
  dependencyFamilyOfLanguage,
  flattenDependencies,
  isRecordingIndex,
  recordDependencyDoubt,
  recordLanguageFamilyRead,
  recordModuleRead,
  recordSyntaxRead,
  recordUnit,
  registerDependencyTable,
} from "../indexer/dependency-recorder.js";
import {
  moduleAliasIsUnshadowed,
  nameResolutionPreloadFiles,
  phpImportAtPosition,
  resolveBareName,
  resolveJvmTypeName,
  resolvePositionedName,
  settleNameResolution,
  type BareNameUse,
  type NameResolution,
} from "../indexer/name-resolution.js";
import { definitionWithoutDeferredSteps } from "../indexer/name-resolution-types.js";
import { kotlinThisMemberResult, type LambdaReceiverCache } from "../indexer/kotlin-lambda-receiver.js";
import {
  createDeclaredReturnResolver,
  recoverIncludedCallableStar,
  type DeclaredReturnResolver,
} from "../indexer/navigation.js";
import { isGeneratedMember } from "../languages/generated-members.js";
import { isUnsupportedParserInputError } from "../languages/file-prep.js";
import { supportForFileWithoutHeaderSample, type LanguageSupport } from "../languages.js";
import { detectSFCFramework } from "../languages/sfc.js";
import type { SyntaxNodeLike } from "../languages/types.js";
import { logWithLevel, type LogLevel } from "../logging.js";
import { assertNativeRequiredAvailable, isNativeRequiredUnavailableError } from "../native/tree-sitter-native.js";

import { cppEquivalentCallableBindings } from "../indexer/cpp-callables.js";
import { cjsRequireValueBinding, resolveExport } from "../indexer/navigation-resolve.js";
import { typescriptOverloadImplementationAcceptsCount } from "../indexer/ts-callables.js";
import { isJsTsLanguage } from "../languages/js-family.js";
import { isModuleNameCandidate } from "../indexer/name-lookup-policies/imports.js";
import { isExportedDeclaration, languageHasDeclarationVisibility } from "../indexer/declaration-visibility.js";
import { getPackageDeclarationName } from "../indexer/compilation-units.js";

import {
  createPythonReceiverResolutionCache,
  csharpAliasTableAnswers,
  resolveCsharpNameRoot,
  csharpAliasUsesHiddenByMembers,
  csharpTypeRootName,
  innermostNamespaceImport,
  isDirectKeywordMemberDeclaration,
  peekCsharpOuterMember,
  pythonDottedPhraseAtUse,
  pythonImportAtUse,
  resolveMemberAccessDefinition,
  resolveWrittenReceiverOwner,
  resolvePythonPackageChildAtUse,
  sameParameterTypes,
  warmCsharpOwnerChains,
  type PythonReceiverResolutionCache,
} from "../indexer/navigation-goto.js";
import { inferPhpQualifiedReferenceImportType } from "../indexer/navigation-php.js";
import { ensurePhpNamespaceSymbolIndex } from "../indexer/php-namespace-symbols.js";
import { isPythonDottedImportBinding, pythonDottedImportPackageFile } from "../indexer/python-dotted-imports.js";
import { findClosestBinding, getOrBuildScopeIndex } from "../indexer/navigation-local.js";
import { findClosestScopeBinding } from "../indexer/scope-lookup.js";
import { resolveStarImportedName, resolveStarImportedNamespace } from "../indexer/star-import-precedence.js";
import { memberLookupPolicyFor, type MemberLookupPolicy } from "../indexer/member-lookup-policies/index.js";
import { MEMBER_ACCESS_ROWS } from "../util/member-access-tables.js";
import { graphRulesFor } from "../indexer/member-lookup-policies/graph-rules.js";
import type { GraphHooks } from "../indexer/member-lookup-policies/types.js";
import { SyntaxTreeUnavailableError, type ParsedFileContext } from "../indexer/parse-context.js";
import { kotlinCallableAcceptsTrailingLambda } from "../indexer/kotlin-call-compatibility.js";
import {
  assertQuerySourceForIndex,
  ensureParsedContextForIndex,
  rethrowStaleQuerySource,
  tryEnsureParsedContextForIndex,
} from "../indexer/parsed-cache.js";

import { getCallableArityProfile, type CallableIdentity } from "../languages/callable-arity.js";
import {
  SymbolKind,
  type ModuleIndex,
  type ProjectIndex,
  type ResolvedExport,
  type SymbolDef,
} from "../indexer/types.js";
import type { Binding } from "../indexer/scope-types.js";
import type { FileId } from "../types.js";
import { fileIdentityKey, normalizePath } from "../util/paths.js";
import { foldPhpIdentifierCase } from "../util/identifiers.js";
import { isQualifiedTypeSuffix } from "../util/member-access.js";
import { isJvmLanguage } from "../util/syntax-tree.js";
import { assembleBaseGraph, defNodeId, type SymbolEdge, type SymbolGraph } from "./symbol-graph.js";
import { collectDetailedDeclarations, type CallerContextSyntaxRules } from "./symbol-graph-detailed/ast.js";
import {
  emitClassInheritanceEdges,
  emitFunctionBodyEdges,
  emitMemberOwnershipEdges,
  emitMemberImplementationEdges,
  SPECIALIZED_EDGE_PASSES,
  type SharedOwnerPeer,
} from "./symbol-graph-detailed/edge-passes.js";
import {
  CALLABLE_EXACT_NAME_TABLE,
  CALLABLE_FREE_NAME_TABLE,
  CallableNameTable,
  DetailedGraphAssembly,
  detailedEdgeKey,
  FileUnitWriter,
  type CallableNames,
  type FileUnit,
} from "./symbol-graph-detailed/file-units.js";
import { buildImportAliasMaps } from "./symbol-graph-detailed/import-aliases.js";
import { createMemberChainResolver } from "./symbol-graph-detailed/member-chains.js";
import {
  declarationNodeIsStatic,
  emitReceiverCallEdges,
  nearestMemberContainer,
  inheritedReceiverMemberSignatures,
  type ReceiverCallCandidate,
} from "./symbol-graph-detailed/receiver-calls.js";
import { startDetailedGraphDebug, type DetailedGraphBuildDebug } from "./detailed-graph-debug.js";
import { engineGraphUnits } from "../engine/graph.js";
import { isEngineModule } from "../engine/modules.js";

export type BuildDetailedSymbolGraphOptions = {
  scope?: "all" | "imported";
  files?: Set<FileId>;
  maxEdges?: number;
  membersOnly?: boolean;
  logLevel?: LogLevel;
};

type ResolvedDetailedExport = ResolvedExport;

export type DetailedSymbolGraph = SymbolGraph & {
  truncated?: boolean;
  limits?: { edges: number };
  omittedCounts?: { edges: number };
};

/**
 * Internal: the file units a build keeps for the next index generation, and the previous generation's units an
 * incremental build replays instead of building them again.
 */
export type DetailedGraphUnitHooks = {
  /** Every unit the build replayed, in `index.byFile` order. */
  replayed: FileUnit[];
  /** The previous generation's unit of `module`, when none of its recorded keys changed. */
  reuse?: (module: ModuleIndex) => FileUnit | undefined;
};

/** Why an incremental build must give way to a full one: a fact a reused unit lacks. */
export class DetailedGraphReuseFallback extends Error {
  constructor(readonly reason: "python-receiver-unresolved") {
    super(`incremental detailed graph fallback: ${reason}`);
  }
}

const CPP_CLASS_DECLARATION_TYPES = new Set(["class_specifier", "struct_specifier", "union_specifier"]);

function symbolDefForBinding(moduleEntry: ModuleIndex, binding: Binding): SymbolDef | null {
  const bindingRange = binding.def;
  if (!bindingRange) return null;
  return (
    moduleEntry.locals.find(
      (candidate) =>
        candidate.kind === SymbolKind.Function &&
        candidate.range.start.index === bindingRange.start.index &&
        candidate.range.end.index === bindingRange.end.index,
    ) ?? null
  );
}

function recordCallableDeclarationAliases(
  moduleEntry: ModuleIndex,
  bindingGroups: GraphHooks["callableBindingGroups"],
  bindings: readonly Binding[],
  unit: FileUnitWriter,
): void {
  const recordGroup = (group: readonly Binding[]): void => {
    if (group.length < 2) return;
    const canonicalBinding = group.find((binding) => !binding.callable?.definition) ?? group[0]!;
    const canonicalDef = symbolDefForBinding(moduleEntry, canonicalBinding);
    if (!canonicalDef) return;
    const canonicalId = defNodeId(canonicalDef);
    for (const binding of group) {
      const def = symbolDefForBinding(moduleEntry, binding);
      if (!def) continue;
      const id = defNodeId(def);
      if (id !== canonicalId) unit.setNodeAlias(id, canonicalId);
    }
  };

  if (bindingGroups === "canonical-name") {
    const byName = new Map<string, Binding[]>();
    for (const binding of bindings) {
      if (binding.kind !== "function" || !binding.def) continue;
      const key = binding.callable?.key ?? binding.canonicalName;
      const group = byName.get(key) ?? [];
      group.push(binding);
      byName.set(key, group);
    }
    for (const group of byName.values()) recordGroup(group);
    return;
  }
  if (bindingGroups !== "equivalent-signature") return;

  const handled = new Set<Binding>();
  for (const binding of bindings) {
    if (binding.kind !== "function" || handled.has(binding)) continue;
    const group = cppEquivalentCallableBindings(binding);
    for (const candidate of group) handled.add(candidate);
    recordGroup(group);
  }
}

function recordLocalCallableAliases(
  moduleEntry: ModuleIndex,
  collapse: GraphHooks["collapseLocalAliases"],
  unit: FileUnitWriter,
): void {
  if (!collapse) return;
  const groups = new Map<string, SymbolDef[]>();
  for (const local of moduleEntry.locals) {
    if (local.kind !== SymbolKind.Function || !local.callable || local.callable.role === "other") continue;
    const group = groups.get(local.callable.key) ?? [];
    group.push(local);
    groups.set(local.callable.key, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const canonical = collapse(group, (local) => local.callable);
    if (!canonical) continue;
    const canonicalId = defNodeId(canonical);
    for (const local of group) {
      const id = defNodeId(local);
      if (id !== canonicalId) unit.setNodeAlias(id, canonicalId);
    }
  }
}

/**
 * The indexed symbol a definition names (with its member metadata), or null when the lexical
 * definition has no graph node.
 */
function indexedSymbolFor(index: ProjectIndex, def: SymbolDef): SymbolDef | null {
  const module = index.byFile.get(fileIdentityKey(def.file));
  return (
    module?.locals.find(
      (local) =>
        local.localName === def.localName &&
        local.range.start.index === def.range.start.index &&
        local.range.end.index === def.range.end.index,
    ) ?? null
  );
}

/** The names of the functions that a receiver call can mean, in each form in which one compares them. */
function scanCallableNames(
  index: ProjectIndex,
  supportForIndexedFile: (file: string) => LanguageSupport | undefined,
): CallableNames {
  const names: CallableNames = { exact: new Set(), free: new Set() };
  for (const entry of index.byFile.values()) {
    if (isEngineModule(entry)) continue;
    const support = supportForIndexedFile(entry.file);
    const callableNameForm = support ? graphRulesFor(support.id).callableNameForm : undefined;
    const normalizeCallableName = callableNameForm === "normalized" ? support?.normalizeIdentifier : undefined;
    for (const local of entry.locals) {
      if (local.kind !== SymbolKind.Function) continue;
      names.exact.add(local.localName);
      if (!local.isMember) names.free.add(local.localName);
      if (callableNameForm === "case-folded")
        (names.phpFolded ??= new Set()).add(foldPhpIdentifierCase(local.localName));
      if (normalizeCallableName) {
        (names.swiftNormalized ??= new Set()).add(normalizeCallableName(local.localName));
      }
    }
  }
  return names;
}

/** Each index's indexed callable names alone (no unit's proofs), for the values of the callable-name keys. */
const indexedCallableNames = new WeakMap<ProjectIndex, CallableNames>();

function indexedCallableNamesOf(index: ProjectIndex): CallableNames {
  let names = indexedCallableNames.get(index);
  if (!names) {
    names = scanCallableNames(index, (file) => supportForFileWithoutHeaderSample(file, index.languageExtensions));
    indexedCallableNames.set(index, names);
  }
  return names;
}

registerDependencyTable({
  id: CALLABLE_EXACT_NAME_TABLE,
  category: "name",
  value: (index, name) => (indexedCallableNamesOf(index).exact.has(name) ? "function" : ABSENT_DEPENDENCY_VALUE),
});
registerDependencyTable({
  id: CALLABLE_FREE_NAME_TABLE,
  category: "name",
  value: (index, name) => (indexedCallableNamesOf(index).free.has(name) ? "function" : ABSENT_DEPENDENCY_VALUE),
});

/**
 * What every file's passes read besides the index and the base graph: the build's options, per-file tables, and memos.
 * A memo's entry is the same whichever file computes it first.
 */
type FileUnitInputs = {
  index: ProjectIndex;
  debug: DetailedGraphBuildDebug | undefined;
  scopeMode: "all" | "imported";
  importedByOthers: ReadonlySet<string>;
  optionFileKeys: ReadonlySet<string> | undefined;
  membersOnly: boolean;
  supportForIndexedFile: (file: string) => LanguageSupport | undefined;
  memberPoliciesByFile: ReadonlyMap<string, MemberLookupPolicy>;
  resolveExportNamespace: (file: string, exportedName: string) => ResolvedDetailedExport | null;
  resolveExportFrom: (file: string, exportedName: string) => SymbolDef | null;
  resolveMemberPathFromModule: (startFile: string, names: string[]) => SymbolDef | null;
  ownershipParsedContexts: Map<string, Promise<ParsedFileContext | null>>;
  loadParsedFile: (file: string) => Promise<ParsedFileContext | null>;
  resolveDeclaredReturn: DeclaredReturnResolver;
  writtenOwners?: Map<string, Promise<SymbolDef | null | undefined>>;
  sharedOwnerPeers: Map<string, Promise<SharedOwnerPeer[]>>;
  mayNameFreeFunction: (name: string) => boolean;
  /** Created by the first Python member lookup and shared by every later one. */
  pythonReceiverResolutionCache: PythonReceiverResolutionCache | undefined;
};

export async function buildSymbolGraphDetailed(
  index: ProjectIndex,
  opts?: BuildDetailedSymbolGraphOptions,
): Promise<DetailedSymbolGraph> {
  // Debug measurements (`detailed-graph-debug.ts`) exist only while their environment flags are set.
  const debug = startDetailedGraphDebug();
  if (!debug) return await buildDetailedGraph(index, opts, undefined, undefined);
  try {
    return await buildDetailedGraph(index, opts, debug, undefined);
  } finally {
    debug.close();
  }
}

/**
 * Test only: the order in which {@link buildSymbolGraphDetailedWithUnitOrder} builds the file units. `reverse` and
 * `shuffle` (a permutation drawn from `seed`) replay each unit into a second graph as soon as it is built, as the
 * build does, so a unit's passes run after the units built before it; `independent` builds every unit against the
 * base graph alone.
 */
export type FileUnitBuildOrder = { kind: "reverse" } | { kind: "shuffle"; seed: number } | { kind: "independent" };

/**
 * Test only: {@link buildSymbolGraphDetailed} with its file units built in `order`, then replayed in `index.byFile`
 * order. A unit reads no other unit's writes, so the graph must equal the one the build returns.
 */
export async function buildSymbolGraphDetailedWithUnitOrder(
  index: ProjectIndex,
  order: FileUnitBuildOrder,
  opts?: BuildDetailedSymbolGraphOptions,
): Promise<DetailedSymbolGraph> {
  const debug = startDetailedGraphDebug();
  try {
    return await buildDetailedGraph(index, opts, debug, order);
  } finally {
    debug?.close();
  }
}

/**
 * Internal: {@link buildSymbolGraphDetailed} without options, keeping its file units in `hooks.replayed` and replaying
 * the units `hooks.reuse` returns instead of building them. Throws {@link DetailedGraphReuseFallback} when a reused
 * unit lacks a fact the global phase needs.
 */
export async function buildSymbolGraphDetailedUnits(
  index: ProjectIndex,
  hooks: DetailedGraphUnitHooks,
): Promise<DetailedSymbolGraph> {
  const debug = startDetailedGraphDebug();
  try {
    return await buildDetailedGraph(index, undefined, debug, undefined, hooks);
  } finally {
    debug?.close();
  }
}

/** The modules in the order `order` builds their units. */
function unitBuildOrder(modules: readonly ModuleIndex[], order: FileUnitBuildOrder): ModuleIndex[] {
  if (order.kind === "independent") return [...modules];
  if (order.kind === "reverse") return [...modules].reverse();
  // Fisher-Yates over mulberry32, so the seed alone reproduces the order.
  let state = order.seed >>> 0;
  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const shuffled = [...modules];
  for (let position = shuffled.length - 1; position > 0; position -= 1) {
    const other = Math.floor(random() * (position + 1));
    [shuffled[position], shuffled[other]] = [shuffled[other]!, shuffled[position]!];
  }
  return shuffled;
}

async function buildDetailedGraph(
  index: ProjectIndex,
  opts: BuildDetailedSymbolGraphOptions | undefined,
  debug: DetailedGraphBuildDebug | undefined,
  unitOrder: FileUnitBuildOrder | undefined,
  hooks?: DetailedGraphUnitHooks,
): Promise<DetailedSymbolGraph> {
  assertNativeRequiredAvailable();
  const fileSupports = new Map<string, LanguageSupport | undefined>();
  const supportForIndexedFile = (file: string): LanguageSupport | undefined => {
    const key = fileIdentityKey(file);
    if (fileSupports.has(key)) return fileSupports.get(key);
    const support = supportForFileWithoutHeaderSample(file, index.languageExtensions);
    fileSupports.set(key, support);
    return support;
  };
  // Each module's member policy, selected once from its file. A class name that resolves through the namespace symbol
  // table needs that table before the synchronous walks below read it.
  const memberPoliciesByFile = new Map<string, MemberLookupPolicy>();
  let hasPhpModules = false;
  let callableDeclarationPairs: Array<readonly [SymbolDef, SymbolDef]> | undefined;
  for (const moduleEntry of index.byFile.values()) {
    const support = supportForIndexedFile(moduleEntry.file);
    const memberPolicy = memberLookupPolicyFor(support?.id ?? "");
    memberPoliciesByFile.set(fileIdentityKey(moduleEntry.file), memberPolicy);
    if (memberPolicy.namespaceClassNames) hasPhpModules = true;
    const pairs = support && memberPolicy.callableDeclarationPairs?.(index, moduleEntry, support);
    if (pairs) for (const pair of pairs) (callableDeclarationPairs ??= []).push(pair);
  }
  if (hasPhpModules) await ensurePhpNamespaceSymbolIndex(index);
  debug?.enterStage("base");
  const configuredMaxEdges =
    typeof opts?.maxEdges === "number" && opts.maxEdges > 0 ? Math.floor(opts.maxEdges) : undefined;
  const maxEdges = configuredMaxEdges ?? Number.POSITIVE_INFINITY;
  // Receiver calls into runtime and dependency APIs dominate real call sites. The table of callable names builds lazily,
  // so a scoped graph that has no receiver calls pays no allocation cost.
  const callableNames = new CallableNameTable(index, () => scanCallableNames(index, supportForIndexedFile));
  const assembly = new DetailedGraphAssembly(maxEdges, hasPhpModules, callableNames, opts?.logLevel);
  const baseGraphOptions = opts?.files ? { files: opts.files } : undefined;
  await assembleBaseGraph(index, baseGraphOptions, assembly.nodes, assembly.pushBaseEdge);
  debug?.enterStage("files");
  const { nodes, edges } = assembly;

  const membersOnly = !!opts?.membersOnly;
  const scopeMode = opts?.scope ?? "all";

  const importedByOthers = new Set<string>();
  if (scopeMode === "imported") {
    for (const moduleEntry of index.byFile.values()) {
      for (const imp of moduleEntry.imports) {
        const target = typeof imp.resolved === "string" ? fileIdentityKey(imp.resolved) : undefined;
        if (target) importedByOthers.add(target);
      }
    }
  }

  // A target's language can change along a namespace path; select its pattern once per target file.
  let exportPatternsByFile: Map<string, RegExp | null> | undefined;

  const resolveExportNamespace = (file: string, exportedName: string): ResolvedDetailedExport | null => {
    let memberNamePattern = exportPatternsByFile?.get(file);
    if (memberNamePattern === undefined) {
      memberNamePattern =
        supportForFileWithoutHeaderSample(file, index.languageExtensions)?.exportedNamePattern ?? null;
      (exportPatternsByFile ??= new Map()).set(file, memberNamePattern);
    }
    if (memberNamePattern && !memberNamePattern.test(exportedName)) return null;
    return resolveExport(index, file, exportedName);
  };

  const resolveExportDef = (file: string, exportedName: string): SymbolDef | null => {
    const resolved = resolveExportNamespace(file, exportedName);
    return resolved?.kind === "resolved" ? resolved.def : null;
  };

  const resolveMemberPathFromModule = (startFile: string, names: string[]): SymbolDef | null => {
    let file: string | null = normalizePath(startFile);
    let targetDef: SymbolDef | null = null;
    for (let at = names.length - 1; at >= 0 && file; at--) {
      const segment = names[at]!;
      const languageId = supportForFileWithoutHeaderSample(file, index.languageExtensions)?.id;
      const resolved =
        languageId && isJsTsLanguage(languageId)
          ? resolveExport(index, file, segment, { allowLocalFallback: false })
          : resolveExportNamespace(file, segment);
      // A positioned package path can only continue through a proven namespace, not a sibling export.
      if (
        at &&
        resolved?.kind !== "namespace" &&
        memberPoliciesByFile.get(fileIdentityKey(file))?.receiverResolution?.access?.positionedImports
      )
        return null;
      if (!resolved) {
        targetDef = null;
        break;
      }
      if (resolved.kind === "namespace") {
        file = normalizePath(resolved.file);
        targetDef = null;
        continue;
      }
      targetDef = resolved.def;
      file = normalizePath(targetDef.file);
    }

    if (targetDef) return targetDef;
    const memberSupport = supportForFileWithoutHeaderSample(file ?? startFile, index.languageExtensions);
    const languageId = memberSupport?.id;
    // A member file whose exports are explicit, whose declarations carry their own visibility, or whose named imports
    // never fall back to its locals exposes no local that its exports do not name.
    if (languageId && (isJsTsLanguage(languageId) || languageHasDeclarationVisibility(languageId))) return null;
    const fileKey = typeof file === "string" ? fileIdentityKey(file) : null;
    const localFallbackClosed =
      !!fileKey && memberPoliciesByFile.get(fileKey)?.graph?.aliasExportOptions?.allowLocalFallback === false;
    if (localFallbackClosed) return null;

    const moduleEntry = fileKey ? index.byFile.get(fileKey) : undefined;
    const lastName = names[0];
    const memberNamePattern = memberSupport?.exportedNamePattern;
    if (memberNamePattern && (!lastName || !memberNamePattern.test(lastName))) return null;
    return (
      moduleEntry?.locals.find((entry) => entry.localName === lastName && isModuleNameCandidate(entry, languageId)) ??
      null
    );
  };

  const resolveExportFrom = (file: string, exportedName: string): SymbolDef | null =>
    resolveExportDef(file, exportedName);

  const ownershipParsedContexts = new Map<string, Promise<ParsedFileContext | null>>();
  // Files whose tree could not be read in this build for a reason that may pass (a locked file, say): every unit that
  // reads one records a doubt, so that it is never kept for reuse with the facts the read would have given.
  const failedReads = new Set<string>();
  // A read of another file's tree is a read of its syntax, whether this build's memo answers it or not.
  const loadParsedFile = (file: string): Promise<ParsedFileContext | null> => {
    const fileKey = fileIdentityKey(file);
    if (dependencyRecording.enabled) recordSyntaxRead(index, fileKey);
    let pending = ownershipParsedContexts.get(fileKey);
    if (!pending) {
      pending = ensureParsedContextForIndex(index, file).catch((error: unknown) => {
        rethrowStaleQuerySource(error);
        if (!(error instanceof SyntaxTreeUnavailableError) && !isUnsupportedParserInputError(error)) {
          failedReads.add(fileKey);
        }
        return null;
      });
      ownershipParsedContexts.set(fileKey, pending);
    }
    if (!dependencyRecording.enabled) return pending;
    return pending.then((parsed) => {
      if (!parsed && failedReads.has(fileKey)) recordDependencyDoubt(index, "failed-read");
      return parsed;
    });
  };
  const hasCallableNamed = (candidate: ReceiverCallCandidate): boolean => {
    const names = callableNames.ensure();
    if (candidate.caseInsensitiveMemberName)
      return names.phpFolded?.has(foldPhpIdentifierCase(candidate.memberName)) ?? false;
    if (names.exact.has(candidate.memberName)) return true;
    if (!names.swiftNormalized?.size) return false;
    // Only a use whose language compares callable names normalized can match a normalized spelling.
    const siteFile = candidate.site.file;
    if (memberPoliciesByFile.get(fileIdentityKey(siteFile))?.graph?.callableNameForm !== "normalized") return false;
    const support = supportForIndexedFile(siteFile);
    return !!support && names.swiftNormalized.has(support.normalizeIdentifier(candidate.memberName));
  };

  const unitInputs: FileUnitInputs = {
    index,
    debug,
    scopeMode,
    importedByOthers,
    optionFileKeys: opts?.files ? new Set(Array.from(opts.files, fileIdentityKey)) : undefined,
    membersOnly,
    supportForIndexedFile,
    memberPoliciesByFile,
    resolveExportNamespace,
    resolveExportFrom,
    resolveMemberPathFromModule,
    ownershipParsedContexts,
    loadParsedFile,
    resolveDeclaredReturn: createDeclaredReturnResolver(index, loadParsedFile),
    sharedOwnerPeers: new Map(),
    mayNameFreeFunction: (name: string): boolean => callableNames.freeFunctionNamed(name),
    pythonReceiverResolutionCache: undefined,
  };
  // Each file's unit replays as soon as its passes finish, in `index.byFile` order. A unit reads only the base graph,
  // the index, and its own writes, so the order its passes run in does not change the graph.
  let reusedFileKeys: Set<string> | undefined;
  const engineUnits = engineGraphUnits(index, unitInputs.optionFileKeys, membersOnly, nodes);
  if (unitOrder) {
    await buildFileUnitsInOrder(unitInputs, assembly, unitOrder, engineUnits, async () => {
      const reading = new DetailedGraphAssembly(
        maxEdges,
        hasPhpModules,
        new CallableNameTable(index, () => scanCallableNames(index, supportForIndexedFile)),
        "silent",
      );
      await assembleBaseGraph(index, baseGraphOptions, reading.nodes, reading.pushBaseEdge);
      return reading;
    });
  } else {
    for (const indexedModule of index.byFile.values()) {
      debug?.beginFile(indexedModule.file);
      const engineUnit = engineUnits?.get(fileIdentityKey(indexedModule.file));
      if (engineUnit) {
        if (isInGraphScope(unitInputs, indexedModule)) assembly.replay(engineUnit);
        continue;
      }
      const reused = hooks?.reuse?.(indexedModule);
      if (reused) {
        // A reused unit's file must still match the index, as the cold loop checks for every file.
        assertQuerySourceForIndex(index, indexedModule.file);
        (reusedFileKeys ??= new Set()).add(reused.fileKey);
      }
      const unit = reused ?? (await buildFileUnit(unitInputs, indexedModule, assembly));
      if (!unit) continue;
      assembly.replay(unit);
      hooks?.replayed.push(unit);
    }
  }
  if (callableDeclarationPairs) {
    for (const [first, second] of callableDeclarationPairs) {
      const representative = defNodeId(first);
      const alternate = defNodeId(second);
      const left = nodes.get(representative);
      const right = nodes.get(alternate);
      if (!left || !right) continue;
      const alternatives = { representative, alternate };
      left.callableAlternatives = alternatives;
      right.callableAlternatives = alternatives;
    }
  }
  const {
    receiverCalls,
    receiverMemberScopes,
    receiverMemberArities,
    receiverProperties,
    sharedOwnerAnchors,
    sharedOwnerAccessibleMembers,
    fileHiddenMemberIds,
    nodeAliases,
    phpAdaptedTraitMembers,
    phpAbstractTraitMembers,
    phpUnprovenTraitOwners,
    generatedMemberIds,
    replacedByGeneratedMemberIds,
    pythonMemberAccessResolvers,
    recordEdge,
  } = assembly;
  debug?.enterStage("kotlinProperties");
  // Kotlin proves callable properties from their syntax for names that its receiver calls use.
  const kotlinCallNames = new Set<string>();
  for (const candidate of receiverCalls) {
    const policy = memberPoliciesByFile.get(fileIdentityKey(candidate.site.file));
    if (policy?.receiverResolution?.callablePropertyArity) kotlinCallNames.add(candidate.memberName);
  }
  if (kotlinCallNames.size) {
    for (const module of index.byFile.values()) {
      const propertyArity = memberPoliciesByFile.get(fileIdentityKey(module.file))?.receiverResolution
        ?.callablePropertyArity;
      if (!propertyArity) continue;
      for (const def of module.locals) {
        if (def.kind !== SymbolKind.Variable || !kotlinCallNames.has(def.localName)) continue;
        const parsed = await loadParsedFile(def.file);
        const start = def.range.start.index;
        if (!parsed || start === undefined) continue;
        const nameNode = parsed.tree.rootNode.descendantForIndex(start, start);
        const invocationArity = propertyArity(nameNode);
        if (invocationArity === undefined) continue;
        const container = nearestMemberContainer(nameNode);
        if (!container || !isDirectKeywordMemberDeclaration(nameNode, container, parsed.sup.id)) continue;
        const ownerName =
          container.childForFieldName("name") ?? container.namedChildren.find((child) => child.type === "identifier");
        const owner = module.locals.find(
          (local) => local.kind === SymbolKind.Class && local.range.start.index === ownerName?.startIndex,
        );
        if (!owner) continue;
        const id = defNodeId(def);
        receiverProperties.set(id, { ownerId: defNodeId(owner), invocationArity });
        if (!isExportedDeclaration(parsed.sup.id, nameNode)) fileHiddenMemberIds.add(id);
        callableNames.note(def.localName);
      }
    }
  }
  debug?.enterStage("pythonReceivers");
  // Function-valued bindings are proven while each file is processed. Apply the callable-name
  // prefilter only after that pass so receiver calls do not depend on file iteration order.
  const callableReceiverCalls = receiverCalls.filter(hasCallableNamed);
  const pythonReceiverTargets = new Map<ReceiverCallCandidate, string | null>();
  for (const candidate of callableReceiverCalls) {
    if (!candidate.pythonInstanceReceiver) continue;
    // Its unit resolved the receiver with the file's own context (hazard 10), unless the name was proven callable only
    // by another unit.
    if (candidate.pythonInstanceTarget !== undefined) {
      pythonReceiverTargets.set(candidate, candidate.pythonInstanceTarget);
      continue;
    }
    const fileKey = fileIdentityKey(candidate.site.file);
    const resolver = pythonMemberAccessResolvers.get(fileKey);
    // A reused unit keeps no resolver: its context belongs to an earlier index generation.
    if (reusedFileKeys?.has(fileKey)) throw new DetailedGraphReuseFallback("python-receiver-unresolved");
    const parsed = await loadParsedFile(candidate.site.file);
    const startIndex = candidate.site.range.start.index;
    const endIndex = candidate.site.range.end.index;
    if (!resolver || !parsed || startIndex === undefined || endIndex === undefined) {
      pythonReceiverTargets.set(candidate, null);
      continue;
    }
    const property = parsed.tree.rootNode.descendantForIndex(startIndex, endIndex);
    const definition = await resolver(property);
    const targetId = definition?.kind === SymbolKind.Function ? defNodeId(definition) : null;
    pythonReceiverTargets.set(candidate, targetId);
  }
  debug?.enterStage("typeScriptOverloads");
  let typeScriptReceiverFiles: Set<string> | undefined;
  let typeScriptReceiverNames: Set<string> | undefined;
  for (const candidate of callableReceiverCalls) {
    if (candidate.argumentCount === null) continue;
    const siteKey = fileIdentityKey(candidate.site.file);
    if (!memberPoliciesByFile.get(siteKey)?.graph?.overloadSignaturesGateCalls) continue;
    (typeScriptReceiverFiles ??= new Set()).add(siteKey);
    (typeScriptReceiverNames ??= new Set()).add(candidate.memberName);
  }
  const typeScriptReceiverTargets = typeScriptReceiverNames?.size
    ? new Map<string, { def: SymbolDef; module: ModuleIndex; parsed: ParsedFileContext | null }>()
    : undefined;
  if (typeScriptReceiverTargets && typeScriptReceiverNames) {
    for (const node of nodes.values()) {
      if (!typeScriptReceiverNames.has(node.name)) continue;
      const nodeKey = fileIdentityKey(node.file);
      if (!memberPoliciesByFile.get(nodeKey)?.graph?.overloadSignaturesGateCalls) continue;
      const module = index.byFile.get(nodeKey);
      const def = module?.locals.find((candidate) => defNodeId(candidate) === node.id);
      if (!module || !def || def.kind !== SymbolKind.Function) continue;
      if (
        !module.locals.some(
          (candidate) =>
            candidate.kind === SymbolKind.Function &&
            candidate.localName === def.localName &&
            candidate.range.start.index !== def.range.start.index,
        )
      ) {
        continue;
      }
      const parsed = await loadParsedFile(def.file);
      typeScriptReceiverTargets.set(node.id, { def, module, parsed });
    }
  }

  debug?.enterStage("memberIdentities");
  const trailingLambdaCalls = new Set<ReceiverCallCandidate>();
  const trailingLambdaNames = new Set<string>();
  for (const candidate of callableReceiverCalls) {
    if (!candidate.kotlinTrailingLambda) continue;
    trailingLambdaCalls.add(candidate);
    trailingLambdaNames.add(candidate.memberName);
  }
  const lambdaRejectedTargets = new Set<string>();
  const memberIdentities = new Map<string, CallableIdentity>();
  const hasHierarchyReceiver = callableReceiverCalls.some(
    (candidate) => !!memberPoliciesByFile.get(fileIdentityKey(candidate.site.file))?.selection?.inheritOverloads,
  );
  const receiverMemberDefinitions = hasHierarchyReceiver ? new Map<string, SymbolDef>() : undefined;
  if (callableReceiverCalls.length) {
    const names = new Set<string>();
    let swiftNames: Set<string> | undefined;
    // Without indexed Swift callables, no receiver can need Swift spelling equivalence.
    const hasSwiftCallableNames = !!callableNames.current?.swiftNormalized?.size;
    for (const candidate of callableReceiverCalls) {
      names.add(candidate.memberName);
      if (!hasSwiftCallableNames) continue;
      // A use whose language compares callable names normalized looks them up by that spelling.
      if (memberPoliciesByFile.get(fileIdentityKey(candidate.site.file))?.graph?.callableNameForm !== "normalized") {
        continue;
      }
      const support = supportForIndexedFile(candidate.site.file);
      if (support) (swiftNames ??= new Set()).add(support.normalizeIdentifier(candidate.memberName));
    }
    for (const mod of index.byFile.values()) {
      if (isEngineModule(mod)) continue;
      const modulePolicy = swiftNames ? memberPoliciesByFile.get(fileIdentityKey(mod.file)) : undefined;
      const normalizeSwiftName =
        modulePolicy?.graph?.callableNameForm === "normalized"
          ? supportForIndexedFile(mod.file)?.normalizeIdentifier
          : undefined;
      for (const def of mod.locals) {
        if (!def.callable) continue;
        if (!names.has(def.localName)) {
          if (!normalizeSwiftName || !swiftNames?.has(normalizeSwiftName(def.localName))) continue;
        }
        const id = defNodeId(def);
        memberIdentities.set(id, def.callable);
        const targetChecksTrailingLambdas =
          trailingLambdaNames.has(def.localName) &&
          !!memberPoliciesByFile.get(fileIdentityKey(def.file))?.receiverResolution?.trailingLambdaCalls;
        if (targetChecksTrailingLambdas) {
          if (!(await kotlinCallableAcceptsTrailingLambda(index, def))) lambdaRejectedTargets.add(id);
        }
        receiverMemberDefinitions?.set(id, def);
      }
    }
  }
  // The Rust engine has settled the calls of its files, and no type there is one of a receiver elsewhere.
  const engineFiles = new Set(engineUnits && Array.from(engineUnits.values(), ({ file }) => file));
  const isOpen = ({ from, site }: SymbolEdge): boolean =>
    !engineFiles.has(site?.file ?? from.slice(0, from.indexOf("::")));
  const openEdges = engineFiles.size && callableReceiverCalls.length ? edges.filter(isOpen) : edges;
  debug?.enterStage("inheritedSignatures");
  const overridingSignatures = receiverMemberDefinitions
    ? await inheritedReceiverMemberSignatures(
        { nodes, edges: openEdges },
        callableReceiverCalls,
        receiverMemberDefinitions,
        sharedOwnerAnchors,
        sharedOwnerAccessibleMembers,
        memberPoliciesByFile,
        (derived, inherited) => sameParameterTypes(index, derived, inherited),
      )
    : undefined;
  debug?.enterStage("receiverEdges");
  let promotionByFile: Map<string, boolean> | undefined;
  const scopedGraph = !!unitInputs.optionFileKeys || scopeMode === "imported";
  const skippedSyntaxTreeFiles = assembly.skippedSyntaxTreeFiles;
  const isUnreadable = (file: string): boolean => {
    const key = fileIdentityKey(file);
    if (skippedSyntaxTreeFiles?.has(key)) return true;
    // A file outside the scoped units may have been skipped when building the index.
    return scopedGraph && !!index.byFile.get(key)?.syntaxTreeUnavailableReason;
  };
  const removedReceiverEdges = emitReceiverCallEdges(
    { nodes, edges },
    callableReceiverCalls,
    recordEdge,
    memberPoliciesByFile,
    receiverMemberScopes,
    nodeAliases,
    receiverMemberArities,
    receiverProperties,
    sharedOwnerAnchors,
    sharedOwnerAccessibleMembers,
    fileHiddenMemberIds,
    (targetId, candidate) => {
      const property = receiverProperties.get(targetId);
      if (property) {
        if (property.invocationArity === undefined) return false;
        // An instance field lives on the object, not on the parent prototype reached by super.
        if (candidate.viaSupertypes && receiverMemberScopes.get(targetId) === "instance") return false;
      }
      if (pythonReceiverTargets.has(candidate) && pythonReceiverTargets.get(candidate) !== targetId) {
        return false;
      }
      if (candidate.argumentCount === null || !typeScriptReceiverFiles?.has(fileIdentityKey(candidate.site.file))) {
        return true;
      }
      const target = typeScriptReceiverTargets?.get(targetId);
      if (!target) return true;
      if (!target.parsed) return false;
      return typescriptOverloadImplementationAcceptsCount({
        implementation: target.def,
        locals: target.module.locals,
        argumentCount: candidate.argumentCount,
      });
    },
    memberIdentities,
    overridingSignatures,
    receiverMemberDefinitions || generatedMemberIds || replacedByGeneratedMemberIds
      ? (memberId, useFile, candidate) => {
          if (replacedByGeneratedMemberIds?.has(memberId)) return false;
          if (candidate.hideGeneratedMembers && generatedMemberIds?.has(memberId)) return false;
          const member = receiverMemberDefinitions?.get(memberId);
          if (!member?.javaPackagePrivate || member.javaProtectedMember) return true;
          const useLanguage = supportForFileWithoutHeaderSample(useFile, index.languageExtensions)?.id;
          const memberPackage = getPackageDeclarationName(index, member.file, "java");
          const usePackage = getPackageDeclarationName(
            index,
            useFile,
            isJvmLanguage(useLanguage) ? useLanguage : "java",
          );
          return memberPackage === usePackage;
        }
      : undefined,
    trailingLambdaCalls.size
      ? (targetId, candidate) => !trailingLambdaCalls.has(candidate) || !lambdaRejectedTargets.has(targetId)
      : undefined,
    phpAbstractTraitMembers,
    phpAdaptedTraitMembers,
    phpUnprovenTraitOwners,
    skippedSyntaxTreeFiles || scopedGraph
      ? (ownerId) => {
          const owner = nodes.get(ownerId);
          if (!owner) return true;
          const key = fileIdentityKey(owner.file);
          const cached = promotionByFile?.get(key);
          if (cached !== undefined) return cached;
          const unreadable = memberPoliciesByFile.get(key)?.ownerResolution?.unreadableReceiverPackage;
          if (!unreadable) return true;
          const allowed = !unreadable(index, owner.file, isUnreadable);
          (promotionByFile ??= new Map()).set(key, allowed);
          return allowed;
        }
      : undefined,
    openEdges,
  );
  assembly.forgetRemovedEdges(removedReceiverEdges);
  debug?.enterStage("aliasReconciliation");
  const canonicalNodeId = (id: string): string => {
    let current = id;
    const seen = new Set<string>();
    while (nodeAliases.has(current) && !seen.has(current)) {
      seen.add(current);
      current = nodeAliases.get(current)!;
    }
    return current;
  };
  for (const [aliasId] of nodeAliases) {
    const canonicalId = canonicalNodeId(aliasId);
    nodeAliases.set(aliasId, canonicalId);
    if (canonicalId === aliasId) continue;
    const aliasNode = nodes.get(aliasId);
    const canonicalNode = nodes.get(canonicalId);
    if (aliasNode && canonicalNode) {
      if (!canonicalNode.docstring && aliasNode.docstring) canonicalNode.docstring = aliasNode.docstring;
      canonicalNode.lineSpan = Math.max(canonicalNode.lineSpan ?? 0, aliasNode.lineSpan ?? 0);
      canonicalNode.complexity = Math.max(canonicalNode.complexity ?? 0, aliasNode.complexity ?? 0);
      if (aliasNode.callable) canonicalNode.callable = true;
      if (aliasNode.implementationTarget) canonicalNode.implementationTarget = true;
      if (canonicalNode.memberArity === undefined && aliasNode.memberArity !== undefined) {
        canonicalNode.memberArity = aliasNode.memberArity;
      }
    }
    nodes.delete(aliasId);
  }
  if (nodeAliases.size) {
    // Only edges at one of the joined nodes can have become equal. All others stay the objects that they are.
    const joined = new Set([...nodeAliases.keys(), ...nodeAliases.values()]);
    const reconciledEdges: SymbolGraph["edges"] = [];
    const reconciledEdgeKeys = new Set<string>();
    for (const edge of edges) {
      if (!joined.has(edge.from) && !joined.has(edge.to)) {
        reconciledEdges.push(edge);
        continue;
      }
      const reconciled = {
        ...edge,
        from: canonicalNodeId(edge.from),
        to: canonicalNodeId(edge.to),
      };
      const key = detailedEdgeKey(reconciled.from, reconciled.to, reconciled.label, reconciled.site);
      if (reconciledEdgeKeys.has(key)) continue;
      reconciledEdgeKeys.add(key);
      reconciledEdges.push(reconciled);
    }
    assembly.replaceEdges(reconciledEdges);
  }
  const callerContextCalls = assembly.takeCallerContextCalls();
  debug?.enterStage("implementations");
  emitMemberImplementationEdges({ nodes, edges }, recordEdge);

  if (skippedSyntaxTreeFiles) {
    logWithLevel(
      opts?.logLevel,
      "warn",
      `Warning: Skipped detailed symbol edges for ${skippedSyntaxTreeFiles.size} file(s) because no syntax-tree backend was available.`,
    );
  }

  const graph: DetailedSymbolGraph = {
    nodes,
    edges,
    ...(callerContextCalls ? { callerContextCalls } : {}),
    ...(configuredMaxEdges !== undefined
      ? {
          truncated: assembly.omittedEdges > 0,
          limits: { edges: configuredMaxEdges },
          omittedCounts: { edges: assembly.omittedEdges },
        }
      : {}),
  };
  if (nodeAliases.size) Object.defineProperty(graph, "nodeAliases", { value: nodeAliases });
  // A kept unit outlives this build: its resolver would hold this generation's per-file context.
  if (hooks) for (const unit of hooks.replayed) delete unit.pythonMemberAccessResolver;
  debug?.finish({
    nodes: nodes.size,
    edges: edges.length,
    receiverCandidates: receiverCalls.length,
    callableReceiverCandidates: callableReceiverCalls.length,
    pythonInstanceReceivers: pythonReceiverTargets.size,
    nodeAliases: nodeAliases.size,
  });
  return graph;
}

/**
 * Test only: builds every file's unit in `order`, then replays the units into `assembly` in `index.byFile` order. The
 * `reverse` and `shuffle` units run against a second graph that each finished unit replays into at once.
 */
async function buildFileUnitsInOrder(
  inputs: FileUnitInputs,
  assembly: DetailedGraphAssembly,
  order: FileUnitBuildOrder,
  engineUnits: ReadonlyMap<string, FileUnit> | undefined,
  createReadingAssembly: () => Promise<DetailedGraphAssembly>,
): Promise<void> {
  const modules = [...inputs.index.byFile.values()];
  const reading = order.kind === "independent" ? undefined : await createReadingAssembly();
  const units = new Map<ModuleIndex, FileUnit>();
  for (const indexedModule of unitBuildOrder(modules, order)) {
    inputs.debug?.beginFile(indexedModule.file);
    const native = engineUnits?.get(fileIdentityKey(indexedModule.file));
    if (native && !isInGraphScope(inputs, indexedModule)) continue;
    const unit = native ?? (await buildFileUnit(inputs, indexedModule, reading ?? assembly));
    if (!unit) continue;
    units.set(indexedModule, unit);
    reading?.replay(unit);
  }
  for (const indexedModule of modules) {
    const unit = units.get(indexedModule);
    if (unit) assembly.replay(unit);
  }
}

/**
 * Languages whose resolution tables (compilation units, package and namespace indexes, owner chains, load graphs) are
 * not keyed by entry yet: each of their units records one language-wide key, which any module of the language changes
 * (plan section 3, option (c)). JavaScript, TypeScript, single-file components, and Python record every read by key.
 */
const LANGUAGE_WIDE_KEY_FAMILIES: Readonly<Record<string, true>> = {
  cfamily: true,
  csharp: true,
  go: true,
  jvm: true,
  php: true,
  ruby: true,
  rust: true,
  swift: true,
  zig: true,
};

/**
 * Language families whose units an incremental detailed graph build serves: every read of their passes records its
 * key by entry. A family leaves {@link LANGUAGE_WIDE_KEY_FAMILIES} for this table once its tables are keyed and its
 * corpus matrix is clean (plan section 6, Phase 3).
 */
const INCREMENTAL_FAMILIES: Readonly<Record<string, true>> = {
  js: true,
  python: true,
};

/**
 * Whether the detailed passes run for a file of `support`: a language without cross-module symbols contributes its
 * base graph nodes alone, unless the file is a single-file component, whose script runs them.
 */
function runsDetailedPasses(support: LanguageSupport, file: string): boolean {
  return support.supportsCrossModuleSymbols || !!detectSFCFramework(file);
}

/**
 * Whether an incremental build may serve a reused unit of `file`: its language family records every read by key, or
 * its passes do not run at all (styles, markup, documents, data files), so that its unit reads only its own file.
 */
export function fileUnitServesIncrementally(index: ProjectIndex, file: string): boolean {
  const support = supportForFileWithoutHeaderSample(file, index.languageExtensions);
  if (!support || !runsDetailedPasses(support, file)) return true;
  return !!INCREMENTAL_FAMILIES[dependencyFamilyOfLanguage(support.id)];
}

/**
 * Runs one file's passes against the base graph, and returns everything they wrote as the file's unit: the writes of a
 * pass that failed part way stay in it. `undefined` for a file the build's options leave out. On a recording index the
 * unit carries the keys of what its passes read, its own file's module and syntax first.
 */
async function buildFileUnit(
  inputs: FileUnitInputs,
  indexedModule: ModuleIndex,
  assembly: DetailedGraphAssembly,
): Promise<FileUnit | undefined> {
  const { index } = inputs;
  const recording = dependencyRecording.enabled && isRecordingIndex(index);
  if (!recording) return await runFileUnit(inputs, indexedModule, assembly);
  const { value: unit, recorder } = await recordUnit(index, () => {
    const ownKey = fileIdentityKey(indexedModule.file);
    recordModuleRead(index, ownKey);
    recordSyntaxRead(index, ownKey);
    const family = dependencyFamilyOf(index, indexedModule.file);
    if (LANGUAGE_WIDE_KEY_FAMILIES[family]) recordLanguageFamilyRead(index, family);
    return runFileUnit(inputs, indexedModule, assembly);
  });
  if (unit) unit.dependencies = flattenDependencies(recorder);
  return unit;
}

/** A graph of imported code covers the files that declare a function or class and import something or are imported. */
function isInGraphScope({ scopeMode, importedByOthers }: FileUnitInputs, module: ModuleIndex): boolean {
  if (scopeMode !== "imported") return true;
  const isFuncOrClass = ({ kind }: SymbolDef): boolean => kind === SymbolKind.Function || kind === SymbolKind.Class;
  const isImported = importedByOthers.has(fileIdentityKey(module.file)) || !!module.imports.length;
  return isImported && module.locals.some(isFuncOrClass);
}

async function runFileUnit(
  inputs: FileUnitInputs,
  indexedModule: ModuleIndex,
  assembly: DetailedGraphAssembly,
): Promise<FileUnit | undefined> {
  const { index } = inputs;
  const moduleEntry = withCsharpGlobalUsings(index, indexedModule);
  const file = moduleEntry.file;
  if (inputs.optionFileKeys && !inputs.optionFileKeys.has(fileIdentityKey(file))) return undefined;
  assertQuerySourceForIndex(index, file);
  if (!isInGraphScope(inputs, moduleEntry)) return undefined;
  const unit = new FileUnitWriter(file, assembly);
  try {
    await runFilePasses(inputs, moduleEntry, unit);
  } catch (error) {
    rethrowStaleQuerySource(error);
    if (isNativeRequiredUnavailableError(error)) {
      throw error;
    }
    if (!isUnsupportedParserInputError(error)) unit.recordFailure(error);
  }
  return unit.finish();
}

const COMMON_CALLER_CONTEXT_SYNTAX: CallerContextSyntaxRules = {};

async function runFilePasses(inputs: FileUnitInputs, moduleEntry: ModuleIndex, unit: FileUnitWriter): Promise<void> {
  const { index, debug, loadParsedFile } = inputs;
  const file = moduleEntry.file;
  const fileSupport = inputs.supportForIndexedFile(file);
  if (fileSupport && !runsDetailedPasses(fileSupport, file)) return;
  const fileKey = fileIdentityKey(file);
  // Register the pending read and parse before another query can request this disk-cached file.
  const parsed = await tryEnsureParsedContextForIndex(index, file);
  debug?.lap("parse");
  if (!parsed) {
    unit.markSkippedSyntaxTree();
    return;
  }
  const { sup, source: src, tree } = parsed;
  const access = MEMBER_ACCESS_ROWS[sup.id];
  if (!sup.supportsCrossModuleSymbols) return;
  const memberNamePattern = sup.exportedNamePattern;
  const graphRules = graphRulesFor(sup.id);
  const memberPolicy = inputs.memberPoliciesByFile.get(fileKey)!;
  const lexicalBinding = memberPolicy.lexicalBinding;
  // The rules the module's walks read, selected once for its language.
  const receiverRules = memberPolicy.receiverResolution;
  const accessRules = receiverRules?.access;
  const namespaceScopes = !!accessRules?.namespaceScopes;
  const positionedImports = !!accessRules?.positionedImports;
  const positionedStars = positionedImports && moduleEntry.imports.some((binding) => binding.kind === "star");
  const classAttributeMembers = !!accessRules?.classAttributeMembers;
  // A namespace alias binds only through the innermost namespace import in scope at its use.
  const scopedNamespaceImports = namespaceScopes || !!accessRules?.innermostNamespaceImports;
  const lambdaReceiverThis = !!receiverRules?.lambdaReceiverThis;
  const roleQualifiedImports = !!memberPolicy.roleQualifiedImports;
  const positionedAliasProof = !!graphRules.positionedAliasProof;
  const jsTsModule = isJsTsLanguage(sup.id);
  const graphDeclarationParameters = getCallableArityProfile(sup.id)?.graphDeclarationParameters;
  inputs.ownershipParsedContexts.set(fileKey, Promise.resolve(parsed));

  const scopeIndex = getOrBuildScopeIndex(index, file, src, sup, moduleEntry, tree);
  debug?.lap("scope");
  const { aliasToTargetDef, aliasToTargetModule, aliasKey } = buildImportAliasMaps(
    index,
    moduleEntry,
    inputs.resolveExportNamespace,
    inputs.resolveExportFrom,
    scopeIndex,
  );
  // Where names follow enclosing-namespace lookup, a member of an enclosing type (own, partial, or inherited) binds
  // before an alias of its name. The member lookup is asynchronous and the walks below read alias facts
  // synchronously, so it runs once per module here. The same holds for the types a type root can reach through
  // other partial parts and base classes.
  const hiddenAliasUses = namespaceScopes
    ? await csharpAliasUsesHiddenByMembers(index, moduleEntry, parsed, scopeIndex)
    : undefined;
  if (namespaceScopes) await warmCsharpOwnerChains(index, moduleEntry, parsed);
  const aliasToSpecifier = new Map<string, string>();
  if (jsTsModule) {
    for (const imp of moduleEntry.imports) {
      if (imp.kind !== "namespace" || typeof imp.resolved !== "string") continue;
      const target = aliasToTargetModule.get(aliasKey(imp.localNS));
      if (target && fileIdentityKey(imp.resolved) === fileIdentityKey(target)) {
        aliasToSpecifier.set(imp.localNS, imp.from);
      }
    }
  }
  const aliasExportOptions = graphRules.aliasExportOptions;
  if (aliasExportOptions) {
    for (const [alias, def] of [...aliasToTargetDef]) {
      const exported = resolveExport(index, def.file, alias, aliasExportOptions);
      if (exported?.kind !== "resolved") aliasToTargetDef.delete(alias);
    }
  }
  debug?.lap("aliases");
  const specialized = SPECIALIZED_EDGE_PASSES[sup.id];
  const callerContextRules = inputs.membersOnly ? undefined : (specialized ?? COMMON_CALLER_CONTEXT_SYNTAX);
  const declarations = collectDetailedDeclarations(
    tree.rootNode,
    sup,
    src,
    moduleEntry.locals,
    scopeIndex.hasGeneratedMembers,
    callerContextRules,
  );
  const { functionNodes, classNodes, constStringOf } = declarations;
  if (sup.generatedMembers && scopeIndex.hasGeneratedMembers) {
    const latestGeneratedByContainerAndName = new Map<string, number>();
    const containerByNode = new Map<(typeof functionNodes)[number], number>();
    for (const fnNode of functionNodes) {
      if (declarationNodeIsStatic(fnNode.node, src)) continue;
      const container = nearestMemberContainer(fnNode.node);
      if (!container) continue;
      containerByNode.set(fnNode, container.startIndex);
      const start = fnNode.def.range.start.index;
      if (start === undefined || !isGeneratedMember(sup, tree, fnNode.def)) continue;
      unit.addGeneratedMember(defNodeId(fnNode.def));
      const key = `${container.startIndex}:${fnNode.def.localName}`;
      const prev = latestGeneratedByContainerAndName.get(key);
      if (prev === undefined || start > prev) latestGeneratedByContainerAndName.set(key, start);
    }
    if (latestGeneratedByContainerAndName.size) {
      for (const [fnNode, containerStart] of containerByNode) {
        const latest = latestGeneratedByContainerAndName.get(`${containerStart}:${fnNode.def.localName}`);
        const start = fnNode.def.range.start.index;
        if (latest === undefined || start === undefined || start >= latest) continue;
        if (!isGeneratedMember(sup, tree, fnNode.def)) {
          unit.addReplacedByGeneratedMember(defNodeId(fnNode.def));
        }
      }
    }
  }
  const hasDottedImports = !!accessRules?.dottedImports && moduleEntry.imports.some(isPythonDottedImportBinding);
  debug?.lap("declarations");

  const memberResolver = createMemberChainResolver({
    sup,
    source: src,
    constStringOf,
    aliasToTargetModule,
    aliasKey,
    resolveMemberPathFromModule: inputs.resolveMemberPathFromModule,
    resolveNamespaceAlias: (alias: string, useNode: SyntaxNodeLike): string | undefined => {
      if (positionedImports) {
        const binding = pythonImportAtUse(moduleEntry, useNode, src, tree, sup, scopeIndex);
        if (!binding) {
          if (binding === null || !positionedStars || findClosestScopeBinding(scopeIndex, alias, useNode, sup)) return;
          if (resolveStarImportedName(index, moduleEntry, sup.id, alias).status !== "none") return;
          const star = resolveStarImportedNamespace(index, moduleEntry, sup.id, alias);
          if (star.status !== "resolved" || !star.imp.moduleLevel || star.imp.typeOnly) return;
          const start = star.imp.pythonStatementStartIndex;
          return start !== undefined && start < useNode.startIndex ? star.namespace : undefined;
        }
        if (binding.kind !== "namespace") return undefined;
        if (binding.pythonStatementStartIndex !== undefined) {
          const child = resolvePythonPackageChildAtUse(index, moduleEntry, binding, useNode);
          return child?.kind === "namespace" ? child.file : undefined;
        }
        if (isPythonDottedImportBinding(binding)) return pythonDottedImportPackageFile(index, binding);
        return typeof binding.resolved === "string" ? binding.resolved : undefined;
      }
      const imported =
        scopedNamespaceImports || jsTsModule
          ? innermostNamespaceImport(moduleEntry.imports, alias, useNode, sup.normalizeIdentifier)
          : undefined;
      if (hiddenAliasUses?.has(useNode.startIndex)) return undefined;
      if (!moduleAliasIsUnshadowed(bareNameUse(alias, useNode), imported?.from ?? aliasToSpecifier.get(alias))) {
        return undefined;
      }
      if (scopedNamespaceImports || jsTsModule) {
        if (
          jsTsModule &&
          imported?.mechanism === "cjs" &&
          typeof imported.resolved === "string" &&
          cjsRequireValueBinding(index, imported.resolved)
        ) {
          return undefined;
        }
        if (typeof imported?.resolved === "string") return imported.resolved;
        if (scopedNamespaceImports) return undefined;
      }
      return aliasToTargetModule.get(aliasKey(alias));
    },
    ...(hasDottedImports
      ? {
          // A dotted spelling is usable only through the positioned package binding.
          resolveNamespacePhrase: (alias: string, names: readonly string[], useNode: SyntaxNodeLike) => {
            for (let consumed = names.length; consumed >= 1; consumed -= 1) {
              const phrase = `${alias}.${names.slice(0, consumed).join(".")}`;
              const file = pythonDottedPhraseAtUse(index, moduleEntry, useNode, phrase, src, tree, sup, scopeIndex);
              if (file) return { file, consumed };
              if (file === null) return undefined;
            }
            return undefined;
          },
        }
      : {}),
  });
  const { memberExpressionType, optionalMemberTypes, propertyIdentifierTypes, resolveMemberChainTarget } =
    memberResolver;

  recordCallableDeclarationAliases(moduleEntry, graphRules.callableBindingGroups, scopeIndex.all, unit);
  recordLocalCallableAliases(moduleEntry, graphRules.collapseLocalAliases, unit);
  // Files the shared name lookup reads synchronously for this module (imports, C++ includes).
  const parsedForResolution = new Map<string, ParsedFileContext>([[fileIdentityKey(file), { source: src, tree, sup }]]);
  for (const preload of nameResolutionPreloadFiles(index, moduleEntry, sup.id)) {
    const key = fileIdentityKey(preload);
    if (parsedForResolution.has(key)) continue;
    const parsedFile = await loadParsedFile(preload);
    if (parsedFile) parsedForResolution.set(key, parsedFile);
  }
  debug?.lap("preload");
  const resolutionFiles = {
    get: (target: string): ParsedFileContext | null => parsedForResolution.get(fileIdentityKey(target)) ?? null,
  };
  const moduleParsed: ParsedFileContext = { source: src, tree, sup };
  const bareNameUse = (name: string, node: SyntaxNodeLike): BareNameUse => {
    const phpImport = roleQualifiedImports
      ? phpImportAtPosition(moduleEntry.imports, node.startPosition.row, node.startPosition.column)
      : undefined;
    const phpImportType = phpImport
      ? (phpImport.phpImportType ?? "class")
      : roleQualifiedImports && inferPhpQualifiedReferenceImportType(node);
    return {
      index,
      mod: moduleEntry,
      file,
      parsed: moduleParsed,
      scopeIndex,
      files: resolutionFiles,
      node,
      name,
      ...(phpImportType ? { phpImportType } : {}),
      ...(phpImport ? { phpImport } : {}),
    };
  };
  // A lexical target still wins if its language does not index that parameter or local.
  const indexedOrNull = (definition: SymbolDef | null): SymbolDef | null =>
    definition ? indexedSymbolFor(index, definition) : null;
  const resolveName = (
    name: string,
    node: SyntaxNodeLike,
    skipKotlinQualifiedExpression = false,
  ): NameResolution | null => resolveBareName(bareNameUse(name, node), false, skipKotlinQualifiedExpression);
  const resolveIdentifier = (
    name: string,
    node: SyntaxNodeLike,
    resolution?: NameResolution | null,
  ): SymbolDef | null => {
    const enclosing = hiddenAliasUses?.get(node.startIndex);
    if (enclosing) return indexedOrNull(enclosing.status === "member" ? enclosing.member : null);
    const answer = resolution === undefined ? resolveName(name, node) : resolution;
    return indexedOrNull(definitionWithoutDeferredSteps(answer));
  };
  // A lambda's receiver comes from its callee's declaration, resolved as go-to-definition resolves that callee.
  // Receivers proven for this file's lambdas are shared by every call the walk settles in it.
  const lambdaReceivers: LambdaReceiverCache = new Map();
  const resolveLambdaCallee = (callee: SyntaxNodeLike): Promise<SymbolDef | null> => {
    if (callee.parent?.type === "navigation_expression") return edgePassContext.resolveMemberAccessTarget(callee);
    const calleeName = src.slice(callee.startIndex, callee.endIndex);
    return settleName(calleeName, callee, resolveName(calleeName, callee));
  };
  const settleName = async (
    name: string,
    node: SyntaxNodeLike,
    resolution: NameResolution | null,
  ): Promise<SymbolDef | null> => {
    const settled = await settleNameResolution(bareNameUse(name, node), resolution, {
      // A member that cannot accept the call's argument count gets no edge and no fallback.
      requireAcceptedArity: true,
      recoverIncludedStar: (lookupName, cNamespace) =>
        recoverIncludedCallableStar(index, moduleEntry, sup.id, lookupName, cNamespace, node, src),
      resolveCallee: resolveLambdaCallee,
      lambdaReceivers,
    });
    return indexedOrNull(settled?.status === "ok" ? settled.definition : null);
  };
  const hasIncompleteJvmPackage =
    positionedAliasProof &&
    moduleEntry.imports.some((imp) => imp.kind === "star" && imp.jvmPackageFiles && imp.jvmPackageIncomplete);
  // A type or member an enclosing type receives from another partial part or a base class binds a root name before
  // any import, so the file-wide import tables must not answer for it.
  const boundByOuterOwner = (name: string, node: SyntaxNodeLike): boolean =>
    namespaceScopes && csharpTypeRootName(node) && peekCsharpOuterMember(index, file, node, name)?.status === "member";
  const unshadowedModuleAlias = (name: string, node: SyntaxNodeLike): boolean =>
    !hiddenAliasUses?.has(node.startIndex) &&
    !boundByOuterOwner(name, node) &&
    moduleAliasIsUnshadowed(bareNameUse(name, node), aliasToSpecifier.get(name));
  // Kotlin values shadow aliases only in expressions. Deferred member lookup must settle
  // before its import fallback can prove a use; a type-position alias keeps its type namespace,
  // so only a type binding (a type parameter or a same-named type) can hide it there.
  const aliasTableAnswers = (
    name: string,
    node: SyntaxNodeLike,
    positionedResolution?: NameResolution | null,
  ): boolean => {
    if (isQualifiedTypeSuffix(access?.qualifiedAccess, node)) return false;
    if (
      graphRules.rejectAliasAt?.(node, (qualifier) =>
        findClosestScopeBinding(scopeIndex, qualifier.text, qualifier, sup),
      )
    )
      return false;
    if (namespaceScopes) {
      const key = aliasKey(name);
      // A name no import alias holds has nothing in the tables to contradict; the shared lookup orders it.
      if (!aliasToTargetDef.has(key) && !aliasToTargetModule.has(key)) return true;
      const root = resolveCsharpNameRoot(index, moduleEntry, node, src, resolutionFiles);
      if (root.kind === "namespace" || root.kind === "ambiguous" || root.kind === "unavailable") return false;
      if (root.kind === "resolved") {
        const imported = aliasToTargetDef.get(aliasKey(name));
        if (imported && defNodeId(imported) !== defNodeId(root.definition)) return false;
      }
      return csharpAliasTableAnswers(index, moduleEntry, name, node) && unshadowedModuleAlias(name, node);
    }
    if (!positionedAliasProof) return true;
    const target = aliasToTargetDef.get(aliasKey(name));
    if (!target) return !hasIncompleteJvmPackage;
    const resolved = positionedResolution === undefined ? resolveName(name, node) : positionedResolution;
    const resolvesToTarget = resolved?.status === "ok" && defNodeId(target) === defNodeId(resolved.definition);
    if (node.parent?.type === "user_type") return resolved?.status !== "ok" || resolvesToTarget;
    return resolvesToTarget;
  };

  const edgePassContext = {
    policy: memberPolicy,
    access,
    index,
    sup,
    memberNamePattern,
    source: src,
    tree,
    moduleEntry,
    scopeIndex,
    callableBindingGroups: graphRules.callableBindingGroups,
    namedNodeTypes: graphRules.namedNodeTypes,
    abstractMemberOwnerType: graphRules.abstractMemberOwnerType,
    memberVisibility: graphRules.memberVisibility,
    ignoredBaseSpecifierTypes: graphRules.ignoredBaseSpecifierTypes,
    preservedBaseSpecifierTypes: graphRules.preservedBaseSpecifierTypes,
    invalidClassHeritage: graphRules.invalidClassHeritage,
    callableNameForm: graphRules.callableNameForm,
    scopePathType: graphRules.scopePathType,
    membersNeedReceiver: graphRules.membersNeedReceiver,
    memberOwnerSyntax: graphRules.memberOwnerSyntax,
    qualifiedTypeChains: graphRules.qualifiedTypeChains,
    namespaceDeclarationMembers: graphRules.namespaceDeclarationMembers,
    positionedAliasProof: graphRules.positionedAliasProof,
    typeCallsInstantiate: graphRules.typeCallsInstantiate,
    memberReadSelector: graphRules.memberReadSelector,
    memberCallEdge: memberPolicy.callEdge,
    dottedCallsUseMemberLookup: memberPolicy.dottedCallsUseMemberLookup,
    graphDeclarationParameters,
    unit,
    membersOnly: inputs.membersOnly,
    memberExpressionType,
    propertyIdentifierTypes,
    optionalMemberTypes,
    aliasToTargetDef,
    aliasToTargetModule,
    aliasKey,
    aliasTableAnswers,
    resolveIdentifier,
    resolveName,
    settleName,
    moduleAliasIsUnshadowed: unshadowedModuleAlias,
    resolveExportFrom: inputs.resolveExportFrom,
    resolveMemberChainTarget,
    cppDeclaresClass: (def: SymbolDef): boolean => {
      const parsed = parsedForResolution.get(fileIdentityKey(def.file));
      if (!parsed) return false;
      const start = def.range.start.index ?? 0;
      const nameNode = parsed.tree.rootNode.descendantForIndex(start, def.range.end.index ?? start);
      return CPP_CLASS_DECLARATION_TYPES.has(nameNode.parent?.type ?? "");
    },
    resolveWrittenOwner: (receiver: SyntaxNodeLike, node: SyntaxNodeLike, construction?: SyntaxNodeLike) =>
      resolveWrittenReceiverOwner(
        {
          index,
          mod: moduleEntry,
          source: src,
          tree,
          sup,
          scopeIndex,
          node,
          resolveJvmTypeName,
          resolvePositionedName,
          loadParsedFile,
          resolveCallee: resolveLambdaCallee,
          writtenOwners: (inputs.writtenOwners ??= new Map()),
        },
        receiver,
        construction,
      ),
    resolveMemberAccessTarget: async (
      node: SyntaxNodeLike,
      onBoundExtension?: () => void,
    ): Promise<SymbolDef | null> => {
      const useNode = tree.rootNode.descendantForIndex(node.startIndex, node.endIndex);
      if (lambdaReceiverThis) {
        // `this` inside a lambda with a receiver, and `this@label`, name a receiver the lookup of `this` would miss.
        const viaThis = await kotlinThisMemberResult(
          {
            index,
            site: { mod: moduleEntry, parsed: moduleParsed, scopeIndex },
            resolveCallee: resolveLambdaCallee,
            resolveTypeName: resolveJvmTypeName,
            classified: lambdaReceivers,
          },
          useNode,
        );
        if (viaThis) return viaThis.status === "ok" ? viaThis.definition : null;
      }
      if (classAttributeMembers) inputs.pythonReceiverResolutionCache ??= createPythonReceiverResolutionCache();
      const pythonReceiverResolutionCache = inputs.pythonReceiverResolutionCache;
      const resolved = await resolveMemberAccessDefinition({
        index,
        mod: moduleEntry,
        node: useNode,
        source: src,
        tree,
        sup,
        memberNamePattern: memberNamePattern ?? null,
        scopeIndex,
        resolveJvmTypeName,
        resolvePositionedName,
        resolveCallee: resolveLambdaCallee,
        ...(onBoundExtension ? { onBoundExtension } : {}),
        ...(memberPolicy.receiverResolution?.syntax?.writtenType &&
        memberPolicy.receiverResolution.syntax.declaredReturn
          ? {
              resolveDeclaredReturn: (result: Parameters<DeclaredReturnResolver>[2]) =>
                inputs.resolveDeclaredReturn(moduleEntry.file, moduleParsed, result),
            }
          : {}),
        ...(memberPolicy.receiverResolution?.syntax?.writtenType
          ? { writtenOwners: (inputs.writtenOwners ??= new Map()) }
          : {}),
        resolveLexicalBinding: (expression: SyntaxNodeLike): SymbolDef | null => {
          const name = src.slice(expression.startIndex, expression.endIndex);
          if (lexicalBinding) {
            return lexicalBinding({
              scopeBindingIsImport: () => !!findClosestScopeBinding(scopeIndex, name, expression, sup)?.import,
              binding: () => findClosestBinding(scopeIndex, moduleEntry.file, name, expression, sup, src, tree),
            });
          }
          // The receiver lookup selects the alias in scope itself.
          const imported = aliasTableAnswers(name, expression) ? aliasToTargetDef.get(aliasKey(name)) : undefined;
          if (imported) return imported;
          if (namespaceScopes && findClosestScopeBinding(scopeIndex, name, expression, sup)?.import) {
            return null;
          }
          return resolveIdentifier(name, expression);
        },
        loadParsedFile,
        ...(pythonReceiverResolutionCache ? { pythonReceiverResolutionCache } : {}),
      });
      return resolved?.status === "ok" ? resolved.definition : null;
    },
    sharedOwnerPeers: inputs.sharedOwnerPeers,
    mayNameFreeFunction: inputs.mayNameFreeFunction,
    loadParsedFile,
    resolveDeclaredReturn: inputs.resolveDeclaredReturn,
    parsedFiles: resolutionFiles,
  };
  if (classAttributeMembers) unit.setPythonMemberAccessResolver(edgePassContext.resolveMemberAccessTarget);
  specialized?.beforeModule?.(edgePassContext, tree.rootNode);
  debug?.lap("beforeModule");
  await emitFunctionBodyEdges(edgePassContext, declarations);
  debug?.lap("functionBodies");
  await emitMemberOwnershipEdges(edgePassContext, functionNodes, classNodes, moduleParsed);
  if (declarations.referencedFields) {
    for (const field of declarations.referencedFields) {
      const id = unit.ensureNode(field.def);
      // The owning unit's lexical lookup records the initializer's binding dependencies, not its callers.
      const target = resolveIdentifier(field.initializer.text, field.initializer);
      const invocationArity = target?.kind === SymbolKind.Function ? (target.callable?.arity ?? null) : undefined;
      if (invocationArity !== undefined) {
        unit.markProvenCallable(id);
        unit.noteCallableName(field.def.localName);
      }
      unit.setReceiverProperty(id, { ownerId: unit.ensureNode(field.owner), invocationArity });
      unit.setReceiverMemberScope(id, declarationNodeIsStatic(field.declaration, src) ? "static" : "instance");
      if (!isExportedDeclaration(sup.id, field.declaration)) unit.addFileHiddenMember(id);
    }
  }
  debug?.lap("ownership");
  await emitClassInheritanceEdges(edgePassContext, classNodes);
  debug?.lap("inheritance");
  await specialized?.afterModule?.(edgePassContext, tree.rootNode);
  debug?.lap("afterModule");
  if (classAttributeMembers)
    await resolvePythonInstanceReceivers(unit, edgePassContext.resolveMemberAccessTarget, tree);
  debug?.lap("pythonReceivers");
}

/**
 * Resolves the unit's Python instance receivers with the file's own context (hazard 10), so that the global phase reads
 * their targets and a reused unit needs no closure over an earlier index generation. A call whose name neither an
 * indexed function nor this unit's own proof carries is left to the global phase's callable filter, and so is a
 * resolution that throws, which the global phase then repeats and throws as before.
 */
async function resolvePythonInstanceReceivers(
  unit: FileUnitWriter,
  resolve: (node: SyntaxNodeLike) => Promise<SymbolDef | null>,
  tree: ParsedFileContext["tree"],
): Promise<void> {
  for (const candidate of unit.pythonInstanceReceiverCalls()) {
    if (!unit.mayNameCallable(candidate.memberName)) continue;
    const startIndex = candidate.site.range.start.index;
    const endIndex = candidate.site.range.end.index;
    if (startIndex === undefined || endIndex === undefined) {
      candidate.pythonInstanceTarget = null;
      continue;
    }
    let definition: SymbolDef | null;
    try {
      definition = await resolve(tree.rootNode.descendantForIndex(startIndex, endIndex));
    } catch {
      continue;
    }
    candidate.pythonInstanceTarget = definition?.kind === SymbolKind.Function ? defNodeId(definition) : null;
  }
}
