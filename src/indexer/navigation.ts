import { isGeneratedMember } from "../languages/generated-members.js";
import { MEMBER_LOOKUP_POLICIES, memberLookupPolicyFor } from "./member-lookup-policies/index.js";
import { referenceRulesFor } from "./name-lookup-policies/reference-rules.js";
import type { ReferenceHooks } from "./name-resolution-types.js";
import { supportForFileWithoutHeaderSample, type LanguageExtensionMap, type LanguageSupport } from "../languages.js";
import { isUnsupportedParserInputError } from "../languages/file-prep.js";
import { engineDefinition, engineReferences, opensNamespace, type NewNameOptions } from "../engine/navigation.js";
import { engineFileOf } from "../engine/view.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import {
  isSyntaxProjectionLimitError,
  parseNavigationContext,
  syntaxTreeUnavailablePublicReason,
  type ParsedFileContext,
} from "./parse-context.js";
import {
  assertQuerySourceForIndex,
  createLoadingParsedFileProvider,
  ensureParsedContextForIndex,
  assertIndexedOversizedSourceCurrent,
  withParsedFiles,
} from "./parsed-cache.js";
import { getCompilationUnitPeers, IMPLICIT_UNIT_LANGUAGES } from "./compilation-units.js";
import { BloomFilter, isBloomIdentifierToken } from "../util/bloom-filter.js";
import { getReverseNeighbors, graphAdjacencyFor } from "../graphs/adjacency.js";
import { MEMBER_ACCESS_ROWS, memberSyntaxNamesFreeFunction } from "../util/member-access-tables.js";
import { receiverSyntaxDeps } from "../graphs/symbol-graph-detailed/receiver-calls.js";
import {
  memberLookupDeps,
  resolveMemberAccessDefinition,
  resolvePhpObjectCreationTarget,
  resolveRubySuperDefinition,
  sharedOwnerMemberUnitComplete,
  supportsReceiverMemberNavigation,
} from "./navigation-goto.js";
import { findClosestBinding, findDeclarationNameNode, getOrBuildScopeIndex } from "./navigation-local.js";
import { findClosestScopeBinding } from "./scope-lookup.js";
import { isExplicitMethodCall, scopeNodesFor } from "./scope-nodes.js";
import { UNPLACED_NAME_REASON } from "./ambiguous-resolution.js";
import { findRubyReopenedConstantParts, resolveStarImportedNamespace } from "./star-import-precedence.js";
import { createNavigationProvenance, okGoToResult } from "./navigation-provenance.js";
import {
  getPhpQualifiedReference,
  inferPhpQualifiedReferenceImportType,
  isPhpCaseInsensitiveSymbolKind,
  isPhpUsePath,
  normalizePhpQualifiedReference,
  phpLastIdentifierSegment,
} from "./navigation-php.js";
import { ensurePhpNamespaceSymbolIndex, phpReferenceRoleMatchesKind } from "./php-namespace-symbols.js";
import {
  buildIndexedCandidateCoverage,
  buildPhpQualifiedNames,
  labelledCallNames,
  markNameEquivalenceGap,
  describeReferenceStrategies,
  collectVerifiedNamedNodeReferences,
  findUnprovenNamedOccurrenceFile,
  isMemberAccessPropertyRange,
  type VerifiedNamedNodeReference,
  getCachedScope,
  getCachedReferenceCandidateFiles,
  getCandidateReferenceNames,
  hasExpandedNamedImport,
  importBindingDeclarationRangeKeys,
  importBindingIdentityVerificationSites,
  importBindingReferenceSites,
  rangeIdentityKey,
  referenceSiteKey,
  visitNamedNodeSpellings,
} from "./navigation-references.js";
import {
  resolveExport,
  resolveImported,
  resolveModuleExports,
  resolvePhpExportByImportType,
} from "./navigation-resolve.js";
import { namespaceReexportOwners, referenceModuleTable } from "./reference-query-index.js";
import {
  extractEnclosingBlock,
  extractLineContext,
  isMemberDefinition,
  listedReferenceTokens,
  rangeContains,
  sameDef,
} from "./reference-context.js";
import { DEFAULT_REF_CONTEXT_LINES } from "./shared.js";
import { inheritedContractImplementationFiles } from "./inherited-contract-implementations.js";
import { fileBindingIsUnshadowed, type ScopeIndex } from "./scope.js";
import { type FileId, type Range } from "../types.js";
import { resolveImportSpecifier } from "../util/resolution.js";
import { fileIdentityKey } from "../util/paths.js";
import { sliceText, toRange } from "../util/ast.js";
import { foldPhpIdentifierCase } from "../util/identifiers.js";
import {
  collectMemberAccessChain,
  getMemberAccessParts,
  isMemberAccessNode,
  isMemberObjectIdentifier,
  isMemberReferencePropertyIdentifier,
  isReceiverNameNode,
} from "../util/member-access.js";
import type { Binding } from "./scope-types.js";
import {
  type FindReferencesResult,
  type GoToRequest,
  type GoToResult,
  type ImportBinding,
  type ModuleIndex,
  type ProjectIndex,
  type Reference,
  type ReferenceCoverage,
  type ResolutionProvenance,
  type SymbolDef,
  SymbolKind,
} from "./types.js";
import {
  findSqlReferences,
  goToSqlDefinition,
  sqlPositionIsProvenObjectOrRoutineMention,
} from "../languages/sql/navigation.js";
import {
  findScssReferences,
  goToScssDefinition,
  scssSelectorUsesUntracked,
  UNPROVEN_SCSS_LOCAL_READ_REASON,
} from "../languages/scss/navigation.js";
import {
  scssBlockLocalExistenceUnproven,
  scssFactsForFile,
  scssFlowLocalUnproven,
  scssLocalReadMissingInRecovery,
  scssLocalSpellingGap,
  scssMemberForDefinition,
  scssNearerEquivalentLocal,
  scssScopedCallableDynamicUnproven,
  scssScopedCallableReferences,
} from "../languages/scss/resolution.js";
import {
  phpImportAtPosition,
  resolveBareName,
  resolvePositionedName,
  settleNameResolution,
  type BareNameUse,
} from "./name-resolution.js";
import { replaceContents } from "../util/collections.js";
import { compareStrings } from "../util/strings.js";
import { toTreeSitterPosition } from "./shared.js";

export { resolveExport, resolveImported } from "./navigation-resolve.js";
const MAX_REFERENCE_NAMESPACE_DEPTH = 8;
const MAX_REFERENCE_NAMESPACE_PATHS = 64;

/** Whether a file imports one that the Rust engine does not read. */
function importsOlderFile(index: ProjectIndex, module: ModuleIndex): boolean {
  return module.imports.some(
    ({ resolved }) =>
      typeof resolved === "string" && !engineFileOf(index, resolved) && index.byFile.has(fileIdentityKey(resolved)),
  );
}

function shouldPreserveImportAlias(binding: ImportBinding, definitionName: string): boolean {
  if (binding.kind === "default") return true;
  if (binding.kind !== "named") return false;
  if (binding.explicitAlias) return true;
  // A header's synthesized `ns::name` spelling is not an alias for the name token.
  if (binding.includeForm && binding.local.endsWith(`::${definitionName}`)) return false;
  return binding.local !== definitionName;
}

function importScanTarget(imp: ImportBinding): string | undefined {
  // A C# directive that an enclosing namespace shadows resolves nothing, so it is verified like an unresolved import.
  return typeof imp.resolved === "string" ? imp.resolved : undefined;
}

export async function goToDefinition(
  index: ProjectIndex,
  req: GoToRequest,
  parsedContext?: ParsedFileContext,
): Promise<GoToResult> {
  return engineDefinition(index, req) ?? (await goToDefinitionInternal(index, req, parsedContext));
}

