import { withCsharpGlobalUsings } from "./csharp-global-usings.js";
import path from "node:path";
import { JS_SUPPORT, supportForFileWithoutHeaderSample, type LanguageSupport } from "../languages.js";
import { isJsTsLanguage } from "../languages/js-family.js";
import { detectSFCFramework } from "../languages/sfc.js";
import type { PropertyKeyReceiver, SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import type { FileId, Range } from "../types.js";
import { fileIdentityKey, isFilePathWithinRoot, isOutsideRelativePath, normalizePath } from "../util/paths.js";
import { sliceText, toRange } from "../util/ast.js";
import { bloomFilterMayContainName, isBloomIdentifierToken } from "../util/bloom-filter.js";
import { normalizeKotlinIdentifier } from "../util/identifiers.js";
import { resolveEcmaPrivateName } from "./member-selection.js";
import { getMemberAccessParts, isMemberAccessNode, isReceiverNameNode } from "../util/member-access.js";
import { MEMBER_ACCESS_ROWS } from "../util/member-access-tables.js";
import { MEMBER_LOOKUP_POLICIES, memberLookupPolicyFor } from "./member-lookup-policies/index.js";
import type { UnprovenReferenceContext } from "./member-lookup-policies/types.js";
import type { ParameterReferenceScanFilter } from "./reference-scan-types.js";
import { findTemplateUse, stringsNaming } from "./text-uses.js";
import {
  classifyReceiver,
  declaredTypeNameNode,
  nearestMemberContainer,
  receiverConstructorExpression,
  receiverSyntaxDeps,
} from "../graphs/symbol-graph-detailed/receiver-calls.js";
import {
  declarationReaches,
  memberLookupDeps,
  phpTraitPropertyMayUseDefinition,
  provenClassifiedReceiverOmitsMember,
} from "./navigation-goto.js";
import { resolveJvmTypeName, resolvePositionedName } from "./name-resolution.js";
import type { ParsedFileContext } from "./parse-context.js";
import {
  cppBlockUsingMayName,
  cppClassUsingMayNameMember,
  cppClassOwnerPath,
  cppDeclaringScope,
  cppIncludesDeclareUnexportedType,
  cppIsNamespaceDeclarationName,
  cppMacroMayName,
  cppMethodMayReadMember,
  cppMemberFunctionOwner,
  cppNamedMemberOwner,
  cppQualifiedCalleeName,
  cppQualifierNamesVisibleExport,
  cppQualifierOwnerDeclaresType,
  cppTypeMayNameOutOfLineOwnerMember,
  cppTypeMayNameVisibleExport,
  cppUsingDeclarationTarget,
  resolveCppQualifiedMemberContainer,
} from "./navigation-cpp.js";
import { cppConstructorCallName } from "./scope-binding-policies/cpp-binding.js";
import { cppOutOfLineOwnerPath } from "./member-lookup-policies/cpp-receiver.js";
import {
  ensureParsedContextForIndex,
  assertIndexedOversizedSourceCurrent,
  readQuerySourceForIndexSync,
  rethrowStaleQuerySource,
  identifierSpellingsForIndex,
  retainIdentifierSpellingsForIndex,
  isQuerySourceUnavailable,
} from "./parsed-cache.js";
import { definitionIdentityKey, sameDef } from "./reference-context.js";
import { toTreeSitterPosition } from "./shared.js";
import {
  canonicalPhpReferenceNames,
  comparePhpReferenceNames,
  getPhpQualifiedReference,
  inferPhpQualifiedReferenceImportType,
  isPhpConstantRead,
  isPhpQualifiedReferenceNode,
  readPhpNamespaceFromRange,
  selectFirstExistingPhpCanonicalName,
} from "./navigation-php.js";
import { isKeywordReceiver, memberSyntaxNamesFreeFunction } from "../util/member-access-tables.js";
import { getCompilationUnitPeers, getPackageDeclarationName } from "./compilation-units.js";
import { isJvmPackageSymbolVisible } from "./declaration-visibility.js";
import { getOrBuildScopeIndex } from "./navigation-local.js";
import { findClosestScopeBinding } from "./scope-lookup.js";
import { candidateFilesImportingTarget, canReferenceThroughOwnImport } from "./reference-candidates.js";
import {
  coverageFacts,
  csharpNamespaceImporters,
  inModuleOrder,
  jvmModuleEntries,
  parserReportFactsFor,
  referenceModuleTable,
  reverseReachableModules,
  type FlaggedModule,
  csharpGlobalUsingImporters,
} from "./reference-query-index.js";
import type { Binding, ScopeIndex } from "./scope.js";
import { bindingKindToSymbolKind } from "./declarations.js";
import {
  csharpNamespaceImportDirectories,
  hasNamespaceReexport,
  javaKotlinFunctionOverloadIncludes,
  javaStaticNamedImportIncludes,
  resolveExport,
  resolveImported,
} from "./navigation-resolve.js";
import {
  AMBIGUOUS_CSHARP_ALIAS_MEMBER_REASON,
  CSHARP_NAMESPACE_NAME_REASON,
  EXTERNAL_PACKAGE_SELECTOR_REASON,
  isAmbiguousResolutionReason,
  UNINDEXED_PHP_TRAIT_REASON,
  UNRESOLVED_QUALIFIED_TYPE_REASON,
} from "./ambiguous-resolution.js";
import {
  ensurePhpNamespaceSymbolIndex,
  phpNamespaceSymbolIndexFor,
  phpReferenceRoleMatchesKind,
} from "./php-namespace-symbols.js";
import {
  SymbolKind,
  type ExportEntry,
  type ImportBindingRole,
  type ModuleIndex,
  type ProjectIndex,
  type ReferenceCoverage,
  type ReferenceCoverageReason,
  type ResolutionProvenance,
  type SymbolDef,
} from "./types.js";
import type { ImportBinding } from "./import-types.js";
import { isPythonDottedImportBinding, pythonImportedModuleFiles } from "./python-dotted-imports.js";
import { ECMASCRIPT_IDENTIFIER_SOURCE, ecmaPrivateNameKey, foldPhpIdentifierCase } from "../util/identifiers.js";
import { JAVA_UNICODE_ESCAPE_BLOOM_TOKEN } from "../util/bloom-filter.js";
import { compareStrings } from "../util/strings.js";
import { isJvmLanguage } from "../util/syntax-tree.js";
import { referenceRulesFor } from "./name-lookup-policies/reference-rules.js";
import type {
  NamedNodeReferenceCollection,
  ReferenceHooks,
  SameFileParameterLabel,
  SameFileParameterLabelLookup,
  SameFileParameterLabels,
} from "./name-resolution-types.js";
import { scopeNodesFor } from "./scope-nodes.js";
import { dependencyFamilyOfLanguage } from "./dependency-recorder.js";

const EXPORT_FROM_PATTERN = new RegExp(String.raw`\bexport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*(["'])([^"']+)\2`, "gu");
const NAMESPACE_EXPORT_PATTERN = new RegExp(
  String.raw`\bexport\s*\*\s*as\s*(${ECMASCRIPT_IDENTIFIER_SOURCE})\s*from\s*(["'])([^"']+)\2`,
  "gu",
);
const EXPORT_FROM_SPECIFIER_PATTERN = new RegExp(String.raw`^(${ECMASCRIPT_IDENTIFIER_SOURCE})`, "u");

type ReexportEntry = Extract<ExportEntry, { type: "reexport" }>;

const importClosureCache = new WeakMap<ProjectIndex, Map<string, ReadonlySet<string>>>();

/** File keys reachable from `file` through resolved imports and includes, including `file`. */
function importClosure(index: ProjectIndex, file: FileId): ReadonlySet<string> {
  let byFile = importClosureCache.get(index);
  if (!byFile) {
    byFile = new Map();
    importClosureCache.set(index, byFile);
  }
  const startKey = fileIdentityKey(file);
  const cached = byFile.get(startKey);
  if (cached) return cached;
  const reached = new Set<string>([startKey]);
  const startModule = index.byFile.get(startKey);
  const pending: ModuleIndex[] = startModule ? [startModule] : [];
  while (pending.length) {
    const mod = withCsharpGlobalUsings(index, pending.pop()!);
    for (const imp of mod.imports) {
      if (typeof imp.resolved !== "string") continue;
      const key = fileIdentityKey(imp.resolved);
      if (reached.has(key)) continue;
      reached.add(key);
      const moduleEntry = index.byFile.get(key);
      if (moduleEntry) pending.push(moduleEntry);
    }
  }
  byFile.set(startKey, reached);
  return reached;
}

type ExportFromIdentifier = {
  isExportFrom: boolean;
  sourceSpecifier?: string;
  entry?: ReexportEntry;
};

type ExportFromItem = {
  start: number;
  end: number;
  sourceSpecifier?: string;
  sourceEnd?: number;
  fromSpecifier?: string;
};
type ExportFromScan = {
  items: ExportFromItem[];
  namespaces: Array<{ start: number; end: number }>;
};

const exportFromScanCache = new WeakMap<SyntaxTreeLike, ExportFromScan>();

/** Preserve the existing text scan's ranges and match order, but run it once per parsed tree. */
function exportFromScanFor(parsed: Pick<ParsedFileContext, "source" | "tree">): ExportFromScan {
  const cached = exportFromScanCache.get(parsed.tree);
  if (cached) return cached;

  const items: ExportFromItem[] = [];
  const namespaces: ExportFromScan["namespaces"] = [];
  EXPORT_FROM_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EXPORT_FROM_PATTERN.exec(parsed.source))) {
    const listText = match[1]!;
    const listOffset = match[0].indexOf(listText);
    if (listOffset < 0) continue;
    const listStart = match.index + listOffset;
    let itemOffset = 0;
    for (const item of listText.split(",")) {
      const leadingWhitespace = item.search(/\S/);
      if (leadingWhitespace >= 0) {
        const itemText = item.trim();
        const start = listStart + itemOffset + leadingWhitespace;
        const sourceSpecifier = EXPORT_FROM_SPECIFIER_PATTERN.exec(itemText)?.[1];
        items.push({
          start,
          end: start + itemText.length,
          ...(sourceSpecifier
            ? { sourceSpecifier, sourceEnd: start + sourceSpecifier.length, fromSpecifier: match[3]! }
            : {}),
        });
      }
      itemOffset += item.length + 1;
    }
  }
  NAMESPACE_EXPORT_PATTERN.lastIndex = 0;
  while ((match = NAMESPACE_EXPORT_PATTERN.exec(parsed.source))) {
    const namespace = match[1]!;
    const start = match.index + match[0].indexOf(namespace);
    namespaces.push({ start, end: start + namespace.length });
  }
  const scan = { items, namespaces };
  exportFromScanCache.set(parsed.tree, scan);
  return scan;
}

export function exportFromIdentifier(
  index: ProjectIndex,
  fileId: string,
  range: Range,
  parsed: ParsedFileContext,
): ExportFromIdentifier | null {
  if (!parsed.sup.supportsExportFromReferences) return null;
  const startIndex = range.start.index;
  if (typeof startIndex !== "number") return null;
  const moduleIndex = index.byFile.get(fileIdentityKey(fileId));
  if (!moduleIndex) return null;

  const scan = exportFromScanFor(parsed);
  for (const item of scan.items) {
    if (startIndex < item.start || startIndex >= item.end) continue;
    const { sourceSpecifier, sourceEnd, fromSpecifier } = item;
    if (!sourceSpecifier || sourceEnd === undefined || startIndex >= sourceEnd) return { isExportFrom: true };
    const matchingEntries = moduleIndex.exports.filter(
      (candidate): candidate is ReexportEntry =>
        candidate.type === "reexport" && candidate.sourceSpecifier === sourceSpecifier,
    );
    const entry =
      matchingEntries.find(
        (candidate) => candidate.moduleSpecifier === fromSpecifier || candidate.fromModule === fromSpecifier,
      ) ?? (matchingEntries.length === 1 ? matchingEntries[0] : undefined);
    return { isExportFrom: true, sourceSpecifier, ...(entry ? { entry } : {}) };
  }
  for (const namespace of scan.namespaces) {
    if (startIndex >= namespace.start && startIndex < namespace.end) return { isExportFrom: true };
  }
  return null;
}

const filteredScopeOccurrences = new WeakSet<ScopeIndex>();

export function getCachedScope(
  index: ProjectIndex,
  fileId: string,
  moduleIndex: ModuleIndex,
  parsedCtx: {
    source: string;
    sup: LanguageSupport;
    tree: SyntaxTreeLike;
  },
): ScopeIndex {
  // One builder for the shared scope cache: it reuses the module's indexed callables.
  const scopeIndex = getOrBuildScopeIndex(index, fileId, parsedCtx.source, parsedCtx.sup, moduleIndex, parsedCtx.tree);
  // Where names live in roles, a scope occurrence names only a binding of its own role.
  const roleScopedNames = !!MEMBER_LOOKUP_POLICIES[parsedCtx.sup.id]?.roleQualifiedImports;
  if (!roleScopedNames && !parsedCtx.sup.supportsExportFromReferences) return scopeIndex;
  if (filteredScopeOccurrences.has(scopeIndex)) return scopeIndex;
  filteredScopeOccurrences.add(scopeIndex);
  const keepOccurrence = (binding: Binding, occurrence: Range): boolean => {
    if (exportFromIdentifier(index, fileId, occurrence, parsedCtx)?.isExportFrom) return false;
    if (!roleScopedNames || !binding.def || occurrence.start.index === binding.def.start.index) return true;
    const kind = bindingKindToSymbolKind(binding.kind);
    if (kind === SymbolKind.Variable) return true;
    const start = occurrence.start.index;
    if (start === undefined) return true;
    const node = parsedCtx.tree.rootNode.descendantForIndex(start, start);
    return phpReferenceRoleMatchesKind(node, kind);
  };
  for (const binding of scopeIndex.all) {
    binding.occurrences = binding.occurrences.filter((occurrence) => keepOccurrence(binding, occurrence));
  }
  return scopeIndex;
}
/**
 * The authoritative PHP spellings of a definition: `Namespace\Name`, or the bare `Name` for a
 * global-namespace declaration. These are the names a reference must resolve to, so they keep
 * the declaration's own case. A global-namespace declaration is still addressable by its bare
 * name and by the fully-qualified `\Name` spelling, so the global-name scan must run for it;
 * returning `[]` here left a global PHP symbol on the importer-narrowed path, which never scans
 * a consumer that has no `use` statement.
 */
async function readPhpDefinitionNames(index: ProjectIndex, definitionFile: string, def: SymbolDef): Promise<string[]> {
  try {
    const definitionParsed = await ensureParsedContextForIndex(index, definitionFile);
    // Only a file whose language qualifies class names by namespace declares the namespace read here.
    if (!MEMBER_LOOKUP_POLICIES[definitionParsed.sup.id]?.namespaceClassNames) {
      return [];
    }
    const phpNamespace = readPhpNamespaceFromRange(definitionParsed.tree, definitionParsed.source, def.range);
    return [phpNamespace ? `${phpNamespace}\\${def.localName}` : def.localName];
  } catch (error) {
    rethrowStaleQuerySource(error);
    return [];
  }
}

export async function buildPhpQualifiedNames(
  index: ProjectIndex,
  definitionFile: string,
  def: SymbolDef,
): Promise<string[]> {
  // Keep one canonical spelling. Case-variant consumers are admitted during the single AST
  // walk by comparePhpReferenceNames; extra folded probes would multiply whole-file scans.
  return readPhpDefinitionNames(index, definitionFile, def);
}

const phpCanonicalNamesCache = new WeakMap<ProjectIndex, Map<string, string[]>>();
const phpNameEquivalenceGaps = new WeakMap<ProjectIndex, Set<string>>();
/** Definitions a use in a class with an unindexed trait may name: an unindexed trait may declare the same name. */
const phpUnindexedTraitGaps = new WeakMap<ProjectIndex, Set<string>>();

/**
 * Whether the definition's language composes owners (traits) into a class body, where an unindexed one may declare
 * any member.
 */
