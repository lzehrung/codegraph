import { isGeneratedMember } from "../languages/generated-members.js";
import { withCsharpGlobalUsings } from "./csharp-global-usings.js";
import { MEMBER_LOOKUP_POLICIES, memberLookupPolicyFor } from "./member-lookup-policies/index.js";
import type { AccessTraversalRules } from "./member-lookup-policies/types.js";
import { referenceRulesFor } from "./name-lookup-policies/reference-rules.js";
import type { CppIncludeOffsetMemo, ReferenceHooks, SameFileParameterLabelLookup } from "./name-resolution-types.js";
import path from "node:path";
import {
  JS_SUPPORT,
  supportForFileWithoutHeaderSample,
  type LanguageExtensionMap,
  type LanguageSupport,
} from "../languages.js";
import { isUnsupportedParserInputError } from "../languages/file-prep.js";
import { isJsTsLanguage } from "../languages/js-family.js";
import { detectSFCFramework } from "../languages/sfc.js";
import { pythonPropertyDecorator } from "./python-property-decorator.js";
import { engineDefinition, engineReferences, type NewNameOptions } from "../engine/navigation.js";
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
  rethrowStaleQuerySource,
  tryEnsureParsedContextForIndex,
  withParsedFiles,
  type LoadingParsedFileProvider,
} from "./parsed-cache.js";
import { getCompilationUnitPeers, IMPLICIT_UNIT_LANGUAGES } from "./compilation-units.js";
import {
  computeMemoEntryAsync,
  dependencyRecording,
  linkMemoEntry,
  recordLanguageFamilyRead,
} from "./dependency-recorder.js";
import { candidateFilesImportingTarget } from "./reference-candidates.js";
import { BloomFilter, isBloomIdentifierToken } from "../util/bloom-filter.js";
import { normalizeKotlinIdentifier } from "../util/identifiers.js";
import { getReverseNeighbors, graphAdjacencyFor } from "../graphs/adjacency.js";
import { MEMBER_ACCESS_ROWS, memberSyntaxNamesFreeFunction } from "../util/member-access-tables.js";
import {
  nearestMemberContainer,
  receiverConstructorExpression,
  receiverSyntaxDeps,
} from "../graphs/symbol-graph-detailed/receiver-calls.js";
import {
  findCsharpPartialTypeEquivalents,
  innermostNamespaceImport,
  nameNodeForDef,
  isCsharpAliasQualifier,
  memberLookupDeps,
  memberAcceptsCallAt,
  resolveMemberAccessDefinition,
  resolvePhpObjectCreationTarget,
  resolveRubySuperDefinition,
  sharedOwnerMemberUnitComplete,
  supportsReceiverMemberNavigation,
} from "./navigation-goto.js";
import type { CallResultEvidence } from "../graphs/symbol-graph-detailed/receiver-types.js";
import { bindsTypeParameter } from "./type-parameters.js";
import { isPythonReceiverAttributeAssignmentName } from "../languages/definitions/python.js";
import { findClosestBinding, findDeclarationNameNode, getOrBuildScopeIndex } from "./navigation-local.js";
import { toModuleRef } from "./navigation-named-core.js";
import { rustBindsImport } from "./scope-binding-policies/rust-modules.js";
import { findClosestScopeBinding, moduleBindingWithCompetitors } from "./scope-lookup.js";
import { typescriptCallableCandidatesInContainer } from "./ts-callables.js";
import { headerParameterOwner, isExplicitMethodCall, scopeNodesFor } from "./scope-nodes.js";
import {
  AMBIGUOUS_RECEIVER_MEMBER_REASON,
  NON_LEXICAL_SELECTOR_REASON,
  UNPLACED_NAME_REASON,
} from "./ambiguous-resolution.js";
import { resolveEcmaPrivateName } from "./member-selection.js";
import {
  findRubyReopenedConstantParts,
  isExpandedStarBinding,
  resolveStarImportedDefinition,
  resolveStarImportedNamespace,
} from "./star-import-precedence.js";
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
  cppCanonicalStructuralExport,
  describeReferenceStrategies,
  collectSameFileParameterLabels,
  collectVerifiedNamedNodeReferences,
  findUnprovenNamedOccurrenceFile,
  isMemberAccessPropertyRange,
  type VerifiedNamedNodeReference,
  getCachedScope,
  exportFromIdentifier,
  getCachedReferenceCandidateFiles,
  getCandidateReferenceNames,
  hasExpandedNamedImport,
  pythonParentPackageNamespacePaths,
  importBindingDeclarationRangeKeys,
  importBindingIdentityVerificationSites,
  importBindingReferenceSites,
  rangeIdentityKey,
  referenceSiteKey,
} from "./navigation-references.js";
import {
  directModuleValueEntry,
  csharpNamespaceImportDirectories,
  csharpShadowedImports,
  javaStaticNamedImportIncludes,
  resolveExport,
  resolveImported,
  resolveModuleExports,
  resolvePhpExportByImportType,
} from "./navigation-resolve.js";
import {
  localExportsNamed,
  namespaceReexportOwners,
  referenceModuleTable,
  reverseReachableModules,
  csharpGlobalUsingImporters,
} from "./reference-query-index.js";
import {
  definitionIdentityKey,
  extractEnclosingBlock,
  extractLineContext,
  isMemberDefinition,
  listedReferenceTokens,
  rangeContains,
  sameDef,
} from "./reference-context.js";
import { DEFAULT_REF_CONTEXT_LINES } from "./shared.js";
import { inheritedContractImplementationFiles } from "./inherited-contract-implementations.js";
import { unlinkedInheritedMethodFile } from "./inherited-method-coverage.js";
import { fileBindingIsUnshadowed, type ScopeIndex } from "./scope.js";
import { type FileId, type Range } from "../types.js";
import { loadNearestTsconfigFor, resolveImportSpecifier } from "../util/resolution.js";
import { fileIdentityKey, normalizePath } from "../util/paths.js";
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
import { cppQualifiedNameSegments, cppQualifiedTextSegments } from "../graphs/symbol-graph-detailed/receiver-calls.js";
import {
  cppOutOfLineOwnerPath,
  cppOutOfLineMemberName,
  cppOutOfLineMemberDeclarationNode,
} from "./member-lookup-policies/cpp-receiver.js";
import { cppEquivalentCallableBindings } from "./cpp-callables.js";
import type { Binding } from "./scope-types.js";
import {
  cppIsNamespaceDeclarationName,
  cppUnscannedTypeUseFiles,
  resolveCppExportedCallables,
  resolveCppQualifiedMemberContainer,
  cppClassDeclaresSpecialMember,
} from "./navigation-cpp.js";
import { cppConstructorCallName } from "./scope-binding-policies/cpp-binding.js";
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
import { findTerraformReferences, goToTerraformDefinition } from "../languages/terraform/navigation.js";
import {
  phpImportAtPosition,
  resolveBareName,
  resolveJvmTypeName,
  resolvePositionedName,
  settleNameResolution,
  type BareNameUse,
} from "./name-resolution.js";
import { resolveCppQualifiedName } from "./name-lookup-policies/c-family.js";
import { kotlinCalleeUnderImplicitReceiver, kotlinThisMemberResult } from "./kotlin-lambda-receiver.js";
import { createUnionFind, pushAll, replaceContents } from "../util/collections.js";
import { compareStrings } from "../util/strings.js";
import { isJvmLanguage } from "../util/syntax-tree.js";
import {
  isPythonDottedImportBinding,
  pythonFileCouldBeSubmodule,
  pythonImportedModuleFiles,
  pythonImportPrecedesUse,
  pythonLoadedSubmodules,
} from "./python-dotted-imports.js";
import { toTreeSitterPosition } from "./shared.js";

export { resolveExport, resolveImported } from "./navigation-resolve.js";
const CPP_MEMBER_CONTAINER_TYPES = new Set(["class_specifier", "struct_specifier", "union_specifier"]);
const MAX_REFERENCE_NAMESPACE_DEPTH = 8;
const MAX_REFERENCE_NAMESPACE_PATHS = 64;

function shouldPreserveImportAlias(binding: ImportBinding, definitionName: string): boolean {
  if (binding.kind === "default") return true;
  if (binding.kind !== "named") return false;
  if (binding.explicitAlias) return true;
  // A header's synthesized `ns::name` spelling is not an alias for the name token.
  if (binding.includeForm && binding.local.endsWith(`::${definitionName}`)) return false;
  return binding.local !== definitionName;
}

/**
 * A package an unaliased Python `import a.b.c` names besides the leaf its binding resolves to: `a` or `a.b`, which a
 * module can reach under that package's own dotted spelling.
 */
type ImportPackageView = { file: string; phrase: string };

/**
 * The ways one import is scanned for references: the binding as it resolves, then each package a dotted Python import
 * also names, searched under that package's own dotted spelling.
 */
function* importScanViews(
  index: ProjectIndex,
  imports: readonly ImportBinding[],
): Generator<{ imp: ImportBinding; packageView?: ImportPackageView }> {
  for (const imp of imports) {
    yield { imp };
    if (!isPythonDottedImportBinding(imp)) continue;
    for (const { phrase, file } of pythonImportedModuleFiles(index, imp)) {
      if (phrase !== imp.from) yield { imp, packageView: { file, phrase } };
    }
  }
}

function importScanTarget(
  index: ProjectIndex,
  imp: ImportBinding,
  packageView: ImportPackageView | undefined,
): string | undefined {
  if (packageView) return packageView.file;
  // A C# directive that an enclosing namespace shadows resolves nothing, so it is verified like an unresolved import.
  return typeof imp.resolved === "string" && !csharpShadowedImports(index).has(imp) ? imp.resolved : undefined;
}

export function goToDefinition(
  index: ProjectIndex,
  req: GoToRequest,
  parsedContext?: ParsedFileContext,
): Promise<GoToResult> {
  const engineAnswer = engineDefinition(index, req);
  if (engineAnswer) return Promise.resolve(engineAnswer);
  return goToDefinitionInternal(index, req, parsedContext);
}

type WrittenReturnOwner = { definition: SymbolDef; pointer: boolean; alternateCallee?: SymbolDef };

type GraphReturnReads = {
  loadParsedFile: (file: FileId) => Promise<ParsedFileContext | null>;
  memo?: Map<string, Promise<WrittenReturnOwner | null>>;
};

export type DeclaredReturnResolver = (
  file: FileId,
  parsed: ParsedFileContext,
  evidence: CallResultEvidence,
) => Promise<SymbolDef | null>;

/** Keep declaration proofs within one graph build. Each caller still proves its own callee and local binding. */
export function createDeclaredReturnResolver(
  index: ProjectIndex,
  loadParsedFile: GraphReturnReads["loadParsedFile"],
): DeclaredReturnResolver {
  const reads: GraphReturnReads = { loadParsedFile };
  return (file, parsed, evidence) => resolveDeclaredReturnOwner(index, file, parsed, evidence, reads);
}

function lookupReturnName(
  index: ProjectIndex,
  file: FileId,
  context: ParsedFileContext,
  node: SyntaxNodeLike,
): Promise<GoToResult> {
  const { line, column } = toRange(node).start;
  return goToDefinitionInternal(index, { file, line, column }, context, false, undefined, false);
}

/** Prove a call result using the same positioned lookup as goto, without recursively typing another call result. */
async function resolveDeclaredReturnOwner(
  index: ProjectIndex,
  file: FileId,
  parsed: ParsedFileContext,
  evidence: CallResultEvidence,
  reads?: GraphReturnReads,
): Promise<SymbolDef | null> {
  const { binding } = evidence;
  const callee = await lookupReturnName(index, file, parsed, binding.callee);
  if (callee.status !== "ok") return null;
  const definition = callee.definition;
  if (!memberAcceptsCallAt(index, definition, binding.callee, parsed.source, parsed.sup.id)) return null;
  for (let prior = evidence.previous; prior; prior = prior.previous) {
    const resolved = await lookupReturnName(index, file, parsed, prior.binding.callee);
    if (resolved.status !== "ok" || !sameDef(resolved.definition, definition)) return null;
    if (!memberAcceptsCallAt(index, definition, prior.binding.callee, parsed.source, parsed.sup.id)) return null;
  }

  const owner = reads
    ? await memoizedWrittenReturnOwner(index, file, parsed, definition, binding, reads)
    : await readWrittenReturnOwner(index, file, parsed, definition, binding);
  if (!owner) return null;
  if (owner.alternateCallee) {
    for (let call: CallResultEvidence | undefined = evidence; call; call = call.previous) {
      if (!memberAcceptsCallAt(index, owner.alternateCallee, call.binding.callee, parsed.source, parsed.sup.id)) {
        return null;
      }
    }
  }
  if (evidence.declared) {
    const localRules = memberLookupPolicyFor(parsed.sup.id).receiverResolution?.syntax?.declaredReturn;
    const declared = localRules?.nominalType?.(evidence.declared.type);
    if (!declared || !!declared.pointer !== owner.pointer) return null;
    const resolved = await lookupReturnName(index, file, parsed, declared.name);
    if (resolved.status !== "ok") return null;
    if (!sameDef(resolved.definition, owner.definition, index.languageExtensions)) return null;
  }
  return owner.definition;
}

function memoizedWrittenReturnOwner(
  index: ProjectIndex,
  file: FileId,
  parsed: ParsedFileContext,
  definition: SymbolDef,
  binding: CallResultEvidence["binding"],
  reads: GraphReturnReads,
): Promise<WrittenReturnOwner | null> {
  const memo = (reads.memo ??= new Map());
  // The position and arity select a Go result slot. TypeScript distinguishes a method call from a bare name.
  const key = `${definitionIdentityKey(definition)}\0${binding.position}\0${binding.count}\0${binding.callee.type}`;
  const hit = memo.get(key);
  if (hit) {
    linkMemoEntry(index, memo, key);
    return hit;
  }
  const owner = computeMemoEntryAsync(index, memo, key, () =>
    readWrittenReturnOwner(index, file, parsed, definition, binding, reads.loadParsedFile).catch((error: unknown) => {
      memo.delete(key);
      throw error;
    }),
  );
  memo.set(key, owner);
  return owner;
}