async function goToDefinitionInternal(
  index: ProjectIndex,
  req: GoToRequest,
  parsedContext?: ParsedFileContext,
  propagateProjectionLimit = false,
): Promise<GoToResult> {
  const { file, line, column } = req;
  const mod = index.byFile.get(fileIdentityKey(file));
  if (!mod) return { status: "not_found", reason: "File not indexed" };
  assertQuerySourceForIndex(index, file);

  const sqlResult = await goToSqlDefinition(index, req);
  if (sqlResult) return sqlResult;
  const scssResult = await goToScssDefinition(index, req);
  if (scssResult) return scssResult;

  let context: ParsedFileContext;
  try {
    context = parsedContext ?? (await ensureParsedContextForIndex(index, file));
  } catch (error) {
    if (isSyntaxProjectionLimitError(error)) {
      if (propagateProjectionLimit) throw error;
      return { status: "not_found", reason: syntaxTreeUnavailablePublicReason(error) };
    }
    throw error;
  }
  const sup = context.sup;
  const source = context.source;
  const tree = context.tree;
  // The member rules the positioned stages below read, selected once for the query's language.
  const memberPolicy = MEMBER_LOOKUP_POLICIES[sup.id];
  const receiverRules = memberPolicy?.receiverResolution;
  const roleQualifiedNames = !!memberPolicy?.roleQualifiedImports;
  if (memberPolicy?.namespaceClassNames) await ensurePhpNamespaceSymbolIndex(index);

  const pos = toTreeSitterPosition({ line, column });
  let node: SyntaxNodeLike | null = tree.rootNode.descendantForPosition(pos, pos);

  while (node && (node.type === "," || node.type === ".")) node = node.parent;
  if (!node) return { status: "not_found", reason: "No node at position" };

  const superCallType = receiverRules?.syntax?.superCallType;
  if (superCallType && node.type === superCallType) {
    const target = await resolveRubySuperDefinition(index, mod, node, source);
    if (!target) return { status: "not_found", reason: "No matching Ruby superclass method" };
    return okGoToResult(index, target, { resolution: "member-access", confidence: "medium" });
  }
  const keyword = receiverRules?.syntax?.keywordConstruction?.(node, source, sup, receiverSyntaxDeps);
  if (keyword) {
    const created = resolvePhpObjectCreationTarget(index, mod, keyword, source, sup);
    if (!created) return { status: "not_found", reason: "No matching PHP class" };
    return okGoToResult(index, created, { resolution: "member-access", confidence: "medium" });
  }

  const shorthandId = sup.nodeTypes.shorthandPropertyIdentifier ?? [];
  const isId = sup.nodeTypes.identifier.includes(node.type) || shorthandId.includes(node.type);
  let name: string | null = isId ? sliceText(node, source) : null;
  const phpQualifiedReference = roleQualifiedNames ? getPhpQualifiedReference(node, source) : null;

  if (!name) {
    const declNameNode = findDeclarationNameNode(sup, node);
    if (declNameNode) {
      name = sliceText(declNameNode, source);
    }
  }

  const phpImport = roleQualifiedNames ? phpImportAtPosition(mod.imports, pos.row, pos.column) : undefined;
  const phpImportType = roleQualifiedNames
    ? (phpImport?.phpImportType ?? (phpImport && "class") ?? inferPhpQualifiedReferenceImportType(node))
    : undefined;

  // A lambda's receiver comes from its callee's declaration, which go-to-definition resolves at the callee.
  const resolveLambdaCallee = async (callee: SyntaxNodeLike): Promise<SymbolDef | null> => {
    const { line: calleeLine, column: calleeColumn } = toRange(callee).start;
    const resolved = await goToDefinition(index, { file, line: calleeLine, column: calleeColumn }, context);
    return resolved.status === "ok" ? resolved.definition : null;
  };

  if (sup.supportsCrossModuleSymbols) {
    let memberAccessNode: SyntaxNodeLike | null = null;
    if (node.parent && isMemberAccessNode(sup, node.parent)) {
      memberAccessNode = node.parent;
    }
    // A receiverless call (Java `hit()`) reuses the member-call node with the name in both slots;
    // it is a bare name, so the shared lookup (implicit members, imports, package) decides it.
    const receiverless = !!memberAccessNode && isReceiverlessMemberCall(sup, memberAccessNode);
    const scopeIndex = memberAccessNode ? getOrBuildScopeIndex(index, file, source, sup, mod, tree) : null;
    const memberAccessResult =
      !receiverless &&
      !isExplicitMethodCall(scopeNodesFor(sup.id), node) &&
      (await resolveMemberAccessDefinition({
        index,
        mod,
        node,
        source,
        tree,
        sup,
        resolvePositionedName,
        resolveCallee: resolveLambdaCallee,
        ...(scopeIndex
          ? {
              scopeIndex,
              resolveLexicalBinding: (receiver) => {
                if (!isReceiverNameNode(sup, receiver.type)) return null;
                const receiverName = sliceText(receiver, source);
                const binding = findClosestScopeBinding(scopeIndex, receiverName, receiver, sup);
                if (
                  binding?.kind === "importDefault" ||
                  binding?.kind === "importNamed" ||
                  binding?.kind === "namespace"
                ) {
                  return null;
                }
                return findClosestBinding(scopeIndex, file, receiverName, receiver, sup);
              },
            }
          : {}),
      }));
    if (memberAccessResult) {
      return memberAccessResult;
    }
    if (isUnresolvedReceiverMemberProperty(sup, node)) {
      return { status: "not_found", reason: "No matching receiver member definition" };
    }
  }

  if (phpQualifiedReference && index.projectRoot) {
    const importPath = isPhpUsePath(node);
    const normalizedQualifiedReference = importPath
      ? (phpImport?.from ?? phpQualifiedReference).replace(/^\\+/, "")
      : normalizePhpQualifiedReference(phpQualifiedReference, source, tree, node, mod.imports);
    if (normalizedQualifiedReference?.includes("\\") && (phpImportType || importPath)) {
      const resolvedTarget = await resolveImportSpecifier(
        index.projectRoot,
        file,
        normalizedQualifiedReference,
        sup.id,
        phpImportType ? { phpImportType } : undefined,
      );
      if (typeof resolvedTarget === "string") {
        const exportedName = normalizedQualifiedReference.slice(normalizedQualifiedReference.lastIndexOf("\\") + 1);
        if (exportedName) {
          const hit = resolvePhpExportByImportType(index, resolvedTarget, exportedName, phpImportType);
          if (hit?.kind === "resolved") {
            return okGoToResult(index, hit.def, {
              via: { importedFrom: resolvedTarget, exportedName },
              resolution: "php-qualified",
              confidence: "high",
            });
          }
        }
      }
    }
  }

  if (name) {
    const scopeIndex = getOrBuildScopeIndex(index, file, source, sup, mod, tree);
    const files = createLoadingParsedFileProvider(index, { file, parsed: context });
    const use: BareNameUse = {
      index,
      mod,
      file,
      parsed: context,
      scopeIndex,
      files,
      node,
      name,
      ...(phpImportType ? { phpImportType } : {}),
      ...(phpImport ? { phpImport } : {}),
    };
    const nameOptions = {
      resolveCallee: resolveLambdaCallee,
    };
    const resolution = await withParsedFiles(files, () => resolveBareName(use));
    const settled = await settleNameResolution(use, resolution, nameOptions);
    if (settled) return settled;
  }

  const localAtPosition = mod.locals.find(
    (local) => local.range.start.index === node.startIndex && local.range.end.index === node.endIndex,
  );
  if (localAtPosition && !localAtPosition.swiftExtensionOwner) {
    return okGoToResult(index, localAtPosition, {
      resolution: "exact",
      confidence: "high",
    });
  }

  return {
    status: "not_found",
    reason: UNPLACED_NAME_REASON,
  };
}

/** Whether a member-access node has no receiver distinct from its member name. */
function isReceiverlessMemberCall(sup: LanguageSupport, access: SyntaxNodeLike): boolean {
  const { object, property } = getMemberAccessParts(sup, access);
  return !!property && (!object || object.startIndex === property.startIndex);
}

/** The member access a name belongs to where the language wraps member names in `wrapperType` nodes. */
function wrappedMemberAccess(sup: LanguageSupport, wrapperType: string, node: SyntaxNodeLike): SyntaxNodeLike | null {
  if (node.parent?.type !== wrapperType) return null;
  const access = node.parent.parent;
  return access && isMemberAccessNode(sup, access) ? access : null;
}

function isUnresolvedReceiverMemberProperty(sup: LanguageSupport, node: SyntaxNodeLike): boolean {
  // The query language's member-access shape, selected before the parent walk.
  const accessRow = MEMBER_ACCESS_ROWS[sup.id];
  const wrapperType = accessRow?.memberNameWrapperType;
  const parent = (wrapperType ? wrappedMemberAccess(sup, wrapperType, node) : null) ?? node.parent;
  if (!parent) return false;
  if (!supportsReceiverMemberNavigation(sup.id)) return false;
  if (!isMemberAccessNode(sup, parent)) return false;
  const { object, property } = getMemberAccessParts(sup, parent, accessRow);
  if (!property || node.id !== property.id) return false;
  // Unqualified calls reuse member-call nodes with the name in both slots.
  if (!object || object.startIndex === property.startIndex) return false;
  // Namespace and nested-type qualification still resolve through the language
  // paths below; only value-receiver members must not fall back to a bare name.
  if (parent.type === "qualified_name" || parent.type === "scope_resolution" || parent.type === "namespace_name") {
    return false;
  }
  if (
    (parent.type === "scoped_call_expression" ||
      parent.type === "class_constant_access_expression" ||
      parent.type === "scoped_property_access_expression") &&
    (object.type === "qualified_name" || object.type === "namespace_name")
  ) {
    return false;
  }
  // Go `o.Name` and C `obj.field` are member-access nodes but not method calls.
  if (parent.type === "selector_expression") {
    const grandparent = parent.parent;
    const called = grandparent !== null && (grandparent.type === "call_expression" || grandparent.type === "call");
    if (!called) return false;
  }
  return true;
}

type FindReferencesRequest = { file: FileId; line: number; column: number } | { def: SymbolDef };

type FindReferencesOptions = {
  context?: "line" | "block";
  lines?: number;
  blockMaxLines?: number;
  maxReferences?: number;
};

export type NamedOccurrenceProof = (
  hasEdit?: (file: FileId, range: Range) => boolean,
  editsDeclaration?: (definition: SymbolDef) => boolean,
) => Promise<ReferenceCoverage | undefined>;

type FindRenameReferencesOptions = FindReferencesOptions &
  NewNameOptions & {
    /** Exact declarations that the same preview already plans to edit. */
    includesInheritedDeclaration?: (definition: SymbolDef) => boolean;
    /** A reference group adds this declaration to the same preview without rescanning its uses. */
    includeCounterpart?: (definition: SymbolDef, origin: SymbolDef) => void;
    /** An internal family-discovery probe must not change which edits the preview collects. */
    skipNamedOccurrenceProof?: true;
    /** A preview runs the proof after its declaration family and all edit ranges are known. */
    deferNamedOccurrenceProof?: (proof: NamedOccurrenceProof) => void;
  };

export async function findReferences(
  index: ProjectIndex,
  req: FindReferencesRequest,
  opts?: FindReferencesOptions,
): Promise<FindReferencesResult> {
  return findReferencesInternal(index, req, opts, "all");
}

/** Internal bounded lookup for consumers that need usage sites, not declaration sites. */
export async function findUsageReferences(
  index: ProjectIndex,
  req: FindReferencesRequest,
  opts?: FindReferencesOptions,
): Promise<FindReferencesResult> {
  return findReferencesInternal(index, req, opts, "usages");
}
/** Internal bounded lookup for semantic rename sites after preserved aliases are excluded. */
export async function findRenameReferences(
  index: ProjectIndex,
  def: SymbolDef,
  opts?: FindRenameReferencesOptions,
): Promise<FindReferencesResult> {
  return findReferencesInternal(index, { def }, opts, "rename");
}

/** Adds the requested `line` or `block` context to each reference, parsing each file once. */
export async function attachReferenceContext(
  index: ProjectIndex,
  refs: readonly Reference[],
  opts: FindReferencesOptions | undefined,
): Promise<void> {
  if (!opts?.context) return;
  const perFileCache = new Map<string, { source: string; tree: SyntaxTreeLike; sup: LanguageSupport }>();
  for (const ref of refs) {
    let cached = perFileCache.get(fileIdentityKey(ref.file));
    if (!cached) {
      const parsed = await ensureParsedContextForIndex(index, ref.file);
      cached = { source: parsed.source, tree: parsed.tree, sup: parsed.sup };
      perFileCache.set(fileIdentityKey(ref.file), cached);
    }
    if (opts.context === "line") {
      const lines = opts.lines ?? DEFAULT_REF_CONTEXT_LINES;
      ref.context = extractLineContext(cached.source, ref.range.start.line, lines);
    } else if (opts.context === "block") {
      const maxLines = opts.blockMaxLines ?? 60;
      ref.context = extractEnclosingBlock(cached.source, cached.tree, ref.range, maxLines, cached.sup);
    }
  }
}