function definitionComposesOwners(index: ProjectIndex, def: SymbolDef): boolean {
  const support = supportForFileWithoutHeaderSample(def.file, index.languageExtensions);
  return !!support && !!MEMBER_LOOKUP_POLICIES[support.id]?.ownerResolution?.composedOwnerType;
}

function markPhpUnindexedTraitGap(index: ProjectIndex, def: SymbolDef): void {
  let gaps = phpUnindexedTraitGaps.get(index);
  if (!gaps) {
    gaps = new Set();
    phpUnindexedTraitGaps.set(index, gaps);
  }
  gaps.add(definitionIdentityKey(def));
}

async function phpCanonicalDefinitionNames(index: ProjectIndex, def: SymbolDef): Promise<string[]> {
  let perIndex = phpCanonicalNamesCache.get(index);
  if (!perIndex) {
    perIndex = new Map();
    phpCanonicalNamesCache.set(index, perIndex);
  }
  const key = definitionIdentityKey(def);
  const cached = perIndex.get(key);
  if (cached) return cached;
  const indexed = phpNamespaceSymbolIndexFor(index)?.canonicalByDefinition.get(key);
  if (indexed) {
    perIndex.set(key, [indexed]);
    return [indexed];
  }
  const canonicalNames = (await readPhpDefinitionNames(index, def.file, def)).map((name) => name.replace(/^\\+/, ""));
  perIndex.set(key, canonicalNames);
  return canonicalNames;
}

export function markNameEquivalenceGap(index: ProjectIndex, def: SymbolDef): void {
  markPhpNameEquivalenceGap(index, def);
}

function markPhpNameEquivalenceGap(index: ProjectIndex, def: SymbolDef): void {
  let gaps = phpNameEquivalenceGaps.get(index);
  if (!gaps) {
    gaps = new Set();
    phpNameEquivalenceGaps.set(index, gaps);
  }
  gaps.add(definitionIdentityKey(def));
}

const PHP_OWN_RECEIVER_KEYWORDS = new Set(["$this", "self", "static"]);

const PHP_TYPE_CONTAINER_TYPES = new Set([
  "class_declaration",
  "interface_declaration",
  "trait_declaration",
  "enum_declaration",
]);

async function phpOwnerInfo(
  index: ProjectIndex,
  def: SymbolDef,
): Promise<{ owner: SymbolDef; containerStart: number; containerEnd: number } | null> {
  const module = index.byFile.get(fileIdentityKey(def.file));
  if (!module) return null;
  const parsed = await ensureParsedContextForIndex(index, def.file);
  const start = def.range.start;
  const position = toTreeSitterPosition(start);
  let current: SyntaxNodeLike | null = parsed.tree.rootNode.descendantForPosition(position, position);
  while (current) {
    if (PHP_TYPE_CONTAINER_TYPES.has(current.type)) {
      const nameNode = current.childForFieldName("name");
      const className = nameNode ? sliceText(nameNode, parsed.source) : null;
      if (!className) return null;
      const owner =
        module.locals.find(
          (local) =>
            local.localName === className &&
            local.range.start.index === nameNode?.startIndex &&
            (local.kind === SymbolKind.Class ||
              local.kind === SymbolKind.Interface ||
              local.kind === SymbolKind.TypeAlias),
        ) ?? null;
      if (!owner) return null;
      return { owner, containerStart: current.startIndex, containerEnd: current.endIndex };
    }
    current = current.parent;
  }
  return null;
}

function phpMemberAccessProperty(
  node: SyntaxNodeLike,
  parsed: ParsedFileContext,
): { object: SyntaxNodeLike; property: SyntaxNodeLike; parent: SyntaxNodeLike } | null {
  const parent = node.parent;
  if (!parent || !isMemberAccessNode(parsed.sup, parent)) return null;
  const parts = getMemberAccessParts(parsed.sup, parent);
  if (!parts.property || !parts.object) return null;
  const isProperty =
    parts.property === node ||
    (parts.property.id !== undefined && parts.property.id === node.id) ||
    (parts.property.startIndex === node.startIndex && parts.property.endIndex === node.endIndex);
  if (!isProperty) return null;
  if (parts.object.startIndex === parts.property.startIndex) return null;
  return { object: parts.object, property: parts.property, parent };
}

async function phpCaseInsensitiveReceiverMemberMatch(
  index: ProjectIndex,
  fileId: string,
  node: SyntaxNodeLike,
  parsed: ParsedFileContext,
  expectedDef: SymbolDef,
): Promise<"matched" | "unverified" | "skip"> {
  const access = phpMemberAccessProperty(node, parsed);
  if (!access) return "skip";
  const propertyText = sliceText(access.property, parsed.source);
  const comparison = comparePhpReferenceNames(propertyText, expectedDef.localName, {
    symbolKind: expectedDef.kind,
  });
  if (comparison !== "equivalent") return "skip";
  const exactSpelling = propertyText === expectedDef.localName;
  const ownerInfo = await phpOwnerInfo(index, expectedDef);
  if (!ownerInfo) return exactSpelling ? "skip" : "unverified";
  const owner = ownerInfo.owner;

  const receiverName = sliceText(access.object, parsed.source);
  if (PHP_OWN_RECEIVER_KEYWORDS.has(receiverName)) {
    if (
      fileIdentityKey(fileId) === fileIdentityKey(expectedDef.file) &&
      node.startIndex >= ownerInfo.containerStart &&
      node.startIndex <= ownerInfo.containerEnd
    ) {
      return "matched";
    }
    return exactSpelling ? "skip" : "unverified";
  }
  if (isKeywordReceiver(parsed.sup.id, receiverName)) {
    return exactSpelling ? "skip" : "unverified";
  }

  const module = index.byFile.get(fileIdentityKey(fileId));
  const constructor = receiverConstructorExpression(
    access.object,
    parsed.source,
    parsed.sup,
    { policy: MEMBER_LOOKUP_POLICIES[parsed.sup.id], access: MEMBER_ACCESS_ROWS[parsed.sup.id] },
    module && (() => getCachedScope(index, fileId, module, parsed)),
  );
  const typeNode = constructor ?? (access.parent.type === "scoped_call_expression" ? access.object : null);
  if (!typeNode) return exactSpelling ? "skip" : "unverified";

  const ownerNames = await phpCanonicalDefinitionNames(index, owner);
  const imports = module?.imports;
  const typeNames = canonicalPhpReferenceNames(
    sliceText(typeNode, parsed.source),
    parsed.source,
    parsed.tree,
    typeNode,
    {
      ...(imports ? { imports } : {}),
      role: "class",
    },
  );
  const matchesOwner = typeNames.some((typeName) =>
    ownerNames.some(
      (ownerName) => comparePhpReferenceNames(typeName, ownerName, { symbolKind: SymbolKind.Class }) === "equivalent",
    ),
  );
  if (matchesOwner) return "matched";
  return "skip";
}

function matchesPhpFallbackDefinition(
  node: SyntaxNodeLike,
  parsed: ParsedFileContext,
  expectedDef: SymbolDef,
): boolean {
  if (expectedDef.isMember) return false;
  const parent = node.parent;
  if (parent && isMemberAccessNode(parsed.sup, parent)) {
    const property = getMemberAccessParts(parsed.sup, parent).property;
    if (
      property &&
      (property === node ||
        (property.id !== undefined && property.id === node.id) ||
        (property.startIndex === node.startIndex && property.endIndex === node.endIndex))
    ) {
      return false;
    }
  }

  const referenceKind = inferPhpQualifiedReferenceImportType(node);

  if (expectedDef.kind === SymbolKind.Function) return referenceKind === "function";
  if (
    expectedDef.kind === SymbolKind.Class ||
    expectedDef.kind === SymbolKind.Interface ||
    expectedDef.kind === SymbolKind.TypeAlias
  ) {
    return referenceKind === "class";
  }
  return false;
}

const NO_IDENTIFIER_NODES: readonly SyntaxNodeLike[] = [];

/** Check only the existing identifier candidates for this parameter's name, never the caller's lexical binding. */
export async function collectSameFileParameterLabels(
  index: ProjectIndex,
  file: FileId,
  parsed: ParsedFileContext,
  definitionName: SyntaxNodeLike,
  binding: Binding | undefined,
  policy: SameFileParameterLabels,
  lookup: SameFileParameterLabelLookup,
  addReference: (range: Range) => void,
  limitReached: () => boolean,
): Promise<boolean> {
  const reboundParameter = binding && policy.reboundParameter?.(binding);
  const parameter = reboundParameter ?? definitionName;
  const owner = policy.ownerOfParameter(parameter);
  if (!owner) return false;
  const isLabel = scopeNodesFor(parsed.sup.id).nonLexicalUse;
  const name = parsed.sup.normalizeIdentifier(parameter.text);
  let pending: Array<{ label: SyntaxNodeLike; call: SameFileParameterLabel }> | undefined;
  visitNamedNodeSpellings(index, file, parsed, name, undefined, (label) => {
    if (!isLabel?.(label)) return;
    const call = policy.callAt(label, parsed);
    if (call?.couldName(owner)) (pending ??= []).push({ label, call });
  });
  // A merged rebinding exposes a rename through the later declaration. This same-file search cannot
  // prove all callers' keyword arguments, so even a proven recursive label does not make it safe.
  let unproven = reboundParameter !== undefined && binding?.kind === "param";
  for (const { label, call } of pending ?? []) {
    if (limitReached()) break;
    const target = await call.select(lookup);
    if (target === null) unproven = true;
    if (target?.startIndex !== parameter.startIndex) continue;
    addReference(toRange(label));
    // An unmerged reassignment's scope occurrences can omit the formal declaration.
    if (reboundParameter) unproven = true;
  }
  return unproven;
}

/** Build a repeated lookup's table during its candidate walk, without another pass over the requested bucket. */
export function visitNamedNodeSpellings(
  index: ProjectIndex,
  file: string,
  parsed: ParsedFileContext,
  probeName: string,
  alternateNames: ReadonlySet<string> | undefined,
  visit: (node: SyntaxNodeLike) => void,
  includeStructuralLiterals = false,
  proofTokens?: "member" | "nonmember",
): void {
  const { sup, tree, source } = parsed;
  const { additionalName, literalPropertyNameTypes, occurrenceNameNode, occurrenceTokenTypes, unprovenPropertyKey } =
    referenceRulesFor(sup.id);
  const structuralLiterals = includeStructuralLiterals && !!literalPropertyNameTypes;
  // A reference table can omit unrelated member declarations, but a member proof must still see them.
  const needsMemberDeclarations = proofTokens === "member" && !!sup.isDeclarationSpelling;
  const rewritesIdentifiers = !!sup.referenceSpelling && !sup.supportsExportFromReferences && !occurrenceNameNode;
  const raw = proofTokens && (needsMemberDeclarations || rewritesIdentifiers || !!occurrenceTokenTypes);
  const cached = raw ? false : identifierSpellingsForIndex(index, file, parsed, structuralLiterals);
  if (cached && cached !== "estimate") {
    let candidates = cached.get(probeName) ?? NO_IDENTIFIER_NODES;
    if (alternateNames) {
      let combined: SyntaxNodeLike[] | undefined;
      for (const name of alternateNames) {
        if (name === probeName) continue;
        const alternate = cached.get(name);
        if (!alternate?.length) continue;
        combined ??= [...candidates];
        combined.push(...alternate);
      }
      // Multiple use-site spellings still follow the source walk's order.
      if (combined) candidates = combined.sort((left, right) => left.startIndex - right.startIndex);
    }
    for (const node of candidates) {
      if (!proofTokens || !literalPropertyNameTypes?.[node.type]) visit(node);
    }
    return;
  }
  const identifierTypes = new Set<string>([
    ...sup.nodeTypes.identifier,
    ...(sup.nodeTypes.propertyIdentifier ?? []),
    ...(sup.nodeTypes.shorthandPropertyIdentifier ?? []),
    ...(proofTokens ? (occurrenceTokenTypes ?? []) : []),
    "constant",
    "type_identifier",
    "field_identifier",
  ]);
  if (raw) {
    const walk = (node: SyntaxNodeLike): void => {
      if (identifierTypes.has(node.type) && sup.normalizeIdentifier(node.text) === probeName) {
        visit(node);
        return;
      }
      for (const child of node.namedChildren) walk(child);
    };
    walk(tree.rootNode);
    return;
  }
  const names = cached === undefined ? new Map<string, SyntaxNodeLike[]>() : undefined;
  const estimateTable = cached === "estimate";
  // Table/LRU metadata, occurrence-array growth slack, and each name's Map/string/array headers.
  let bytes = 192;
  const record = (name: string, node: SyntaxNodeLike): void => {
    if (names) {
      bytes += 24;
      const nodes = names.get(name);
      if (nodes) nodes.push(node);
      else {
        names.set(name, [node]);
        bytes += 120 + name.length * 2;
      }
    } else if (estimateTable) {
      // An allocation-free upper bound: every occurrence could introduce a distinct spelling.
      bytes += 144 + name.length * 2;
    }
    if ((name === probeName || alternateNames?.has(name)) && (!proofTokens || identifierTypes.has(node.type)))
      visit(node);
  };
  const walk = (node: SyntaxNodeLike): void => {
    const type = node.type;
    const literalKey =
      literalPropertyNameTypes?.[type] && unprovenPropertyKey?.(node, structuralLiterals) !== undefined;
    const identifier = (identifierTypes.has(type) || literalKey) && !sup.isDeclarationSpelling?.(node);
    const spelling = identifier ? sliceText(node, source) : additionalName?.(node);
    if (spelling !== undefined) {
      const normalizedName = sup.normalizeIdentifier(spelling);
      const name = sup.referenceSpelling
        ? sup.referenceSpelling(normalizedName, node, identifierTypes, record)
        : normalizedName;
      if (name !== null) record(name, node);
    }
    for (const child of node.namedChildren) walk(child);
  };
  walk(tree.rootNode);
  if (names || estimateTable) retainIdentifierSpellingsForIndex(index, file, parsed, names, bytes, structuralLiterals);
}

async function collectNamedNodeReferences(
  index: ProjectIndex,
  fileId: string,
  symbolName: string,
  symbolKind?: string,
  candidateFilter?: ParameterReferenceScanFilter,
  candidateCallName?: string,
  candidateCallDigest?: Buffer,
  declaredProperty = false,
  structuralProperty = false,
  includeImportTokens = false,
): Promise<NamedNodeReferenceCollection | null> {
  try {
    const fileKey = fileIdentityKey(fileId);
    const moduleIndex = index.byFile.get(fileKey);
    // Receiver and named-argument scans also reach candidates outside the import loop. A known
    // projection failure must not reread the file before coverage records the incomplete scan.
    if (moduleIndex?.syntaxTreeUnavailableReason) {
      assertIndexedOversizedSourceCurrent(index, fileId);
      return null;
    }
    const filter = moduleIndex && !moduleIndex.parseErrorRanges?.length ? candidateFilter : undefined;
    if (filter && candidateCallDigest) {
      const bloom = index.bloomFilters?.get(fileKey);
      if (bloom && !bloom.mightContainDigest(candidateCallDigest)) {
        const marker = filter.unprobeableNameMarker;
        if (!marker || !bloom.mightContain(marker)) return null;
      }
    }
    if (filter?.mayContain) {
      const source = readQuerySourceForIndexSync(index, fileId);
      if (source !== null && !filter.mayContain(source, symbolName, candidateCallName)) return null;
    }
    const parsed = await ensureParsedContextForIndex(index, fileId);
    const referenceRules = referenceRulesFor(parsed.sup.id);
    const candidateName = referenceRules.candidateName;
    const createVisitor = referenceRules.namedNodeVisitor;
    const privateName = isJsTsLanguage(parsed.sup.id) && symbolName.startsWith("#");
    let canonicalSymbolName = parsed.sup.normalizeIdentifier(symbolName);
    if (privateName) canonicalSymbolName = ecmaPrivateNameKey(symbolName);
    else if (candidateName) {
      canonicalSymbolName = parsed.sup.normalizeIdentifier(candidateName(symbolName));
    } else if (parsed.sup.useSiteMemberName) {
      canonicalSymbolName = parsed.sup.useSiteMemberName(canonicalSymbolName);
    }
    const probeName = parsed.sup.referenceSpelling?.(canonicalSymbolName) ?? canonicalSymbolName;
    const alternateNames =
      !createVisitor && parsed.sup.alternateUseNames
        ? new Set(parsed.sup.alternateUseNames(symbolName).map((name) => parsed.sup.normalizeIdentifier(name)))
        : undefined;
    const matched: NamedNodeReferenceCollection["matched"] = [];
    const collection = { matched, parsed, nameEquivalenceUnavailable: false };
    const importDeclarationKeys = importBindingDeclarationRangeKeys(moduleIndex);
    const visit = createVisitor
      ? createVisitor(
          parsed,
          canonicalSymbolName,
          symbolKind,
          filter,
          importDeclarationKeys,
          collection,
          rangeIdentityKey,
        )
      : (node: SyntaxNodeLike): void => {
          if (filter && !filter.includes(node)) return;
          if (!declaredProperty && referenceRules.literalPropertyNameTypes?.[node.type]) return;
          const range = parsed.sup.referenceRange ? parsed.sup.referenceRange(node) : toRange(node);
          if (includeImportTokens || !importDeclarationKeys.has(rangeIdentityKey(range))) matched.push({ range, node });
        };
    visitNamedNodeSpellings(index, fileId, parsed, probeName, alternateNames, visit, structuralProperty);
    return collection;
  } catch (error) {
    rethrowStaleQuerySource(error);
    return null;
  }
}