async function readWrittenReturnOwner(
  index: ProjectIndex,
  file: FileId,
  parsed: ParsedFileContext,
  definition: SymbolDef,
  binding: CallResultEvidence["binding"],
  loadParsedFile?: GraphReturnReads["loadParsedFile"],
): Promise<WrittenReturnOwner | null> {
  // A graph memo records syntax reads even when its first caller is in the declaration's own file.
  const useKey = loadParsedFile ? undefined : fileIdentityKey(file);
  const load =
    loadParsedFile ??
    ((target) => {
      if (fileIdentityKey(target) === useKey) return Promise.resolve(parsed);
      return tryEnsureParsedContextForIndex(index, target);
    });
  const context = await load(definition.file);
  if (!context) return null;
  const declarationName = nameNodeForDef(context, definition);
  if (!declarationName) return null;
  const owner = await readWrittenReturnAnnotation(index, definition, binding, context, declarationName, load);
  if (!owner) return null;
  const policy = memberLookupPolicyFor(context.sup.id);
  if (!policy.declarationCounterpart) return owner;
  const counterpart = await policy.declarationCounterpart(index, definition, declarationName, context, "tagged-only");
  if (counterpart?.unprovenFile) return null;
  const alternate = counterpart?.definition;
  if (!alternate) return owner;
  const alternateContext = await load(alternate.file);
  const alternateName = alternateContext && nameNodeForDef(alternateContext, alternate);
  if (!alternateContext || !alternateName) return null;
  const other = await readWrittenReturnAnnotation(index, alternate, binding, alternateContext, alternateName, load);
  if (!other || other.pointer !== owner.pointer) return null;
  if (!sameDef(owner.definition, other.definition, index.languageExtensions)) {
    const ownerContext = await load(owner.definition.file);
    const ownerName = ownerContext && nameNodeForDef(ownerContext, owner.definition);
    if (!ownerContext || !ownerName) return null;
    const pair = await memberLookupPolicyFor(ownerContext.sup.id).declarationCounterpart?.(
      index,
      owner.definition,
      ownerName,
      ownerContext,
      "tagged-only",
    );
    if (!pair?.definition || !sameDef(pair.definition, other.definition, index.languageExtensions)) return null;
  }
  return { ...owner, alternateCallee: alternate };
}

async function readWrittenReturnAnnotation(
  index: ProjectIndex,
  definition: SymbolDef,
  binding: CallResultEvidence["binding"],
  ownerParsed: ParsedFileContext,
  declarationName: SyntaxNodeLike,
  load: GraphReturnReads["loadParsedFile"],
): Promise<WrittenReturnOwner | null> {
  const fileKey = fileIdentityKey(definition.file);
  const { source, sup, tree } = ownerParsed;
  const syntax = memberLookupPolicyFor(sup.id).receiverResolution?.syntax;
  if (!syntax?.declaredReturn) return null;
  const rules = syntax.declaredReturn;
  const written = rules.type(declarationName, binding);
  if (!written) return null;
  if (syntax.writtenTypeOwner) {
    const module = index.byFile.get(fileKey);
    const owner = module && (await syntax.writtenTypeOwner(index, module, ownerParsed, written));
    return owner ? { definition: owner, pointer: false } : null;
  }
  const type = rules.nominalType?.(written);
  if (!type) return null;
  const { name, qualifier, pointer } = type;
  if (bindsTypeParameter((qualifier ?? name).text, qualifier ?? name, source, sup)) return null;

  let owner: SymbolDef | null;
  if (qualifier) {
    const module = index.byFile.get(fileKey);
    if (!module) return null;
    const scope = getOrBuildScopeIndex(index, definition.file, source, sup, module, tree);
    const imported = findClosestScopeBinding(scope, qualifier.text, qualifier, sup)?.import;
    if (imported?.kind !== "namespace" || typeof imported.resolved !== "string") return null;
    const resolved = resolveExport(index, imported.resolved, name.text, { allowLocalFallback: false });
    owner = resolved?.kind === "resolved" ? resolved.def : null;
  } else {
    const resolved = await lookupReturnName(index, definition.file, ownerParsed, name);
    owner = resolved.status === "ok" ? resolved.definition : null;
  }
  if (!owner || owner.typeParameter) return null;
  if (owner.kind === SymbolKind.Class || (!pointer && owner.kind === SymbolKind.Interface)) {
    return { definition: owner, pointer: !!pointer };
  }
  if (owner.kind === SymbolKind.TypeAlias && rules.acceptsOwner) {
    const typeKey = fileIdentityKey(owner.file);
    const typeParsed = typeKey === fileKey ? ownerParsed : await load(owner.file);
    const typeName = typeParsed && nameNodeForDef(typeParsed, owner);
    if (typeName && rules.acceptsOwner(typeName, !!pointer)) return { definition: owner, pointer: !!pointer };
  }
  return null;
}