export async function canonicalizeReferenceDefinition(
  index: ProjectIndex,
  def: SymbolDef,
  position: Pick<GoToRequest, "file" | "line" | "column"> = {
    file: def.file,
    line: def.range.start.line,
    column: def.range.start.column,
  },
): Promise<GoToResult | null> {
  // C++ opens a namespace in several places, and its first one stands for all of them.
  if (def.kind !== SymbolKind.Class || !opensNamespace(index, def)) return null;
  return await goToDefinition(index, position);
}

async function findReferencesInternal(
  index: ProjectIndex,
  req: FindReferencesRequest,
  opts: FindRenameReferencesOptions | undefined,
  collectionMode: "all" | "usages" | "rename",
): Promise<FindReferencesResult> {
  assertQuerySourceForIndex(index, "def" in req ? req.def.file : req.file);
  const engineAnswer = engineReferences(index, req, collectionMode, opts);
  if (engineAnswer) {
    if (engineAnswer.status === "ok") await attachReferenceContext(index, engineAnswer.references, opts);
    return engineAnswer;
  }
  let def: SymbolDef | null = null;
  let provenance: ResolutionProvenance | undefined;
  if ("def" in req) {
    def = req.def;
    provenance = createNavigationProvenance("exact", "high");
    const canonical = await canonicalizeReferenceDefinition(index, def);
    if (canonical?.status === "ok") {
      def = canonical.definition;
      provenance = canonical.provenance;
    }
  } else {
    const module = index.byFile.get(fileIdentityKey(req.file));
    // A SQL definition spans its whole statement, so a position inside it can name another object: the
    // function a trigger runs, a call in a routine body, or a table a view reads. Resolve that name first.
    const sqlTarget = module ? await goToSqlDefinition(index, req) : null;
    const localAtPosition = module?.locals.find((local) =>
      rangeContains(local.range, {
        row: req.line,
        column: req.column,
      }),
    );
    // A column can share a table's name. Only a syntactically proven object or routine mention
    // overrides the definition that encloses the position; a column stays on that definition.
    const namesObject =
      sqlTarget && localAtPosition ? await sqlPositionIsProvenObjectOrRoutineMention(index, req) : false;
    // A proven mention that no single definition owns, such as an overloaded callee, is unresolved.
    // It is not a reference to the definition around it.
    if (namesObject && sqlTarget?.status === "not_found") return { status: "not_found", reason: sqlTarget.reason };
    const sqlMention = sqlTarget?.status === "ok" && (!localAtPosition || namesObject);
    if (sqlMention && sqlTarget?.status === "ok") {
      def = sqlTarget.definition;
      provenance = sqlTarget.provenance;
    } else if (localAtPosition && !localAtPosition.swiftExtensionOwner) {
      def = localAtPosition;
      provenance = createNavigationProvenance("exact", "high");
      const canonical = await canonicalizeReferenceDefinition(index, def, {
        file: req.file,
        line: req.line,
        column: req.column,
      });
      if (canonical?.status === "ok") {
        def = canonical.definition;
        provenance = canonical.provenance;
      }
    } else {
      try {
        const gotoResult = await goToDefinitionInternal(index, req, undefined, true);
        if (gotoResult.status === "ok") {
          def = gotoResult.definition;
          provenance = gotoResult.provenance;
        }
      } catch (error) {
        const unsupportedQueryFile =
          isUnsupportedParserInputError(error) && fileIdentityKey(error.file) === fileIdentityKey(req.file);
        if (unsupportedQueryFile) {
          return { status: "not_found", reason: "Reference collection is unavailable for non-code targets" };
        }
        if (isSyntaxProjectionLimitError(error)) {
          return { status: "not_found", reason: syntaxTreeUnavailablePublicReason(error) };
        }
        throw error;
      }
    }
  }
  if (!def) {
    return { status: "not_found", reason: "Could not resolve definition" };
  }

  const maxReferences =
    typeof opts?.maxReferences === "number" && opts.maxReferences > 0 ? opts.maxReferences : undefined;
  // SQL, Terraform and SCSS keep coverage from their language-specific reference finders.
  const sqlReferences = await findSqlReferences(index, def, {
    // A SQL definition spans its whole statement, so rename finds the declaration's name through here.
    includeDefinition: collectionMode !== "usages",
    // Rename edits the name in `public.f`, not the qualifier that comes with it.
    renameRanges: collectionMode === "rename",
    ...(maxReferences === undefined ? {} : { maxReferences }),
  });
  if (sqlReferences) return sqlReferences;
  const scssReferences = await findScssReferences(index, def, {
    includeDefinition: collectionMode === "all",
    ...(maxReferences === undefined ? {} : { maxReferences }),
  });
  if (scssReferences) {
    if (scssReferences.status === "ok") await attachReferenceContext(index, scssReferences.references, opts);
    return scssReferences;
  }

  const definitionFile = def.file;
  const definitionSiteKey = referenceSiteKey(definitionFile, def.range);
  let counterpartSiteKey: string | undefined;
  const includeReference = (ref: Reference): boolean => {
    if (collectionMode === "all") return true;
    const site = referenceSiteKey(ref.file, ref.range);
    if (ref.via?.reexport || site === definitionSiteKey || site === counterpartSiteKey) return false;
    if (collectionMode === "usages") return ref.via?.importBinding === undefined;
    if (ref.via?.namespaceMember) return ref.via.namespaceMember === def.localName;
    const binding = ref.via?.import;
    if (!binding || binding.kind === "star" || binding.kind === "namespace") return true;
    if (ref.via?.importBinding === "imported" && binding.kind === "named" && binding.imported === def.localName) {
      return true;
    }
    return !shouldPreserveImportAlias(binding, def.localName);
  };
  const verifiedReferenceFilter = (fileId: string): ((reference: VerifiedNamedNodeReference) => boolean) => {
    // Already-collected sites must not consume the bounded scan's lookahead slot.
    if (collectionMode === "all") return (reference) => !seenRefs.has(referenceSiteKey(fileId, reference.range));
    return (reference) => {
      const site = referenceSiteKey(fileId, reference.range);
      return !reference.via?.reexport && site !== definitionSiteKey && site !== counterpartSiteKey;
    };
  };
  let parsedContext: ParsedFileContext;
  try {
    parsedContext = await ensureParsedContextForIndex(index, definitionFile);
  } catch (error) {
    const unsupportedTargetFile =
      isUnsupportedParserInputError(error) && fileIdentityKey(error.file) === fileIdentityKey(definitionFile);
    if (unsupportedTargetFile) {
      return { status: "not_found", reason: "Reference collection is unavailable for non-code targets" };
    }
    if (isSyntaxProjectionLimitError(error)) {
      return { status: "not_found", reason: syntaxTreeUnavailablePublicReason(error) };
    }
    throw error;
  }
  const referenceRules = referenceRulesFor(parsedContext.sup.id);
  const exportedNameSeparator = referenceRules.exportedNameSeparator;
  const unprobeableNameScan = referenceRules.unprobeableNameScan;

  const mod = index.byFile.get(fileIdentityKey(definitionFile));
  if (!mod) return { status: "not_found", reason: "Module not found" };
  // The definition language's member rules, selected once for the query.
  const memberPolicy = memberLookupPolicyFor(parsedContext.sup.id);

  const refs: Reference[] = [];
  const seenRefs = new Map<string, number>();
  let collectedWithoutEditing: Reference[] | undefined;
  const collectionLimit = maxReferences !== undefined ? maxReferences + 1 : undefined;
  const hasReachedCollectionLimit = (): boolean => collectionLimit !== undefined && refs.length >= collectionLimit;
  const remainingCollectionSlots = (): number | undefined =>
    collectionLimit !== undefined ? Math.max(0, collectionLimit - refs.length) : undefined;
  const referenceMetadataRank = (ref: Reference): number => {
    if (ref.via?.importBinding === "imported") return 2;
    return ref.via?.namespaceMember ? 1 : 0;
  };
  const pushRef = (ref: Reference): void => {
    if (!includeReference(ref)) {
      if (verifiesProjectOccurrences) {
        (collectedWithoutEditing ??= []).push(ref);
      }
      return;
    }
    const key = referenceSiteKey(ref.file, ref.range);
    const existingIndex = seenRefs.get(key);
    if (existingIndex !== undefined) {
      const existing = refs[existingIndex]!;
      if (referenceMetadataRank(ref) > referenceMetadataRank(existing)) {
        refs[existingIndex] = ref;
      }
      return;
    }
    if (hasReachedCollectionLimit()) return;
    seenRefs.set(key, refs.length);
    refs.push(ref);
  };

  const site = definitionSite(index, def, parsedContext);
  const { definition, localBinding } = site;
  const projectConstant = referenceRules.projectConstant?.(definition, parsedContext);
  const referenceDefinitionName =
    projectConstant ?? site.definitionNameNode ?? syntaxNodeForDefinition(parsedContext, definition);
  // Function-scoped names, locals, parameters and type parameters confined to one file keep their existing lexical path.
  const isLexical = !!definition.functionScoped || (localBinding?.kind === "param" && !definition.isMember);
  const callNames = labelledCallNames(referenceRules.labelledParameterOwner?.(referenceDefinitionName));
  const verifiesProjectOccurrences =
    !opts?.skipNamedOccurrenceProof &&
    !referenceRules.scopedStylesheetNames &&
    !definition.typeParameter &&
    (!isLexical || !!callNames.length || (definition.isMember && collectionMode === "rename"));
  pushRef({ file: definitionFile, range: definition.range });
  if (site.firstDeclaration) pushRef({ file: definitionFile, range: site.firstDeclaration });
  const receiverReferenceSyntax = memberPolicy.receiverReferenceSyntax?.(referenceDefinitionName);
  const receiverMemberDefinition = !!receiverReferenceSyntax || isReceiverMemberDefinition(definition, parsedContext);
  const rubyReopen = projectConstant ? findRubyReopenedConstantParts(index, definition) : undefined;
  const counterpart = await memberPolicy.declarationCounterpart?.(
    index,
    definition,
    referenceDefinitionName,
    parsedContext,
  );
  const counterpartDefinition = counterpart?.definition;
  if (counterpartDefinition && collectionMode !== "all") {
    counterpartSiteKey = referenceSiteKey(counterpartDefinition.file, counterpartDefinition.range);
    if (collectionMode === "rename") opts?.includeCounterpart?.(counterpartDefinition, def);
  }
  const equivalentDefinitions = [
    ...(rubyReopen?.parts ?? []),
    ...(counterpart?.definition ? [counterpart.definition] : []),
    ...generatedPeerDefinitions(mod, definition, parsedContext.sup),
  ];
  for (const equivalent of equivalentDefinitions) {
    pushRef({ file: equivalent.file, range: equivalent.range });
  }
  const matchesReferenceDefinition = (candidate: SymbolDef): boolean =>
    sameDef(candidate, definition, index.languageExtensions) ||
    equivalentDefinitions.some((equivalent) => sameDef(candidate, equivalent, index.languageExtensions));
  const exportedNames: string[] = [];
  for (const candidate of [definition, ...equivalentDefinitions]) {
    const candidateModule = index.byFile.get(fileIdentityKey(candidate.file));
    for (const entry of candidateModule?.exports ?? []) {
      if (
        entry.type === "local" &&
        sameDef(entry.target, candidate, index.languageExtensions) &&
        !exportedNames.includes(entry.exportedAs)
      ) {
        exportedNames.push(entry.exportedAs);
      }
    }
  }
  let resolvedSites: Map<string, Promise<GoToResult>> | undefined;
  const positionKey = ({ file, line, column }: GoToRequest) => `${fileIdentityKey(file)}:${line}:${column}`;
  const rememberSite = (params: GoToRequest, result: Promise<GoToResult>): Promise<GoToResult> => {
    if (verifiesProjectOccurrences) (resolvedSites ??= new Map()).set(positionKey(params), result);
    return result;
  };
  const resolveUnrestrictedSite = (params: GoToRequest, parsed: ParsedFileContext) =>
    rememberSite(params, goToDefinition(index, params, parsed));
  const resolveCandidateDefinition = (params: GoToRequest, parsed: ParsedFileContext) =>
    rememberSite(params, goToDefinitionInternal(index, params, parsed));
  if (!exportedNames.length && !receiverMemberDefinition) {
    exportedNames.push(definition.localName);
  }

  const exportedNameSet = new Set(exportedNames);
  const phpQualifiedNames = await buildPhpQualifiedNames(index, definitionFile, definition);
  // Constant paths are visible without an import, and file-wide lexical occurrences do not prove their owner.
  const referenceName = projectConstant?.childForFieldName("name")?.text ?? definition.localName;
  const scansReceiverReferences =
    projectConstant ||
    shouldScanVerifiedReferences(definition, parsedContext, receiverMemberDefinition, referenceRules);
  // A language may also require verification across overloads in another unit peer.
  const policyVerifiedCallable =
    memberPolicy.verifiesCallableReferences && definition.kind === SymbolKind.Function && !receiverMemberDefinition;
  // A header parameter's uses also go through a language policy (members of other parts, binders the scope does not
  // model), which scope occurrences cannot reproduce: goto decides each one.
  const unprovenBinding = localBinding?.occurrencesComplete === false;
  const partialScopeBinding = referenceRules.partialOnUnprovenBinding && unprovenBinding;
  // A language that reports unresolved lexical ownership keeps the baseline's known sites; a broader
  // rescan cannot choose among the candidates and can misread a competing declaration as a use.
  const bindingNeedsVerifiedScan = unprovenBinding && !partialScopeBinding;
  const requiresSameFileVerifiedScan = policyVerifiedCallable || bindingNeedsVerifiedScan;
  let sameFileVerifiedScanExecuted = false;
  const receiverProofUnavailableFiles = new Map<string, FileId>();
  // What the bare-name scan of each JVM candidate found about the occurrences of the name, for `unboundImportFiles`.
  const occurrenceScan = new Map<string, "bound" | "unresolved">();
  const unprovenFamily = memberPolicy.referenceFamilyUnproven?.(referenceDefinitionName, mod, parsedContext);
  if (unprovenFamily) {
    receiverProofUnavailableFiles.set(fileIdentityKey(definitionFile), definitionFile);
  }
  const unprovenCounterpart = counterpart?.unprovenFile;
  if (unprovenCounterpart) receiverProofUnavailableFiles.set(fileIdentityKey(unprovenCounterpart), unprovenCounterpart);
  let memberCallOccurrencesNeedVerification = false;
  if (localBinding && !requiresSameFileVerifiedScan && !scansReceiverReferences) {
    const verifyMemberCalls = memberSyntaxNamesFreeFunction(parsedContext.sup.id);
    const verifyLexicalOccurrence = referenceRules.verifyLexicalOccurrence;
    for (const occurrence of localBinding.occurrences) {
      if (hasReachedCollectionLimit()) break;
      // A scope occurrence is not proof of a member call. Languages that invoke a free
      // function that way verify the site; an unresolvable receiver stays unavailable.
      if (verifyMemberCalls && isMemberAccessPropertyRange(parsedContext, occurrence)) {
        memberCallOccurrencesNeedVerification = true;
        continue;
      }
      if (verifyLexicalOccurrence && occurrence.start.index !== undefined) {
        const start = occurrence.start.index;
        const node = parsedContext.tree.rootNode.descendantForIndex(start, start);
        const verify = unprovenFamily || verifyLexicalOccurrence(node);
        if (verify) {
          const result = await resolveCandidateDefinition({ file: definitionFile, ...occurrence.start }, parsedContext);
          if (result.status !== "ok" && verify === "required") {
            receiverProofUnavailableFiles.set(fileIdentityKey(definitionFile), definitionFile);
          }
          if (result.status !== "ok" || !matchesReferenceDefinition(result.definition)) continue;
        }
      }
      pushRef({ file: definitionFile, range: occurrence });
    }
  }
  if (memberCallOccurrencesNeedVerification && !hasReachedCollectionLimit()) {
    const ranges = await collectVerifiedNamedNodeReferences(
      index,
      definitionFile,
      definition.localName,
      definition,
      referenceDefinitionName,
      resolveCandidateDefinition,
      remainingCollectionSlots(),
      verifiedReferenceFilter(definitionFile),
      (unavailableFile) => receiverProofUnavailableFiles.set(fileIdentityKey(unavailableFile), unavailableFile),
      equivalentDefinitions,
    );
    for (const { range, provenance, via } of ranges) {
      if (hasReachedCollectionLimit()) break;
      pushRef({ file: definitionFile, range, ...(via ? { via } : {}), ...(provenance ? { provenance } : {}) });
    }
  }
  if (requiresSameFileVerifiedScan && !hasReachedCollectionLimit()) {
    const filter = verifiedReferenceFilter(definitionFile);
    const ranges = await collectVerifiedNamedNodeReferences(
      index,
      definitionFile,
      definition.localName,
      definition,
      referenceDefinitionName,
      resolveCandidateDefinition,
      remainingCollectionSlots(),
      filter,
      (unavailableFile) => receiverProofUnavailableFiles.set(fileIdentityKey(unavailableFile), unavailableFile),
      equivalentDefinitions,
    );
    sameFileVerifiedScanExecuted = true;
    for (const { range, provenance, via } of ranges) {
      if (hasReachedCollectionLimit()) break;
      pushRef({
        file: definitionFile,
        range,
        ...(via ? { via } : {}),
        ...(provenance ? { provenance } : {}),
      });
    }
  }
  let candidateFiles: string[];
  if (projectConstant) {
    // The project-wide verified scan checks these names; neither needs a separate import scan.
    candidateFiles = [];
  } else {
    candidateFiles = [
      ...new Map(
        [definition, ...equivalentDefinitions]
          .flatMap((candidate) =>
            getCachedReferenceCandidateFiles(
              index,
              candidate,
              exportedNames,
              !!phpQualifiedNames.length,
              parsedContext.sup.id,
            ),
          )
          .map((candidateFile) => [fileIdentityKey(candidateFile), candidateFile]),
      ).values(),
    ].sort((left, right) => compareStrings(left, right));
  }
  // Candidates that share a compilation unit with the definition (or an equivalent
  // declaration) can name it without an import edge; the per-candidate scan below treats
  // them as bare-name reference sources in addition to the import-derived branches.
  const unitPeerKeys = new Set<string>();
  for (const candidate of [definition, ...equivalentDefinitions]) {
    for (const unitPeer of getCompilationUnitPeers(index, candidate.file).files) {
      unitPeerKeys.add(fileIdentityKey(unitPeer));
    }
  }
  // A bloom filter holds each candidate file's identifiers in that file's own spelling, and a
  // probe can only test one spelling. PHP resolves class, interface, trait, enum, and function
  // names case-insensitively, so `new \App\sErViCe()` must still match a `Service` definition.
  // `buildBloomFilterFromSource` stores every PHP file's identifiers both in their own spelling
  // and ASCII-case-folded, so folding the probe's last identifier segment here narrows those
  // kinds exactly instead of skipping narrowing and walking every indexed PHP file. Variables,
  // properties, and constants stay case-sensitive and probe with their own spelling.
  const phpCaseInsensitiveDefinition = phpQualifiedNames.length && isPhpCaseInsensitiveSymbolKind(definition.kind);
  if (index.bloomFilters && phpQualifiedNames.length) {
    candidateFiles = candidateFiles.filter((candidateFile) => {
      const module = index.byFile.get(fileIdentityKey(candidateFile));
      if (!module) return true;
      const filter = index.bloomFilters?.get(fileIdentityKey(candidateFile));
      if (!filter) return true;

      // Bloom filters contain names normalized by the candidate file's language, so probes must use that rule.
      const normalizeIdentifier =
        supportForFileWithoutHeaderSample(candidateFile, index.languageExtensions)?.normalizeIdentifier ??
        ((name) => name);
      const aliases = getCandidateReferenceNames(module, definitionFile, exportedNameSet);
      const probeNames = aliases.length ? aliases : [...exportedNames, ...phpQualifiedNames];
      if (phpCaseInsensitiveDefinition) {
        return probeNames.some((candidateName) =>
          filter.mightContain(foldPhpIdentifierCase(normalizeIdentifier(phpLastIdentifierSegment(candidateName)))),
        );
      }
      return probeNames.some((candidateName) =>
        filter.mightContain(normalizeIdentifier(phpLastIdentifierSegment(candidateName))),
      );
    });
  }

  // A file reached only through a dynamic import, or another construct that never creates a
  // modeled ImportBinding, still leaves a real file-dependency edge behind. Without this, such
  // a file is never a scan candidate at all, so a genuine same-name use inside it is silently
  // invisible instead of making coverage `partial` — exactly the gap F3 forbids. Member
  // definitions already get every file scanned below, so this only adds files for the narrower,
  // import-graph-driven search.
  if (!definition.isMember && !scansReceiverReferences) {
    const candidateFileKeys = new Set(candidateFiles.map((file) => fileIdentityKey(file)));
    const adjacency = index.graphAdjacency ?? graphAdjacencyFor(index.graph);
    const additionalCandidates = new Map<string, FileId>();
    for (const candidate of [definition, ...equivalentDefinitions]) {
      for (const importer of getReverseNeighbors(adjacency, candidate.file)) {
        const key = fileIdentityKey(importer);
        if (key === fileIdentityKey(definitionFile)) continue;
        if (!candidateFileKeys.has(key)) additionalCandidates.set(key, importer);
      }
    }
    // A star import can expose a namespace reexport rather than the member definition itself.
    // Include direct star importers of that package so their namespace member use is verified.
    const namespaceTargetKeys = new Set(
      [definition, ...equivalentDefinitions].map((candidate) => fileIdentityKey(candidate.file)),
    );
    for (const namespaceOwner of namespaceReexportOwners(index, namespaceTargetKeys)) {
      const namespaceOwnerKey = fileIdentityKey(namespaceOwner.file);
      if (namespaceOwnerKey !== fileIdentityKey(definitionFile) && !candidateFileKeys.has(namespaceOwnerKey)) {
        additionalCandidates.set(namespaceOwnerKey, namespaceOwner.file);
      }
      for (const importer of getReverseNeighbors(adjacency, namespaceOwner.file)) {
        const key = fileIdentityKey(importer);
        if (key === fileIdentityKey(definitionFile) || candidateFileKeys.has(key)) continue;
        const importerModule = index.byFile.get(key);
        const importsNamespaceOwner = importerModule?.imports.some(
          (candidate) =>
            candidate.kind === "star" &&
            typeof candidate.resolved === "string" &&
            fileIdentityKey(candidate.resolved) === namespaceOwnerKey,
        );
        if (importsNamespaceOwner) additionalCandidates.set(key, importer);
      }
    }
    for (const [key, file] of additionalCandidates) {
      candidateFiles.push(file);
      candidateFileKeys.add(key);
      unitPeerKeys.add(key);
    }
    if (additionalCandidates.size) candidateFiles.sort((left, right) => compareStrings(left, right));
  }
  for (const fileId of candidateFiles) {
    if (hasReachedCollectionLimit()) break;
    const fileKey = fileIdentityKey(fileId);
    const indexedCandidate = index.byFile.get(fileKey);
    if (!indexedCandidate) continue;
    // The Rust engine reads whole language families, so its files name what this engine has read only through an
    // import of such a file, as a script does with a CSS module.
    if (engineFileOf(index, fileId) && !importsOlderFile(index, indexedCandidate)) continue;
    const module = indexedCandidate;
    if (indexedCandidate.syntaxTreeUnavailableReason) {
      assertIndexedOversizedSourceCurrent(index, fileId);
      continue;
    }

    let scopeIndex: ScopeIndex | null = null;
    let candidateParsedContext: ParsedFileContext | null = null;
    let candidateParseFailed = false;
    const ensureCandidateParsed = async (): Promise<ParsedFileContext | null> => {
      if (candidateParseFailed) return null;
      if (!candidateParsedContext) {
        try {
          candidateParsedContext = await ensureParsedContextForIndex(index, fileId);
        } catch (error) {
          if (!isSyntaxProjectionLimitError(error)) throw error;
          candidateParseFailed = true;
          return null;
        }
      }
      return candidateParsedContext;
    };
    const ensureScope = async (): Promise<ScopeIndex | null> => {
      if (!scopeIndex) {
        const parsed = await ensureCandidateParsed();
        if (!parsed) return null;
        scopeIndex = getCachedScope(index, fileId, module, parsed);
      }
      return scopeIndex;
    };

    const scannedNamespaceMemberRoots = new Set<string>();
    let scannedUnresolvedImportNames: Set<string> | undefined;
    let scannedPreservedAliasNames: Set<string> | undefined;
    const scanNamespaceMemberPaths = async (
      importBinding: ImportBinding,
      namespacePaths: Array<{ file: FileId; name: string; depth: number }>,
    ): Promise<void> => {
      const rootPath = namespacePaths[0];
      if (!rootPath) return;
      const rootKey = fileIdentityKey(rootPath.file) + "::" + rootPath.name;
      if (scannedNamespaceMemberRoots.has(rootKey)) return;
      scannedNamespaceMemberRoots.add(rootKey);
      for (let pathIndex = 0; pathIndex < namespacePaths.length; pathIndex++) {
        if (hasReachedCollectionLimit()) return;
        if (pathIndex >= MAX_REFERENCE_NAMESPACE_PATHS) {
          receiverProofUnavailableFiles.set(fileIdentityKey(fileId), fileId);
          return;
        }
        const namespacePath = namespacePaths[pathIndex]!;
        const namespaceExports = resolveModuleExports(index, namespacePath.file, { allowLocalFallback: false });
        if (namespacePath.depth) {
          for (const [visibleMemberName, nestedHit] of namespaceExports) {
            if (nestedHit.kind !== "resolved" || !matchesReferenceDefinition(nestedHit.def)) continue;
            const parsed = await ensureCandidateParsed();
            const scope = await ensureScope();
            if (!parsed || !scope) return;
            const ranges = await collectNamespaceMemberRefs(
              fileId,
              namespacePath.name,
              visibleMemberName,
              parsed,
              index.languageExtensions,
              scope,
            );
            for (const range of ranges) {
              if (hasReachedCollectionLimit()) return;
              const proof = await resolveUnrestrictedSite({ file: fileId, ...range.start }, parsed);
              if (proof.status !== "ok" || !matchesReferenceDefinition(proof.definition)) continue;
              pushRef({
                file: fileId,
                range,
                via: { import: importBinding, namespaceMember: visibleMemberName },
              });
            }
          }
        }
        if (namespacePath.depth >= MAX_REFERENCE_NAMESPACE_DEPTH) {
          if ([...namespaceExports.values()].some((entry) => entry.kind === "namespace")) {
            receiverProofUnavailableFiles.set(fileIdentityKey(fileId), fileId);
          }
          continue;
        }
        for (const [alias, entry] of namespaceExports) {
          if (entry.kind !== "namespace") continue;
          namespacePaths.push({
            file: entry.file,
            name: `${namespacePath.name}.${alias}`,
            depth: namespacePath.depth + 1,
          });
        }
      }
    };

    for (const imp of module.imports) {
      if (hasReachedCollectionLimit()) break;
      const targetFile = importScanTarget(imp);
      const bindingSites = importBindingReferenceSites(imp);
      let verifiedBindingMatches: boolean | undefined;
      const bindingMatchesDefinition = async (): Promise<boolean> => {
        if (verifiedBindingMatches !== undefined) return verifiedBindingMatches;
        verifiedBindingMatches = false;
        if (
          imp.kind === "named" &&
          imp.mechanism === "php" &&
          !phpReferenceRoleMatchesKind(imp.phpImportType ?? "class", definition.kind)
        ) {
          return verifiedBindingMatches;
        }
        const parsed = await ensureCandidateParsed();
        if (!parsed) return verifiedBindingMatches;
        for (const verificationSite of importBindingIdentityVerificationSites(imp)) {
          const resolved = await resolveUnrestrictedSite({ file: fileId, ...verificationSite.range.start }, parsed);
          if (resolved.status === "ok" && matchesReferenceDefinition(resolved.definition)) {
            verifiedBindingMatches = true;
            break;
          }
        }
        return verifiedBindingMatches;
      };

      // Package and Composer imports can be stored as external specifiers even when
      // language-specific goto resolution proves that their declaration binds this
      // indexed definition. Preserve those exact declaration sites; generic occurrence
      // collection intentionally excludes every attributed import range.
      if (!targetFile) {
        if (!bindingSites.length || !(await bindingMatchesDefinition())) continue;
        for (const site of bindingSites) {
          pushRef({
            file: fileId,
            range: site.range,
            via: { import: imp, importBinding: site.importBinding },
          });
        }
        if (!hasReachedCollectionLimit() && imp.kind === "named") {
          const ranges = await collectVerifiedNamedNodeReferences(
            index,
            fileId,
            imp.local,
            definition,
            referenceDefinitionName,
            resolveCandidateDefinition,
            remainingCollectionSlots(),
            verifiedReferenceFilter(fileId),
            (unavailableFile) => receiverProofUnavailableFiles.set(fileIdentityKey(unavailableFile), unavailableFile),
          );
          for (const { range, provenance, via } of ranges) {
            if (hasReachedCollectionLimit()) break;
            pushRef({
              file: fileId,
              range,
              via: { import: imp, ...(via ?? {}) },
              ...(provenance ? { provenance } : {}),
            });
          }
        }
        continue;
      }
      for (const exportedName of exportedNames) {
        if (hasReachedCollectionLimit()) break;
        if (imp.kind === "namespace") {
          const hit = resolveExport(index, targetFile, exportedName);
          const matchesDef =
            hit?.kind === "resolved"
              ? matchesReferenceDefinition(hit.def)
              : imp.kind === "namespace" &&
                [definition, ...equivalentDefinitions].some(
                  (candidate) => fileIdentityKey(targetFile) === fileIdentityKey(candidate.file),
                );
          // Python binds the first segment of an unaliased dotted import, while an alias
          // binds the whole module. Other namespaces use their local name directly.
          const namespaceSearchName = imp.localNS;
          const targetModule = index.byFile.get(fileIdentityKey(targetFile));
          if (
            targetModule?.exports.some(
              (entry) =>
                entry.type === "namespaceReexport" ||
                entry.type === "exportStar" ||
                // A forwarded named import adds no nested namespace path beyond what its own file's scan finds.
                (entry.type === "reexport" && !entry.forwardsImportBinding),
            )
          ) {
            // A forwarded namespace can expose a member at paths such as W.helpers.helper,
            // not as a bare export of the intermediate module. Follow only export-proven
            // namespace edges, then verify each use through the same goto resolver.
            await scanNamespaceMemberPaths(imp, [{ file: targetFile, name: namespaceSearchName, depth: 0 }]);
          }
          if (!matchesDef) continue;
          const parsed = await ensureCandidateParsed();
          const scope = await ensureScope();
          if (!parsed || !scope) continue;
          const ranges = await collectNamespaceMemberRefs(
            fileId,
            namespaceSearchName,
            exportedName,
            parsed,
            index.languageExtensions,
            scope,
          );
          for (const range of ranges) {
            if (hasReachedCollectionLimit()) break;
            pushRef({
              file: fileId,
              range,
              via: { import: imp, namespaceMember: exportedName },
            });
          }
        } else if (imp.kind === "star") {
          const result = resolveImported(index, imp, exportedName);
          const matchesDef = !!result && !("namespace" in result) && matchesReferenceDefinition(result);
          if (matchesDef) {
            if (hasExpandedNamedImport(module, targetFile, exportedName)) {
              continue;
            }
            const importedLocalName = exportedNameSeparator
              ? (exportedName.split(exportedNameSeparator).pop() ?? exportedName)
              : exportedName;
            const remainingReferences = remainingCollectionSlots();
            const ranges = await collectVerifiedNamedNodeReferences(
              index,
              fileId,
              importedLocalName,
              definition,
              referenceDefinitionName,
              resolveCandidateDefinition,
              remainingReferences,
              verifiedReferenceFilter(fileId),
              (unavailableFile) => receiverProofUnavailableFiles.set(fileIdentityKey(unavailableFile), unavailableFile),
              equivalentDefinitions,
            );
            for (const { range, provenance, via } of ranges) {
              if (hasReachedCollectionLimit()) break;
              pushRef({
                file: fileId,
                range,
                via: { import: imp, ...(via ?? {}) },
                ...(provenance ? { provenance } : {}),
              });
            }
            continue;
          }

          // A star import can publish a namespace such as a package submodule. Resolve that
          // namespace under the same precedence as navigation before attributing its member use.
          const namespaceExports = resolveModuleExports(index, targetFile);
          for (const [namespaceName, namespaceResult] of namespaceExports) {
            if (namespaceResult.kind !== "namespace") continue;
            if (
              ![definition, ...equivalentDefinitions].some(
                (candidate) => fileIdentityKey(namespaceResult.file) === fileIdentityKey(candidate.file),
              )
            ) {
              continue;
            }
            const parsed = await ensureCandidateParsed();
            if (!parsed) break;
            const namespaceDecision = resolveStarImportedNamespace(index, module, parsed.sup.id, namespaceName);
            if (namespaceDecision.status !== "resolved" || namespaceDecision.imp !== imp) continue;
            const scope = await ensureScope();
            if (!scope) continue;
            const ranges = await collectNamespaceMemberRefs(
              fileId,
              namespaceName,
              exportedName,
              parsed,
              index.languageExtensions,
              scope,
            );
            for (const range of ranges) {
              if (hasReachedCollectionLimit()) break;
              pushRef({ file: fileId, range, via: { import: imp, namespaceMember: exportedName } });
            }
          }
        } else {
          const exported = imp.kind === "named" ? imp.imported : "default";
          const importedLocalName = imp.local;
          const hit = resolveExport(index, targetFile, exported);
          let matchesDef = hit?.kind === "resolved" && matchesReferenceDefinition(hit.def);
          let attributedByProof = matchesDef;
          if (!matchesDef && bindingSites.length) {
            matchesDef = await bindingMatchesDefinition();
            attributedByProof = matchesDef;
          }

          if (!matchesDef) {
            // The requested export slot itself does not exist at all (as opposed to existing
            // and structurally naming a different, already-proven definition): the binding may
            // still be a whole-module handle onto this exact file under a shape resolution does
            // not model (a misclassified default import, for example). Verify every same-name
            // occurrence directly instead of silently treating the file as clean.
            if (
              !hasReachedCollectionLimit() &&
              hit?.kind !== "resolved" &&
              [definition, ...equivalentDefinitions].some(
                (candidate) => fileIdentityKey(targetFile) === fileIdentityKey(candidate.file),
              )
            ) {
              // Every unresolved slot probes the same requested spelling, not the slot's import name. Rechecking
              // it cannot add a site or improve its metadata. Rename keeps separate scans for bindings whose
              // references are preserved, so an earlier alias cannot hide a later renameable binding.
              const preservesAlias = collectionMode === "rename" && shouldPreserveImportAlias(imp, def.localName);
              let scannedNames = preservesAlias ? scannedPreservedAliasNames : scannedUnresolvedImportNames;
              if (scannedNames?.has(exportedName)) continue;
              if (!scannedNames) {
                scannedNames = new Set();
                if (preservesAlias) scannedPreservedAliasNames = scannedNames;
                else scannedUnresolvedImportNames = scannedNames;
              }
              scannedNames.add(exportedName);
              const remainingReferences = remainingCollectionSlots();
              const ranges = await collectVerifiedNamedNodeReferences(
                index,
                fileId,
                exportedName,
                definition,
                referenceDefinitionName,
                resolveCandidateDefinition,
                remainingReferences,
                verifiedReferenceFilter(fileId),
                (unavailableFile) =>
                  receiverProofUnavailableFiles.set(fileIdentityKey(unavailableFile), unavailableFile),
                equivalentDefinitions,
              );
              for (const { range, provenance, via } of ranges) {
                if (hasReachedCollectionLimit()) break;
                pushRef({
                  file: fileId,
                  range,
                  via: { import: imp, ...(via ?? {}) },
                  ...(provenance ? { provenance } : {}),
                });
              }
            }
            continue;
          }
          if (attributedByProof) {
            for (const site of bindingSites) {
              pushRef({
                file: fileId,
                range: site.range,
                via: { import: imp, importBinding: site.importBinding },
              });
            }
          }
          if (imp.kind === "named" || fileIdentityKey(targetFile) !== fileIdentityKey(definitionFile)) {
            const remainingReferences = remainingCollectionSlots();
            const ranges = await collectVerifiedNamedNodeReferences(
              index,
              fileId,
              importedLocalName,
              definition,
              referenceDefinitionName,
              resolveCandidateDefinition,
              remainingReferences,
              verifiedReferenceFilter(fileId),
              (unavailableFile) => receiverProofUnavailableFiles.set(fileIdentityKey(unavailableFile), unavailableFile),
              equivalentDefinitions,
            );
            for (const { range, provenance, via } of ranges) {
              if (hasReachedCollectionLimit()) break;
              pushRef({
                file: fileId,
                range,
                via: { import: imp, ...(via ?? {}) },
                ...(provenance ? { provenance } : {}),
              });
            }
            continue;
          }
          const parsed = await ensureCandidateParsed();
          const resolvedScope = await ensureScope();
          if (!parsed || !resolvedScope) continue;
          const localName = parsed.sup.normalizeIdentifier(importedLocalName);
          const declarationKeys = importBindingDeclarationRangeKeys(module);
          const bindings = resolvedScope.bindings.get(localName) ?? [];
          for (const binding of bindings) {
            if (binding.import === imp) {
              for (const occurrence of binding.occurrences) {
                if (hasReachedCollectionLimit()) break;
                if (declarationKeys.has(rangeIdentityKey(occurrence))) continue;
                pushRef({ file: fileId, range: occurrence, via: { import: imp } });
              }
            }
          }
        }
      }
    }

    // Compilation-unit peers, qualified JVM paths, and literal import expressions may have no import binding.
    if (
      !definition.isMember &&
      fileKey !== fileIdentityKey(definitionFile) &&
      unitPeerKeys.has(fileKey) &&
      !hasReachedCollectionLimit()
    ) {
      const ranges = await collectVerifiedNamedNodeReferences(
        index,
        fileId,
        definition.localName,
        definition,
        referenceDefinitionName,
        resolveCandidateDefinition,
        remainingCollectionSlots(),
        verifiedReferenceFilter(fileId),
        (unavailableFile) => receiverProofUnavailableFiles.set(fileIdentityKey(unavailableFile), unavailableFile),
        equivalentDefinitions,
        occurrenceScan,
      );
      for (const { range, provenance, via } of ranges) {
        if (hasReachedCollectionLimit()) break;
        pushRef({ file: fileId, range, ...(via ? { via } : {}), ...(provenance ? { provenance } : {}) });
      }
    }

    if (phpQualifiedNames.length) {
      const remainingReferences = remainingCollectionSlots();
      const ranges = await collectVerifiedNamedNodeReferences(
        index,
        fileId,
        definition.localName,
        definition,
        referenceDefinitionName,
        resolveCandidateDefinition,
        remainingReferences,
        verifiedReferenceFilter(fileId),
        (unavailableFile) => receiverProofUnavailableFiles.set(fileIdentityKey(unavailableFile), unavailableFile),
      );
      for (const { range, provenance, via } of ranges) {
        if (hasReachedCollectionLimit()) break;
        pushRef({ file: fileId, range, ...(via ? { via } : {}), ...(provenance ? { provenance } : {}) });
      }
    }
  }

  // The receiver scan visits the index's modules in sorted order and stops at the collection limit, so the files it
  // visited are a prefix of that table; coverage counts them without listing them.
  let receiverScannedFileCount = 0;
  let boundedReceiverScannedFiles: FileId[] | undefined;
  const receiverCandidates = scansReceiverReferences
    ? await receiverReferenceSyntax?.candidates(
        index,
        definition,
        referenceDefinitionName,
        parsedContext.sup,
        refs,
        counterpartDefinition,
      )
    : undefined;

  if (scansReceiverReferences) {
    const receiverFileKeys = receiverCandidates?.keys;
    const receiverDeclarationKey = receiverFileKeys && fileIdentityKey(definitionFile);
    // A Swift name that splits into Bloom tokens (including quoted names with spaces) needs a full scan.
    const nonTokenNameRequiresFullScan =
      unprobeableNameScan === "non-token" &&
      !isBloomIdentifierToken(parsedContext.sup.normalizeIdentifier(definition.localName));
    const mayHaveUnprobeableName = unprobeableNameScan === "always" || nonTokenNameRequiresFullScan;
    const nameProbes = new Map<LanguageSupport | undefined, { name: string; digest: Buffer }>();
    for (const entry of referenceModuleTable(index).entries) {
      if (hasReachedCollectionLimit()) break;
      if (receiverFileKeys) {
        if (!receiverFileKeys.has(entry.key)) continue;
        // The bare-name candidate pass already verified other unit peers with the same name and declaration.
        if (entry.key !== receiverDeclarationKey && unitPeerKeys.has(entry.key)) continue;
      } else if (!projectConstant) {
        receiverScannedFileCount += 1;
      }
      const fileId = entry.file;
      if (engineFileOf(index, fileId)) continue;
      if (projectConstant && entry.support?.id !== parsedContext.sup.id) continue;
      const filter = index.bloomFilters?.get(entry.key);
      let probe = nameProbes.get(entry.support);
      if (!probe) {
        // Bloom filters store folded PHP identifiers in addition to their source spelling, and a name with a suffix
        // no identifier holds (Ruby `empty?`) as the identifier before it.
        const normalizedName = entry.support?.normalizeIdentifier(referenceName) ?? referenceName;
        const probeName = entry.support?.bloomProbeName?.(normalizedName) ?? normalizedName;
        const alternateKey = entry.support?.bloomAlternateKey;
        const name =
          alternateKey && isPhpCaseInsensitiveSymbolKind(definition.kind) ? alternateKey(probeName) : probeName;
        probe = { name, digest: BloomFilter.digestOf(name) };
        nameProbes.set(entry.support, probe);
      }
      if (filter) {
        const canUseFilter = !mayHaveUnprobeableName || isBloomIdentifierToken(probe.name);
        if (canUseFilter && !filter.mightContainDigest(probe.digest)) continue;
      }
      // Exact properties and constant path segments cannot occur in files the spelling filter ruled out.
      if (receiverFileKeys || projectConstant) (boundedReceiverScannedFiles ??= []).push(fileId);
      const remainingReferences = remainingCollectionSlots();
      const ranges = await collectVerifiedNamedNodeReferences(
        index,
        fileId,
        referenceName,
        definition,
        referenceDefinitionName,
        resolveCandidateDefinition,
        remainingReferences,
        verifiedReferenceFilter(fileId),
        (unavailableFile) => receiverProofUnavailableFiles.set(fileIdentityKey(unavailableFile), unavailableFile),
        equivalentDefinitions,
        undefined,
        receiverMemberDefinition,
        false,
      );
      for (const { range, provenance, via } of ranges) {
        if (hasReachedCollectionLimit()) break;
        pushRef({ file: fileId, range, ...(via ? { via } : {}), ...(provenance ? { provenance } : {}) });
      }
    }
  }

  // A scoped mixin or function is not a module member. The scope walker misses function calls
  // (`function_name` is not an identifier) and treats `-` and `_` as different spellings, and a
  // later include outside the block can attach to the nested mixin. Bare same-kind calls and
  // includes inside the scanned scope are the references; anything else the walker added is not.
  let scssScopedCallableUnproven = false;
  if (referenceRules.scopedStylesheetNames) {
    const scoped = await scssScopedCallableReferences(index, definition);
    if (scoped?.unproven) {
      scssScopedCallableUnproven = true;
    } else if (scoped) {
      const owned = new Set(scoped.ranges.map((range) => referenceSiteKey(definitionFile, range)));
      const definitionKey = referenceSiteKey(definition.file, definition.range);
      const kept: Reference[] = [];
      seenRefs.clear();
      for (const ref of refs) {
        const key = referenceSiteKey(ref.file, ref.range);
        if (key !== definitionSiteKey && key !== definitionKey && !owned.has(key)) continue;
        seenRefs.set(key, kept.length);
        kept.push(ref);
      }
      replaceContents(refs, kept);
      for (const range of scoped.ranges) pushRef({ file: definitionFile, range });
      // Those static uses stay. A lookup in the same span may still name the callable by a
      // string, which this walk does not edit, so coverage must not claim to be complete.
      if (await scssScopedCallableDynamicUnproven(index, definition)) scssScopedCallableUnproven = true;
    }
  }

  const truncated = maxReferences !== undefined && refs.length > maxReferences;
  if (truncated) {
    refs.length = maxReferences;
  }

  refs.sort((left, right) => {
    if (fileIdentityKey(left.file) === fileIdentityKey(right.file)) {
      const leftIndex = left.range.start.index ?? 0;
      const rightIndex = right.range.start.index ?? 0;
      return leftIndex - rightIndex;
    }
    return compareStrings(left.file, right.file);
  });

  // A block local's lexical scope can run past the block. A use the SCSS resolver proves is a
  // module member is not a reference of that local. The local's own uses stay: they resolve as a
  // shadow and the generic walker keeps them. A nearer binding with the same Sass name and a
  // different `-`/`_` spelling owns the read; the exact-name walk would keep it on this declaration.
  let scssNearerSpellingDropped = false;
  let scssLocalReadUnproven = false;
  if (
    referenceRules.scopedStylesheetNames &&
    definition.localName.startsWith("$") &&
    !(await scssMemberForDefinition(index, definition))
  ) {
    const facts = await scssFactsForFile(index, definition.file);
    const definitionKey = fileIdentityKey(definition.file);
    const kept: Reference[] = [];
    for (const ref of refs) {
      if (referenceSiteKey(ref.file, ref.range) === definitionSiteKey) {
        kept.push(ref);
        continue;
      }
      const resolved = await goToScssDefinition(index, {
        file: ref.file,
        line: ref.range.start.line,
        column: ref.range.start.column,
      });
      if (resolved?.status === "ok") continue;
      if (resolved?.status === "not_found" && resolved.reason === UNPROVEN_SCSS_LOCAL_READ_REASON) {
        scssLocalReadUnproven = true;
        continue;
      }
      if (
        facts &&
        fileIdentityKey(ref.file) === definitionKey &&
        scssNearerEquivalentLocal(facts, definition, ref.range.start)
      ) {
        scssNearerSpellingDropped = true;
        continue;
      }
      kept.push(ref);
    }
    replaceContents(refs, kept);
  }

  await attachReferenceContext(index, refs, opts);

  const scannedFiles = [definitionFile, ...candidateFiles, ...(boundedReceiverScannedFiles ?? [])];
  // Top-level implicit-unit names and Swift shared-owner members are both bounded
  // by the source-unit relation; an unproven boundary leaves their reference set partial.
  const implicitUnitComplete =
    !definition.isMember && IMPLICIT_UNIT_LANGUAGES[parsedContext.sup.id]
      ? getCompilationUnitPeers(index, definitionFile).complete
      : await sharedOwnerMemberUnitComplete(index, definition);
  const strategyUnavailableFiles = [
    ...receiverProofUnavailableFiles.values(),
    ...(rubyReopen?.incomplete ? [definition.file] : []),
    // A compact opening's declaration range includes its qualifier, not just the name a rename would replace.
    ...(collectionMode === "rename" && referenceName !== definition.localName ? [definition.file] : []),
    ...(partialScopeBinding ? [definition.file] : []),
  ];
  if (referenceRules.scopedStylesheetNames && definition.localName.startsWith("$")) {
    const facts = await scssFactsForFile(index, definition.file);
    if (scssNearerSpellingDropped || (facts && scssLocalSpellingGap(facts, definition))) {
      markNameEquivalenceGap(index, definition);
    }
    if (await scssFlowLocalUnproven(index, definition)) strategyUnavailableFiles.push(definition.file);
    if (await scssBlockLocalExistenceUnproven(index, definition)) strategyUnavailableFiles.push(definition.file);
    const parseErrors = mod.parseErrorRanges;
    if (
      scssLocalReadUnproven ||
      (parseErrors?.length && (await scssLocalReadMissingInRecovery(index, definition, parseErrors, refs)))
    ) {
      strategyUnavailableFiles.push(definition.file);
    }
  }
  if (scssScopedCallableUnproven) strategyUnavailableFiles.push(definition.file);
  // No rename links an interface method to the method a class inherits to implement it (`OwnerHooks.contractOwners`),
  // so neither method's references can be complete.
  const ownerRules = memberPolicy.ownerResolution;
  if (ownerRules?.contractOwners) {
    strategyUnavailableFiles.push(...(await inheritedContractImplementationFiles(index, definition, ownerRules)));
  }
  const unboundImportFiles = await referenceRules.unboundImportFiles?.(
    index,
    definition,
    candidateFiles,
    equivalentDefinitions,
    occurrenceScan,
  );
  let referenceCoverage = buildIndexedCandidateCoverage({
    index,
    def: definition,
    languageId: parsedContext.sup.id,
    exportedNames,
    candidateFiles,
    scannedFiles,
    receiverScannedFileCount,
    truncated,
    strategies: describeReferenceStrategies({
      languageId: parsedContext.sup.id,
      phpQualifiedNames,
      sameFileOccurrence: {
        // Callable siblings and qualified type names can be visible outside their lexical scope.
        applicable: requiresSameFileVerifiedScan,
        executed: sameFileVerifiedScanExecuted,
      },
      // An unproven compilation-unit boundary means the peer universe may extend beyond the
      // enumerated files, so coverage must not imply that every possible consumer was scanned.
      ...(implicitUnitComplete !== null
        ? { implicitUnitPeers: { applicable: true, executed: implicitUnitComplete } }
        : {}),
    }),
    strategyUnavailableFiles,
    ...(referenceRules.scopedStylesheetNames && scssSelectorUsesUntracked(referenceDefinitionName)
      ? { additionalReason: "untracked_selector_uses" }
      : {}),
    ...(unboundImportFiles ? { unboundImportFiles } : {}),
  });
  // Only probe for an extra gap when it would change completeness.
  const findUnprovenFile = memberPolicy.findUnprovenReferenceFile;
  if (referenceCoverage.state === "complete") {
    const hasReference = (candidate: FileId, range: Range) => seenRefs.has(referenceSiteKey(candidate, range));
    let gap: FileId | ReferenceCoverage["unaccountedOccurrence"];
    if (findUnprovenFile) {
      gap = await findUnprovenFile(
        index,
        definition,
        referenceDefinitionName,
        parsedContext,
        hasReference,
        memberLookupDeps,
        collectionMode === "rename",
        (test) => {
          let found: SyntaxNodeLike | undefined;
          const name = parsedContext.sup.normalizeIdentifier(definition.localName);
          visitNamedNodeSpellings(index, definitionFile, parsedContext, name, undefined, (node) => {
            if (!found && test(node)) found = node;
          });
          return found;
        },
      );
    }
    if (gap) {
      referenceCoverage = {
        scope: "indexed_candidates",
        state: "partial",
        reasons: [typeof gap === "string" ? "strategy_unavailable" : "unaccounted_occurrence"],
        ...(typeof gap === "string" ? { affectedFiles: [gap] } : { unaccountedOccurrence: gap }),
      };
    } else if (verifiesProjectOccurrences) {
      const prove: NamedOccurrenceProof = async (hasEdit, editsDeclaration) => {
        const listed = listedReferenceTokens(refs);
        const excluded = collectedWithoutEditing && listedReferenceTokens(collectedWithoutEditing);
        const known = (file: FileId, range: Range) =>
          listed(file, range) || !!excluded?.(file, range) || !!hasEdit?.(file, range);
        const resolveProofSite = (params: GoToRequest, parsed: ParsedFileContext) =>
          resolvedSites?.get(positionKey(params)) ?? resolveUnrestrictedSite(params, parsed);
        const proofDefinition =
          referenceName === definition.localName ? definition : { ...definition, localName: referenceName };
        for (const candidate of [proofDefinition, ...(collectionMode === "rename" ? equivalentDefinitions : [])]) {
          const origin =
            candidate.file === definitionFile
              ? parsedContext
              : await ensureParsedContextForIndex(index, candidate.file);
          const doubt = await findUnprovenNamedOccurrenceFile(
            index,
            candidate,
            origin,
            candidate === proofDefinition ? referenceDefinitionName : syntaxNodeForDefinition(origin, candidate),
            known,
            (def) => matchesReferenceDefinition(def) || !!editsDeclaration?.(def),
            resolveProofSite,
            callNames,
            isLexical,
            !!hasEdit,
            !!hasEdit && isMemberDefinition(candidate) && !origin.sup.identifierValidation?.namesNotReadAtRuntime,
          );
          if (doubt) return doubt;
        }
      };
      if (opts?.deferNamedOccurrenceProof) opts.deferNamedOccurrenceProof(prove);
      else referenceCoverage = (await prove()) ?? referenceCoverage;
    }
  }

  return {
    status: "ok",
    definition,
    references: refs,
    referenceCoverage,
    ...(provenance ? { provenance } : {}),
  };
}