/** The last segment of a qualified constant read (`\App\LIMIT`): goto resolves that name, not the path before it. */
function phpQualifiedConstantProbe(node: SyntaxNodeLike): Range["start"] | null {
  if (!isPhpQualifiedReferenceNode(node) || inferPhpQualifiedReferenceImportType(node)) return null;
  const last = node.namedChildren.at(-1);
  return last && isPhpConstantRead(last) ? toRange(last).start : null;
}

export type VerifiedNamedNodeReference = {
  range: Range;
  provenance?: ResolutionProvenance;
  via?: { reexport: true };
};
type ReferenceDefinitionResolver = (
  params: { file: string; line: number; column: number },
  parsed: ParsedFileContext,
) => Promise<{ status: string; definition?: SymbolDef; provenance?: ResolutionProvenance; reason?: string }>;

/** Coverage that stops at an occurrence of the name whose meaning is not proven. */
function unaccountedAt(file: FileId, range: Range): ReferenceCoverage {
  const reasons: ReferenceCoverage["reasons"] = ["unaccounted_occurrence"];
  return { scope: "indexed_candidates", state: "partial", reasons, unaccountedOccurrence: { file, range } };
}

/** What calls write for the callable `owner`: its name, and that of its type when it is a constructor. */
export function labelledCallNames(owner: SyntaxNodeLike | null | undefined): string[] {
  if (!owner) return [];
  const name = owner.childForFieldName("name")?.text ?? "init";
  if (!/^(?:__init__|__construct|initialize|init)$/.test(name)) return [name];
  let type = owner.parent;
  while (type && !type.childForFieldName("name")) type = type.parent;
  return [name, type?.childForFieldName("name")?.text ?? name];
}

/** The name before the argument list that holds `label`: `area` in `area(width=2)`, `Box` in `Box.new(width: 2)`. */
function calledName(label: SyntaxNodeLike, source: string): string | undefined {
  let list = label.parent;
  while (list && !/argument(?:s|_list)$/.test(list.type)) list = list.parent;
  const before = list ? source.slice(Math.max(0, list.startIndex - 200), list.startIndex) : "";
  return /([\p{ID_Continue}$]+)(?:\.new)?\s*$/u.exec(before)?.[1];
}

/**
 * Check indexed spellings, not just the files reached by the reference finder. This never collects references. A label
 * counts in a call of one of `callNames` (`area(width=2)`), and a string only for a rename, which does not edit it.
 */
export async function findUnprovenNamedOccurrenceFile(
  index: ProjectIndex,
  definition: SymbolDef,
  origin: ParsedFileContext,
  definitionName: SyntaxNodeLike,
  importers: readonly FileId[],
  hasReference: (file: FileId, range: Range) => boolean,
  inFamily: (definition: SymbolDef) => boolean,
  resolveDefinition: ReferenceDefinitionResolver,
  callNames: readonly string[],
  onlyLabels: boolean,
  checksStrings: boolean,
): Promise<ReferenceCoverage | undefined> {
  const family = dependencyFamilyOfLanguage(origin.sup.id);
  const names = [definition.localName];
  const originKey = fileIdentityKey(definition.file);
  const originModule = index.byFile.get(originKey);
  const fileLocal =
    !definition.isMember &&
    originModule &&
    referenceRulesFor(origin.sup.id).occurrenceFileLocal?.(definitionName, origin, originModule);
  let reaching: ReadonlySet<string> | undefined;
  // Whether a file can see the definition. An object can bring its members through modules that never name them.
  const reaches = (key: string): boolean => {
    reaching ??= definition.isMember
      ? reverseReachableModules(index, [definition.file], { throughImports: true }).keys
      : new Set([originKey, ...importers.map(fileIdentityKey)]);
    return reaching.has(key);
  };
  for (const { file, key, support, module } of referenceModuleTable(index).entries) {
    if (!support) continue;
    const hidesUses = support.unreadScriptFamily === family;
    if (!hidesUses && dependencyFamilyOfLanguage(support.id) !== family) continue;
    if (hidesUses && !module.imports.length) continue;
    const filter = index.bloomFilters?.get(key);
    if (!bloomFilterMayContainName(filter, support, names)) continue;
    const use = detectSFCFramework(file) && reaches(key) && (await findTemplateUse(index, file, definition.localName));
    if (use) return unaccountedAt(file, use);
    const readsLabels = onlyLabels || (!!fileLocal && key !== originKey);
    if (readsLabels && !checksStrings && !bloomFilterMayContainName(filter, support, callNames.slice(-1))) continue;
    if (hidesUses) {
      if (!reaches(key)) continue;
      return {
        scope: "indexed_candidates",
        state: "partial",
        reasons: ["strategy_unavailable"],
        affectedFiles: [file],
      };
    }
    try {
      const parsed = key === originKey ? origin : await ensureParsedContextForIndex(index, file);
      const { sup } = parsed;
      const policy = referenceRulesFor(sup.id);
      const name = sup.normalizeIdentifier(definition.localName);
      let pending: SyntaxNodeLike[] | undefined;
      const probe = policy.occurrenceNameNode ? (sup.referenceSpelling?.(name) ?? name) : name;
      visitNamedNodeSpellings(
        index,
        file,
        parsed,
        probe,
        undefined,
        (candidate) => {
          const node = policy.occurrenceNameNode ? policy.occurrenceNameNode(candidate) : candidate;
          if (!node || sup.normalizeIdentifier(node.text) !== name) return;
          const range = sup.referenceRange?.(node) ?? toRange(node);
          if (!hasReference(file, range)) (pending ??= []).push(node);
        },
        false,
        definition.isMember ? "member" : "nonmember",
      );
      for (const node of pending ?? []) {
        const role = policy.occurrenceRole?.(node, definition, definitionName, key === originKey);
        const isPassed = !!role && callNames.includes(calledName(node, parsed.source) ?? "");
        if (role === "other" || ((readsLabels || role === "label") && !isPassed)) continue;
        const range = toRange(node);
        const { shorthandPropertyIdentifier, shorthandPropertyParent } = sup.nodeTypes;
        const otherRole =
          role === "multiple" ||
          (!!definition.isMember &&
            (shorthandPropertyIdentifier?.includes(node.type) ||
              (!!shorthandPropertyParent && node.parent?.type === shorthandPropertyParent))) ||
          sup.siteCallsMemberPair?.(node);
        const parent = node.parent;
        if (!otherRole && policy.occurrenceLocalSelector && parent && isMemberAccessNode(sup, parent)) {
          const { object, property } = getMemberAccessParts(sup, parent);
          if (
            object &&
            property?.id === node.id &&
            freeFunctionMemberSiteIsProvenNonReference(index, file, parsed, object, definition)
          )
            continue;
        }
        const { line, column } = range.start;
        const result = await resolveDefinition({ file, line, column }, parsed);
        // A receiver type that is only inferred does not prove that the token names the other declaration.
        const otherDeclaration =
          result.status === "ok" &&
          !!result.definition &&
          result.provenance?.confidence !== "low" &&
          !inFamily(result.definition);
        if (!otherRole && otherDeclaration) continue;
        if (!otherRole && result.reason === CSHARP_NAMESPACE_NAME_REASON) continue;
        return unaccountedAt(file, range);
      }
      const strings = checksStrings ? stringsNaming(parsed, definition.localName) : [];
      const string = strings.map((node) => toRange(node)).find((range) => !hasReference(file, range));
      if (string) return unaccountedAt(file, string);
    } catch (error) {
      // The reference finder did not need this file, so a file that is gone or changed only leaves the list unproven.
      if (!isQuerySourceUnavailable(error)) throw error;
      return { scope: "indexed_candidates", state: "partial", reasons: ["parser_degraded"], affectedFiles: [file] };
    }
  }
}

function scopedTypeSpellingNode(node: SyntaxNodeLike): SyntaxNodeLike {
  const parent = node.parent;
  if (parent?.type === "template_type" && parent.childForFieldName("name")?.id === node.id) return parent;
  return node;
}

function qualifiedTypePathEndsWith(
  path: SyntaxNodeLike,
  pathType: string,
  parsed: ParsedFileContext,
  name: string,
): boolean {
  let terminal = path.childForFieldName("name");
  while (terminal?.type === pathType) terminal = terminal.childForFieldName("name");
  if (terminal?.type === "template_type") terminal = terminal.childForFieldName("name");
  return !!terminal && parsed.sup.normalizeIdentifier(sliceText(terminal, parsed.source)) === name;
}

function outerQualifiedTypePath(path: SyntaxNodeLike, pathType: string): SyntaxNodeLike {
  while (path.parent?.type === pathType) path = path.parent;
  return path;
}

/** True when `range` is the property of a member-access expression, not a bare call. */
export function isMemberAccessPropertyRange(parsed: ParsedFileContext, range: Range): boolean {
  const startIndex = range.start.index;
  const node =
    startIndex !== undefined
      ? parsed.tree.rootNode.descendantForIndex(startIndex, range.end.index ?? startIndex)
      : parsed.tree.rootNode.descendantForPosition(
          toTreeSitterPosition(range.start),
          toTreeSitterPosition(range.start),
        );
  const parent = node.parent;
  if (!parent || !isMemberAccessNode(parsed.sup, parent)) return false;
  const property = getMemberAccessParts(parsed.sup, parent).property;
  return !!property && node.startIndex >= property.startIndex && node.endIndex <= property.endIndex;
}

/**
 * A member call on a local, parameter, field, or `this`/`self` cannot name a free function
 * in a language whose member syntax never calls one. A missing receiver, or a module or
 * namespace binding (`util.helper()`, `mod.thing()`), stays unproven.
 */
function freeFunctionMemberSiteIsProvenNonReference(
  index: ProjectIndex,
  fileId: FileId,
  parsed: ParsedFileContext,
  objectNode: SyntaxNodeLike,
  expectedDef: SymbolDef,
): boolean {
  if (expectedDef.isMember || expectedDef.kind !== SymbolKind.Function) return false;
  if (memberSyntaxNamesFreeFunction(parsed.sup.id)) return false;
  const receiverText = sliceText(objectNode, parsed.source).trim();
  if (isKeywordReceiver(parsed.sup.id, receiverText)) return true;
  if (!isReceiverNameNode(parsed.sup, objectNode.type)) return false;
  const mod = index.byFile.get(fileIdentityKey(fileId));
  if (!mod) return false;
  const binding = findClosestScopeBinding(
    getCachedScope(index, fileId, mod, parsed),
    receiverText,
    objectNode,
    parsed.sup,
  );
  return binding?.kind === "local" || binding?.kind === "param";
}

async function receiverProofUnavailable(
  index: ProjectIndex,
  fileId: FileId,
  parsed: ParsedFileContext,
  range: Range,
  expectedDef: SymbolDef,
  expectedNameNode: SyntaxNodeLike,
  methodMayReference: boolean | undefined,
  receiverMemberDefinition: boolean,
): Promise<boolean> {
  const syntax = { policy: MEMBER_LOOKUP_POLICIES[parsed.sup.id], access: MEMBER_ACCESS_ROWS[parsed.sup.id] };
  const position = {
    row: range.start.line - 1,
    column: range.start.column - 1,
  };
  const nameNode = parsed.tree.rootNode.descendantForPosition(position, position);
  let current: SyntaxNodeLike | null = nameNode.parent;
  while (current) {
    if (isMemberAccessNode(parsed.sup, current)) {
      const { object, property } = getMemberAccessParts(parsed.sup, current);
      if (!object || !property || property.startIndex !== range.start.index) return false;
      const mod = index.byFile.get(fileIdentityKey(fileId));
      if (!mod) return true;
      const getScope = (): ScopeIndex => getCachedScope(index, fileId, mod, parsed);
      const receiver = classifyReceiver(
        parsed.sup,
        syntax,
        object,
        parsed.source,
        null,
        current.startIndex,
        current,
        (callee) => !!findClosestScopeBinding(getScope(), sliceText(callee, parsed.source), callee, parsed.sup),
        undefined,
        getScope,
      );
      // A recognized method is not a free function just because its indexed definition lacks isMember.
      if (receiverMemberDefinition && receiver.kind === "unknown" && receiver.shadowedTypeEvidence) return true;
      if (syntax.policy?.receiverResolution?.access?.traitPropertyAccessType && receiver.kind === "own-type") {
        const mayUseProperty = await phpTraitPropertyMayUseDefinition(
          index,
          fileId,
          current,
          sliceText(property, parsed.source),
          expectedDef,
        );
        if (mayUseProperty) return true;
      }
      // A recognized shape is not proof. Exclude it only when the type is a resolved
      // member-declaring definition, every supertype resolves, and none declare this member.
      const writtenType = syntax.policy?.receiverResolution?.syntax?.writtenType;
      if (
        !syntax.policy?.receiverResolution?.syntax?.receiverOmissionsUnproven &&
        !(writtenType && receiver.kind === "declared-return") &&
        (receiver.kind !== "unknown" || writtenType) &&
        (await provenClassifiedReceiverOmitsMember(
          index,
          fileId,
          parsed,
          current,
          object,
          sliceText(property, parsed.source),
          expectedDef,
          expectedNameNode,
          resolveJvmTypeName,
          resolvePositionedName,
        ))
      ) {
        return false;
      }
      return (
        methodMayReference || !freeFunctionMemberSiteIsProvenNonReference(index, fileId, parsed, object, expectedDef)
      );
    }
    current = current.parent;
  }
  return false;
}

function isPlainObject(node: SyntaxNodeLike | null): boolean {
  return node?.type === "object" && !node.namedChildren.some((child) => child.type === "spread_element");
}