async function goToDefinitionInternal(
  index: ProjectIndex,
  req: GoToRequest,
  parsedContext?: ParsedFileContext,
  propagateProjectionLimit = false,
  cppIncludeOffsets?: CppIncludeOffsetMemo,
  useDeclaredReturn = true,
): Promise<GoToResult> {
  const { file, line, column } = req;
  const indexed = index.byFile.get(fileIdentityKey(file));
  if (!indexed) return { status: "not_found", reason: "File not indexed" };
  const mod = withCsharpGlobalUsings(index, indexed);
  assertQuerySourceForIndex(index, file);

  const sqlResult = await goToSqlDefinition(index, req);
  if (sqlResult) return sqlResult;
  const terraformResult = await goToTerraformDefinition(index, req);
  if (terraformResult) return terraformResult;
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

  if (node && node.type === "variable_declarator") {
    const value = node.childForFieldName("value");
    if (value && value.type === "call_expression") {
      let callee = value.childForFieldName("function");
      if (!callee) callee = value.childForFieldName("callee");
      if (!callee) callee = value.child(0);
      if (callee && sup.nodeTypes.identifier.includes(callee.type)) {
        node = callee;
      }
    }
  }

  while (node && (node.type === "," || node.type === ".")) node = node.parent;
  if (!node) return { status: "not_found", reason: "No node at position" };
  if (isJsTsLanguage(sup.id) && node.type === "private_property_identifier") {
    const declaration = mod.locals.find(
      (local) => local.range.start.index === node!.startIndex && local.range.end.index === node!.endIndex,
    );
    if (declaration) return okGoToResult(index, declaration, { resolution: "exact", confidence: "high" });
    const privateName = resolveEcmaPrivateName(node, mod.locals);
    if (privateName.status === "resolved") {
      if (privateName.target) {
        return okGoToResult(index, privateName.target, { resolution: "member-access", confidence: "high" });
      }
      return { status: "not_found", reason: AMBIGUOUS_RECEIVER_MEMBER_REASON };
    }
    const reason =
      privateName.status === "ambiguous" ? AMBIGUOUS_RECEIVER_MEMBER_REASON : "No matching private name declaration";
    return { status: "not_found", reason };
  }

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
  const additionalName = isId ? undefined : referenceRulesFor(sup.id).additionalName?.(node);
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

  if (node && sup.supportsExportFromReferences && index.projectRoot) {
    const exportFrom = exportFromIdentifier(index, file, toRange(node), context);
    if (exportFrom?.entry) {
      // Index construction normalizes in-root re-export targets, so the common relative
      // case needs no resolver at all. Re-resolving a POSIX absolute path would instead
      // treat its leading slash as project-root-relative. Only a path alias or package
      // specifier reaches the resolver, so defer the nearest-tsconfig walk until then
      // rather than paying it on every re-export goto.
      let resolvedTarget: FileId | { external: string };
      if (index.byFile.has(fileIdentityKey(exportFrom.entry.fromModule))) {
        resolvedTarget = exportFrom.entry.fromModule;
      } else {
        const { matchPath } = await loadNearestTsconfigFor(file, index.projectRoot);
        resolvedTarget = await resolveImportSpecifier(
          index.projectRoot,
          file,
          exportFrom.entry.moduleSpecifier ?? exportFrom.entry.fromModule,
          sup.id,
          {
            ...(matchPath ? { matchPath } : {}),
          },
        );
      }
      if (typeof resolvedTarget === "string") {
        const hit = resolveExport(index, resolvedTarget, exportFrom.entry.sourceSpecifier);
        if (hit?.kind === "resolved") {
          return okGoToResult(index, hit.def, {
            via: { importedFrom: resolvedTarget, exportedName: exportFrom.entry.sourceSpecifier },
            resolution: "import",
            confidence: "high",
          });
        }
      }
    }
  }

  // A lambda's receiver comes from its callee's declaration, which go-to-definition resolves at the callee.
  const resolveLambdaCallee = async (callee: SyntaxNodeLike): Promise<SymbolDef | null> => {
    const { line: calleeLine, column: calleeColumn } = toRange(callee).start;
    const resolved = await goToDefinition(index, { file, line: calleeLine, column: calleeColumn }, context);
    return resolved.status === "ok" ? resolved.definition : null;
  };
  const labelPolicy = referenceRulesFor(sup.id).sameFileParameterLabels;
  if (labelPolicy && scopeNodesFor(sup.id).nonLexicalUse?.(node)) {
    const call = labelPolicy.callAt(node, context);
    const parameter = call && (await call.select(parameterLabelLookup(index, mod, context)));
    if (parameter) {
      const at = toRange(parameter).start;
      return goToDefinitionInternal(index, { file, line: at.line, column: at.column }, context);
    }
    return { status: "not_found", reason: NON_LEXICAL_SELECTOR_REASON };
  }

  if (sup.supportsCrossModuleSymbols) {
    let memberAccessNode: SyntaxNodeLike | null = null;
    if (node.parent && isMemberAccessNode(sup, node.parent)) {
      memberAccessNode = node.parent;
    } else if (
      node.parent?.type === "template_function" &&
      node.parent.parent &&
      isMemberAccessNode(sup, node.parent.parent)
    ) {
      memberAccessNode = node.parent.parent;
    }
    // A position inside nested scope paths (`a::C::run`) reads the outermost one.
    const scopedMembers = !!receiverRules?.access?.scopedMemberType;
    if (scopedMembers) {
      while (memberAccessNode?.parent && isMemberAccessNode(sup, memberAccessNode.parent)) {
        memberAccessNode = memberAccessNode.parent;
      }
    }
    // A receiverless call (Java `hit()`) reuses the member-call node with the name in both slots;
    // it is a bare name, so the shared lookup (implicit members, imports, package) decides it.
    const receiverless = !!memberAccessNode && isReceiverlessMemberCall(sup, memberAccessNode);
    const scopeIndex = memberAccessNode ? getOrBuildScopeIndex(index, file, source, sup, mod, tree) : null;
    if (receiverRules?.lambdaReceiverThis && scopeIndex && !receiverless) {
      // `this` inside a lambda that has a receiver, and `this@label`, name a receiver the lookup of `this` would miss.
      const viaThis = await kotlinThisMemberResult(
        {
          index,
          site: { mod, parsed: context, scopeIndex },
          resolveCallee: resolveLambdaCallee,
          resolveTypeName: resolveJvmTypeName,
          classified: new Map(),
        },
        node,
      );
      if (viaThis) return viaThis;
    }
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
        resolveJvmTypeName,
        resolvePositionedName,
        resolveCallee: resolveLambdaCallee,
        ...(useDeclaredReturn && receiverRules?.syntax?.declaredReturn
          ? {
              resolveDeclaredReturn: (result: CallResultEvidence) =>
                resolveDeclaredReturnOwner(index, file, context, result),
            }
          : {}),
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
                return findClosestBinding(scopeIndex, file, receiverName, receiver, sup, source, tree);
              },
            }
          : {}),
      }));
    if (memberAccessResult) {
      return memberAccessResult;
    }
    if (scopedMembers && scopeIndex && memberAccessNode) {
      const files = createLoadingParsedFileProvider(index, { file, parsed: context });
      // A qualifier names the class or namespace that its own prefix spells, not the entity at the end of the path.
      const prefix = source.slice(memberAccessNode.startIndex, node.endIndex);
      const qualifiedName = cppQualifiedTextSegments(prefix).join("::");
      const qualified = await withParsedFiles(files, () =>
        resolveCppQualifiedName({
          index,
          mod,
          file,
          parsed: context,
          scopeIndex,
          files,
          cppIncludeOffsets,
          node,
          name: qualifiedName,
        }),
      );
      if (qualified) return qualified;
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

  const spelling = additionalName ?? name;
  if (spelling) {
    const scopeIndex = getOrBuildScopeIndex(index, file, source, sup, mod, tree);
    const files = createLoadingParsedFileProvider(index, { file, parsed: context });
    const use: BareNameUse = {
      index,
      mod,
      file,
      parsed: context,
      scopeIndex,
      files,
      cppIncludeOffsets,
      node,
      name: spelling,
      ...(phpImportType ? { phpImportType } : {}),
      ...(phpImport ? { phpImport } : {}),
    };
    const nameOptions = {
      recoverIncludedStar: (lookupName: string, cNamespace: "tag" | "ordinary" | undefined) =>
        recoverIncludedCallableStar(index, mod, sup.id, lookupName, cNamespace, use.node, source),
      resolveCallee: resolveLambdaCallee,
    };
    for (;;) {
      const resolution = await withParsedFiles(files, () => resolveBareName(use));
      const settled = await settleNameResolution(use, resolution, nameOptions);
      if (
        name &&
        name !== use.name &&
        use.name === additionalName &&
        settled?.status === "not_found" &&
        settled.reason === UNPLACED_NAME_REASON
      ) {
        use.name = name;
        continue;
      }
      if (settled) return settled;
      break;
    }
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

/** Reuse positioned lookup to name the same-file declaration that a label policy can check. */
function parameterLabelLookup(
  index: ProjectIndex,
  mod: ModuleIndex,
  parsed: ParsedFileContext,
  resolveSite: (params: GoToRequest, parsed: ParsedFileContext) => Promise<GoToResult> = (params, parsed) =>
    goToDefinitionInternal(index, params, parsed),
): SameFileParameterLabelLookup {
  const { file } = mod;
  const { source, tree, sup } = parsed;
  const scope = () => getOrBuildScopeIndex(index, file, source, sup, mod, tree);
  return {
    async owner(name) {
      const { line, column } = toRange(name).start;
      const result = await resolveSite({ file, line, column }, parsed);
      if (result.status !== "ok") return null;
      const { definition } = result;
      if (definition.kind === SymbolKind.Function && !memberAcceptsCallAt(index, definition, name, source, sup.id)) {
        return null;
      }
      if (fileIdentityKey(definition.file) !== fileIdentityKey(file)) return undefined;
      const { start, end } = definition.range;
      if (start.index === undefined || end.index === undefined) return null;
      return tree.rootNode.descendantForIndex(start.index, end.index).parent;
    },
    enclosingMemberOwner: nearestMemberContainer,
    receiverTypeNode(node) {
      const syntax = { policy: memberLookupPolicyFor(sup.id), access: MEMBER_ACCESS_ROWS[sup.id] };
      return receiverConstructorExpression(node, source, sup, syntax, scope);
    },
    hasBinding: (name) => !!findClosestScopeBinding(scope(), sliceText(name, source), name, sup),
    hasClassNamed(name) {
      const candidates = scope().bindings.get(name);
      return !!candidates?.some((binding) => binding.kind === "class");
    },
  };
}

/** Whether a member-access node has no receiver distinct from its member name. */
function isReceiverlessMemberCall(sup: LanguageSupport, access: SyntaxNodeLike): boolean {
  // Java `<T>hit()` has no `object` field; the generic parts fall back to the type arguments.
  if (access.type === "method_invocation") return !access.childForFieldName("object");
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
  if (!supportsReceiverMemberNavigation(sup.id) && !accessRow?.unresolvedMemberMiss) return false;
  if (!isMemberAccessNode(sup, parent)) return false;
  const { object, property } = getMemberAccessParts(sup, parent, accessRow);
  if (!property || node.id !== property.id) return false;
  // Unqualified calls reuse member-call nodes with the name in both slots.
  if (!object || object.startIndex === property.startIndex) return false;
  // Namespace and nested-type qualification still resolve through the language
  // paths below; only value-receiver members must not fall back to a bare name.
  if (
    parent.type === "qualified_name" ||
    parent.type === "alias_qualified_name" ||
    parent.type === "qualified_identifier" ||
    parent.type === "qualified_type" ||
    parent.type === "scoped_identifier" ||
    parent.type === "scoped_type_identifier" ||
    parent.type === "scope_resolution" ||
    parent.type === "namespace_name"
  ) {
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
  if (parent.type === "selector_expression" || parent.type === "field_expression") {
    const grandparent = parent.parent;
    const called =
      grandparent !== null &&
      (grandparent.type === "call_expression" ||
        grandparent.type === "call" ||
        grandparent.type === "method_invocation");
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

/**
 * Proven equivalent callable definition family for one definition site.
 *
 * Returns the incoming definition first — enriched to its indexed SymbolDef when the definition
 * file's module.locals holds an exact identity match (same file, kind, localName, and full range
 * span), restoring metadata such as `isMember` — followed by every equivalent
 * declaration/definition that reference collection itself proves: same-scope prototype/definition
 * pairs (C and C++), free functions linked through an include, namespace-qualified equivalents,
 * the in-class declaration for out-of-line
 * member definitions, and out-of-line definitions for in-class member declarations linked through
 * the export index. Matching stays conservative: candidates must already exist in the definition
 * file's scope bindings or the export index with a proven signature; no name-only or arity-only
 * equivalence is introduced, and overload sets are never collapsed.
 *
 * `parsedContext` is optional; when omitted the definition file is parsed on demand. Definitions
 * outside C/C++ return just the enriched definition.
 */
/**
 * Two included declarations of one C/C++ function are one callable, using
 * {@link getCppEquivalentCallableDefinitions}. Different signatures stay an
 * overload set and are chosen by call arity. Non-callables (typedefs, structs)
 * are left to the star-import ambiguity result.
 */
export async function recoverIncludedCallableStar(
  index: ProjectIndex,
  mod: ModuleIndex,
  languageId: string,
  name: string,
  cNamespace: "tag" | "ordinary" | undefined,
  node: SyntaxNodeLike,
  source: string,
): Promise<GoToResult | null> {
  const missReason = referenceRulesFor(languageId).includedCallableMissReason ?? UNPLACED_NAME_REASON;
  const candidates: Array<{ imp: Extract<ImportBinding, { kind: "star" }>; def: SymbolDef }> = [];
  for (const imp of mod.imports) {
    if (isExpandedStarBinding(imp, mod.imports) || imp.kind !== "star") continue;
    const def = resolveStarImportedDefinition(index, imp, name, languageId, cNamespace);
    if (def) candidates.push({ imp, def });
  }
  const functions = candidates.filter((candidate) => candidate.def.kind === SymbolKind.Function && !candidate.def.cTag);
  if (functions.length < 2) return null;

  const familyOf = new Map<string, SymbolDef[]>();
  const family = async (def: SymbolDef): Promise<SymbolDef[]> => {
    const key = referenceSiteKey(def.file, def.range);
    const cached = familyOf.get(key);
    if (cached) return cached;
    const defs = await getCppEquivalentCallableDefinitions(index, def);
    familyOf.set(key, defs);
    return defs;
  };
  const { find, unite } = createUnionFind(functions.length);
  for (let left = 0; left < functions.length; left += 1) {
    const defs = await family(functions[left]!.def);
    for (let right = left + 1; right < functions.length; right += 1) {
      if (defs.some((item) => sameDef(item, functions[right]!.def, index.languageExtensions))) unite(left, right);
    }
  }
  const roots = new Set(functions.map((_, candidateIndex) => find(candidateIndex)));
  if (roots.size === 1) {
    const chosen = functions[0]!;
    const importedFrom = toModuleRef(chosen.imp.resolved);
    return okGoToResult(index, chosen.def, {
      via: { ...(importedFrom ? { importedFrom } : {}), exportedName: name },
      resolution: "import-star",
      confidence: "medium",
    });
  }

  const parsedByFile = new Map<string, ParsedFileContext>();
  for (const candidate of functions) {
    const key = fileIdentityKey(candidate.def.file);
    if (parsedByFile.has(key)) continue;
    try {
      parsedByFile.set(key, await ensureParsedContextForIndex(index, candidate.def.file));
    } catch (error) {
      rethrowStaleQuerySource(error);
      return { status: "not_found", reason: missReason };
    }
  }
  const selected = resolveCppExportedCallables(
    index,
    functions.map((candidate) => candidate.def),
    node,
    source,
    (targetFile) => parsedByFile.get(fileIdentityKey(targetFile)) ?? null,
  );
  if (selected) {
    return okGoToResult(index, selected, { resolution: "exact", confidence: "high" });
  }
  return { status: "not_found", reason: missReason };
}

export async function getCppEquivalentCallableDefinitions(
  index: ProjectIndex,
  def: SymbolDef,
  parsedContext?: ParsedFileContext,
): Promise<SymbolDef[]> {
  const family = await cppEquivalentCallableFamily(index, def, parsedContext);
  return [family.definition, ...family.equivalents];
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
  const support = supportForFileWithoutHeaderSample(position.file, index.languageExtensions);
  if (!support) return null;
  const receiverAttributes = MEMBER_LOOKUP_POLICIES[support.id]?.receiverResolution?.access?.classAttributeMembers;
  // An unmapped .h can parse as C++; test its syntax before treating a class-kind symbol as a namespace.
  const mayBeNamespace = def.kind === SymbolKind.Class && referenceRulesFor(support.id).callableEquivalence;
  const reassigns = def.kind === SymbolKind.Variable && !!scopeNodesFor(support.id).bindingRules?.reassignedBinding;
  if (!receiverAttributes && !mayBeNamespace && !reassigns) return null;
  const context = await ensureParsedContextForIndex(index, position.file);
  const nodePosition = { row: position.line - 1, column: position.column - 1 };
  const node = context.tree.rootNode.descendantForPosition(nodePosition, nodePosition);
  // A `:=` name that assigns an earlier variable is not its declaration: answer with that variable.
  const mod = reassigns ? index.byFile.get(fileIdentityKey(position.file)) : undefined;
  if (mod) {
    const scope = getOrBuildScopeIndex(index, mod.file, context.source, context.sup, mod, context.tree);
    const binding = findClosestScopeBinding(scope, node.text, node, context.sup);
    if (!binding?.mergedDeclarations?.some((range) => range.start.index === node.startIndex)) return null;
  } else if (!cppIsNamespaceDeclarationName(node)) {
    if (!receiverAttributes || context.sup.id !== support.id || !isPythonReceiverAttributeAssignmentName(node))
      return null;
  }
  return await goToDefinition(index, position, context);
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
  if (def.cTag) {
    const canonical = await goToDefinition(index, {
      file: def.file,
      line: def.range.start.line,
      column: def.range.start.column,
    });
    if (canonical.status === "ok") {
      def = canonical.definition;
      provenance = canonical.provenance;
    }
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
  const terraformReferences = await findTerraformReferences(index, def, {
    includeDefinition: collectionMode === "all",
    ...(maxReferences === undefined ? {} : { maxReferences }),
  });
  if (terraformReferences) {
    if (terraformReferences.status === "ok") await attachReferenceContext(index, terraformReferences.references, opts);
    return terraformReferences;
  }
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
  const explicitNamespaceMemberAliasFiles = new Set<string>();
  const includeReference = (ref: Reference): boolean => {
    if (collectionMode === "all") return true;
    const site = referenceSiteKey(ref.file, ref.range);
    if (ref.via?.reexport || site === definitionSiteKey || site === counterpartSiteKey) return false;
    if (collectionMode === "usages") return ref.via?.importBinding === undefined;
    if (ref.via?.namespaceMember) {
      const hasExplicitAlias = namespaceBindingHasExplicitAlias(ref.via.import);
      return ref.via.namespaceMember === def.localName && !hasExplicitAlias;
    }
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
  const unitPeerOptions = referenceRules.unitPeerOptions;
  const callableVerification = referenceRules.callableVerification;
  const exportedNameSeparator = referenceRules.exportedNameSeparator;
  const unprobeableNameScan = referenceRules.unprobeableNameScan;
  const callableLinkMode = referenceRules.callableEquivalence?.links;
  let cNamespace: "tag" | "ordinary" | undefined;
  if (referenceRules.separateTagNamespace) cNamespace = def.cTag ? "tag" : "ordinary";
  const exportOptions = cNamespace ? { cNamespace } : undefined;

  const indexed = index.byFile.get(fileIdentityKey(definitionFile));
  if (!indexed) return { status: "not_found", reason: "Module not found" };
  const mod = withCsharpGlobalUsings(index, indexed);
  // The definition language's member rules, selected once for the query.
  const memberPolicy = memberLookupPolicyFor(parsedContext.sup.id);
  const receiverRules = memberPolicy.receiverResolution;
  const accessRules = receiverRules?.access;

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

  const family = await cppEquivalentCallableFamily(index, def, parsedContext);
  const definition = family.definition;
  const referenceDef = family.referenceDef;
  const localBinding = family.localBinding;
  const projectConstant = referenceRules.projectConstant?.(definition, parsedContext);
  const referenceDefinitionName =
    projectConstant ?? family.definitionNameNode ?? syntaxNodeForDefinition(parsedContext, definition);
  // Function-scoped names, locals, parameters and type parameters confined to one file keep their existing lexical path.
  const isLexical = !!definition.functionScoped || (localBinding?.kind === "param" && !definition.isMember);
  const callNames = labelledCallNames(referenceRules.labelledParameterOwner?.(referenceDefinitionName));
  const verifiesProjectOccurrences =
    !opts?.skipNamedOccurrenceProof &&
    !referenceRules.scopedStylesheetNames &&
    !definition.typeParameter &&
    (!isLexical || !!callNames.length || (definition.isMember && collectionMode === "rename"));
  const structuralProperty =
    definition.kind === SymbolKind.Variable &&
    definition.isMember &&
    memberPolicy.ownerResolution?.structuralPropertyOwner?.(referenceDefinitionName);
  pushRef({ file: definitionFile, range: definition.range });
  if (family.firstDeclaration) pushRef({ file: definitionFile, range: family.firstDeclaration });
  const canHavePrivateMember = isJsTsLanguage(parsedContext.sup.id) && definition.isMember;
  const definitionStart = definition.range.start.index;
  let privateNameNode: SyntaxNodeLike | null = null;
  if (canHavePrivateMember && definitionStart !== undefined) {
    privateNameNode = parsedContext.tree.rootNode.descendantForIndex(definitionStart, definitionStart);
  }
  const privateResolution =
    privateNameNode?.type === "private_property_identifier"
      ? resolveEcmaPrivateName(privateNameNode, mod.locals)
      : null;
  const privateName = privateResolution !== null;
  const receiverReferenceSyntax = memberPolicy.receiverReferenceSyntax?.(referenceDefinitionName);
  const additionalReceiverSites = receiverReferenceSyntax?.additionalSites;
  const receiverMemberDefinition =
    (!!receiverReferenceSyntax && !additionalReceiverSites) ||
    isReceiverMemberDefinition(definition, parsedContext, !!family.receiverOwner);
  const csharpPartialEquivalents =
    memberPolicy.ownerResolution?.shared?.declarationsAreEquivalent &&
    !definition.isMember &&
    (definition.kind === SymbolKind.Class ||
      definition.kind === SymbolKind.Interface ||
      definition.kind === SymbolKind.TypeAlias)
      ? await findCsharpPartialTypeEquivalents(index, definition)
      : [];
  const rubyReopen = projectConstant ? findRubyReopenedConstantParts(index, definition) : undefined;
  const counterpart = await memberPolicy.declarationCounterpart?.(
    index,
    definition,
    referenceDefinitionName,
    parsedContext,
  );
  const counterpartDefinition =
    counterpart?.definition ??
    (collectionMode === "rename" && family.receiverOwner ? family.equivalents[0] : undefined);
  if (counterpartDefinition && collectionMode !== "all") {
    counterpartSiteKey = referenceSiteKey(counterpartDefinition.file, counterpartDefinition.range);
    if (collectionMode === "rename") opts?.includeCounterpart?.(counterpartDefinition, def);
  }
  const equivalentDefinitions = [
    ...family.equivalents,
    ...csharpPartialEquivalents,
    ...(rubyReopen?.parts ?? []),
    ...(counterpart?.definition ? [counterpart.definition] : []),
    ...generatedPeerDefinitions(mod, definition, parsedContext.sup),
    ...(privateResolution?.status === "resolved"
      ? privateResolution.definitions.filter((candidate) => !sameDef(candidate, definition, index.languageExtensions))
      : []),
  ];
  for (const equivalent of equivalentDefinitions) {
    pushRef({ file: equivalent.file, range: equivalent.range });
  }
  const matchesReferenceDefinition = (candidate: SymbolDef): boolean =>
    sameDef(candidate, definition, index.languageExtensions) ||
    equivalentDefinitions.some((equivalent) => sameDef(candidate, equivalent, index.languageExtensions));
  const hasExplicitExportAliasForDefinition = async (candidateModule: ModuleIndex): Promise<boolean> => {
    const definitionExportNames = new Set<string>();
    for (const entry of candidateModule.exports) {
      if (!("exportedAs" in entry)) continue;
      const hit = resolveExport(index, candidateModule.file, entry.exportedAs, exportOptions);
      if (hit?.kind === "resolved" && matchesReferenceDefinition(hit.def)) {
        definitionExportNames.add(entry.exportedAs);
      }
    }
    if (!definitionExportNames.size) return false;
    const parsedModule = await ensureParsedContextForIndex(index, candidateModule.file);
    const pending: SyntaxNodeLike[] = [parsedModule.tree.rootNode];
    while (pending.length) {
      const node = pending.pop()!;
      const alias = node.type === "export_specifier" ? node.childForFieldName("alias") : undefined;
      if (alias && definitionExportNames.has(alias.text)) return true;
      pushAll(pending, node.namedChildren);
    }
    return false;
  };
  // Alias uncertainty only affects rename safety; reference and usage queries skip the scan. Only a module that can
  // resolve one of its exports to the definition or an equivalent declaration can hold such an alias.
  const aliasProbeModules =
    collectionMode === "rename"
      ? reverseReachableModules(
          index,
          [definition, ...equivalentDefinitions].map((candidate) => candidate.file),
          // An export lookup in a separate tag namespace also walks the includes.
          { throughImports: cNamespace !== undefined },
        ).modules
      : [];
  for (const candidateModule of aliasProbeModules) {
    // Check the exporting language, not the target's. A component exports through its script block.
    const support = detectSFCFramework(candidateModule.file)
      ? JS_SUPPORT
      : supportForFileWithoutHeaderSample(candidateModule.file, index.languageExtensions);
    if (!support?.supportsExportFromReferences) continue;
    if (await hasExplicitExportAliasForDefinition(candidateModule)) {
      explicitNamespaceMemberAliasFiles.add(fileIdentityKey(candidateModule.file));
    }
  }
  let namespaceExportAliasUncertainty = false;
  const namespaceBindingHasExplicitAlias = (binding: ImportBinding | undefined): boolean => {
    if (!binding) return false;
    const namespaceFiles: string[] = [];
    if (binding.kind === "namespace" && typeof binding.resolved === "string") {
      namespaceFiles.push(binding.resolved);
    } else if (binding.kind === "named" && typeof binding.resolved === "string") {
      const target = resolveExport(index, binding.resolved, binding.imported);
      if (target?.kind === "namespace") namespaceFiles.push(target.file);
    }
    const visited = new Set<string>();
    const modulePathHasAlias = (file: string): boolean => {
      const fileKey = fileIdentityKey(file);
      if (visited.has(fileKey)) return false;
      visited.add(fileKey);
      if (explicitNamespaceMemberAliasFiles.has(fileKey)) return true;
      const targetModule = index.byFile.get(fileKey);
      for (const entry of targetModule?.exports ?? []) {
        // A star or namespace forward keeps an aliased export reachable under the forwarding module's own names.
        if (
          (entry.type === "namespaceReexport" || entry.type === "exportStar") &&
          modulePathHasAlias(entry.fromModule)
        ) {
          return true;
        }
        if (entry.type !== "reexport") continue;
        const hit = resolveExport(index, file, entry.exportedAs, exportOptions);
        // A named re-export forwards the definition itself or a namespace that can reach it.
        const forwardsDefinition = hit?.kind === "resolved" && matchesReferenceDefinition(hit.def);
        if ((forwardsDefinition || hit?.kind === "namespace") && modulePathHasAlias(entry.fromModule)) return true;
      }
      return false;
    };
    const hasAlias = namespaceFiles.some(modulePathHasAlias);
    if (hasAlias) namespaceExportAliasUncertainty = true;
    return hasAlias;
  };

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
  // Qualified C++ type names can reach an export without sharing its lexical scope.
  const scopedMemberType = accessRules?.scopedMemberType;
  let cppIncludeOffsets: CppIncludeOffsetMemo | undefined;
  let resolvedSites: Map<string, Promise<GoToResult>> | undefined;
  const positionKey = ({ file, line, column }: GoToRequest) => `${fileIdentityKey(file)}:${line}:${column}`;
  const rememberSite = (params: GoToRequest, result: Promise<GoToResult>): Promise<GoToResult> => {
    if (verifiesProjectOccurrences) (resolvedSites ??= new Map()).set(positionKey(params), result);
    return result;
  };
  const resolveUnrestrictedSite = (params: GoToRequest, parsed: ParsedFileContext) =>
    rememberSite(params, goToDefinition(index, params, parsed));
  const resolveCandidateDefinition = (params: GoToRequest, parsed: ParsedFileContext) =>
    rememberSite(
      params,
      goToDefinitionInternal(
        index,
        params,
        parsed,
        false,
        scopedMemberType ? (cppIncludeOffsets ??= new WeakMap()) : undefined,
        // A call-result receiver can name a member, not an unrelated free function's declaration.
        receiverMemberDefinition || definition.isMember,
      ),
    );
  const scansScopedTypeReferences =
    !!scopedMemberType &&
    referenceDefinitionName.type === "type_identifier" &&
    !!exportedNames.length &&
    (definition.kind === SymbolKind.Class || definition.kind === SymbolKind.TypeAlias);
  const scopedTypeName = scansScopedTypeReferences
    ? parsedContext.sup.normalizeIdentifier(referenceDef.localName)
    : undefined;
  const scopedTypeScannedKeys =
    scopedTypeName !== undefined && !definition.isMember ? new Set([fileIdentityKey(definitionFile)]) : undefined;
  const cppSpecialMembersUnlinked =
    !!scopedMemberType &&
    definition.kind === SymbolKind.Class &&
    cppClassDeclaresSpecialMember(definition, parsedContext.tree, parsedContext.source, parsedContext.sup);
  let typeReexportNamesByFile: Map<string, string[]> | undefined;
  if (scopedTypeName !== undefined && !definition.isMember) {
    // Namespace using-declarations publish their own qualified names. Let the ordinary
    // include scan verify uses of those names rather than probing every transitive includer.
    const { modules } = reverseReachableModules(index, [definitionFile], { danglingNames: exportedNames });
    for (const reexporter of modules) {
      for (const entry of reexporter.exports) {
        if (entry.type !== "reexport" || exportedNames.includes(entry.exportedAs)) continue;
        const hit = resolveExport(index, reexporter.file, entry.exportedAs);
        if (hit?.kind === "resolved" && sameDef(hit.def, definition, index.languageExtensions)) {
          const key = fileIdentityKey(reexporter.file);
          typeReexportNamesByFile ??= new Map();
          const names = typeReexportNamesByFile.get(key);
          if (!names) typeReexportNamesByFile.set(key, [...exportedNames, entry.exportedAs]);
          else if (!names.includes(entry.exportedAs)) names.push(entry.exportedAs);
        }
      }
    }
  }
  if (!exportedNames.length && !receiverMemberDefinition) {
    exportedNames.push(definition.localName);
  }

  const exportedNameSet = new Set(exportedNames);
  const phpQualifiedNames = await buildPhpQualifiedNames(index, definitionFile, definition);
  const parameterCallName = memberPolicy.parameterNamedAtCall?.(definition, parsedContext) ?? null;
  const scansNamedArgumentReferences = parameterCallName !== null;
  const parameterProbeName = parameterCallName ?? undefined;
  const parameterCallDigest =
    parameterProbeName && isBloomIdentifierToken(parameterProbeName)
      ? BloomFilter.digestOf(parameterProbeName)
      : undefined;
  const parameterFilter = scansNamedArgumentReferences ? memberPolicy.parameterReferenceScanFilter : undefined;
  // Constant paths are visible without an import, and file-wide lexical occurrences do not prove their owner.
  const referenceName = projectConstant?.childForFieldName("name")?.text ?? referenceDef.localName;
  const scansReceiverReferences =
    !privateName &&
    (projectConstant ||
      scansNamedArgumentReferences ||
      !!additionalReceiverSites ||
      shouldScanVerifiedReferences(definition, parsedContext, receiverMemberDefinition, referenceRules));
  const requiresReceiverOccurrenceProof =
    collectionMode === "rename" && !!referenceRules.requiresRenameReceiverOccurrenceProof?.(referenceDefinitionName);
  const scansNamespaceReferences =
    !!accessRules?.namespaceScopes &&
    !definition.isMember &&
    (definition.kind === SymbolKind.Class ||
      definition.kind === SymbolKind.Interface ||
      definition.kind === SymbolKind.TypeAlias);
  let requiresOverloadVerifiedScan = false;
  if (
    callableVerification === "overloads" &&
    definition.kind === SymbolKind.Function &&
    !receiverMemberDefinition &&
    localBinding?.sameScopeFunctionBindings
  ) {
    const overloadBindings = typescriptCallableCandidatesInContainer(
      localBinding.sameScopeFunctionBindings,
      (binding) => binding.callable,
      definition.callable?.key,
    );
    requiresOverloadVerifiedScan = overloadBindings.length > 1;
  }
  // Scope occurrences do not select between a module declaration and a later import.
  // Reuse goto's shared source-order/runtime-binding decision for these collisions.
  let requiresRuntimeBindingVerifiedScan = false;
  if (scopeNodesFor(parsedContext.sup.id).moduleBindingsAtFunctionRuntime) {
    for (let binding = localBinding; binding; binding = binding.earlierSameScope) {
      if (binding.import) {
        requiresRuntimeBindingVerifiedScan = true;
        break;
      }
    }
  }
  const extensionShape = referenceRules.extensionDeclaration;
  const extensionNeedsReceiverProof =
    !!extensionShape &&
    isExtensionDeclaration(parsedContext, definition, extensionShape.receiverType, extensionShape.wrapperType);
  // A same-scope property can own all lexical occurrences of a callable's name. Goto selects by callability and
  // arity instead, so references of the hidden function need the same verified scan as extension declarations.
  const bindingCollisionCallable =
    callableVerification === "binding-collisions" &&
    definition.kind === SymbolKind.Function &&
    !receiverMemberDefinition;
  const fileCallableBinding = bindingCollisionCallable
    ? getCachedScope(index, definitionFile, mod, parsedContext).allScopes[0]?.map.get(
        parsedContext.sup.normalizeIdentifier(definition.localName),
      )
    : undefined;
  const callableBindingCollision = !!fileCallableBinding?.earlierSameScope;

  const alwaysVerifyFreeCallable =
    callableVerification === "all" && definition.kind === SymbolKind.Function && !receiverMemberDefinition;
  // A language may also require verification across overloads in another unit peer.
  const policyVerifiedCallable =
    memberPolicy.verifiesCallableReferences && definition.kind === SymbolKind.Function && !receiverMemberDefinition;
  // A header parameter's uses also go through a language policy (members of other parts, binders the scope does not
  // model), which scope occurrences cannot reproduce: goto decides each one.
  const requiresHeaderParameterVerifiedScan =
    !!localBinding?.node && !!headerParameterOwner(parsedContext.sup.id, localBinding.node);
  const unprovenBinding = localBinding?.occurrencesComplete === false;
  const partialScopeBinding = referenceRules.partialOnUnprovenBinding && unprovenBinding;
  // A language that reports unresolved lexical ownership keeps the baseline's known sites; a broader
  // rescan cannot choose among the candidates and can misread a competing declaration as a use.
  const bindingNeedsVerifiedScan =
    requiresOverloadVerifiedScan ||
    requiresRuntimeBindingVerifiedScan ||
    requiresHeaderParameterVerifiedScan ||
    family.verifiesGlobalWrites ||
    (unprovenBinding && !partialScopeBinding);
  const receiverProofNeedsVerifiedScan = extensionNeedsReceiverProof || callableBindingCollision;
  const requiresSameFileVerifiedScan =
    privateName ||
    alwaysVerifyFreeCallable ||
    policyVerifiedCallable ||
    scansNamespaceReferences ||
    bindingNeedsVerifiedScan ||
    receiverProofNeedsVerifiedScan;
  const verifiesScopedNamespace = !!scopedMemberType && cppIsNamespaceDeclarationName(referenceDefinitionName);
  const verifiesDefinitionFile =
    requiresSameFileVerifiedScan || scansScopedTypeReferences || verifiesScopedNamespace || cppSpecialMembersUnlinked;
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
  if (
    localBinding &&
    !requiresSameFileVerifiedScan &&
    (!scansReceiverReferences || additionalReceiverSites) &&
    !requiresOverloadVerifiedScan
  ) {
    const verifyMemberCalls = memberSyntaxNamesFreeFunction(parsedContext.sup.id);
    const implicitReceiverCalls = !!receiverRules?.lambdaReceiverThis;
    const verifyLexicalOccurrence = referenceRules.verifyLexicalOccurrence;
    let qualifiedTypeFiles: LoadingParsedFileProvider | undefined;
    for (const occurrence of localBinding.occurrences) {
      if (hasReachedCollectionLimit()) break;
      if ((scansScopedTypeReferences || cppSpecialMembersUnlinked) && occurrence.start.index !== undefined) {
        const start = occurrence.start.index;
        const node = parsedContext.tree.rootNode.descendantForIndex(start, start);
        if (cppSpecialMembersUnlinked && cppConstructorCallName(node)) continue;
        const name = node.parent?.type === "template_type" ? node.parent : node;
        const parent = name.parent;
        // A qualified suffix can be attached to its bare lexical fallback. Only an unprefixed
        // qualifier such as `T::method` keeps its lexical proof; `ns::T::method` needs verification.
        if (parent && parent.type === scopedMemberType) {
          const needsProof =
            parent.parent?.type === scopedMemberType || parent.childForFieldName("name")?.id === name.id;
          if (needsProof) {
            // Check the type prefix alone: positioned lookup of the whole path can select its terminal member.
            let outer = parent.parent;
            if (!outer || outer.type !== scopedMemberType || parent.childForFieldName("scope")?.id !== name.id) {
              continue;
            }
            while (outer.parent && outer.parent.type === scopedMemberType) outer = outer.parent;
            const { source, sup, tree } = parsedContext;
            const prefix = cppQualifiedTextSegments(source.slice(outer.startIndex, name.endIndex)).join("::");
            const qualifiedName = sup.normalizeIdentifier(prefix);
            if (!exportedNameSet.has(qualifiedName)) continue;
            const scopeIndex = getOrBuildScopeIndex(index, definitionFile, source, sup, mod, tree);
            const files = (qualifiedTypeFiles ??= createLoadingParsedFileProvider(index, {
              file: definitionFile,
              parsed: parsedContext,
            }));
            const hit = await withParsedFiles(files, () =>
              resolveCppQualifiedName({
                index,
                mod,
                file: definitionFile,
                parsed: parsedContext,
                scopeIndex,
                files,
                cppIncludeOffsets: (cppIncludeOffsets ??= new WeakMap()),
                node,
                name: qualifiedName,
              }),
            );
            if (hit?.status !== "ok" || !matchesReferenceDefinition(hit.definition)) continue;
          }
        }
      }
      // A bare call under a lambda or extension body may bind to that implicit receiver instead of this scope.
      if (implicitReceiverCalls && isKotlinReceiverClaimableCall(parsedContext, occurrence)) {
        memberCallOccurrencesNeedVerification = true;
        continue;
      }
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
      referenceDef.localName,
      referenceDef,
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
  if (verifiesDefinitionFile && !hasReachedCollectionLimit()) {
    const filter = verifiedReferenceFilter(definitionFile);
    const ranges = await collectVerifiedNamedNodeReferences(
      index,
      definitionFile,
      referenceDef.localName,
      referenceDef,
      referenceDefinitionName,
      resolveCandidateDefinition,
      remainingCollectionSlots(),
      scansScopedTypeReferences || verifiesScopedNamespace
        ? (reference) => !seenRefs.has(referenceSiteKey(definitionFile, reference.range)) && filter(reference)
        : filter,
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
  if (!hasReachedCollectionLimit()) {
    const includes = referenceRules.additionalSameFileReferences?.(referenceDefinitionName);
    if (includes) {
      const filter = verifiedReferenceFilter(definitionFile);
      const additional = await collectVerifiedNamedNodeReferences(
        index,
        definitionFile,
        referenceDef.localName,
        referenceDef,
        referenceDefinitionName,
        resolveCandidateDefinition,
        remainingCollectionSlots(),
        (reference) => !seenRefs.has(referenceSiteKey(definitionFile, reference.range)) && filter(reference),
        (unavailableFile) => receiverProofUnavailableFiles.set(fileIdentityKey(unavailableFile), unavailableFile),
        equivalentDefinitions,
        { includes },
      );
      for (const { range, provenance, via } of additional) {
        if (hasReachedCollectionLimit()) break;
        pushRef({ file: definitionFile, range, ...(via ? { via } : {}), ...(provenance ? { provenance } : {}) });
      }
    }
  }

  let candidateFiles: string[];
  if (structuralProperty || projectConstant) {
    // The project-wide verified scan checks these names; neither needs a separate import scan.
    candidateFiles = [];
  } else if (privateName) {
    // ECMAScript private names cannot be referenced outside their declaring file.
    candidateFiles = [definitionFile];
  } else {
    candidateFiles = [
      ...new Map(
        [referenceDef, ...equivalentDefinitions]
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
  for (const candidate of [referenceDef, ...equivalentDefinitions]) {
    for (const unitPeer of getCompilationUnitPeers(index, candidate.file, unitPeerOptions).files) {
      unitPeerKeys.add(fileIdentityKey(unitPeer));
    }
    if (referenceRules.globalImports) {
      for (const importer of csharpGlobalUsingImporters(index, candidate)) {
        unitPeerKeys.add(fileIdentityKey(importer.file));
      }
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
    if (callableLinkMode === "qualified-owners" && alwaysVerifyFreeCallable) {
      const definitionKey = fileIdentityKey(definitionFile);
      const equivalentFiles = new Map<string, FileId>();
      for (const equivalent of family.equivalents) {
        const key = fileIdentityKey(equivalent.file);
        if (key !== definitionKey) equivalentFiles.set(key, equivalent.file);
      }
      if (equivalentFiles.size) {
        const seeds = [definitionFile, ...equivalentFiles.values()];
        const reachable = reverseReachableModules(index, seeds, { throughImports: true });
        // Goto also finds calls through nested includes and calls local to the other declaration's file.
        // Neither necessarily has an import binding of the function itself.
        for (const candidate of reachable.modules) {
          const key = fileIdentityKey(candidate.file);
          if (key === definitionKey) continue;
          if (equivalentFiles.has(key)) unitPeerKeys.add(key);
          if (!candidateFileKeys.has(key)) additionalCandidates.set(key, candidate.file);
        }
      }
    }
    for (const candidate of [definition, ...equivalentDefinitions]) {
      for (const importer of getReverseNeighbors(adjacency, candidate.file)) {
        const key = fileIdentityKey(importer);
        if (key === fileIdentityKey(definitionFile) || candidateFileKeys.has(key)) continue;
        additionalCandidates.set(key, importer);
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

  // Definition-language rules the candidate scan reads, selected once for the query.
  const packageSubmodules = !!referenceRules.packageSubmodules;
  const scopeBindingRules = scopeNodesFor(parsedContext.sup.id).bindingRules;
  const checksVariableImports = !definition.isMember && definition.kind === SymbolKind.Variable;
  const reboundModuleVariable = !!scopeBindingRules?.localRedeclarations && family.equivalents.length > 0;
  const initializedThroughDirective =
    definition.functionScoped &&
    family.definitionNameNode &&
    scopeBindingRules?.moduleNameDirective?.writesName(family.definitionNameNode);
  const unprovenNamespaceVariable = checksVariableImports && (reboundModuleVariable || initializedThroughDirective);
  const namespaceImportDirectories = !!referenceRules.namespaceImportDirectories;
  const jvmDefinition = isJvmLanguage(parsedContext.sup.id);
  for (const fileId of candidateFiles) {
    if (hasReachedCollectionLimit()) break;
    const fileKey = fileIdentityKey(fileId);
    const indexedCandidate = index.byFile.get(fileKey);
    if (!indexedCandidate) continue;
    const module = withCsharpGlobalUsings(index, indexedCandidate);
    if (indexedCandidate.syntaxTreeUnavailableReason) {
      assertIndexedOversizedSourceCurrent(index, fileId);
      continue;
    }

    let scopeIndex: ScopeIndex | null = null;
    let candidateParsedContext: ParsedFileContext | null = null;
    // The candidate language's access rules, selected once when the candidate is parsed.
    let candidateAccess: AccessTraversalRules | undefined;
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
        candidateAccess = MEMBER_LOOKUP_POLICIES[candidateParsedContext.sup.id]?.receiverResolution?.access;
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

    const unprovenImportReferences = referenceRules.unprovenNamedImportReferences;
    const noteUnprovenNamedImport =
      unprovenImportReferences &&
      (async (imp: ImportBinding): Promise<void> => {
        if (imp.kind !== "named") return;
        const name = parsedContext.sup.normalizeIdentifier(imp.local);
        if (
          !module.locals.some(
            (local) =>
              local.functionScoped &&
              local.kind === SymbolKind.Function &&
              parsedContext.sup.normalizeIdentifier(local.localName) === name,
          )
        ) {
          return;
        }
        const parsed = await ensureCandidateParsed();
        const scope = await ensureScope();
        if (parsed && scope && unprovenImportReferences(imp, parsed, scope)) {
          receiverProofUnavailableFiles.set(fileKey, fileId);
        }
      });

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
              importBinding,
              module.imports,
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

    const fileSupport = supportForFileWithoutHeaderSample(fileId, index.languageExtensions);
    if (fileSupport?.supportsExportFromReferences) {
      for (const entry of module.exports) {
        if (hasReachedCollectionLimit()) break;
        if (entry.type !== "reexport" || entry.forwardsImportBinding) continue;
        if (!exportedNameSet.has(entry.sourceSpecifier)) continue;
        const resolved = resolveExport(index, entry.fromModule, entry.sourceSpecifier);
        if (resolved?.kind === "resolved" && !matchesReferenceDefinition(resolved.def)) continue;
        const remainingReferences = remainingCollectionSlots();
        const ranges = await collectVerifiedNamedNodeReferences(
          index,
          fileId,
          entry.sourceSpecifier,
          definition,
          referenceDefinitionName,
          resolveCandidateDefinition,
          remainingReferences,
          verifiedReferenceFilter(fileId),
          (unavailableFile) => receiverProofUnavailableFiles.set(fileIdentityKey(unavailableFile), unavailableFile),
        );
        for (const { range, provenance, via } of ranges) {
          if (hasReachedCollectionLimit()) break;
          if (!via?.reexport) continue;
          pushRef({ file: fileId, range, via, ...(provenance ? { provenance } : {}) });
        }
      }
    }

    const loadedSubmodules = packageSubmodules ? pythonLoadedSubmodules(index, module.imports) : undefined;
    const memberNamePattern = fileSupport?.exportedNamePattern;
    for (const { imp, packageView } of importScanViews(index, module.imports)) {
      if (hasReachedCollectionLimit()) break;
      if (cNamespace && imp.kind === "named" && (imp.cNamespace ?? "ordinary") !== cNamespace) continue;
      const targetFile = importScanTarget(index, imp, packageView);
      if (!targetFile && namespaceImportDirectories && imp.kind === "namespace") {
        const namespaceTargets = csharpNamespaceImportDirectories(index).get(imp) ?? [];
        const targetDirectories = new Set(
          namespaceTargets.map((target) => fileIdentityKey(path.posix.dirname(normalizePath(target)))),
        );
        const definitionIsTargeted = [definition, ...equivalentDefinitions].some((candidate) =>
          targetDirectories.has(fileIdentityKey(path.posix.dirname(normalizePath(candidate.file)))),
        );
        if (definitionIsTargeted) {
          for (const exportedName of exportedNames) {
            if (hasReachedCollectionLimit()) break;
            const ranges = await collectVerifiedNamedNodeReferences(
              index,
              fileId,
              exportedName,
              definition,
              referenceDefinitionName,
              resolveCandidateDefinition,
              remainingCollectionSlots(),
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
          }
        }
        continue;
      }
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
        if (noteUnprovenNamedImport) await noteUnprovenNamedImport(imp);
        continue;
      }
      const cjsTargetModule =
        imp.kind === "namespace" && imp.mechanism === "cjs" ? index.byFile.get(fileIdentityKey(targetFile)) : undefined;
      const cjsExportedName = cjsTargetModule && directModuleValueEntry(cjsTargetModule)?.exportedAs;
      const importExportNames =
        imp.kind === "star" && typeReexportNamesByFile
          ? (typeReexportNamesByFile.get(fileIdentityKey(targetFile)) ?? exportedNames)
          : exportedNames;
      for (const exportedName of importExportNames) {
        if (hasReachedCollectionLimit()) break;
        const cjsModuleValue = cjsExportedName === exportedName;
        if (imp.kind === "namespace" && !cjsModuleValue) {
          if (memberNamePattern && !memberNamePattern.test(exportedName)) {
            continue;
          }
          const hit = resolveExport(index, targetFile, exportedName, exportOptions);
          const matchesDef =
            hit?.kind === "resolved"
              ? matchesReferenceDefinition(hit.def)
              : imp.kind === "namespace" &&
                [definition, ...equivalentDefinitions].some(
                  (candidate) => fileIdentityKey(targetFile) === fileIdentityKey(candidate.file),
                );
          // Python binds the first segment of an unaliased dotted import, while an alias
          // binds the whole module. Other namespaces use their local name directly.
          const namespaceSearchName =
            packageView?.phrase ?? (isPythonDottedImportBinding(imp) ? imp.from : imp.localNS);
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
            imp,
            module.imports,
            scope,
          );
          // Goto proves each use where the import in force at the use decides it, or an enclosing member can hide
          // the alias that names the namespace.
          const memberUsesNeedProof =
            !!candidateAccess?.positionedImports || (!!candidateAccess?.namespaceScopes && !!imp.localRange);
          for (const range of ranges) {
            if (hasReachedCollectionLimit()) break;
            const loadedImports = loadedSubmodules?.get(fileIdentityKey(targetFile))?.get(exportedName);
            if (loadedImports?.length) {
              const position = toTreeSitterPosition(range.start);
              const use = parsed.tree.rootNode.descendantForPosition(position, position);
              if (loadedImports.some((binding) => pythonImportPrecedesUse(binding, use, parsed.tree))) continue;
            }
            if (memberUsesNeedProof) {
              const proof = await resolveUnrestrictedSite({ file: fileId, ...range.start }, parsed);
              if (proof.status !== "ok") {
                // A loop or directed write can bind a module name without publishing an unambiguous export.
                if (unprovenNamespaceVariable && !hit) receiverProofUnavailableFiles.set(fileKey, fileId);
                continue;
              }
              if (!matchesReferenceDefinition(proof.definition)) continue;
            }
            pushRef({
              file: fileId,
              range,
              via: { import: imp, namespaceMember: exportedName },
            });
          }
        } else if (imp.kind === "star") {
          const result = resolveImported(index, imp, exportedName, exportOptions);
          if (
            initializedThroughDirective &&
            !result &&
            fileIdentityKey(targetFile) === fileIdentityKey(definitionFile)
          ) {
            receiverProofUnavailableFiles.set(fileKey, fileId);
          }
          const matchesDef = !!result && !("namespace" in result) && matchesReferenceDefinition(result);
          const matchesStructural = cppCanonicalStructuralExport(
            index,
            targetFile,
            exportedName,
            definition,
            referenceRules,
          );
          if (matchesDef || matchesStructural) {
            if (hasExpandedNamedImport(module, targetFile, exportedName)) {
              continue;
            }
            const scanName = exportedNameSeparator
              ? (exportedName.split(exportedNameSeparator).pop() ?? exportedName)
              : exportedName;
            if (scopedTypeScannedKeys && parsedContext.sup.normalizeIdentifier(scanName) === scopedTypeName) {
              scopedTypeScannedKeys.add(fileKey);
            }
            const remainingReferences = remainingCollectionSlots();
            const ranges = await collectVerifiedNamedNodeReferences(
              index,
              fileId,
              scanName,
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
            // Goto proves each use where the import in force at the use decides it.
            const memberUsesNeedProof = !!candidateAccess?.positionedImports;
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
              undefined,
              module.imports,
              scope,
            );
            for (const range of ranges) {
              if (hasReachedCollectionLimit()) break;
              if (memberUsesNeedProof) {
                const proof = await resolveUnrestrictedSite({ file: fileId, ...range.start }, parsed);
                if (proof.status !== "ok" || !matchesReferenceDefinition(proof.definition)) continue;
              }
              pushRef({ file: fileId, range, via: { import: imp, namespaceMember: exportedName } });
            }
          }
        } else {
          let exported = exportedName;
          const importedLocalName = imp.kind === "namespace" ? imp.localNS : imp.local;
          if (imp.kind === "named") {
            exported = imp.imported;
          } else if (imp.kind === "default") {
            exported = "default";
          }
          const staticNamedImport = imp.kind === "named" && !!imp.jvmStaticWildcardName;
          if (staticNamedImport && !javaStaticNamedImportIncludes(index, imp, definition)) continue;
          const jvmTarget = isJvmLanguage(supportForFileWithoutHeaderSample(targetFile, index.languageExtensions)?.id);
          const lookupName = jvmTarget ? normalizeKotlinIdentifier(exported) : exported;
          const hit = staticNamedImport ? null : resolveExport(index, targetFile, lookupName, exportOptions);
          let matchesDef = staticNamedImport || (hit?.kind === "resolved" && matchesReferenceDefinition(hit.def));
          let attributedByProof = matchesDef;
          if (!matchesDef && bindingSites.length) {
            matchesDef = await bindingMatchesDefinition();
            attributedByProof = matchesDef;
          }
          if (!matchesDef && cppCanonicalStructuralExport(index, targetFile, exported, definition, referenceRules)) {
            // Recover candidates, but prove each overload call through goToDefinition.
            // Structural visibility alone cannot attribute the import token.
            matchesDef = true;
          }
          // A python `from pkg import name` binds `name` from the package's own namespace.
          // Usually that is a real re-exported symbol (handled above); when the package has no
          // such export, Python's own import system falls back to treating `name` as an
          // implicit submodule attribute instead. Reuse the namespace-style dotted scan the
          // `imp.kind === "namespace"` branch above runs, rather than the bare-identifier scan
          // this branch runs next, so a same-name use through the bound local still counts.
          if (!matchesDef && imp.kind === "named" && imp.mechanism === "python") {
            let submoduleFile = hit?.kind === "namespace" ? hit.file : undefined;
            if (
              !hit &&
              (pythonFileCouldBeSubmodule(definition.file, exported) ||
                equivalentDefinitions.some((candidate) => pythonFileCouldBeSubmodule(candidate.file, exported)))
            ) {
              const importedResult = resolveImported(index, imp, exported, exportOptions);
              if (importedResult && "namespace" in importedResult) submoduleFile = importedResult.namespace;
            }
            if (
              submoduleFile &&
              [definition, ...equivalentDefinitions].some(
                (candidate) => fileIdentityKey(submoduleFile) === fileIdentityKey(candidate.file),
              )
            ) {
              const parsed = await ensureCandidateParsed();
              const scope = await ensureScope();
              if (!parsed || !scope) continue;
              const ranges = await collectNamespaceMemberRefs(
                fileId,
                imp.local,
                exportedName,
                parsed,
                index.languageExtensions,
                undefined,
                module.imports,
                scope,
              );
              for (const range of ranges) {
                if (hasReachedCollectionLimit()) break;
                const proof = await resolveUnrestrictedSite({ file: fileId, ...range.start }, parsed);
                if (proof.status !== "ok" || !matchesReferenceDefinition(proof.definition)) continue;
                pushRef({ file: fileId, range, via: { import: imp, namespaceMember: exportedName } });
              }
              continue;
            }
          }
          const candidateLanguage = fileSupport?.id;
          if (
            !matchesDef &&
            imp.kind === "named" &&
            hit?.kind === "namespace" &&
            candidateLanguage &&
            (referenceRulesFor(candidateLanguage).namespaceReexportMembers || isJsTsLanguage(candidateLanguage))
          ) {
            // A named import can bind the forwarded namespace. Start in that file and prove each use through goto.
            await scanNamespaceMemberPaths(imp, [{ file: hit.file, name: imp.local, depth: 1 }]);
            continue;
          }
          if (!matchesDef) {
            if (
              unprovenNamespaceVariable &&
              !hit &&
              imp.kind === "named" &&
              fileIdentityKey(targetFile) === fileIdentityKey(definitionFile) &&
              parsedContext.sup.normalizeIdentifier(imp.imported) === localBinding?.canonicalName
            ) {
              receiverProofUnavailableFiles.set(fileKey, fileId);
            }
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
              // A Rust path can name the definition in a file whose import binds another name.
              const isPathUse = imp.rustStatementStartIndex !== undefined && importedLocalName !== exportedName;
              const slot = preservesAlias && isPathUse ? {} : { import: imp };
              for (const { range, provenance, via } of ranges) {
                if (hasReachedCollectionLimit()) break;
                pushRef({
                  file: fileId,
                  range,
                  via: { ...slot, ...(via ?? {}) },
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
          const scansQualifiedOwnerImport =
            callableLinkMode === "qualified-owners" && imp.kind === "named" && imp.local.includes("::");
          if (imp.kind === "named" || fileIdentityKey(targetFile) !== fileIdentityKey(definitionFile)) {
            const scanName = scansQualifiedOwnerImport
              ? (importedLocalName.split("::").pop() ?? importedLocalName)
              : importedLocalName;
            if (scopedTypeScannedKeys && parsedContext.sup.normalizeIdentifier(scanName) === scopedTypeName) {
              scopedTypeScannedKeys.add(fileKey);
            }
            const remainingReferences = remainingCollectionSlots();
            const ranges = await collectVerifiedNamedNodeReferences(
              index,
              fileId,
              scanName,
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
            if (attributedByProof && noteUnprovenNamedImport) await noteUnprovenNamedImport(imp);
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

    // Compilation-unit peers and qualified JVM paths may not have import bindings.
    if (
      !definition.isMember &&
      fileKey !== fileIdentityKey(definitionFile) &&
      (unitPeerKeys.has(fileKey) || jvmDefinition) &&
      !hasReachedCollectionLimit()
    ) {
      scopedTypeScannedKeys?.add(fileKey);
      const ranges = await collectVerifiedNamedNodeReferences(
        index,
        fileId,
        referenceDef.localName,
        definition,
        referenceDefinitionName,
        resolveCandidateDefinition,
        remainingCollectionSlots(),
        verifiedReferenceFilter(fileId),
        (unavailableFile) => receiverProofUnavailableFiles.set(fileIdentityKey(unavailableFile), unavailableFile),
        equivalentDefinitions,
        parameterFilter,
        parameterProbeName,
        parameterCallDigest,
        occurrenceScan,
      );
      for (const { range, provenance, via } of ranges) {
        if (hasReachedCollectionLimit()) break;
        pushRef({ file: fileId, range, ...(via ? { via } : {}), ...(provenance ? { provenance } : {}) });
      }
    }

    // Only the exact dotted submodule path can refer to this definition through a
    // parent-package import. Other same-name uses are proven unrelated.
    if (packageSubmodules && !definition.isMember && !hasReachedCollectionLimit()) {
      for (const { namespace, importBinding } of pythonParentPackageNamespacePaths(module, definitionFile)) {
        const parsed = await ensureCandidateParsed();
        const scope = await ensureScope();
        if (!parsed || !scope) continue;
        const ranges = await collectNamespaceMemberRefs(
          fileId,
          namespace,
          referenceDef.localName,
          parsed,
          index.languageExtensions,
          importBinding,
          module.imports,
          scope,
        );
        for (const range of ranges) {
          if (hasReachedCollectionLimit()) break;
          const hit = await resolveUnrestrictedSite({ file: fileId, ...range.start }, parsed);
          if (hit.status === "ok") {
            if (matchesReferenceDefinition(hit.definition)) pushRef({ file: fileId, range });
          } else {
            receiverProofUnavailableFiles.set(fileIdentityKey(fileId), fileId);
          }
        }
      }
    }

    if (phpQualifiedNames.length) {
      const remainingReferences = remainingCollectionSlots();
      const ranges = await collectVerifiedNamedNodeReferences(
        index,
        fileId,
        referenceDef.localName,
        referenceDef,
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
        referenceDef,
        referenceDefinitionName,
        parsedContext.sup,
        refs,
        counterpartDefinition,
      )
    : undefined;

  if (scansReceiverReferences) {
    const receiverFileKeys = receiverCandidates?.keys;
    const receiverDeclarationKey = receiverFileKeys && fileIdentityKey(definitionFile);
    const propertyOwner =
      definition.kind === SymbolKind.Variable && definition.isMember
        ? memberPolicy.ownerResolution?.declaredPropertyOwner?.(referenceDefinitionName)
        : undefined;
    // A Swift name that splits into Bloom tokens (including quoted names with spaces) needs a full scan.
    const nonTokenNameRequiresFullScan =
      unprobeableNameScan === "non-token" &&
      !isBloomIdentifierToken(parsedContext.sup.normalizeIdentifier(referenceDef.localName));
    const mayHaveUnprobeableName = unprobeableNameScan === "always" || nonTokenNameRequiresFullScan;
    const parameterFileKey = parameterFilter ? fileIdentityKey(definitionFile) : undefined;
    const nameProbes = new Map<LanguageSupport | undefined, { name: string; digest: Buffer }>();
    for (const entry of referenceModuleTable(index).entries) {
      if (hasReachedCollectionLimit()) break;
      if (receiverFileKeys) {
        if (!receiverFileKeys.has(entry.key)) continue;
        // The bare-name candidate pass already verified other unit peers with the same name and declaration.
        if (entry.key !== receiverDeclarationKey && unitPeerKeys.has(entry.key)) continue;
      } else if (!structuralProperty && !projectConstant) {
        receiverScannedFileCount += 1;
      }
      const fileId = entry.file;
      if ((scansNamedArgumentReferences || projectConstant) && entry.support?.id !== parsedContext.sup.id) continue;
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
      if (receiverFileKeys || structuralProperty || projectConstant) (boundedReceiverScannedFiles ??= []).push(fileId);
      const remainingReferences = remainingCollectionSlots();
      const ranges = await collectVerifiedNamedNodeReferences(
        index,
        fileId,
        referenceName,
        referenceDef,
        referenceDefinitionName,
        resolveCandidateDefinition,
        remainingReferences,
        verifiedReferenceFilter(fileId),
        (unavailableFile) => receiverProofUnavailableFiles.set(fileIdentityKey(unavailableFile), unavailableFile),
        equivalentDefinitions,
        entry.key === parameterFileKey ? undefined : (parameterFilter ?? additionalReceiverSites),
        entry.key === parameterFileKey ? undefined : parameterProbeName,
        entry.key === parameterFileKey ? undefined : parameterCallDigest,
        undefined,
        receiverMemberDefinition,
        propertyOwner ?? undefined,
        requiresReceiverOccurrenceProof,
      );
      for (const { range, provenance, via } of ranges) {
        if (hasReachedCollectionLimit()) break;
        pushRef({ file: fileId, range, ...(via ? { via } : {}), ...(provenance ? { provenance } : {}) });
      }
    }
  }

  // An export alias token (`export { X as Y }` names `Y` for the same declaration) is a reference that only
  // find-references reports, so rename and usages skip it (`via.reexport`).
  if (parsedContext.sup.supportsExportFromReferences && !privateName) {
    // Only a file whose indexed exports publish this declaration under another name holds such a token, so no other
    // candidate is parsed for it.
    const publishesAliased = (moduleEntry: ModuleIndex): boolean =>
      moduleEntry.exports.some((entry) => {
        if (entry.type === "local") {
          return entry.exportedAs !== entry.target.localName && matchesReferenceDefinition(entry.target);
        }
        if (entry.type !== "reexport") return false;
        // An export clause with a source names the source spelling, so it holds an alias token only under another name.
        // A forwarded import names its local binding, which the entry does not record: `import D from "./x"; export { D
        // as default }` aliases a name that equals the source spelling.
        if (!entry.forwardsImportBinding && entry.exportedAs === entry.sourceSpecifier) return false;
        const hit = resolveExport(index, entry.fromModule, entry.sourceSpecifier);
        return hit?.kind === "resolved" && matchesReferenceDefinition(hit.def);
      });
    for (const fileId of [definitionFile, ...candidateFiles]) {
      if (hasReachedCollectionLimit()) break;
      const moduleEntry = index.byFile.get(fileIdentityKey(fileId));
      if (!moduleEntry || !publishesAliased(moduleEntry)) continue;
      const sameFile = fileIdentityKey(fileId) === fileIdentityKey(definitionFile);
      const parsed = sameFile ? parsedContext : await ensureParsedContextForIndex(index, fileId);
      for (const statement of parsed.tree.rootNode.namedChildren) {
        if (statement.type !== "export_statement") continue;
        for (const clause of statement.namedChildren) {
          if (clause.type !== "export_clause") continue;
          for (const specifier of clause.namedChildren) {
            const exported = specifier.childForFieldName("alias");
            const source = specifier.childForFieldName("name");
            if (specifier.type !== "export_specifier" || !exported || !source) continue;
            const range = toRange(source);
            const { start } = range;
            const target = await resolveUnrestrictedSite({ file: fileId, ...start }, parsed);
            if (target.status === "ok" && matchesReferenceDefinition(target.definition)) {
              if (collectionMode === "usages" && verifiesProjectOccurrences) {
                (collectedWithoutEditing ??= []).push({ file: fileId, range });
              }
              pushRef({ file: fileId, range: toRange(exported), via: { reexport: true } });
            }
          }
        }
      }
    }
  }

  const parameterLabels = referenceRules.sameFileParameterLabels;
  const localParameterLabelUnproven =
    !!parameterLabels &&
    definition.kind === SymbolKind.Variable &&
    !hasReachedCollectionLimit() &&
    (await collectSameFileParameterLabels(
      index,
      definitionFile,
      parsedContext,
      referenceDefinitionName,
      localBinding,
      parameterLabels,
      parameterLabelLookup(index, mod, parsedContext, resolveUnrestrictedSite),
      (range) => pushRef({ file: definitionFile, range }),
      hasReachedCollectionLimit,
    ));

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
  // Top-level implicit-unit names and C# partial / Swift shared-owner members are both bounded
  // by the source-unit relation; an unproven boundary leaves their reference set partial.
  const implicitUnitComplete =
    !definition.isMember && IMPLICIT_UNIT_LANGUAGES[parsedContext.sup.id]
      ? getCompilationUnitPeers(index, definitionFile, unitPeerOptions).complete
      : await sharedOwnerMemberUnitComplete(index, definition);
  const renamesFile = collectionMode === "rename" && !!referenceRules.namesFile?.(referenceDefinitionName);
  const strategyUnavailableFiles = [
    ...(renamesFile ? [definition.file] : []),
    ...receiverProofUnavailableFiles.values(),
    ...(family.unprovenIncludeFiles ?? []),
    ...(rubyReopen?.incomplete ? [definition.file] : []),
    // A compact opening's declaration range includes its qualifier, not just the name a rename would replace.
    ...(collectionMode === "rename" && referenceName !== referenceDef.localName ? [definition.file] : []),
    ...(namespaceExportAliasUncertainty ? [definition.file] : []),
    ...(localParameterLabelUnproven ? [definition.file] : []),
    ...(partialScopeBinding ? [definition.file] : []),
  ];
  if (scopedTypeScannedKeys && scopedTypeName !== undefined) {
    for (const file of cppUnscannedTypeUseFiles(
      index,
      definitionFile,
      scopedTypeScannedKeys,
      scopedTypeName,
      parsedContext.sup.id,
    )) {
      strategyUnavailableFiles.push(file);
    }
  }
  if (cppSpecialMembersUnlinked) strategyUnavailableFiles.push(definitionFile);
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
  if (accessRules?.classAttributeMembers && pythonPropertyAccessorNeedsPartialCoverage(parsedContext, definition)) {
    strategyUnavailableFiles.push(definition.file);
  }
  if (scssScopedCallableUnproven) strategyUnavailableFiles.push(definition.file);
  // No rename links an interface method to the method a class inherits to implement it (`OwnerHooks.contractOwners`),
  // so neither method's references can be complete.
  const ownerRules = memberPolicy.ownerResolution;
  if (ownerRules?.contractOwners) {
    strategyUnavailableFiles.push(...(await inheritedContractImplementationFiles(index, definition, ownerRules)));
  }
  if (ownerRules?.inheritedMethodFamily) {
    const file = unlinkedInheritedMethodFile(
      index,
      definition,
      mod.inheritedMethodOwners,
      ownerRules.inheritedMethodFamily,
      parsedContext.sup.normalizeIdentifier,
      collectionMode === "rename" ? opts?.includesInheritedDeclaration : undefined,
    );
    if (file) strategyUnavailableFiles.push(file);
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
        applicable: verifiesDefinitionFile,
        executed: sameFileVerifiedScanExecuted,
      },
      // An unproven compilation-unit boundary means the peer universe may extend beyond the
      // enumerated files, so coverage must not imply that every possible consumer was scanned.
      ...(implicitUnitComplete !== null
        ? { implicitUnitPeers: { applicable: true, executed: implicitUnitComplete } }
        : {}),
    }),
    strategyUnavailableFiles,
    ...(unboundImportFiles ? { unboundImportFiles } : {}),
  });
  // Only probe for an extra gap when it would change completeness.
  const findUnprovenFile = memberPolicy.findUnprovenReferenceFile;
  const findReceiverGap = receiverCandidates?.findUnprovenFile;
  if (referenceCoverage.state === "complete") {
    const hasReference = (candidate: FileId, range: Range) => seenRefs.has(referenceSiteKey(candidate, range));
    let gap: FileId | ReferenceCoverage["unaccountedOccurrence"] = findReceiverGap
      ? await findReceiverGap()
      : undefined;
    if (!gap && findUnprovenFile) {
      gap = await findUnprovenFile(
        index,
        referenceDef,
        referenceDefinitionName,
        parsedContext,
        hasReference,
        memberLookupDeps,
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
          referenceName === referenceDef.localName ? referenceDef : { ...referenceDef, localName: referenceName };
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

function pythonPropertyAccessorNeedsPartialCoverage(parsedContext: ParsedFileContext, definition: SymbolDef): boolean {
  const nameNode = syntaxNodeForDefinition(parsedContext, definition);
  if (nameNode.type !== "identifier") return false;
  const assignment = nameNode.parent;
  if (assignment?.type === "assignment" && assignment.childForFieldName("left")?.id === nameNode.id) {
    const value = assignment.childForFieldName("right");
    const argumentsNode = value?.childForFieldName("arguments");
    if (value?.type === "call" && value.childForFieldName("function")?.text === "property" && argumentsNode) {
      const positionalArguments = argumentsNode.namedChildren.filter(
        (argument) => argument.type !== "keyword_argument",
      );
      if (positionalArguments[1] && positionalArguments[1].text !== "None") return true;
      return argumentsNode.namedChildren.some(
        (argument) =>
          argument.type === "keyword_argument" &&
          argument.childForFieldName("name")?.text === "fset" &&
          argument.childForFieldName("value")?.text !== "None",
      );
    }
  }
  let functionNode: SyntaxNodeLike | null = nameNode;
  while (functionNode && functionNode.type !== "function_definition") functionNode = functionNode.parent;
  if (functionNode?.type !== "function_definition") return false;
  const functionName = functionNode.childForFieldName("name");
  if (functionName?.startIndex !== nameNode.startIndex || functionName.endIndex !== nameNode.endIndex) return false;
  const decoratedDefinition = functionNode.parent;
  if (decoratedDefinition?.type !== "decorated_definition") return false;
  return decoratedDefinition.namedChildren.some((child) => {
    const decorator = pythonPropertyDecorator(child);
    if (decorator?.kind === "property") return true;
    return decorator?.kind === "accessor" && decorator.propertyName === definition.localName;
  });
}

function syntaxNodeForDefinition(parsedContext: ParsedFileContext, def: SymbolDef): SyntaxNodeLike {
  const position = toTreeSitterPosition(def.range.start);
  return parsedContext.tree.rootNode.descendantForPosition(position, position);
}

/** An extension declaration whose bare name needs a matching implicit receiver. */
function isExtensionDeclaration(
  parsedContext: ParsedFileContext,
  def: SymbolDef,
  receiverType: (node: SyntaxNodeLike) => SyntaxNodeLike | null,
  wrapperType: string,
): boolean {
  let declaration = syntaxNodeForDefinition(parsedContext, def).parent;
  if (declaration?.type === wrapperType) declaration = declaration.parent;
  return !!declaration && !!receiverType(declaration);
}

/** A scope occurrence that is a bare Kotlin call under a lambda or extension body, which an implicit receiver may claim. */
function isKotlinReceiverClaimableCall(parsedContext: ParsedFileContext, occurrence: Range): boolean {
  const start = occurrence.start.index;
  if (start === undefined) return false;
  return kotlinCalleeUnderImplicitReceiver(
    parsedContext.tree.rootNode.descendantForIndex(start, occurrence.end.index ?? start),
  );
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

/** Equivalence context shared by reference collection and getCppEquivalentCallableDefinitions. */
type CppEquivalentCallableFamily = {
  /** Incoming definition enriched to its indexed SymbolDef when module.locals holds an exact identity match. */
  definition: SymbolDef;
  /** Definition with the out-of-line member name normalized (Box::helper -> helper) for reference scans. */
  referenceDef: SymbolDef;
  /** Already-read declaration token, retained with the owned parse context for reference candidate checks. */
  definitionNameNode?: SyntaxNodeLike;
  /** Resolved receiver owner for out-of-line member definitions (e.g. Box for Box::helper). */
  receiverOwner: SymbolDef | null;
  /** Definition-file scope binding at the definition site, when that scope registers one. */
  localBinding: Binding | undefined;
  /** First declaration of the variable whose binding merged this later declaration, when the definition is one. */
  firstDeclaration?: Range;
  /** The scope's ordinary occurrence list does not route directed writes past other scopes. */
  verifiesGlobalWrites?: boolean;
  /** Proven equivalent declarations/definitions, excluding definition itself. */
  equivalents: SymbolDef[];
  /** Include-linked declarations that may match but lack a proven common identity. */
  unprovenIncludeFiles?: FileId[];
};

function cFamilyIncludeTarget(binding: ImportBinding): FileId | undefined {
  return binding.kind === "star" && binding.includeForm && typeof binding.resolved === "string"
    ? binding.resolved
    : undefined;
}

/** Indexed files linked to `startFile` by `#include` in either direction, excluding the file itself. */
function cIncludeLinkedModules(index: ProjectIndex, startFile: FileId): ReadonlySet<ModuleIndex> {
  if (dependencyRecording.enabled) recordLanguageFamilyRead(index, "cfamily");
  const startKey = fileIdentityKey(startFile);
  const linked = new Set<ModuleIndex>();
  // Follow each direction separately: sharing an include does not link two source files.
  const walk = (reverse: boolean): void => {
    const pending = [startKey];
    const seen = new Set([startKey]);
    const visit = (key: string, includes?: string): void => {
      if (seen.has(key)) return;
      // path-identity: file-key -- The walk passes fileIdentityKey values to visit.
      const moduleEntry = index.byFile.get(key);
      if (!moduleEntry) return;
      if (
        includes &&
        !moduleEntry.imports.some((binding) => {
          const target = cFamilyIncludeTarget(binding);
          return target !== undefined && fileIdentityKey(target) === includes;
        })
      ) {
        return;
      }
      seen.add(key);
      linked.add(moduleEntry);
      pending.push(key);
    };
    while (pending.length) {
      const current = pending.pop()!;
      if (reverse) {
        for (const file of candidateFilesImportingTarget(index.referenceCandidates, current) ?? []) {
          visit(fileIdentityKey(file), current);
        }
      } else {
        // path-identity: file-key -- Pending contains fileIdentityKey values.
        for (const binding of index.byFile.get(current)?.imports ?? []) {
          const target = cFamilyIncludeTarget(binding);
          if (target) visit(fileIdentityKey(target));
        }
      }
    }
  };
  walk(false);
  walk(true);
  return linked;
}

/** A one-directional include path can prove a pair without proving that both files see the same family. */
function markUnprovenCppIncludeBranches(
  index: ProjectIndex,
  origin: ModuleIndex,
  originLinks: ReadonlySet<ModuleIndex>,
  joined: ReadonlySet<ModuleIndex>,
  callableKey: string,
  unproven: Set<ModuleIndex>,
): void {
  for (const moduleEntry of joined) {
    if (moduleEntry === origin) continue;
    const links = cIncludeLinkedModules(index, moduleEntry.file);
    for (const linked of links) {
      if (linked === origin || originLinks.has(linked)) continue;
      if (linked.exports.some((entry) => entry.type === "local" && entry.target.callable?.key === callableKey)) {
        unproven.add(linked);
      }
    }
    // Even a shared header can see more than one of its independent includers sees.
    for (const peer of joined) {
      if (peer !== moduleEntry && !links.has(peer)) unproven.add(peer);
    }
  }
}

/** Specialization, language linkage, and module attachment are not encoded in a callable signature. */
function cppPlainGlobalDeclaration(module: ModuleIndex, nameNode: SyntaxNodeLike): boolean {
  if (module.declaredContainers?.length) return false;
  for (let node = nameNode.parent; node; node = node.parent) {
    if (node.type === "template_declaration" || node.type === "linkage_specification") return false;
  }
  return true;
}

/**
 * Only an include-connected, externally visible function with a proven matching identity joins
 * the family. A C-parsed header in a C++ unit does not prove language linkage.
 */
async function cIncludeLinkedCallableEquivalents(
  index: ProjectIndex,
  origin: ModuleIndex,
  def: SymbolDef,
  parsed: ParsedFileContext,
  nameNode: SyntaxNodeLike,
  qualifiedOwners: boolean,
): Promise<{ equivalents: SymbolDef[]; unproven: FileId[] } | undefined> {
  const shape = def.callable;
  if (def.kind !== SymbolKind.Function || def.cTag || !shape?.signature || shape.owner) return undefined;
  // A global C++ signature key begins with the empty owner; internal linkage prepends the file.
  if (qualifiedOwners && !shape.key.startsWith("\0")) return undefined;
  const canonicalName = parsed.sup.normalizeIdentifier(def.localName);
  const exported = origin.exports.some(
    (entry) =>
      entry.type === "local" &&
      parsed.sup.normalizeIdentifier(entry.exportedAs) === canonicalName &&
      sameDef(entry.target, def, index.languageExtensions),
  );
  if (!exported) return undefined;
  const plainOrigin = !qualifiedOwners || cppPlainGlobalDeclaration(origin, nameNode);
  const equivalents = new Map<string, SymbolDef>();
  const unproven = new Set<ModuleIndex>();
  let joined: Set<ModuleIndex> | undefined;
  const originLinks = cIncludeLinkedModules(index, def.file);
  for (const moduleEntry of originLinks) {
    let candidateParsed: ParsedFileContext | undefined;
    let uncertain = false;
    let found = false;
    for (const entry of moduleEntry.exports) {
      if (entry.type !== "local") continue;
      const candidate = entry.target;
      const candidateShape = candidate.callable;
      if (candidate.kind !== SymbolKind.Function || candidate.cTag || !candidateShape || candidateShape.owner) continue;
      if (
        parsed.sup.normalizeIdentifier(entry.exportedAs) !== canonicalName ||
        parsed.sup.normalizeIdentifier(candidate.localName) !== canonicalName
      ) {
        continue;
      }
      const sameSignature = candidateShape.signature === shape.signature;
      const possiblePrototypePair =
        candidateShape.definition !== shape.definition && shape.arity?.maxArgs === candidateShape.arity?.maxArgs;
      if (!sameSignature && !possiblePrototypePair) continue;
      if (!candidateParsed) {
        try {
          candidateParsed = await ensureParsedContextForIndex(index, moduleEntry.file);
        } catch (error) {
          rethrowStaleQuerySource(error);
          uncertain = qualifiedOwners;
          break;
        }
      }
      const candidateLinks = referenceRulesFor(candidateParsed.sup.id).callableEquivalence?.links;
      if (!candidateLinks) continue;
      if (candidateLinks === "qualified-owners" && !candidateShape.key.startsWith("\0")) continue;
      const sameGrammar = candidateParsed.sup.id === parsed.sup.id;
      if (!sameGrammar || !sameSignature) {
        if (qualifiedOwners && possiblePrototypePair) uncertain = true;
        continue;
      }
      if (qualifiedOwners) {
        const candidateNameNode = syntaxNodeForDefinition(candidateParsed, candidate);
        if (!plainOrigin || !cppPlainGlobalDeclaration(moduleEntry, candidateNameNode)) {
          if (possiblePrototypePair) uncertain = true;
          continue;
        }
      }
      if (sameDef(candidate, def, index.languageExtensions)) continue;
      equivalents.set(referenceSiteKey(candidate.file, candidate.range), candidate);
      found = true;
    }
    if (found && qualifiedOwners) (joined ??= new Set([origin])).add(moduleEntry);
    if (uncertain && !found) unproven.add(moduleEntry);
  }
  if (joined) markUnprovenCppIncludeBranches(index, origin, originLinks, joined, shape.key, unproven);
  return { equivalents: [...equivalents.values()], unproven: Array.from(unproven, (moduleEntry) => moduleEntry.file) };
}

/**
 * Single calculation behind reference collection and getCppEquivalentCallableDefinitions: resolves
 * the receiver owner, the normalized reference name, the definition-site scope binding, and the
 * proven equivalent definition family for one callable definition site.
 */
async function cppEquivalentCallableFamily(
  index: ProjectIndex,
  def: SymbolDef,
  parsedContext?: ParsedFileContext,
): Promise<CppEquivalentCallableFamily> {
  const definition = indexedDefinitionByIdentity(index, def);
  const mod = index.byFile.get(fileIdentityKey(definition.file));
  if (!mod) {
    return { definition, referenceDef: definition, receiverOwner: null, localBinding: undefined, equivalents: [] };
  }
  const context = parsedContext ?? (await ensureParsedContextForIndex(index, definition.file));
  const callableLinkMode = referenceRulesFor(context.sup.id).callableEquivalence?.links;
  const definitionNameNode = syntaxNodeForDefinition(context, definition);
  const receiverOwner = await cppOutOfLineReceiverOwner(
    index,
    mod,
    definition,
    context,
    definitionNameNode,
    callableLinkMode,
  );
  const memberName = receiverOwner
    ? cppOutOfLineMemberName(definitionNameNode, context.source, context.sup, receiverSyntaxDeps)
    : null;
  const referenceDef =
    memberName && memberName !== definition.localName ? { ...definition, localName: memberName } : definition;
  const normalizedLocalName = context.sup.normalizeIdentifier(referenceDef.localName);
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
  const bindingRules = scopeNodesFor(context.sup.id).bindingRules;
  const moduleNameDirectiveBody = bindingRules?.moduleNameDirective?.body;
  const moduleBinding = moduleNameDirectiveBody && moduleBindingWithCompetitors(scope, normalizedLocalName);
  const verifiesGlobalWrites =
    !!moduleBinding && scope.allScopes.some((candidate) => moduleNameDirectiveBody?.(candidate, normalizedLocalName));
  let localBinding = declaredBinding ?? mergedOwner;
  if (moduleBinding && verifiesGlobalWrites) {
    const atDefinition = findClosestScopeBinding(scope, referenceDef.localName, definitionNameNode, context.sup);
    if (atDefinition?.occurrences === moduleBinding.occurrences) localBinding = atDefinition;
  }
  let variableRebindings: SymbolDef[] | undefined;
  if (localBinding?.kind === "local" && bindingRules?.localRedeclarations) {
    for (const binding of localBindings) {
      if (binding.occurrences !== localBinding.occurrences || !binding.def) continue;
      const range = binding.def;
      if (range.start.index === definition.range.start.index) continue;
      const local = mod.locals.find(
        (candidate) =>
          candidate.kind === SymbolKind.Variable &&
          candidate.range.start.index === range.start.index &&
          candidate.range.end.index === range.end.index,
      );
      if (local) (variableRebindings ??= []).push(local);
    }
  }
  let sameFileFunctionBindings: readonly Binding[] = localBindings;
  if (callableLinkMode === "qualified-owners") {
    sameFileFunctionBindings = localBinding ? cppEquivalentCallableBindings(localBinding) : [];
  }
  const sameFileFunctionEquivalentDefinitions =
    callableLinkMode && definition.kind === SymbolKind.Function
      ? sameFileFunctionBindings.flatMap((binding) => {
          const bindingRange = binding.def;
          if (!bindingRange || bindingRange.start.index === definition.range.start.index) return [];
          const local = mod.locals.find(
            (candidate) =>
              candidate.kind === SymbolKind.Function &&
              candidate.localName === definition.localName &&
              candidate.range.start.index === bindingRange.start.index &&
              candidate.range.end.index === bindingRange.end.index,
          );
          return local ? [local] : [];
        })
      : [];
  let equivalents: SymbolDef[];
  let unprovenIncludeFiles: FileId[] | undefined;
  if (receiverOwner) {
    equivalents = await cppOutOfLineEquivalentDefinitions(
      index,
      referenceDef,
      context,
      definitionNameNode,
      receiverOwner,
    );
  } else if (definition.isMember && callableLinkMode === "qualified-owners") {
    equivalents = await cppInClassMemberEquivalentDefinitions(index, definition, context, definitionNameNode);
  } else {
    const linked = callableLinkMode
      ? await cIncludeLinkedCallableEquivalents(
          index,
          mod,
          definition,
          context,
          definitionNameNode,
          callableLinkMode === "qualified-owners",
        )
      : undefined;
    equivalents = sameFileFunctionEquivalentDefinitions;
    if (linked?.equivalents.length) pushAll(equivalents, linked.equivalents);
    if (linked?.unproven.length) unprovenIncludeFiles = linked.unproven;
    if (callableLinkMode === "qualified-owners") {
      pushAll(equivalents, cppNamespaceFunctionEquivalentDefinitions(index, definition, context, definitionNameNode));
    }
  }
  return {
    definition,
    referenceDef,
    definitionNameNode,
    receiverOwner,
    localBinding,
    ...(mergedOwner?.def ? { firstDeclaration: mergedOwner.def } : {}),
    ...(verifiesGlobalWrites ? { verifiesGlobalWrites } : {}),
    equivalents: variableRebindings ?? equivalents,
    ...(unprovenIncludeFiles ? { unprovenIncludeFiles } : {}),
  };
}

async function cppOutOfLineReceiverOwner(
  index: ProjectIndex,
  mod: ModuleIndex,
  def: SymbolDef,
  parsedContext: ParsedFileContext,
  definitionNameNode: SyntaxNodeLike,
  callableLinkMode: "includes" | "qualified-owners" | undefined,
): Promise<SymbolDef | null> {
  if (callableLinkMode !== "qualified-owners" || def.kind !== SymbolKind.Function) return null;
  const ownerPath = cppOutOfLineOwnerPath(
    definitionNameNode,
    parsedContext.source,
    parsedContext.sup,
    receiverSyntaxDeps,
  );
  return ownerPath ? await resolveCppQualifiedMemberContainer(index, mod, ownerPath) : null;
}

async function cppOutOfLineEquivalentDefinitions(
  index: ProjectIndex,
  def: SymbolDef,
  parsedContext: ParsedFileContext,
  definitionNameNode: SyntaxNodeLike,
  owner: SymbolDef,
): Promise<SymbolDef[]> {
  const ownerModule = index.byFile.get(fileIdentityKey(owner.file));
  if (!ownerModule) return [];
  const ownerParsed = await ensureParsedContextForIndex(index, owner.file);
  const ownerNameNode = syntaxNodeForDefinition(ownerParsed, owner);
  const declaration = cppOutOfLineMemberDeclarationNode(
    definitionNameNode,
    def.localName,
    ownerNameNode,
    ownerParsed.source,
    parsedContext.sup,
    receiverSyntaxDeps,
  );
  if (!declaration) return [];
  const normalizedName = parsedContext.sup.normalizeIdentifier(def.localName);
  return ownerModule.locals.filter(
    (candidate) =>
      parsedContext.sup.normalizeIdentifier(candidate.localName) === normalizedName &&
      candidate.range.start.index === declaration.nameNode.startIndex,
  );
}

async function cppInClassMemberEquivalentDefinitions(
  index: ProjectIndex,
  def: SymbolDef,
  parsedContext: ParsedFileContext,
  definitionNameNode: SyntaxNodeLike,
): Promise<SymbolDef[]> {
  if (def.kind !== SymbolKind.Function) return [];
  const ownerSegments: string[][] = [];
  let current: SyntaxNodeLike | null = definitionNameNode.parent;
  while (current) {
    if (CPP_MEMBER_CONTAINER_TYPES.has(current.type) || current.type === "namespace_definition") {
      const name = current.childForFieldName("name");
      if (!name) return [];
      ownerSegments.unshift(cppQualifiedNameSegments(name, parsedContext.source));
    }
    current = current.parent;
  }
  const owners = ownerSegments.flat();
  if (!owners.length) return [];
  const qualifiedName = [...owners, def.localName].join("::");
  const expectedShape = def.callable;
  if (!expectedShape?.signature || !expectedShape.arity) return [];

  const equivalents = new Map<string, SymbolDef>();
  for (const { entry } of localExportsNamed(index, qualifiedName)) {
    if (entry.target.kind !== SymbolKind.Function || sameDef(entry.target, def, index.languageExtensions)) continue;
    const candidateParsed = await ensureParsedContextForIndex(index, entry.target.file);
    const candidateNode = syntaxNodeForDefinition(candidateParsed, entry.target);
    const candidateShape = entry.target.callable;
    if (!candidateShape?.signature || !candidateShape.arity) continue;
    let explicitSpecialization = false;
    let current: SyntaxNodeLike | null = candidateNode;
    while (current) {
      if (
        current.type === "template_declaration" &&
        /^\s*template\s*<\s*>/u.test(sliceText(current, candidateParsed.source))
      ) {
        explicitSpecialization = true;
        break;
      }
      current = current.parent;
    }
    const arityMatches =
      candidateShape.arity.minArgs === expectedShape.arity.minArgs &&
      candidateShape.arity.maxArgs === expectedShape.arity.maxArgs;
    if (candidateShape.signature !== expectedShape.signature && !(explicitSpecialization && arityMatches)) {
      continue;
    }
    equivalents.set(referenceSiteKey(entry.target.file, entry.target.range), entry.target);
  }
  return [...equivalents.values()];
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
function cppNamespaceFunctionEquivalentDefinitions(
  index: ProjectIndex,
  def: SymbolDef,
  parsedContext: ParsedFileContext,
  definitionNameNode: SyntaxNodeLike,
): SymbolDef[] {
  if (def.kind !== SymbolKind.Function) return [];
  const ownerPath = cppOutOfLineOwnerPath(
    definitionNameNode,
    parsedContext.source,
    parsedContext.sup,
    receiverSyntaxDeps,
  );
  const namespacePath: string[][] = [];
  if (!ownerPath) {
    let current = definitionNameNode.parent;
    while (current) {
      if (CPP_MEMBER_CONTAINER_TYPES.has(current.type)) return [];
      if (current.type === "namespace_definition") {
        const name = current.childForFieldName("name");
        if (!name) return [];
        namespacePath.unshift(cppQualifiedNameSegments(name, parsedContext.source));
      }
      current = current.parent;
    }
  }
  const owners = ownerPath ?? namespacePath.flat();
  if (!owners.length) return [];
  const memberName =
    cppOutOfLineMemberName(definitionNameNode, parsedContext.source, parsedContext.sup, receiverSyntaxDeps) ??
    def.localName;
  const qualifiedName = [...owners, memberName].join("::");
  const expectedShape = def.callable?.signature;
  if (!expectedShape) return [];

  const equivalents = new Map<string, SymbolDef>();
  for (const { entry } of localExportsNamed(index, qualifiedName)) {
    if (entry.target.kind !== SymbolKind.Function || sameDef(entry.target, def, index.languageExtensions)) continue;
    if (entry.target.callable?.signature !== expectedShape) continue;
    equivalents.set(referenceSiteKey(entry.target.file, entry.target.range), entry.target);
  }
  return [...equivalents.values()];
}

function isReceiverMemberDefinition(
  def: SymbolDef,
  parsedContext: ParsedFileContext,
  hasCppOutOfLineOwner: boolean,
): boolean {
  if (def.isMember || hasCppOutOfLineOwner) return true;
  const scopeRow = scopeNodesFor(parsedContext.sup.id);
  const headerPropertyTypes = scopeRow.headerParameters?.propertyDeclarationTypes;
  if (def.kind === SymbolKind.Variable && headerPropertyTypes) {
    const name = syntaxNodeForDefinition(parsedContext, def);
    const headerOwner = name ? headerParameterOwner(parsedContext.sup.id, name) : null;
    if (headerOwner && headerPropertyTypes[headerOwner.type]) return true;
  }
  if (def.kind !== SymbolKind.Function) return false;
  let current: SyntaxNodeLike | null = syntaxNodeForDefinition(parsedContext, def);
  const memberDefinition = referenceRulesFor(parsedContext.sup.id).memberDefinition;
  const memberFunctionType = memberDefinition?.functionType;
  const memberContainerTypes = memberDefinition?.containerTypes;
  let sawMemberFunction = false;
  if (isGeneratedMember(parsedContext.sup, parsedContext.tree, def)) return true;
  while (current) {
    if (
      current.type === "method_definition" ||
      current.type === "method_signature" ||
      current.type === "abstract_method_signature" ||
      current.type === "method_declaration" ||
      current.type === "method"
    ) {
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
  importBinding?: ImportBinding,
  imports?: readonly ImportBinding[],
  scopeIndex?: ScopeIndex,
): Promise<Range[]> {
  const parsed = parsedContext ?? (await parseNavigationContext(file, languageExtensions));
  const sup = parsed.sup;
  const source = parsed.source;
  const tree = parsed.tree;
  const memberAccess = MEMBER_ACCESS_ROWS[sup.id];
  const ranges: Range[] = [];

  // Identifier equality follows the language rule, so C# `@X::@Target` matches alias `X` member `Target`.
  const normalize = sup.normalizeIdentifier;
  const normalizedNs = normalize(ns);
  const namespaceSegments = normalizedNs.includes(".") ? normalizedNs.split(".") : undefined;
  const normalizedMember = normalize(member);
  const namespaceBindingScope = referenceRulesFor(sup.id).namespaceBindingScope;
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
          const aliasQualified = isCsharpAliasQualifier(receiver, memberAccess);
          const inFileScope =
            namespaceBindingScope === "effective-import"
              ? !closest || !!closest.import
              : aliasQualified ||
                !scopeIndex ||
                rustBindsImport(closest, importBinding) ||
                fileBindingIsUnshadowed(scopeIndex, closest, importBinding?.from);
          const inAliasScope =
            namespaceBindingScope !== "lexical-alias" ||
            !importBinding ||
            !imports ||
            importBinding.kind !== "namespace" ||
            !importBinding.localRange ||
            innermostNamespaceImport(imports, objectName, obj, normalize) === importBinding;
          if (inAliasScope && inFileScope) ranges.push(toRange(prop));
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