/**
 * The other methods that the token declaring `def` generates (`attr_accessor :name` declares `name` and `name=`). They
 * name one declaration, so a reference to either is a reference of it.
 */
function generatedPeerDefinitions(mod: ModuleIndex, def: SymbolDef, sup: LanguageSupport): SymbolDef[] {
  if (!sup.generatedMembers || def.kind !== SymbolKind.Function) return [];
  return mod.locals.filter(
    (local) =>
      local.kind === SymbolKind.Function &&
      local.localName !== def.localName &&
      local.range.start.index === def.range.start.index &&
      local.range.end.index === def.range.end.index,
  );
}

function syntaxNodeForDefinition(parsedContext: ParsedFileContext, def: SymbolDef): SyntaxNodeLike {
  const position = toTreeSitterPosition(def.range.start);
  return parsedContext.tree.rootNode.descendantForPosition(position, position);
}

/**
 * Restores indexed metadata for definitions that arrive without it — impact fabricates reference
 * defs from changed-symbol projections, dropping fields such as `isMember`. Matching is exact
 * identity against the definition file's module.locals: same kind, localName, and full range span.
 * Definitions without byte indices or without a matching local are returned unchanged.
 */
function indexedDefinitionByIdentity(index: ProjectIndex, def: SymbolDef): SymbolDef {
  const mod = index.byFile.get(fileIdentityKey(def.file));
  if (!mod) return def;
  const startIndex = def.range.start.index;
  const endIndex = def.range.end.index;
  if (startIndex === undefined || endIndex === undefined) return def;
  return (
    mod.locals.find(
      (candidate) =>
        candidate.kind === def.kind &&
        candidate.localName === def.localName &&
        candidate.range.start.index === startIndex &&
        candidate.range.end.index === endIndex,
    ) ?? def
  );
}