/** Reuse positioned receiver and hierarchy proofs only to exclude another owner, never to add a key edit. */
async function propertyKeyNamesOtherType(
  index: ProjectIndex,
  fileId: string,
  parsed: ParsedFileContext,
  key: PropertyKeyReceiver,
  target: { file: string; containerStart: number },
  resolveDefinition: ReferenceDefinitionResolver,
): Promise<boolean> {
  if (isPlainObject(key.node)) return true;
  const module = index.byFile.get(fileIdentityKey(fileId));
  if (!module) return false;
  const { sup, source } = parsed;
  const getScope = () => getCachedScope(index, fileId, module, parsed);
  const bindingAt = (node: SyntaxNodeLike) => findClosestScopeBinding(getScope(), node.text, node, sup);
  let name: SyntaxNodeLike | null = key.node;
  if (!key.typeOnly) {
    const proof = classifyReceiver(
      sup,
      { policy: MEMBER_LOOKUP_POLICIES[sup.id], access: MEMBER_ACCESS_ROWS[sup.id], skipDeclaredReturn: true },
      key.node,
      source,
      null,
      key.context.startIndex,
      key.context,
      (callee) => !!bindingAt(callee),
      undefined,
      getScope,
    );
    if (proof.kind === "named-type") name = proof.typeNode;
    else if (proof.kind === "own-type" || proof.kind === "supertype") {
      name = nearestMemberContainer(key.node)?.childForFieldName("name") ?? null;
    } else if (proof.kind === "unknown" && isReceiverNameNode(sup, key.node.type)) {
      // Destructuring can obscure a prior receiver in the syntax walk. Use only the closest
      // positioned binding's written type, never another declaration with the same spelling.
      const declaration = bindingAt(key.node)?.node?.parent;
      if (!declaration?.childForFieldName("type")) {
        return declaration?.parent?.child(0)?.type === "const" && isPlainObject(declaration.childForFieldName("value"));
      }
      name = declaredTypeNameNode(declaration, sup, MEMBER_ACCESS_ROWS[sup.id]);
    } else return false;
  }
  if (name?.type === "type_annotation") name = name.namedChildren.find((child) => child.type !== "comment") ?? null;
  if (name?.type === "object_type") return true;
  if (name?.type === "generic_type") name = name.childForFieldName("name");
  if (!name || !isReceiverNameNode(sup, name.type)) return false;
  const at = name.startPosition;
  const result = await resolveDefinition({ file: fileId, line: at.row + 1, column: at.column + 1 }, parsed);
  const receiver = result.status === "ok" ? result.definition : undefined;
  if (!receiver) {
    return (
      sup.normalizeIdentifier(name.text) === "Record" &&
      name.parent?.childForFieldName("type_arguments")?.namedChildren[0]?.child(0)?.type === "string" &&
      !bindingAt(name)
    );
  }
  if (receiver.kind === SymbolKind.Class && !receiver.typeParameter) {
    return (await memberLookupDeps.declarationReaches(index, receiver, target)) === "no";
  }
  if (name.parent?.type === "generic_type") return false;
  if (receiver.kind !== SymbolKind.Interface && receiver.kind !== SymbolKind.TypeAlias) return false;
  const context = receiver.file === fileId ? parsed : await ensureParsedContextForIndex(index, receiver.file);
  const declaration = memberLookupDeps.nameNodeForDef(context, receiver)?.parent;
  if (!declaration || declaration.childForFieldName("type_parameters")) return false;
  if (declaration.type === "interface_declaration") {
    return !declaration.namedChildren.some((child) => child.type === "extends_type_clause");
  }
  return (
    declaration.type === "type_alias_declaration" && declaration.childForFieldName("value")?.type === "object_type"
  );
}

export async function collectVerifiedNamedNodeReferences(
  index: ProjectIndex,
  fileId: string,
  symbolName: string,
  expectedDef: SymbolDef,
  expectedNameNode: SyntaxNodeLike,
  resolveDefinition: ReferenceDefinitionResolver,
  maxVerified?: number,
  includeReference?: (reference: VerifiedNamedNodeReference) => boolean,
  onReceiverProofUnavailable?: (file: FileId) => void,
  equivalentDefinitions: readonly SymbolDef[] = [],
  candidateFilter?: ParameterReferenceScanFilter,
  candidateCallName?: string,
  candidateCallDigest?: Buffer,
  occurrences?: Map<string, "bound" | "unresolved">,
  receiverMemberDefinition = false,
  propertyOwner?: SyntaxNodeLike,
  requireOccurrenceProof = false,
): Promise<VerifiedNamedNodeReference[]> {
  const structuralProperty = !!propertyOwner && !!expectedDef.structuralProperty;
  const collected = await collectNamedNodeReferences(
    index,
    fileId,
    symbolName,
    expectedDef.kind,
    candidateFilter,
    candidateCallName,
    candidateCallDigest,
    !!propertyOwner,
    structuralProperty,
  );
  if (!collected) return [];
  const { matched, parsed, nameEquivalenceUnavailable } = collected;
  const referenceRules = referenceRulesFor(parsed.sup.id);
  const propertyKeySite = propertyOwner && referenceRules.unprovenPropertyKey;
  const policy = memberLookupPolicyFor(parsed.sup.id);
  let unprovenContext: UnprovenReferenceContext | undefined;
  const ownerRules = policy.ownerResolution;
  const structuralOwner = ownerRules?.structuralPropertyOwner;
  const structural = structuralProperty && !!structuralOwner;
  const possibleImplementation =
    !structural && onReceiverProofUnavailable && ownerRules?.possibleStructuralImplementation?.(expectedNameNode);
  // The language's rule for a use an import binds to another declaration, read only when the caller wants the results.
  const useBoundByOtherImport = occurrences ? referenceRulesFor(parsed.sup.id).useBoundByOtherImport : undefined;
  if (await policy.hidesMemberFromFile?.(index, fileId, expectedDef, equivalentDefinitions.length > 0)) return [];
  if (
    onReceiverProofUnavailable &&
    expectedDef.isMember &&
    policy.unprovenMemberImport?.(index, fileId, expectedDef, expectedNameNode)
  ) {
    onReceiverProofUnavailable(fileId);
  }
  if (nameEquivalenceUnavailable) markPhpNameEquivalenceGap(index, expectedDef);
  const phpCanonicalNames = policy.namespaceClassNames
    ? await phpCanonicalDefinitionNames(index, expectedDef)
    : undefined;
  // Where names live in roles, a qualified constant read resolves at its last segment.
  const probesQualifiedConstants = !!policy.roleQualifiedImports;
  const skipsFunctionPointerFields = !!policy.functionPointerFields && expectedDef.kind === SymbolKind.Function;
  const scopedMemberPath = policy.receiverResolution?.access?.scopedMemberType;
  const namesScopedType =
    expectedNameNode.type === "type_identifier" &&
    (expectedDef.kind === SymbolKind.Class || expectedDef.kind === SymbolKind.TypeAlias);
  const namesScopedNamespace = !!scopedMemberPath && cppIsNamespaceDeclarationName(expectedNameNode);
  const scopedTypePath = namesScopedType || namesScopedNamespace ? scopedMemberPath : undefined;
  const cppCallableOwner = scopedMemberPath ? expectedDef.callable?.owner : undefined;
  const cppMethodOwner = cppCallableOwner && onReceiverProofUnavailable && cppNamedMemberOwner(expectedNameNode);
  const cppFieldOwner =
    scopedMemberPath &&
    onReceiverProofUnavailable &&
    expectedNameNode.type === "field_identifier" &&
    expectedDef.isMember &&
    expectedDef.kind === SymbolKind.Variable
      ? cppNamedMemberOwner(expectedNameNode)
      : undefined;
  const cppMemberOwner = cppFieldOwner || cppMethodOwner;
  let composesOwners: boolean | undefined;
  const phpExistingFunctionNames =
    phpCanonicalNames && expectedDef.kind === SymbolKind.Function
      ? (await ensurePhpNamespaceSymbolIndex(index)).functionNames
      : undefined;
  const verified: VerifiedNamedNodeReference[] = [];
  const matchesExpectedDefinition = (definition: SymbolDef): boolean =>
    sameDef(definition, expectedDef, index.languageExtensions) ||
    equivalentDefinitions.some((equivalent) => sameDef(definition, equivalent, index.languageExtensions));
  const candidateFileKey = fileIdentityKey(fileId);
  const isLexicalReference = (node: SyntaxNodeLike): boolean => {
    if (candidateFileKey !== fileIdentityKey(expectedDef.file)) return false;
    const module = index.byFile.get(candidateFileKey);
    if (!module) return false;
    const binding = findClosestScopeBinding(
      getCachedScope(index, fileId, module, parsed),
      sliceText(node, parsed.source),
      node,
      parsed.sup,
    );
    return binding?.def?.start.index === expectedNameNode.startIndex;
  };
  const cppNamespaceFunction = scopedMemberPath && !expectedDef.isMember && expectedDef.kind === SymbolKind.Function;
  const candidateModule =
    scopedTypePath || cppCallableOwner || cppFieldOwner || cppNamespaceFunction
      ? index.byFile.get(candidateFileKey)
      : undefined;
  let cppFieldScope: ScopeIndex | undefined;
  const scopedTypeModule = scopedTypePath ? candidateModule : undefined;
  const scopedTypeName = scopedTypeModule ? parsed.sup.normalizeIdentifier(symbolName) : undefined;
  const sameScopedDefinitionFile = scopedTypeModule && candidateFileKey === fileIdentityKey(expectedDef.file);
  const sameScopedTypeFile = sameScopedDefinitionFile && namesScopedType;
  const equivalentDefinitionsInFile = equivalentDefinitions.filter(
    (equivalent) => fileIdentityKey(equivalent.file) === candidateFileKey,
  );
  const isEquivalentDeclarationRange = (range: Range): boolean =>
    equivalentDefinitionsInFile.some((equivalent) => {
      const startMatches =
        range.start.index !== undefined && equivalent.range.start.index !== undefined
          ? range.start.index === equivalent.range.start.index
          : range.start.line === equivalent.range.start.line && range.start.column === equivalent.range.start.column;
      const endMatches =
        range.end.index !== undefined && equivalent.range.end.index !== undefined
          ? range.end.index === equivalent.range.end.index
          : range.end.line === equivalent.range.end.line && range.end.column === equivalent.range.end.column;
      return startMatches && endMatches;
    });
  const pushVerified = (reference: VerifiedNamedNodeReference): void => {
    if (!includeReference || includeReference(reference)) verified.push(reference);
  };
  let definitionVisible: boolean | undefined;
  const definitionVisibleHere = (): boolean => {
    if (sameScopedDefinitionFile) return true;
    if (definitionVisible === undefined) {
      const closure = importClosure(index, fileId);
      definitionVisible = [expectedDef, ...equivalentDefinitions].some((definition) =>
        closure.has(fileIdentityKey(definition.file)),
      );
      if (!definitionVisible && policy.visibleThroughUnit) {
        definitionVisible = policy.visibleThroughUnit(
          index,
          fileId,
          [expectedDef, ...equivalentDefinitions],
          expectedNameNode,
        );
      }
    }
    return definitionVisible;
  };
  let scopedTypeScope: ScopeIndex | undefined;
  let unexportedTypeInIncludes: boolean | undefined;
  let reportedScopedTypeGap =
    !!onReceiverProofUnavailable &&
    scopedTypeName !== undefined &&
    cppMacroMayName(index, parsed, scopedTypeName) &&
    definitionVisibleHere();
  if (reportedScopedTypeGap) onReceiverProofUnavailable?.(fileId);
  // The qualified call `A::B::f()` lands on a member of a class that has a qualified path of its own, so the path
  // before `f` names that class. A function-local class carries its bare name as owner, which is the answer that cannot
  // tell two classes of one name apart, so only a qualified owner proves anything.
  const qualifierCallsOtherClass = async (typeScope: SyntaxNodeLike): Promise<boolean> => {
    const targetPath = cppClassOwnerPath(expectedNameNode);
    const callee = targetPath === undefined ? null : cppQualifiedCalleeName(typeScope);
    if (!callee) return false;
    const at = toRange(callee).start;
    const answer = await resolveDefinition({ file: fileId, line: at.line, column: at.column }, parsed);
    const owner = answer.status === "ok" ? answer.definition?.callable?.owner : undefined;
    return owner !== undefined && owner.includes("::") && owner !== targetPath;
  };
  // No export names a nested type. A function-local type can also share an unplaced qualifier's spelling with a
  // namespace type. An in-scope type or template parameter, another export, or a call proven to be in another
  // class can rule the queried type out.
  const qualifierMayNameUnplacedType = async (
    module: ModuleIndex,
    node: SyntaxNodeLike,
    typeScope: SyntaxNodeLike,
  ): Promise<boolean> => {
    if (!expectedDef.isMember) {
      unexportedTypeInIncludes ??= cppIncludesDeclareUnexportedType(index, module, symbolName, parsed.sup);
      if (!unexportedTypeInIncludes) return false;
    }
    const seen = findClosestScopeBinding(
      (scopedTypeScope ??= getCachedScope(index, fileId, module, parsed)),
      symbolName,
      node,
      parsed.sup,
    );
    const seenLexicalType = seen?.kind === "class" || seen?.kind === "type" || seen?.kind === "param";
    if (seen && seenLexicalType && !cppUsingDeclarationTarget(seen, parsed.source)) return false;
    if (cppQualifierNamesVisibleExport(index, module, node, parsed.source, symbolName, parsed.sup, typeScope)) {
      return false;
    }
    const declaring = cppDeclaringScope(expectedNameNode);
    if (
      await cppQualifierOwnerDeclaresType(
        index,
        module,
        node,
        parsed.source,
        symbolName,
        typeScope,
        declaring,
        expectedDef.file,
      )
    ) {
      return false;
    }
    return !(await qualifierCallsOtherClass(typeScope));
  };
  const possiblyUnplacedTypeName = (node: SyntaxNodeLike): boolean => {
    if (parsed.sup.isDeclarationName?.(node)) return false;
    // A macro argument can stand for a type or namespace, even if it parses as a bare value.
    if (node.parent?.type === "argument_list") return true;
    if (node.type === "namespace_identifier") return true;
    return !namesScopedNamespace && (node.type === "type_identifier" || cppConstructorCallName(node));
  };
  const canNameScopedType =
    scopedTypeModule && scopedTypeName !== undefined
      ? async (node: SyntaxNodeLike, typeScope?: SyntaxNodeLike, unplaced = false): Promise<boolean> => {
          if (reportedScopedTypeGap || !definitionVisibleHere()) return false;
          const bareQualifier = typeScope && typeScope.parent?.type !== scopedTypePath && !expectedDef.isMember;
          if (unplaced && (!typeScope || bareQualifier || namesScopedNamespace) && possiblyUnplacedTypeName(node)) {
            reportedScopedTypeGap = true;
            return true;
          }
          if (namesScopedNamespace && !typeScope) return false;
          reportedScopedTypeGap =
            cppTypeMayNameVisibleExport(
              index,
              scopedTypeModule,
              node,
              parsed.source,
              scopedTypeName,
              matchesExpectedDefinition,
              typeScope,
            ) ||
            (namesScopedType &&
              !!typeScope &&
              (await qualifierMayNameUnplacedType(scopedTypeModule, node, typeScope))) ||
            cppBlockUsingMayName(
              index,
              scopedTypeModule,
              node,
              parsed.source,
              scopedTypeName,
              matchesExpectedDefinition,
              typeScope,
            );
          return reportedScopedTypeGap;
        }
      : undefined;
  let uncertaintyRelevant: boolean | undefined;
  const mayReferenceDefinition = (): boolean => {
    if (!policy.uncertaintyRelevant) return true;
    uncertaintyRelevant ??= policy.uncertaintyRelevant(
      index,
      expectedDef,
      equivalentDefinitions,
      definitionVisibleHere,
    );
    return uncertaintyRelevant;
  };
  let complete = true;
  let unresolved = false;
  let reportedPropertyKeyGap = false;
  for (const { range, node } of matched) {
    if (maxVerified !== undefined && maxVerified > 0 && verified.length >= maxVerified) {
      complete = false;
      break;
    }
    if (isEquivalentDeclarationRange(range)) {
      pushVerified({ range });
      continue;
    }
    const ownDeclaration =
      structural && node.id === expectedNameNode.id && candidateFileKey === fileIdentityKey(expectedDef.file);
    const key = propertyKeySite && !ownDeclaration ? propertyKeySite(node, structural) : undefined;
    if (key !== undefined && propertyOwner) {
      if (!reportedPropertyKeyGap && onReceiverProofUnavailable) {
        const mayNameOwner =
          key === "visible-owner"
            ? candidateFileKey === fileIdentityKey(expectedDef.file) ||
              ownerRules?.structuralPropertyMayBeGlobal?.(propertyOwner) ||
              definitionVisibleHere()
            : structural ||
              !key ||
              !(await propertyKeyNamesOtherType(
                index,
                fileId,
                parsed,
                key,
                { file: expectedDef.file, containerStart: propertyOwner.startIndex },
                resolveDefinition,
              ));
        if (mayNameOwner) {
          reportedPropertyKeyGap = true;
          onReceiverProofUnavailable(fileId);
        }
      }
      continue;
    }
    if (referenceRules.literalPropertyNameTypes?.[node.type]) continue;
    const pendingCounterpart =
      onReceiverProofUnavailable &&
      policy.unprovenDeclarationCounterpart?.(index, fileId, node, expectedDef, expectedNameNode, memberLookupDeps);
    const counterpart = pendingCounterpart instanceof Promise ? await pendingCounterpart : pendingCounterpart;
    if (counterpart && counterpart !== "shared-reference") {
      onReceiverProofUnavailable?.(fileId);
      continue;
    }
    if (skipsFunctionPointerFields) {
      let enclosing = node.parent;
      while (enclosing && enclosing.type !== "field_declaration" && enclosing.type !== "translation_unit") {
        enclosing = enclosing.parent;
      }
      // A struct function-pointer field is not a declaration or use of a free function.
      if (enclosing?.type === "field_declaration") continue;
    }
    const exportFrom = exportFromIdentifier(index, fileId, range, parsed);
    if (exportFrom?.entry) {
      const reexported = resolveExport(index, exportFrom.entry.fromModule, exportFrom.entry.sourceSpecifier);
      if (reexported?.kind === "resolved") {
        if (matchesExpectedDefinition(reexported.def)) {
          pushVerified({ range, via: { reexport: true } });
        }
        continue;
      }
    }
    // A getter/setter pair is one private name even when navigation cannot select an accessor.
    const privateMember = isJsTsLanguage(parsed.sup.id) && expectedDef.isMember;
    if (privateMember && node.type === "private_property_identifier") {
      const locals = index.byFile.get(candidateFileKey)?.locals;
      const privateName = locals ? resolveEcmaPrivateName(node, locals) : null;
      if (privateName?.status === "resolved" && !privateName.target) {
        if (privateName.definitions.some(matchesExpectedDefinition)) pushVerified({ range });
        continue;
      }
    }
    const nameNode = scopedTypePath ? scopedTypeSpellingNode(node) : node;
    const parent = scopedTypePath ? nameNode.parent : undefined;
    const typePath = parent && parent.type === scopedTypePath ? parent : undefined;
    const typeScope = typePath && typePath.childForFieldName("scope")?.id === nameNode.id ? typePath : undefined;
    if ((typeScope || sameScopedDefinitionFile) && includeReference && !includeReference({ range })) continue;
    const outerTypePath = typePath && scopedTypePath ? outerQualifiedTypePath(typePath, scopedTypePath) : undefined;
    let ownerMemberTypeUse = false;
    if (sameScopedTypeFile && scopedTypeModule) {
      // The lexical scan already owns ordinary bare uses. A lexical type or using
      // binding can prove additional sites without loading includes for unbound tokens.
      const binding = !typePath
        ? findClosestScopeBinding(
            (scopedTypeScope ??= getCachedScope(index, fileId, scopedTypeModule, parsed)),
            symbolName,
            node,
            parsed.sup,
          )
        : undefined;
      const usingBinding = binding && cppUsingDeclarationTarget(binding, parsed.source);
      const lexicalType = binding?.kind === "class" || binding?.kind === "type" || binding?.kind === "param";
      const needsOwnerProof = !typePath && !usingBinding && !lexicalType;
      ownerMemberTypeUse =
        needsOwnerProof &&
        !!expectedDef.isMember &&
        (node.type === "type_identifier" || node.parent?.type === "call_expression") &&
        cppTypeMayNameOutOfLineOwnerMember(node, expectedNameNode, parsed.source, parsed.sup);
      if (needsOwnerProof && !ownerMemberTypeUse) {
        if (onReceiverProofUnavailable && (await canNameScopedType?.(node, typeScope, true))) {
          onReceiverProofUnavailable(fileId);
        }
        continue;
      }
    }
    // A qualified constant read resolves at its last segment, the name PHP's namespace order decides.
    const probe = (probesQualifiedConstants ? phpQualifiedConstantProbe(node) : null) ?? range.start;
    const resolved = await resolveDefinition({ file: fileId, line: probe.line, column: probe.column }, parsed);
    if (
      cppMemberOwner &&
      candidateModule &&
      onReceiverProofUnavailable &&
      (!resolved.definition || !matchesExpectedDefinition(resolved.definition)) &&
      cppMethodMayReadMember(node, parsed, candidateModule, resolved.definition) &&
      (cppFieldOwner || definitionVisibleHere())
    ) {
      // An unresolved base can supply a member through `this`, even if the known bases do not.
      const scope = (cppFieldScope ??= getCachedScope(index, fileId, candidateModule, parsed));
      let owner = await cppMemberFunctionOwner(index, candidateModule, node, parsed, scope);
      // A nested class's out-of-line owner (`Node::Inner::Use`) may resolve only by its full path.
      const path = owner ? null : cppOutOfLineOwnerPath(node, parsed.source, parsed.sup, receiverSyntaxDeps);
      if (path) owner = await resolveCppQualifiedMemberContainer(index, candidateModule, path);
      const target = { file: expectedDef.file, containerStart: cppMemberOwner.startIndex };
      const relation = owner ? await declarationReaches(index, owner, target) : "unknown";
      if (relation === "unknown" || (cppFieldOwner && relation === "yes")) {
        onReceiverProofUnavailable(fileId);
        continue;
      }
    }
    if (
      cppCallableOwner &&
      candidateModule &&
      onReceiverProofUnavailable &&
      cppClassUsingMayNameMember(candidateModule, node, parsed.source, cppCallableOwner)
    ) {
      const found = resolved.status === "ok" && resolved.definition;
      if ((!found || !matchesExpectedDefinition(found)) && definitionVisibleHere()) {
        onReceiverProofUnavailable(fileId);
        continue;
      }
    }
    if (resolved.status === "ok" && resolved.definition) {
      // Positioned lookup can return the terminal symbol when the cursor is on its qualifier.
      // Accept a type qualifier only if goto proved the scope name itself, not the terminal.
      const provesTypeScope =
        typeScope &&
        outerTypePath &&
        scopedTypePath &&
        scopedTypeName !== undefined &&
        (resolved.definition.kind === SymbolKind.Class || resolved.definition.kind === SymbolKind.TypeAlias) &&
        parsed.sup.normalizeIdentifier(resolved.definition.localName) === scopedTypeName &&
        !qualifiedTypePathEndsWith(outerTypePath, scopedTypePath, parsed, scopedTypeName);
      const matches = matchesExpectedDefinition(resolved.definition) && (!typeScope || provesTypeScope);
      if (resolved.provenance?.confidence === "low" && (matches || mayReferenceDefinition())) {
        // An inferred receiver supplies a useful site, not proof of a complete family.
        unresolved = true;
        onReceiverProofUnavailable?.(fileId);
      }
      if (matches) {
        if (counterpart === "shared-reference") onReceiverProofUnavailable?.(fileId);
        pushVerified({
          range,
          ...(exportFrom?.isExportFrom ? { via: { reexport: true } } : {}),
          ...(resolved.provenance ? { provenance: resolved.provenance } : {}),
        });
      } else if (
        typeScope &&
        (!provesTypeScope || expectedDef.isMember) &&
        onReceiverProofUnavailable &&
        (await canNameScopedType?.(node, typeScope))
      ) {
        onReceiverProofUnavailable(fileId);
      } else if (
        possibleImplementation &&
        structuralOwner &&
        !reportedPropertyKeyGap &&
        resolved.definition.structuralProperty &&
        isMemberAccessPropertyRange(parsed, range)
      ) {
        // Finding the structural declaration does not rule out a concrete implementation of that property.
        reportedPropertyKeyGap = true;
        onReceiverProofUnavailable?.(fileId);
      }
      continue;
    }
    if (
      referenceRules.verifyLexicalOccurrence?.(node) === "required" ||
      (requireOccurrenceProof && !parsed.sup.isDeclarationName?.(node))
    ) {
      onReceiverProofUnavailable?.(fileId);
      continue;
    }
    if (resolved.reason === CSHARP_NAMESPACE_NAME_REASON || resolved.reason === EXTERNAL_PACKAGE_SELECTOR_REASON) {
      continue;
    }
    if (
      policy.unprovenReferenceCandidate &&
      !policy.unprovenReferenceCandidate(node, expectedNameNode, isLexicalReference)
    ) {
      continue;
    }
    if (!useBoundByOtherImport?.(index, fileId, expectedDef, resolved.reason)) unresolved = true;
    let recoveredByLanguageFallback = false;
    if (phpCanonicalNames && expectedDef.isMember) {
      const memberMatch = await phpCaseInsensitiveReceiverMemberMatch(index, fileId, node, parsed, expectedDef);
      if (memberMatch === "matched") {
        pushVerified({ range, ...(exportFrom?.isExportFrom ? { via: { reexport: true } } : {}) });
        recoveredByLanguageFallback = true;
      } else if (memberMatch === "unverified") {
        markPhpNameEquivalenceGap(index, expectedDef);
      }
    } else if (phpCanonicalNames && matchesPhpFallbackDefinition(node, parsed, expectedDef)) {
      // PHP names are case-insensitive, but a namespace spelling alone cannot prove a member or
      // distinguish a class reference from a function call. Restrict the fallback to syntax whose
      // role matches the namespace-level definition.
      const rawText = getPhpQualifiedReference(node, parsed.source) ?? sliceText(node, parsed.source);
      const imports = index.byFile.get(fileIdentityKey(fileId))?.imports;
      const role = inferPhpQualifiedReferenceImportType(node);
      const candidates = canonicalPhpReferenceNames(rawText, parsed.source, parsed.tree, node, {
        ...(imports ? { imports } : {}),
        ...(role ? { role } : {}),
      });
      const existingNames = phpExistingFunctionNames ?? phpCanonicalNames;
      const selectedCandidate = selectFirstExistingPhpCanonicalName(candidates, existingNames, expectedDef.kind);
      let matchedCanonical: string | undefined;
      if (selectedCandidate) {
        matchedCanonical = phpCanonicalNames.find(
          (canonicalName) =>
            comparePhpReferenceNames(selectedCandidate, canonicalName, { symbolKind: expectedDef.kind }) ===
            "equivalent",
        );
      }
      if (matchedCanonical) {
        // A qualified path proves the namespace, but a bare case-variant `name` could also be a
        // same-named constant, so the equivalence is unproven for that form and coverage says so
        // instead of silently returning a short list.
        if (!isPhpQualifiedReferenceNode(node)) {
          const lastSegment = matchedCanonical.split("\\").pop() ?? matchedCanonical;
          const bareText = sliceText(node, parsed.source).trim();
          if (bareText !== lastSegment && foldPhpIdentifierCase(bareText) === foldPhpIdentifierCase(lastSegment)) {
            markPhpNameEquivalenceGap(index, expectedDef);
          }
        }
        pushVerified({ range, ...(exportFrom?.isExportFrom ? { via: { reexport: true } } : {}) });
        recoveredByLanguageFallback = true;
      }
    }
    // A same-name node that direct resolution and every language-specific fallback both failed
    // to place is not provably unrelated: report the file so coverage cannot silently claim
    // `complete` while this occurrence's status stays unknown. An ambiguous result (star
    // imports, C++ overloads, or using targets) is the same kind of gap when this definition
    // (or an equivalent declaration) is visible from this file: one of the candidates may be
    // it. A name with no binding at all is proven unrelated by scope and stays out.
    // An unindexed trait may declare the member this use names, so any same-named PHP definition may be the target.
    if (
      !recoveredByLanguageFallback &&
      resolved.reason === UNINDEXED_PHP_TRAIT_REASON &&
      (composesOwners ??= definitionComposesOwners(index, expectedDef)) &&
      mayReferenceDefinition()
    ) {
      markPhpUnindexedTraitGap(index, expectedDef);
      continue;
    }
    if (!recoveredByLanguageFallback && onReceiverProofUnavailable && mayReferenceDefinition()) {
      let unproven = candidateFilter?.unproven?.(node, resolved.reason) ?? false;
      if (!unproven) {
        const proof = policy.unprovenReference?.(
          node,
          resolved.reason,
          expectedNameNode,
          (unprovenContext ??= {
            index,
            definition: expectedDef,
            sameFile: candidateFileKey === fileIdentityKey(expectedDef.file),
            deps: memberLookupDeps,
            resolve: async (at) => {
              const { line, column } = toRange(at).start;
              const result = await resolveDefinition({ file: fileId, line, column }, parsed);
              return result.status === "ok" ? result.definition : undefined;
            },
          }),
        );
        const policyUnproven = typeof proof === "object" ? await proof : proof;
        const memberNeedsReceiverProof =
          policyUnproven && policy.unprovenMembersRespectReceiverProof && isMemberAccessPropertyRange(parsed, range);
        const unprovenWithoutReceiverProof = policyUnproven && !memberNeedsReceiverProof;
        unproven =
          ownerMemberTypeUse ||
          unprovenWithoutReceiverProof ||
          // A failed selector can come from an unmodeled structural receiver, including a union or call result.
          (structural && isMemberAccessPropertyRange(parsed, range)) ||
          resolved.reason === UNRESOLVED_QUALIFIED_TYPE_REASON ||
          // Qualified C# bases are reachable without an import-closure edge.
          resolved.reason === AMBIGUOUS_CSHARP_ALIAS_MEMBER_REASON ||
          (isAmbiguousResolutionReason(resolved.reason) && definitionVisibleHere()) ||
          (!!cppNamespaceFunction &&
            !!candidateModule &&
            node.type === "identifier" &&
            cppConstructorCallName(node) &&
            cppBlockUsingMayName(index, candidateModule, node, parsed.source, symbolName, matchesExpectedDefinition)) ||
          (await canNameScopedType?.(node, typeScope, true)) ||
          (await receiverProofUnavailable(
            index,
            fileId,
            parsed,
            range,
            expectedDef,
            expectedNameNode,
            memberNeedsReceiverProof,
            receiverMemberDefinition,
          ));
      }
      if (unproven) onReceiverProofUnavailable(fileId);
    }
  }
  // A file read in full reports whether every same-named occurrence resolved; a language reads this to leave out a file
  // whose uses all bound. A scan the collection limit stopped has nothing to report unless it already met an unresolved one.
  if (occurrences) {
    if (unresolved) occurrences.set(candidateFileKey, "unresolved");
    else if (complete && occurrences.get(candidateFileKey) !== "unresolved") occurrences.set(candidateFileKey, "bound");
  }
  return verified;
}

export function getCandidateReferenceNames(
  moduleIndex: ModuleIndex,
  definitionFile: string,
  exportedNameSet: Set<string>,
): string[] {
  const names = new Set<string>();
  let hasDirectImport = false;

  for (const imp of moduleIndex.imports) {
    const resolved = typeof imp.resolved === "string" ? imp.resolved : undefined;
    if (!resolved || fileIdentityKey(resolved) !== fileIdentityKey(definitionFile)) continue;
    hasDirectImport = true;

    if (imp.kind === "named") {
      if (exportedNameSet.has(imp.imported)) names.add(imp.local);
    } else if (imp.kind === "default") {
      if (exportedNameSet.has("default")) names.add(imp.local);
    } else if (imp.kind === "namespace" || imp.kind === "star") {
      for (const name of exportedNameSet) {
        names.add(name);
      }
    }
  }

  if (!hasDirectImport) return [];
  return Array.from(names);
}

export function hasExpandedNamedImport(moduleIndex: ModuleIndex, targetFile: string, symbolName: string): boolean {
  const targetKey = fileIdentityKey(targetFile);
  return moduleIndex.imports.some(
    (candidate) =>
      candidate.kind === "named" &&
      candidate.local === symbolName &&
      candidate.imported === symbolName &&
      typeof candidate.resolved === "string" &&
      fileIdentityKey(candidate.resolved) === targetKey,
  );
}

const referenceCandidateCache = new WeakMap<ProjectIndex, Map<string, string[]>>();