/** A definition as a list of its references reads it. */
type DefinitionSite = {
  /** The symbol of the index at this place, if it has one. */
  definition: SymbolDef;
  /** Already-read declaration token, retained with the owned parse context for reference candidate checks. */
  definitionNameNode?: SyntaxNodeLike;
  /** Definition-file scope binding at the definition site, when that scope registers one. */
  localBinding: Binding | undefined;
  /** First declaration of the variable whose binding merged this later declaration, when the definition is one. */
  firstDeclaration?: Range;
};

function definitionSite(index: ProjectIndex, def: SymbolDef, context: ParsedFileContext): DefinitionSite {
  const definition = indexedDefinitionByIdentity(index, def);
  const mod = index.byFile.get(fileIdentityKey(definition.file));
  if (!mod) return { definition, localBinding: undefined };
  const definitionNameNode = syntaxNodeForDefinition(context, definition);
  const normalizedLocalName = context.sup.normalizeIdentifier(definition.localName);
  const scope = getCachedScope(index, definition.file, mod, context);
  const localBindings = scope.bindings.get(normalizedLocalName) ?? [];
  const declaredBinding = localBindings.find(
    (binding) => binding.def && binding.def.start.index === definition.range.start.index,
  );
  // A later declaration the scope merged into an earlier binding (a Python assignment, loop or starred target that
  // rebinds the name) is an occurrence of it: it answers for the whole variable, and the first declaration is an
  // equivalent site.
  const mergedOwner = declaredBinding
    ? undefined
    : localBindings.find((binding) =>
        binding.mergedDeclarations?.some((range) => range.start.index === definition.range.start.index),
      );
  const localBinding = declaredBinding ?? mergedOwner;
  return {
    definition,
    definitionNameNode,
    localBinding,
    ...(mergedOwner?.def ? { firstDeclaration: mergedOwner.def } : {}),
  };
}

function shouldScanVerifiedReferences(
  def: SymbolDef,
  parsedContext: ParsedFileContext,
  receiverMemberDefinition: boolean,
  referenceRules: ReferenceHooks,
): boolean {
  // Where names also resolve namespace-wide, a member whose kind keeps its case is scanned through receivers only as
  // a member variable.
  if (referenceRules.globalNameStrategy && !isPhpCaseInsensitiveSymbolKind(def.kind)) {
    return def.kind === SymbolKind.Variable && receiverMemberDefinition;
  }
  return supportsReceiverMemberNavigation(parsedContext.sup.id) && receiverMemberDefinition;
}

function isReceiverMemberDefinition(def: SymbolDef, parsedContext: ParsedFileContext): boolean {
  if (def.isMember) return true;
  if (def.kind !== SymbolKind.Function) return false;
  let current: SyntaxNodeLike | null = syntaxNodeForDefinition(parsedContext, def);
  const memberDefinition = referenceRulesFor(parsedContext.sup.id).memberDefinition;
  const memberFunctionType = memberDefinition?.functionType;
  const memberContainerTypes = memberDefinition?.containerTypes;
  let sawMemberFunction = false;
  if (isGeneratedMember(parsedContext.sup, parsedContext.tree, def)) return true;
  while (current) {
    if (current.type === "method_declaration" || current.type === "method") {
      return true;
    }
    if (memberFunctionType && current.type === memberFunctionType) sawMemberFunction = true;
    if (sawMemberFunction && memberContainerTypes?.[current.type]) return true;
    if (current.type === "function_declaration" || current.type === "program") return false;
    current = current.parent;
  }
  return false;
}