/** A package import may expose a child only along its exact dotted module path. */
export function pythonParentPackageNamespacePaths(
  moduleIndex: ModuleIndex,
  definitionFile: string,
): Array<{ namespace: string; importBinding: ImportBinding }> {
  const file = normalizePath(definitionFile);
  const basename = path.posix.basename(file);
  if (!file.endsWith(".py") && !file.endsWith(".pyi")) return [];
  const moduleStem =
    basename === "__init__.py" || basename === "__init__.pyi"
      ? path.posix.dirname(file)
      : file.slice(0, -path.posix.extname(file).length);
  const paths: Array<{ namespace: string; importBinding: ImportBinding }> = [];
  for (const imp of moduleIndex.imports) {
    if (imp.kind !== "namespace" || imp.mechanism !== "python" || typeof imp.resolved !== "string") continue;
    const target = normalizePath(imp.resolved);
    const targetName = path.posix.basename(target);
    const initializer = targetName === "__init__.py" || targetName === "__init__.pyi";
    if (!initializer && (target.endsWith(".py") || target.endsWith(".pyi"))) continue;
    const packageDirectory = initializer ? path.posix.dirname(target) : target;
    const child = path.posix.relative(packageDirectory, moduleStem);
    if (!child || isOutsideRelativePath(child)) continue;
    const boundName = imp.from.includes(".") && !imp.explicitAlias ? imp.from : imp.localNS;
    paths.push({ namespace: boundName + "." + child.replaceAll("/", "."), importBinding: imp });
  }
  return paths;
}

function referenceCandidateCacheKey(index: ProjectIndex, def: SymbolDef, exportedNames: readonly string[]): string {
  const normalizeIdentifier =
    supportForFileWithoutHeaderSample(def.file, index.languageExtensions)?.normalizeIdentifier ?? ((name) => name);
  const sortedNames = exportedNames.map(normalizeIdentifier).sort();
  return `${fileIdentityKey(def.file)}::${def.range.start.index ?? 0}::canonical::${sortedNames.join("\0")}`;
}

/**
 * True when `namespaceFile` is the definition's module, re-exports it, or reaches it through
 * forwarded namespace exports. A named import of that namespace can spell the symbol as a member.
 */
function namespaceFileExportsDefinition(
  index: ProjectIndex,
  namespaceFile: string,
  def: SymbolDef,
  exportedNames: readonly string[],
  seen: Set<string>,
): boolean {
  const key = fileIdentityKey(namespaceFile);
  if (seen.has(key)) return false;
  seen.add(key);
  if (!exportedNames.length) return false;
  if (key === fileIdentityKey(def.file)) return true;
  const moduleIndex = index.byFile.get(key);
  if (!moduleIndex) return false;
  for (const exportedName of moduleExportProbeNames(index, moduleIndex, exportedNames)) {
    const visible = resolveExport(index, namespaceFile, exportedName, { allowLocalFallback: false });
    if (visible?.kind === "resolved" && sameDef(visible.def, def, index.languageExtensions)) return true;
    if (
      visible?.kind === "namespace" &&
      namespaceFileExportsDefinition(index, visible.file, def, exportedNames, seen)
    ) {
      return true;
    }
  }
  return false;
}

function namespaceImportReachesDefinition(
  index: ProjectIndex,
  targetFile: string,
  imp: ImportBinding,
  def: SymbolDef,
  exportedNames: readonly string[],
): boolean {
  if (!exportedNames.length) return false;
  if (imp.kind === "named") {
    const namespaceHit = resolveExport(index, targetFile, imp.imported, { allowLocalFallback: false });
    return (
      namespaceHit?.kind === "namespace" &&
      namespaceFileExportsDefinition(index, namespaceHit.file, def, exportedNames, new Set())
    );
  }
  if (imp.kind !== "namespace") return false;
  const moduleIndex = index.byFile.get(fileIdentityKey(targetFile));
  if (!moduleIndex) return false;
  const seen = new Set<string>();
  for (const exportedName of moduleExportProbeNames(index, moduleIndex, exportedNames)) {
    const visible = resolveExport(index, targetFile, exportedName, { allowLocalFallback: false });
    if (visible?.kind !== "namespace") continue;
    if (namespaceFileExportsDefinition(index, visible.file, def, exportedNames, seen)) return true;
  }
  return false;
}

/**
 * Whether one import of a module can bind `def` or a namespace that reaches it. Candidate selection tests this on the
 * imports of the files it can reach, and the candidate-selection parity test runs it on every import of every module.
 * `rules` are the definition language's reference rules. Where a package exposes its submodules, an unaliased dotted
 * import (`import a.b.c`) names the packages `a` and `a.b` as well as the leaf its binding resolves to.
 */
export function importCanReferenceDefinition(
  index: ProjectIndex,
  imp: ImportBinding,
  def: SymbolDef,
  exportedNames: readonly string[],
  languageId: string,
  rules: ReferenceHooks,
): boolean {
  if (rules.packageSubmodules && isPythonDottedImportBinding(imp)) {
    return pythonImportedModuleFiles(index, imp).some(({ file }) =>
      importTargetCanReferenceDefinition(index, imp, file, def, exportedNames, languageId, rules),
    );
  }
  const targetFile = typeof imp.resolved === "string" ? imp.resolved : undefined;
  return (
    !!targetFile && importTargetCanReferenceDefinition(index, imp, targetFile, def, exportedNames, languageId, rules)
  );
}

function importTargetCanReferenceDefinition(
  index: ProjectIndex,
  imp: ImportBinding,
  targetFile: string,
  def: SymbolDef,
  exportedNames: readonly string[],
  languageId: string,
  rules: ReferenceHooks,
): boolean {
  let cNamespace: "tag" | "ordinary" | undefined;
  if (rules.separateTagNamespace) cNamespace = def.cTag ? "tag" : "ordinary";
  const exportOptions = cNamespace ? { cNamespace } : undefined;
  if (cNamespace && imp.kind === "named" && (imp.cNamespace ?? "ordinary") !== cNamespace) return false;

  const targetLanguageId = supportForFileWithoutHeaderSample(targetFile, index.languageExtensions)?.id;
  const jvmTarget = isJvmLanguage(targetLanguageId);
  const resolvesToDefinition = (exportedName: string): boolean => {
    const lookupName = jvmTarget ? normalizeKotlinIdentifier(exportedName) : exportedName;
    const hit = resolveExport(index, targetFile, lookupName, exportOptions);
    if (hit?.kind === "resolved") return sameDef(hit.def, def, index.languageExtensions);
    if (javaKotlinFunctionOverloadIncludes(index, targetFile, lookupName, def)) return true;
    if (cppCanonicalStructuralExport(index, targetFile, lookupName, def, rules)) {
      return true;
    }
    return imp.kind === "namespace" && fileIdentityKey(targetFile) === fileIdentityKey(def.file);
  };

  if (imp.kind === "named") {
    if (imp.jvmStaticWildcardName) return javaStaticNamedImportIncludes(index, imp, def);
    if (resolvesToDefinition(imp.imported)) return true;
    if (
      (rules.namespaceReexportMembers || isJsTsLanguage(languageId)) &&
      namespaceImportReachesDefinition(index, targetFile, imp, def, exportedNames)
    ) {
      return true;
    }
    // A python `from pkg import name` binds `name` from the package's own namespace; when the
    // package has no such export, Python's own import system falls back to treating `name` as
    // an implicit submodule attribute instead (the same fallback `resolveImported` applies at
    // consumption time). Reusing that fallback here keeps candidate-file discovery in agreement
    // with the goto/reference-collection consumers that already resolve through it.
    if (!rules.packageSubmodules) return false;
    const result = resolveImported(index, imp, imp.imported, exportOptions);
    return !!result && "namespace" in result && fileIdentityKey(result.namespace) === fileIdentityKey(def.file);
  }
  if (imp.kind === "default") {
    return resolvesToDefinition("default");
  }
  if (imp.kind === "star") {
    return exportedNames.some((exportedName) => {
      const result = resolveImported(index, imp, exportedName, exportOptions);
      return !!result && !("namespace" in result) && sameDef(result, def, index.languageExtensions);
    });
  }
  if (
    (rules.namespaceReexportMembers || isJsTsLanguage(languageId)) &&
    namespaceImportReachesDefinition(index, targetFile, imp, def, exportedNames)
  ) {
    return true;
  }
  return exportedNames.some((exportedName) => resolvesToDefinition(exportedName));
}

function ambiguousPackageContains(imp: ImportBinding, file: string): boolean {
  return !!imp.pythonAmbiguousFiles?.some((target) => {
    const initializer = path.posix.basename(target);
    return (
      (initializer === "__init__.py" || initializer === "__init__.pyi") &&
      isFilePathWithinRoot(path.posix.dirname(target), file)
    );
  });
}

function ambiguousImportMayReach(
  index: ProjectIndex,
  imp: ImportBinding,
  def: SymbolDef,
  exportedNames: readonly string[],
  languageId: string,
  rules: ReferenceHooks,
): boolean {
  if (ambiguousPackageContains(imp, def.file)) return true;
  return !!imp.pythonAmbiguousFiles?.some((target) => {
    const alternative = { ...imp, resolved: target };
    return importTargetCanReferenceDefinition(index, alternative, target, def, exportedNames, languageId, rules);
  });
}

/** The export names a module can answer for `exportedNames`: those names, the names it re-exports, and its `export *` targets'. */
export function moduleExportProbeNames(
  index: ProjectIndex,
  moduleIndex: ModuleIndex,
  exportedNames: readonly string[],
  visited: ReadonlySet<string> = new Set(),
): string[] {
  const names = new Set(exportedNames);
  const nextVisited = new Set([...visited, fileIdentityKey(moduleIndex.file)]);
  for (const entry of moduleIndex.exports) {
    if (entry.type === "reexport" || entry.type === "namespaceReexport") {
      names.add(entry.exportedAs);
      continue;
    }
    if (entry.type === "exportStar") {
      const targetModule = index.byFile.get(fileIdentityKey(entry.fromModule));
      if (!targetModule || nextVisited.has(fileIdentityKey(targetModule.file))) continue;
      for (const exportedName of moduleExportProbeNames(index, targetModule, exportedNames, nextVisited)) {
        names.add(exportedName);
      }
    }
  }
  return [...names];
}

/**
 * The files that export `def`: its own, and every module of `universe` that resolves one of its export names
 * to it, re-exports a name of it that the source does not resolve, or reaches it through a forwarded namespace.
 * `universe` is the set of modules that can answer an export lookup of `def.file` at all
 * (`reverseReachableModules`), so a module outside it is not tested.
 */
function filesExportingDefinition(
  index: ProjectIndex,
  def: SymbolDef,
  exportedNames: readonly string[],
  rules: ReferenceHooks,
  universe: readonly ModuleIndex[],
): string[] {
  const files = new Map<string, string>([[fileIdentityKey(def.file), def.file]]);
  const namespaceLinks: Array<{ sourceFile: string; exportedAs: string; targetFile: string }> = [];
  // Only `export * as name from` makes `resolveExport` answer with a namespace, so a project with none has no link.
  const mayLinkNamespaces = hasNamespaceReexport(index);
  for (const moduleIndex of universe) {
    if (!moduleIndex.exports.length) continue;
    const fileId = moduleIndex.file;
    const visibleExportNames = moduleExportProbeNames(index, moduleIndex, exportedNames);
    if (mayLinkNamespaces) {
      for (const exportedName of visibleExportNames) {
        const visible = resolveExport(index, fileId, exportedName, { allowLocalFallback: false });
        if (visible?.kind !== "namespace") continue;
        namespaceLinks.push({ sourceFile: fileId, exportedAs: exportedName, targetFile: visible.file });
      }
    }
    if (fileIdentityKey(fileId) === fileIdentityKey(def.file)) continue;
    for (const exportedName of visibleExportNames) {
      const resolved = resolveExport(index, fileId, exportedName);
      if (resolved?.kind === "resolved" && sameDef(resolved.def, def, index.languageExtensions)) {
        files.set(fileIdentityKey(fileId), fileId);
        break;
      }
      if (cppCanonicalStructuralExport(index, fileId, exportedName, def, rules)) {
        files.set(fileIdentityKey(fileId), fileId);
        break;
      }
    }
    if (
      moduleIndex.exports.some(
        (entry) =>
          entry.type === "reexport" &&
          exportedNames.includes(entry.sourceSpecifier) &&
          resolveExport(index, entry.fromModule, entry.sourceSpecifier)?.kind !== "resolved",
      )
    ) {
      files.set(fileIdentityKey(fileId), fileId);
    }
  }
  // Visible namespace exports can expose an inner symbol through a member chain even
  // though they do not export that symbol under its own name. Include consumers
  // only when the visible namespace export really targets the exporting module.
  let grew = true;
  while (grew) {
    grew = false;
    for (const link of namespaceLinks) {
      const sourceKey = fileIdentityKey(link.sourceFile);
      if (files.has(sourceKey) || !files.has(fileIdentityKey(link.targetFile))) continue;
      const visible = resolveExport(index, link.sourceFile, link.exportedAs, { allowLocalFallback: false });
      if (visible?.kind !== "namespace" || fileIdentityKey(visible.file) !== fileIdentityKey(link.targetFile)) {
        continue;
      }
      files.set(sourceKey, link.sourceFile);
      grew = true;
    }
  }
  return [...files.values()];
}

export function csharpNamespaceImportTargetsDefinition(
  index: ProjectIndex,
  imp: ImportBinding,
  def: SymbolDef,
): boolean {
  if (imp.kind !== "namespace") return false;
  const definitionDirectory = fileIdentityKey(path.posix.dirname(normalizePath(def.file)));
  const targets = csharpNamespaceImportDirectories(index).get(imp) ?? [];
  return targets.some((target) => fileIdentityKey(path.posix.dirname(normalizePath(target))) === definitionDirectory);
}

/** Proper ancestor directories of a Python module's path, nearest first. */
function pythonModuleAncestorDirectories(moduleStem: string): string[] {
  const directories: string[] = [];
  let directory = path.posix.dirname(moduleStem);
  while (directory && !directories.includes(directory)) {
    directories.push(directory);
    directory = path.posix.dirname(directory);
  }
  return directories;
}

/** The package spellings (`dir`, `dir/`, `dir/__init__.py`, `dir/__init__.pyi`) an import of a package directory resolves to. */
function pythonPackageTargetKeys(directory: string): string[] {
  const trimmed = directory.replace(/\/+$/u, "");
  return [trimmed, `${trimmed}/`, `${trimmed}/__init__.py`, `${trimmed}/__init__.pyi`].map((target) =>
    fileIdentityKey(target),
  );
}

/**
 * The files a `from pkg import child` import binds as a submodule of `pkg` when it names the definition's module:
 * the package directory that holds `child.py` or `child/__init__.py`, as a directory or as its `__init__` file.
 */
function pythonSubmodulePackageKeys(definitionFile: string): string[] {
  const file = normalizePath(definitionFile);
  if (!file.endsWith(".py") && !file.endsWith(".pyi")) return [];
  const basename = path.posix.basename(file);
  const initializer = basename === "__init__.py" || basename === "__init__.pyi";
  const packageDirectory = initializer ? path.posix.dirname(path.posix.dirname(file)) : path.posix.dirname(file);
  return pythonPackageTargetKeys(packageDirectory);
}

/** The modules that import a package which is a proper ancestor of the Python definition's module. */
function pythonParentPackageImporters(index: ProjectIndex, definitionFile: string): ModuleIndex[] {
  const file = normalizePath(definitionFile);
  if (!file.endsWith(".py") && !file.endsWith(".pyi")) return [];
  const basename = path.posix.basename(file);
  const moduleStem =
    basename === "__init__.py" || basename === "__init__.pyi"
      ? path.posix.dirname(file)
      : file.slice(0, -path.posix.extname(file).length);
  const importerIndex = index.referenceCandidates;
  const importers: ModuleIndex[] = [];
  const seen = new Set<string>();
  const visit = (moduleIndex: ModuleIndex | undefined): void => {
    if (!moduleIndex) return;
    const key = fileIdentityKey(moduleIndex.file);
    if (seen.has(key)) return;
    seen.add(key);
    if (
      pythonParentPackageNamespacePaths(moduleIndex, definitionFile).length ||
      moduleIndex.imports.some((imp) => ambiguousPackageContains(imp, definitionFile))
    ) {
      importers.push(moduleIndex);
    }
  };
  if (!importerIndex) {
    for (const moduleIndex of index.byFile.values()) visit(moduleIndex);
    return importers;
  }
  for (const directory of pythonModuleAncestorDirectories(moduleStem)) {
    for (const targetKey of pythonPackageTargetKeys(directory)) {
      for (const importer of candidateFilesImportingTarget(importerIndex, targetKey) ?? []) {
        visit(index.byFile.get(fileIdentityKey(importer)));
      }
    }
  }
  return importers;
}