export async function collectNamespaceMemberRefs(
  file: string,
  ns: string,
  member: string,
  parsedContext?: ParsedFileContext,
  languageExtensions?: LanguageExtensionMap,
  scopeIndex?: ScopeIndex,
): Promise<Range[]> {
  const parsed = parsedContext ?? (await parseNavigationContext(file, languageExtensions));
  const sup = parsed.sup;
  const source = parsed.source;
  const tree = parsed.tree;
  const ranges: Range[] = [];

  // Identifier equality follows the language rule, so C# `@X::@Target` matches alias `X` member `Target`.
  const normalize = sup.normalizeIdentifier;
  const normalizedNs = normalize(ns);
  const namespaceSegments = normalizedNs.includes(".") ? normalizedNs.split(".") : undefined;
  const normalizedMember = normalize(member);
  const walk = (node: SyntaxNodeLike): void => {
    if (isMemberAccessNode(sup, node)) {
      const { object: obj, property: prop } = getMemberAccessParts(sup, node);
      if (obj && prop && isMemberReferencePropertyIdentifier(sup, prop.type)) {
        const objectName = sliceText(obj, source);
        const propertyName = sliceText(prop, source);
        let objectMatches = false;
        if (namespaceSegments) {
          const chain = collectMemberAccessChain({ sup, source, chainNode: obj });
          if (
            chain &&
            isMemberObjectIdentifier(chain.base.type) &&
            chain.names.length === namespaceSegments.length - 1
          ) {
            objectMatches = normalize(sliceText(chain.base, source)) === namespaceSegments[0];
            for (let segmentIndex = 0; objectMatches && segmentIndex < chain.names.length; segmentIndex += 1) {
              objectMatches =
                normalize(chain.names[segmentIndex]!) ===
                namespaceSegments[namespaceSegments.length - 1 - segmentIndex];
            }
          }
        } else {
          objectMatches = isMemberObjectIdentifier(obj.type) && normalize(objectName) === normalizedNs;
        }
        if (objectMatches && normalize(propertyName) === normalizedMember) {
          let receiver = obj;
          while (!isMemberObjectIdentifier(receiver.type) && receiver.namedChildren.length) {
            receiver = receiver.namedChildren[0]!;
          }
          const closest =
            scopeIndex && isMemberObjectIdentifier(receiver.type)
              ? findClosestScopeBinding(scopeIndex, sliceText(receiver, source), receiver, sup)
              : null;
          const inFileScope = !scopeIndex || fileBindingIsUnshadowed(scopeIndex, closest);
          if (inFileScope) ranges.push(toRange(prop));
        }
      }
    }
    for (const child of node.namedChildren) {
      walk(child);
    }
  };

  walk(tree.rootNode);
  return ranges;
}