type ImporterSearch = {
  index: ProjectIndex;
  def: SymbolDef;
  exportedNames: readonly string[];
  languageId: string;
  /** The definition language's reference rules, selected once for the search. */
  rules: ReferenceHooks;
  /** The exporting files of `def` (its own included), as listed and as identity keys. */
  exportingFileIds: readonly string[];
  exportingFiles: ReadonlySet<string>;
  /** Identity keys of every file that can answer an export lookup of `def` (`reverseReachableModules`). */
  reachKeys: ReadonlySet<string>;
};

function reachesThroughOwnImport(search: ImporterSearch, moduleIndex: ModuleIndex): boolean {
  const { index, def, exportedNames, languageId, rules } = search;
  const definitionKey = fileIdentityKey(def.file);
  return moduleIndex.imports.some((imp) => {
    if (!canReferenceThroughOwnImport(imp)) return false;
    // A module that imports itself names its own declarations; a Rust import is checked by its written path.
    const target = typeof imp.resolved === "string" ? fileIdentityKey(imp.resolved) : undefined;
    if (imp.kind === "namespace" && target !== definitionKey) return false;
    return importCanReferenceDefinition(index, imp, def, exportedNames, languageId, rules);
  });
}

/**
 * The files whose imports can reach `def`, including proven imports of the definition's own file.
 *
 * An importer of an exporting file is tested on all of its imports. A file that imports no exporting
 * file can still reach the definition through a star, namespace, or supported named
 * import of a file that answers for it without exporting it: a barrel's forwarded namespace, a C header
 * reached through other headers, a Python package that loads the definition's module as an attribute,
 * or a C# namespace directory. Those files are the importers of `reachKeys`, so the search visits them
 * and nothing else; an index without an importer table keeps the scan of every module.
 */
function importersReachingDefinition(search: ImporterSearch): Map<string, string> {
  const { index, def, exportedNames, languageId, rules, exportingFileIds, exportingFiles, reachKeys } = search;
  // A namespace import that names directories can reach the definition through its directory.
  const namespaceImportDirectories = !!rules.namespaceImportDirectories;
  const definitionKey = fileIdentityKey(def.file);
  const found = new Map<string, string>();
  const importerIndex = index.referenceCandidates;

  const importsExportingFile = (moduleIndex: ModuleIndex): boolean =>
    moduleIndex.imports.some(
      (imp) => typeof imp.resolved === "string" && exportingFiles.has(fileIdentityKey(imp.resolved)),
    );
  const reachesThroughAnyImport = (moduleIndex: ModuleIndex): boolean =>
    importsExportingFile(moduleIndex) ||
    moduleIndex.imports.some(
      (imp) =>
        ambiguousImportMayReach(index, imp, def, exportedNames, languageId, rules) ||
        (namespaceImportDirectories && csharpNamespaceImportTargetsDefinition(index, imp, def)) ||
        (typeof imp.resolved === "string" &&
          importCanReferenceDefinition(index, imp, def, exportedNames, languageId, rules)),
    );
  // Where an import can reach the definition without naming an exporting file, it names a file that answers for the
  // definition (`reachKeys`), a JVM package wildcard that lists its files, or a namespace directory.
  const indirectKeys: ReadonlySet<string> = rules.packageSubmodules
    ? new Set([...reachKeys, ...pythonSubmodulePackageKeys(def.file)])
    : reachKeys;
  const importNamesAnsweringFile = (imp: ImportBinding): boolean =>
    namespaceImportDirectories ||
    (imp.kind === "star" && !!imp.jvmPackageFiles) ||
    (typeof imp.resolved === "string" && indirectKeys.has(fileIdentityKey(imp.resolved)));
  const reachesThroughIndirectImport = (moduleIndex: ModuleIndex): boolean =>
    moduleIndex.imports.some(
      (imp) =>
        (namespaceImportDirectories && csharpNamespaceImportTargetsDefinition(index, imp, def)) ||
        ambiguousImportMayReach(index, imp, def, exportedNames, languageId, rules) ||
        ((imp.kind === "star" ||
          imp.kind === "namespace" ||
          (imp.kind === "named" &&
            (imp.mechanism === "python" || rules.namespaceReexportMembers || isJsTsLanguage(languageId)))) &&
          importNamesAnsweringFile(imp) &&
          importCanReferenceDefinition(index, imp, def, exportedNames, languageId, rules)),
    );

  if (!importerIndex) {
    for (const moduleIndex of index.byFile.values()) {
      const key = fileIdentityKey(moduleIndex.file);
      const matches =
        key === definitionKey ? reachesThroughOwnImport(search, moduleIndex) : reachesThroughAnyImport(moduleIndex);
      if (matches) found.set(key, moduleIndex.file);
    }
    return found;
  }

  // Preserve the full scan's module order for indirect importers, then sort offered importers.
  const offered = new Set<string>();
  const offeredNeedingFullTest: Array<{ key: string; importer: string; moduleIndex: ModuleIndex }> = [];
  for (const exportingFile of exportingFileIds) {
    for (const importer of candidateFilesImportingTarget(importerIndex, exportingFile) ?? []) {
      const key = fileIdentityKey(importer);
      if (offered.has(key)) continue;
      offered.add(key);
      const moduleIndex = index.byFile.get(key);
      if (!moduleIndex) continue;
      if (key === definitionKey) {
        if (reachesThroughOwnImport(search, moduleIndex)) found.set(key, importer);
        continue;
      }
      if (importsExportingFile(moduleIndex)) found.set(key, importer);
      else offeredNeedingFullTest.push({ key, importer, moduleIndex });
    }
  }
  const indirect = new Map<string, ModuleIndex>();
  const collectIndirect = (importer: string): void => {
    const key = fileIdentityKey(importer);
    if (key === definitionKey || offered.has(key) || indirect.has(key)) return;
    const moduleIndex = index.byFile.get(key);
    if (moduleIndex) indirect.set(key, moduleIndex);
  };
  for (const targetKey of indirectKeys) {
    if (exportingFiles.has(targetKey)) continue;
    for (const importer of candidateFilesImportingTarget(importerIndex, targetKey) ?? []) collectIndirect(importer);
  }
  if (namespaceImportDirectories) {
    const definitionDirectory = fileIdentityKey(path.posix.dirname(normalizePath(def.file)));
    for (const importer of csharpNamespaceImporters(index).get(definitionDirectory) ?? [])
      collectIndirect(importer.file);
  }
  for (const moduleIndex of inModuleOrder(index, [...indirect.values()])) {
    if (reachesThroughIndirectImport(moduleIndex)) found.set(fileIdentityKey(moduleIndex.file), moduleIndex.file);
  }
  offeredNeedingFullTest.sort((left, right) => compareStrings(left.importer, right.importer));
  for (const { key, importer, moduleIndex } of offeredNeedingFullTest) {
    if (reachesThroughAnyImport(moduleIndex)) found.set(key, importer);
  }
  return found;
}

/** Whether the definition's own module publishes it as a local export. */
function definitionIsExported(index: ProjectIndex, def: SymbolDef, definitionKey: string): boolean {
  return !!index.byFile
    .get(definitionKey)
    ?.exports.some((entry) => entry.type === "local" && sameDef(entry.target, def, index.languageExtensions));
}

/** Same language, or both in the JavaScript/TypeScript family (`.js`, `.ts`, `.tsx`). */
function sharesReferenceLanguage(definitionLanguage: string, candidateLanguage: string | undefined): boolean {
  if (!candidateLanguage) return false;
  if (candidateLanguage === definitionLanguage) return true;
  return isJsTsLanguage(definitionLanguage) && isJsTsLanguage(candidateLanguage);
}

/** A missing filter, or a name that is not a Bloom token, may still contain the name. A definite miss does not. */
function unprojectableFileMayContainName(
  index: ProjectIndex,
  fileKey: string,
  support: LanguageSupport | undefined,
  names: ReadonlySet<string>,
): boolean {
  return bloomFilterMayContainName(index.bloomFilters?.get(fileKey), support, names);
}

export function getCachedReferenceCandidateFiles(
  index: ProjectIndex,
  def: SymbolDef,
  exportedNames: readonly string[],
  hasGlobalNameReferences: boolean,
  languageId: string,
): readonly string[] {
  if (hasGlobalNameReferences) {
    // Callers only set this for a PHP definition (`buildPhpQualifiedNames` returns names for no
    // other language), and PHP's global-namespace fallback can be referenced from any PHP file
    // without an import, so the import-graph narrowing below cannot apply. Every other language
    // is still a sound, source-free rejection: a PHP symbol can never be referenced from a file
    // whose own language a different parser owns.
    return referenceModuleTable(index).globalNameFiles;
  }

  let cache = referenceCandidateCache.get(index);
  if (!cache) {
    cache = new Map();
    referenceCandidateCache.set(index, cache);
  }

  const key = `${languageId}:${referenceCandidateCacheKey(index, def, exportedNames)}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const rules = referenceRulesFor(languageId);
  const unitPeerOptions = rules.unitPeerOptions;

  const definitionKey = fileIdentityKey(def.file);
  const candidates = new Map<string, string>();
  if (def.isMember) candidates.set(definitionKey, def.file);
  // Files sharing the definition's compilation unit can name it without any import edge (Go and
  // JVM packages, C# namespaces, Swift modules), so they bypass the import filter below. C#
  // also includes same-directory files that can reach the type only through a qualified name,
  // so dotted and `global::` uses are candidates even when the consumer declares unrelated
  // namespaces. Bare-name resolution still uses the related-namespace peer set.
  for (const unitPeer of getCompilationUnitPeers(index, def.file, unitPeerOptions).files) {
    if (fileIdentityKey(unitPeer) !== definitionKey) {
      candidates.set(fileIdentityKey(unitPeer), unitPeer);
    }
  }
  if (rules.globalImports) {
    for (const importer of csharpGlobalUsingImporters(index, def)) {
      if (fileIdentityKey(importer.file) !== definitionKey)
        candidates.set(fileIdentityKey(importer.file), importer.file);
    }
  }
  const reach = reverseReachableModules(index, [def.file], { danglingNames: exportedNames });
  const exportingFileIds = filesExportingDefinition(index, def, exportedNames, rules, reach.modules);
  const exportingFiles = new Set(exportingFileIds.map((file) => fileIdentityKey(file)));
  for (const fileId of exportingFileIds) {
    if (fileIdentityKey(fileId) !== definitionKey) candidates.set(fileIdentityKey(fileId), fileId);
  }
  // An export lookup in a separate tag or ordinary namespace walks the includes of the file it starts from,
  // so every file that includes the definition's, directly or not, can answer for it.
  const reachKeys = rules.separateTagNamespace
    ? reverseReachableModules(index, [def.file], { danglingNames: exportedNames, throughImports: true }).keys
    : reach.keys;
  const importers = importersReachingDefinition({
    index,
    def,
    exportedNames,
    languageId,
    rules,
    exportingFileIds,
    exportingFiles,
    reachKeys,
  });
  for (const [importerKey, importer] of importers) candidates.set(importerKey, importer);

  // A fully package-qualified use needs no import, even from another compilation unit.
  // Probe both its package root and member name; a Unicode escape, which a language that records source markers in
  // its filter (Java) marks, can hide either spelling.
  if (isJvmLanguage(languageId)) {
    const packageName = getPackageDeclarationName(index, def.file, languageId);
    const rootName = packageName?.split(".")[0];
    if (rootName) {
      const exported = def.isMember || definitionIsExported(index, def, definitionKey);
      if (exported) {
        for (const jvmModule of jvmModuleEntries(index)) {
          const samePackage = getPackageDeclarationName(index, jvmModule.file, jvmModule.languageId) === packageName;
          if (!isJvmPackageSymbolVisible(def, languageId, jvmModule.languageId, samePackage)) continue;
          if (candidates.has(jvmModule.key)) continue;
          const filter = index.bloomFilters?.get(jvmModule.key);
          const rootProbe = jvmModule.support.normalizeIdentifier(rootName);
          const nameProbe = jvmModule.support.normalizeIdentifier(def.localName);
          const canProbeRoot = isBloomIdentifierToken(rootProbe);
          const canProbeName = isBloomIdentifierToken(nameProbe);
          if (
            !filter ||
            !canProbeRoot ||
            !canProbeName ||
            (filter.mightContain(rootProbe) && filter.mightContain(nameProbe)) ||
            (!!jvmModule.support.bloomSourceTokens && filter.mightContain(JAVA_UNICODE_ESCAPE_BLOOM_TOKEN))
          ) {
            candidates.set(jvmModule.key, jvmModule.file);
          }
        }
      }
    }
  }
  // A plain package import does not prove its child's attribute, but a same-name use
  // through that package must be checked before coverage can claim completeness.
  if (rules.packageSubmodules && !def.isMember) {
    for (const moduleIndex of pythonParentPackageImporters(index, def.file)) {
      candidates.set(fileIdentityKey(moduleIndex.file), moduleIndex.file);
    }
  }
  const unprojectable = coverageFacts(index).unprojectable;
  if (unprojectable.length) {
    const names = new Set([def.localName, ...exportedNames]);
    const definitionSupport = supportForFileWithoutHeaderSample(def.file, index.languageExtensions);
    for (const alternate of definitionSupport?.alternateUseNames?.(def.localName) ?? []) names.add(alternate);
    // An exported JS-family definition can be imported under an arbitrary spelling. When this
    // file's imports were not extracted, these tokens keep possible aliases in the candidate set.
    if (isJsTsLanguage(languageId) && definitionIsExported(index, def, definitionKey)) {
      names.add("import");
      names.add("require");
      names.add("export");
    }
    for (const file of exportingFileIds) {
      const moduleIndex = index.byFile.get(fileIdentityKey(file));
      if (!moduleIndex || fileIdentityKey(file) === definitionKey) continue;
      for (const name of moduleExportProbeNames(index, moduleIndex, exportedNames)) {
        if (rules.unprojectableExportProbes === "reachable" && !names.has(name)) {
          // A module that forwards the target can also forward unrelated names. Probe unresolved names
          // conservatively, but do not let a proven unrelated import make a degraded file a candidate.
          const hit = resolveExport(index, file, name, { allowLocalFallback: false });
          if (hit?.kind === "resolved" && !sameDef(hit.def, def, index.languageExtensions)) continue;
          if (hit?.kind === "namespace" && !exportingFiles.has(fileIdentityKey(hit.file))) continue;
        }
        names.add(name);
      }
    }
    const modules = referenceModuleTable(index);
    for (const entry of unprojectable) {
      if (entry.key === definitionKey || candidates.has(entry.key)) continue;
      const support = detectSFCFramework(entry.file) ? JS_SUPPORT : modules.entries[entry.rank]?.support;
      if (!sharesReferenceLanguage(languageId, support?.id)) continue;
      if (!unprojectableFileMayContainName(index, entry.file, support, names)) continue;
      candidates.set(entry.key, entry.file);
    }
  }

  const sorted = [...candidates.values()].sort((left, right) => compareStrings(left, right));
  cache.set(key, sorted);
  return sorted;
}

/**
 * The single precedence table for reference-coverage reasons, shared by the direct
 * indexed-candidate builder and the bounded reference lookup cache. Existing reasons keep
 * their established relative order so current expectations stay stable; the two strategy
 * reasons sit after the file-level reasons they refine and before `truncated`, because a
 * skipped collection strategy is a correctness gap while `truncated` only reflects the
 * caller's own requested bound.
 */
export const REFERENCE_COVERAGE_REASON_ORDER: readonly ReferenceCoverageReason[] = [
  "parser_degraded",
  "parse_error",
  "unresolved_import",
  "strategy_unavailable",
  "name_equivalence_unavailable",
  "unindexed_trait",
  "unaccounted_occurrence",
  "truncated",
];

/**
 * A reference-collection strategy a definition's language and shape require. Coverage reports
 * `strategy_unavailable` when an applicable strategy never ran, so a reference set that is
 * missing sites because a scan was skipped can no longer claim `state: "complete"`.
 *
 * Applicability is a capability fact about the definition's language, not a result fact: a
 * strategy that legitimately produced nothing (an export with no same-file uses) is still
 * `executed`, while a strategy the language cannot run is applicable-but-not-executed.
 */
export type ReferenceStrategyId = "same_file_occurrence" | "php_qualified_name" | "implicit_unit_peers";

export type ReferenceStrategyReport = {
  applicable: readonly ReferenceStrategyId[];
  executed: readonly ReferenceStrategyId[];
};

export function describeReferenceStrategies(args: {
  languageId: string;
  /** PHP global/qualified probe names produced for the definition; empty for other languages. */
  phpQualifiedNames: readonly string[];
  /**
   * Same-file occurrence scan facts, for a language whose scope layer cannot register the
   * declaration's occurrences. Omit for languages that do register them; omitting a strategy
   * never reports it as unavailable.
   */
  sameFileOccurrence?: { applicable: boolean; executed: boolean };
  /**
   * Implicit compilation-unit peer enumeration, for languages whose files can name each
   * other's top-level declarations without imports. `executed` is true only when the unit
   * boundary is proven complete, so a unit that may extend beyond the enumerated peers
   * reports `strategy_unavailable` instead of implying full candidate coverage.
   */
  implicitUnitPeers?: { applicable: boolean; executed: boolean };
}): ReferenceStrategyReport {
  const applicable: ReferenceStrategyId[] = [];
  const executed: ReferenceStrategyId[] = [];
  const globalNameStrategy = referenceRulesFor(args.languageId).globalNameStrategy;
  if (args.sameFileOccurrence?.applicable) {
    applicable.push("same_file_occurrence");
    if (args.sameFileOccurrence.executed) executed.push("same_file_occurrence");
  }
  if (args.implicitUnitPeers?.applicable) {
    applicable.push("implicit_unit_peers");
    if (args.implicitUnitPeers.executed) executed.push("implicit_unit_peers");
  }
  if (globalNameStrategy) {
    // Namespace-wide spellings require this scan even when the definition has no importers.
    applicable.push(globalNameStrategy);
    if (args.phpQualifiedNames.length) executed.push(globalNameStrategy);
  }
  return { applicable, executed };
}

type ImportBindingRanges = {
  importedRange: Range | undefined;
  localRange: Range | undefined;
};

export function rangeIdentityKey(range: Range): string {
  return `${range.start.line}:${range.start.column}:${range.start.index ?? ""}:${range.end.line}:${range.end.column}:${range.end.index ?? ""}`;
}

export function referenceSiteKey(file: string, range: Range): string {
  return `${fileIdentityKey(file)}:${rangeIdentityKey(range)}`;
}

export function rangesEqual(left: Range | undefined, right: Range | undefined): boolean {
  if (!left || !right) return false;
  return rangeIdentityKey(left) === rangeIdentityKey(right);
}

function bindingTokenRanges(imp: ImportBinding): ImportBindingRanges {
  if (imp.kind === "named") {
    return { importedRange: imp.importedRange, localRange: imp.localRange };
  }
  if (imp.kind === "default" || imp.kind === "namespace") {
    return { importedRange: undefined, localRange: imp.localRange };
  }
  return { importedRange: undefined, localRange: undefined };
}

export function importBindingReferenceSites(
  imp: ImportBinding,
): Array<{ range: Range; importBinding: ImportBindingRole }> {
  const sites: Array<{ range: Range; importBinding: ImportBindingRole }> = [];
  if (imp.kind === "named") {
    const { importedRange, localRange } = bindingTokenRanges(imp);
    if (importedRange) {
      sites.push({ range: importedRange, importBinding: "imported" });
    } else if (localRange && imp.local === imp.imported) {
      sites.push({ range: localRange, importBinding: "imported" });
    }
    if (localRange && !rangesEqual(localRange, importedRange)) {
      sites.push({ range: localRange, importBinding: "local" });
    }
  } else if (imp.kind === "default" || imp.kind === "namespace") {
    const { localRange } = bindingTokenRanges(imp);
    if (localRange) {
      sites.push({ range: localRange, importBinding: "local" });
    }
  }
  return sites;
}

export function importBindingIdentityVerificationSites(
  imp: ImportBinding,
): Array<{ range: Range; importBinding: ImportBindingRole }> {
  const sites = importBindingReferenceSites(imp);
  if (imp.kind !== "named" || imp.local === imp.imported) {
    return sites;
  }
  const localSites = sites.filter((site) => site.importBinding === "local");
  return localSites.length > 0 ? localSites : sites;
}

export function importBindingDeclarationRangeKeys(moduleIndex: ModuleIndex | undefined): Set<string> {
  const keys = new Set<string>();
  if (!moduleIndex) return keys;
  for (const imp of moduleIndex.imports) {
    const { importedRange, localRange } = bindingTokenRanges(imp);
    if (importedRange) keys.add(rangeIdentityKey(importedRange));
    if (localRange) keys.add(rangeIdentityKey(localRange));
  }
  return keys;
}

function structurallyExportsDefinition(
  index: ProjectIndex,
  moduleFile: string,
  exportedName: string,
  def: SymbolDef,
  definitionExportedNames: readonly string[],
  visited: Set<string> = new Set(),
): boolean {
  const normalizeIdentifier =
    supportForFileWithoutHeaderSample(moduleFile, index.languageExtensions)?.normalizeIdentifier ?? ((name) => name);
  const canonicalName = normalizeIdentifier(exportedName);
  const fileKey = fileIdentityKey(moduleFile);
  const visitKey = `${fileKey}::${canonicalName}`;
  if (visited.has(visitKey)) return false;
  visited.add(visitKey);
  if (
    fileKey === fileIdentityKey(def.file) &&
    definitionExportedNames.some((name) => normalizeIdentifier(name) === canonicalName)
  ) {
    return true;
  }
  const moduleIndex = index.byFile.get(fileKey);
  if (!moduleIndex) return false;
  for (const entry of moduleIndex.exports) {
    if (entry.type === "local") {
      if (
        normalizeIdentifier(entry.exportedAs) === canonicalName &&
        sameDef(entry.target, def, index.languageExtensions)
      ) {
        return true;
      }
      continue;
    }
    if (entry.type === "reexport" && normalizeIdentifier(entry.exportedAs) === canonicalName) {
      if (
        structurallyExportsDefinition(
          index,
          entry.fromModule,
          entry.sourceSpecifier || exportedName,
          def,
          definitionExportedNames,
          visited,
        )
      ) {
        return true;
      }
    } else if (
      entry.type === "exportStar" &&
      structurallyExportsDefinition(index, entry.fromModule, exportedName, def, definitionExportedNames, visited)
    ) {
      return true;
    }
  }
  return false;
}

/** Recover overload candidates through real exports, never the unresolved-import name shortcut. */
export function cppCanonicalStructuralExport(
  index: ProjectIndex,
  targetFile: string,
  exportedName: string,
  def: SymbolDef,
  rules: ReferenceHooks,
): boolean {
  if (!rules.structuralOverloadExports) return false;
  return structurallyExportsDefinition(index, targetFile, exportedName, def, []);
}

function isUnresolvedIndexedImport(
  index: ProjectIndex,
  imp: ImportBinding,
  def: SymbolDef,
  exportedNames: readonly string[],
  languageId: string,
  rules: ReferenceHooks,
): boolean {
  if (ambiguousImportMayReach(index, imp, def, exportedNames, languageId, rules)) return true;
  if (typeof imp.resolved !== "string") return false;
  let importedName: string;
  if (imp.kind === "named") importedName = imp.imported;
  else if (imp.kind === "default") importedName = "default";
  else return false;
  if (!structurallyExportsDefinition(index, imp.resolved, importedName, def, exportedNames)) return false;
  return !importCanReferenceDefinition(index, imp, def, exportedNames, languageId, rules);
}

/**
 * The flagged files of the candidate list, then the scanned list, then the first `receiverPrefix` modules of the
 * module table, in the order a Map filled from those three in sequence visits its keys: each file where it was first
 * listed, spelled as it was listed last. `flaggedPrefix` holds the table's flagged modules in table order, so the
 * prefix is read from the few flagged files and never listed.
 */
function flaggedScanFiles(
  index: ProjectIndex,
  candidateFiles: readonly string[],
  scannedFiles: readonly string[],
  receiverPrefix: number,
  flaggedPrefix: readonly FlaggedModule[],
  isFlagged: (moduleIndex: ModuleIndex) => boolean,
): Map<string, FileId> {
  const flagged = new Map<string, FileId>();
  const consider = (file: FileId): void => {
    const key = fileIdentityKey(file);
    const moduleIndex = index.byFile.get(key);
    if (moduleIndex && isFlagged(moduleIndex)) flagged.set(key, file);
  };
  for (const file of candidateFiles) consider(file);
  for (const file of scannedFiles) consider(file);
  for (const entry of flaggedPrefix) {
    if (entry.rank >= receiverPrefix) break;
    flagged.set(entry.key, entry.file);
  }
  return flagged;
}

function parserDegradedCandidateFiles(
  index: ProjectIndex,
  candidateFiles: readonly string[],
  scannedFiles: readonly string[],
  receiverPrefix: number,
): { files: FileId[]; hasUnlistedCandidate: boolean } {
  const report = index.buildReport?.backend?.parser;
  const reportFacts = report ? parserReportFactsFor(report) : undefined;
  const table = receiverPrefix ? referenceModuleTable(index) : undefined;
  const scanned = new Set(scannedFiles.map((file) => fileIdentityKey(file)));
  const isScanned = (key: string): boolean => {
    if (scanned.has(key)) return true;
    const rank = table?.rankByKey.get(key);
    return rank !== undefined && rank < receiverPrefix;
  };
  const affected: FileId[] = [];
  const seen = new Set<string>();
  for (const entry of reportFacts?.entries ?? []) {
    if (!isScanned(entry.key) || seen.has(entry.key)) continue;
    seen.add(entry.key);
    affected.push(entry.file);
  }
  const withoutParseInfo = flaggedScanFiles(
    index,
    candidateFiles,
    scannedFiles,
    receiverPrefix,
    receiverPrefix ? coverageFacts(index).withoutParseInfo : [],
    (moduleIndex) => moduleIndex.parseErrorRanges === undefined,
  );
  for (const [key, file] of withoutParseInfo) {
    if (seen.has(key)) continue;
    seen.add(key);
    affected.push(file);
  }
  if (!report || !reportFacts) return { files: affected, hasUnlistedCandidate: false };

  let hasUnlistedCandidate = false;
  if (report.total > report.files.length) {
    for (const fileKey of scanned) {
      if (reportFacts.listed.has(fileKey)) continue;
      hasUnlistedCandidate = true;
      break;
    }
    for (let rank = 0; table && !hasUnlistedCandidate && rank < receiverPrefix; rank += 1) {
      hasUnlistedCandidate = !reportFacts.listed.has(table.entries[rank]!.key);
    }
  }
  return { files: affected, hasUnlistedCandidate };
}

export function buildIndexedCandidateCoverage(args: {
  index: ProjectIndex;
  def: SymbolDef;
  languageId: string;
  exportedNames: readonly string[];
  candidateFiles: readonly string[];
  scannedFiles: readonly string[];
  /**
   * How many files, counted from the start of the index's module table (`referenceModuleTable`), were also
   * scanned: the receiver scan of a member definition visits the table in order and stops at its limit. They
   * are not listed in `scannedFiles`, so coverage reads the few files of the table that affect it.
   */
  receiverScannedFileCount?: number;
  truncated: boolean;
  /**
   * Reference strategies applicable to this definition and the subset that actually ran.
   * Optional so existing callers compile unchanged; without it coverage keeps its historical
   * file-count behavior. When supplied, an applicable strategy absent from `executed` reports
   * `strategy_unavailable`.
   */
  strategies?: ReferenceStrategyReport;
  strategyUnavailableFiles?: readonly FileId[];
  /** Candidate files whose import the language leaves unbound although it spells the definition's qualified name. */
  unboundImportFiles?: readonly FileId[];
}): ReferenceCoverage {
  const {
    index,
    def,
    languageId,
    exportedNames,
    candidateFiles,
    scannedFiles,
    receiverScannedFileCount = 0,
    truncated,
    strategies,
    strategyUnavailableFiles = [],
    unboundImportFiles = [],
  } = args;
  const reasons: ReferenceCoverageReason[] = [];
  const affectedFiles: FileId[] = [];
  const affectedSeen = new Set<string>();
  const addAffected = (file: FileId): void => {
    const key = fileIdentityKey(file);
    if (affectedSeen.has(key)) return;
    affectedSeen.add(key);
    affectedFiles.push(file);
  };

  const degraded = parserDegradedCandidateFiles(index, candidateFiles, scannedFiles, receiverScannedFileCount);
  if (degraded.files.length || degraded.hasUnlistedCandidate) {
    reasons.push("parser_degraded");
    for (const file of degraded.files) addAffected(file);
  }

  const referenceRules = referenceRulesFor(languageId);
  if (referenceRules.parseErrorCoverage !== "ignore") {
    // tree-sitter-scss reports ERROR on supported module syntax; revisit after the planned grammar fork.
    const parseErrorFiles = flaggedScanFiles(
      index,
      candidateFiles,
      scannedFiles,
      receiverScannedFileCount,
      receiverScannedFileCount ? coverageFacts(index).withParseErrors : [],
      (moduleIndex) => !!moduleIndex.parseErrorRanges?.length,
    );
    if (parseErrorFiles.size) {
      reasons.push("parse_error");
      for (const file of parseErrorFiles.values()) addAffected(file);
    }
  }

  const unresolvedFiles: FileId[] = [...unboundImportFiles];
  for (const fileId of candidateFiles) {
    const indexedModule = index.byFile.get(fileIdentityKey(fileId));
    if (!indexedModule) continue;
    const moduleIndex = withCsharpGlobalUsings(index, indexedModule);
    if (
      moduleIndex.imports.some((imp) =>
        isUnresolvedIndexedImport(index, imp, def, exportedNames, languageId, referenceRules),
      )
    ) {
      unresolvedFiles.push(fileId);
    }
  }
  if (unresolvedFiles.length) {
    reasons.push("unresolved_import");
    for (const file of unresolvedFiles) addAffected(file);
  }
  if (strategyUnavailableFiles.length) {
    reasons.push("strategy_unavailable");
    for (const file of strategyUnavailableFiles) addAffected(file);
  }

  if (strategies) {
    const executed = new Set(strategies.executed);
    if (strategies.applicable.some((strategy) => !executed.has(strategy))) {
      reasons.push("strategy_unavailable");
    }
  }

  if (phpNameEquivalenceGaps.get(index)?.has(definitionIdentityKey(def))) {
    reasons.push("name_equivalence_unavailable");
  }

  if (phpUnindexedTraitGaps.get(index)?.has(definitionIdentityKey(def))) {
    reasons.push("unindexed_trait");
  }

  if (truncated) reasons.push("truncated");

  if (!reasons.length) {
    return { scope: "indexed_candidates", state: "complete" };
  }
  const rankByKey = affectedFiles.length > 1 ? referenceModuleTable(index).rankByKey : undefined;
  affectedFiles.sort((left, right) => {
    const leftRank = rankByKey?.get(fileIdentityKey(left));
    const rightRank = rankByKey?.get(fileIdentityKey(right));
    if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank;
    return compareStrings(left, right);
  });
  return {
    scope: "indexed_candidates",
    state: "partial",
    reasons: REFERENCE_COVERAGE_REASON_ORDER.filter((reason) => reasons.includes(reason)),
    ...(affectedFiles.length ? { affectedFiles } : {}),
  };
}
