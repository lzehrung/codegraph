/**
 * Go receiver members: the methods a package declares on a type in any of its files, and the members of the types the
 * type embeds. This module imports no navigation module: those import the policy registry, so the helpers it needs
 * arrive as `deps`.
 */
import { unwrapNamedType } from "../../graphs/symbol-graph-detailed/receiver-calls.js";
import type { LanguageSupport } from "../../languages.js";
import { computeMemoEntryAsync, linkMemoEntry } from "../dependency-recorder.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { sliceText } from "../../util/ast.js";
import { bloomFilterMayContainName } from "../../util/bloom-filter.js";
import { fileIdentityKey } from "../../util/paths.js";
import { getCompilationUnitPeers, type CompilationUnitPeers } from "../compilation-units.js";
import { goBuildTagsOppose, goCallableBuildTagPair, isGoPackageFunction } from "../go-build-tags.js";
import type { BareNameUse } from "../name-resolution-types.js";
import { getOrBuildScopeIndex } from "../navigation-local.js";
import { moduleLocalDefinitionsNamed } from "../navigation-resolve.js";
import { selectMember, type MemberModel } from "../member-selection.js";
import { okGoToResult } from "../navigation-provenance.js";
import type { ParsedFileContext } from "../parse-context.js";
import { tryEnsureParsedContextForIndex } from "../parsed-cache.js";
import { candidateFilesImportingTarget } from "../reference-candidates.js";
import { definitionIdentityKey } from "../reference-context.js";
import { referenceModuleTable } from "../reference-query-index.js";
import {
  goAnonymousStructFieldOwner,
  goDeclaresStructField,
  goElidedLiteralContainer,
} from "../scope-binding-policies/go-binding.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import { RECEIVER_HIERARCHY_DEPTH } from "../shared.js";
import { declaredNameNodes } from "../type-parameters.js";
import { SymbolKind, type GoToResult, type ModuleIndex, type ProjectIndex, type SymbolDef } from "../types.js";
import type { AccessTraversalRules, MemberLookupDeps, MemberLookupPolicy, OwnerHooks } from "./types.js";

const IMPLICIT_SATISFACTION = {
  definitions: [],
  unprovenReason:
    "Go interface satisfaction is implicit; renaming this method may change which types satisfy an interface.",
};

export const goInterfaceRenameLinkageUnproven: NonNullable<MemberLookupPolicy["renameLinkageUnproven"]> = (
  _graph,
  target,
) => {
  // Go interface methods are the indexed callable members. Concrete declarations have an explicit receiver instead.
  if (target.kind !== SymbolKind.Function || !target.isMember) return;
  const reason = IMPLICIT_SATISFACTION.unprovenReason;
  return { unsupportedReason: reason, ambiguityReason: reason };
};

export const goInterfaceRenameCompanions: NonNullable<MemberLookupPolicy["renameCompanions"]> = async ({
  index,
  target,
}) => {
  const start = target.range.start.index;
  if (target.kind !== SymbolKind.Function || target.isMember || start === undefined) return;
  if (index.byFile.get(fileIdentityKey(target.file))?.syntaxTreeUnavailableReason) return;
  const parsed = await tryEnsureParsedContextForIndex(index, target.file);
  if (!parsed) return;
  const declaration = parsed.tree.rootNode.descendantForIndex(start, start).parent;
  if (declaration?.type !== "method_declaration") return;

  const normalize = parsed.sup.normalizeIdentifier;
  const name = normalize(target.localName);
  // Unexported methods of the same spelling in different packages are different Go names. Exported methods can satisfy
  // an interface even when it and the concrete type are brought together by a third package.
  const peers = parsed.sup.exportedNamePattern?.test(name)
    ? undefined
    : getCompilationUnitPeers(index, target.file).files;
  const spellings = [target.localName];
  for (const { file, key, support } of referenceModuleTable(index).entries) {
    // path-identity: spelling -- Both tables use the logical spelling of the same indexed module.
    if (support?.id !== parsed.sup.id || (peers && !peers.has(file))) continue;
    // path-identity: file-key -- The reference table already computed the lookup key.
    const module = index.byFile.get(key);
    // An unreadable peer can declare this method even if its name filter or locals are missing.
    if (module?.syntaxTreeUnavailableReason) return IMPLICIT_SATISFACTION;
    if (!module || !bloomFilterMayContainName(index.bloomFilters?.get(key), support, spellings)) continue;
    for (const candidate of module.locals) {
      const candidateStart = candidate.range.start.index;
      if (!candidate.isMember || candidate.kind !== SymbolKind.Function || candidateStart === undefined) continue;
      if (normalize(candidate.localName) !== name) continue;
      // A peer without a syntax tree may declare an interface method of this name: the rename is not proven.
      const context = await tryEnsureParsedContextForIndex(index, file);
      if (!context) return IMPLICIT_SATISFACTION;
      const candidateDeclaration = context.tree.rootNode.descendantForIndex(candidateStart, candidateStart).parent;
      if (candidateDeclaration?.type === "method_elem") return IMPLICIT_SATISFACTION;
    }
  }
};

function goFieldReferenceCandidates(
  index: ProjectIndex,
  definition: SymbolDef,
  definitionName: SyntaxNodeLike,
  support: LanguageSupport,
) {
  const peers = getCompilationUnitPeers(index, definition.file).files;
  const keys = new Set<string>();
  const exported = support.exportedNamePattern?.test(definition.localName);
  const imports = index.referenceCandidates;
  for (const peer of peers) {
    keys.add(fileIdentityKey(peer));
    if (!exported) continue;
    // Imports can target any representative file of the package, not necessarily the field's declaring file.
    const uses = candidateFilesImportingTarget(imports, peer);
    for (const use of uses ?? []) keys.add(fileIdentityKey(use));
  }
  if (!exported || keys.size === peers.size) return { keys };
  return {
    keys,
    findUnprovenFile: () => goUnprovenExposedFieldFile(index, definition, definitionName, support, peers, keys),
  };
}

async function goUnprovenExposedFieldFile(
  index: ProjectIndex,
  definition: SymbolDef,
  definitionName: SyntaxNodeLike,
  support: LanguageSupport,
  peers: ReadonlySet<string>,
  keys: ReadonlySet<string>,
): Promise<string | undefined> {
  const spec = definitionName.parent?.parent?.parent?.parent;
  const owner = spec?.type === "type_spec" ? spec.childForFieldName("name") : null;
  if (!owner || !goPackageTypeSpec(owner) || !support.exportedNamePattern?.test(owner.text)) return;
  const spellings = [owner.text];
  const member = [definition.localName];
  // Only a direct importer can expose this package's type by its qualified name.
  for (const key of keys) {
    // path-identity: file-key -- The reference candidates already use file identity keys.
    const module = index.byFile.get(key);
    // path-identity: spelling -- Both sides use the indexed module spelling.
    if (!module || peers.has(module.file)) continue;
    if (!module.locals.some((def) => def.kind === SymbolKind.TypeAlias && !def.functionScoped)) continue;
    if (!bloomFilterMayContainName(index.bloomFilters?.get(key), support, spellings)) continue;
    const context = await tryEnsureParsedContextForIndex(index, module.file);
    if (!context) continue;
    const exposure = goImportedStructTypeExposure(module, context, peers, owner.text);
    if (!exposure) continue;
    const unprovenFile =
      exposure === "embedded"
        ? goUncheckedPromotionFile(index, module.file, support, member)
        : goUncheckedIndirectFieldFile(index, module.file, support, member, exposure, keys);
    if (unprovenFile) return unprovenFile;
  }
}

const GO_FIELD_REFERENCES = {
  candidates: goFieldReferenceCandidates,
};

export const goFieldReferenceSyntax: NonNullable<MemberLookupPolicy["syntaxOnlyReceiverReferences"]> = (name) =>
  goDeclaresStructField(name) ? GO_FIELD_REFERENCES : undefined;

/** Reuse the exact receiver body and the anonymous field declarations already in scope. */
export const selectGoAnonymousBodyMember: NonNullable<AccessTraversalRules["anonymousBodyMember"]> = (
  type,
  receiver,
  member,
  file,
  sup,
  scopeIndex,
) => {
  if (type.type !== "struct_type") return;
  const scope = scopeIndex();
  const directLiteral = type.startIndex >= receiver.startIndex && type.endIndex <= receiver.endIndex;
  if (!directLiteral) {
    if (receiver.type !== "identifier") return;
    // The type evidence must belong to the receiver's own declaration, not a shadowed value of the same name.
    const binding = findClosestScopeBinding(scope, receiver.text, receiver, sup);
    const parent = binding?.node?.parent;
    const declaration = parent?.type === "expression_list" ? parent.parent : parent;
    if (!declaration || declaration.endIndex > receiver.startIndex) return;
    if (type.startIndex < declaration.startIndex || type.endIndex > declaration.endIndex) return;
  }
  const candidates = scope.bindings.get(sup.normalizeIdentifier(member));
  if (!candidates) return;
  let selected: SymbolDef | undefined;
  for (const { node, name, def } of candidates) {
    if (!node || !def) continue;
    const body = goAnonymousStructFieldOwner(node);
    if (body?.startIndex !== type.startIndex || body.endIndex !== type.endIndex) continue;
    if (selected) return;
    selected = { file, localName: name, kind: SymbolKind.Variable, range: def };
  }
  return selected;
};

function goPackageTypeSpec(name: SyntaxNodeLike): SyntaxNodeLike | null {
  if (name.type !== "type_identifier") return null;
  const spec = name.parent;
  if (spec?.type !== "type_spec" && spec?.type !== "type_alias") return null;
  if (spec.parent?.parent?.type !== "source_file") return null;
  return spec.childForFieldName("name")?.id === name.id ? spec : null;
}

async function goOppositeTypeCounterpart(
  index: ProjectIndex,
  definition: SymbolDef,
  declarationType: string,
  tag: string,
  context: ParsedFileContext,
): Promise<SymbolDef | undefined> {
  const name = context.sup.normalizeIdentifier(definition.localName);
  const spellings = [definition.localName];
  const declarationKey = fileIdentityKey(definition.file);
  let counterpart: SymbolDef | undefined;
  for (const file of getCompilationUnitPeers(index, definition.file).files) {
    const key = fileIdentityKey(file);
    const module = index.byFile.get(key);
    if (!module || module.syntaxTreeUnavailableReason) return;
    if (!bloomFilterMayContainName(index.bloomFilters?.get(key), context.sup, spellings)) continue;
    const parsed = key === declarationKey ? context : await tryEnsureParsedContextForIndex(index, file);
    if (!parsed) return;
    // Forwarding aliases bind in the file's scope even when they are not indexed exports or symbol handles.
    const scope = getOrBuildScopeIndex(index, file, parsed.source, parsed.sup, module, parsed.tree);
    for (const binding of scope.bindings.get(name) ?? []) {
      const declaration = binding.node && goPackageTypeSpec(binding.node);
      if (!declaration || !binding.def) continue;
      if (key === declarationKey && binding.def.start.index === definition.range.start.index) continue;
      // Two opposite literals cannot prove a group with a third declaration. Require a nominal type
      // to anchor qualified uses rather than pairing two aliases.
      const aliasesOnly = declaration.type === "type_alias" && declarationType === "type_alias";
      if (counterpart || key === declarationKey || aliasesOnly) return;
      if (!goBuildTagsOppose(tag, module.goBuildTag)) return;
      counterpart = { file, localName: binding.name, kind: SymbolKind.TypeAlias, range: binding.def };
    }
  }
  return counterpart;
}

export const goBuildTagDeclarationCounterpart: NonNullable<MemberLookupPolicy["declarationCounterpart"]> = (
  index,
  definition,
  definitionName,
  context,
  mode,
) => {
  const spec = goPackageTypeSpec(definitionName);
  const tag = index.byFile.get(fileIdentityKey(definition.file))?.goBuildTag;
  if (!tag && mode === "tagged-only") return;
  if (!spec) return goCallableCounterpart(index, definition, context.sup.normalizeIdentifier);
  if (tag) {
    return goOppositeTypeCounterpart(index, definition, spec.type, tag, context).then((counterpart) =>
      counterpart ? { definition: counterpart } : undefined,
    );
  }
};

/** A same-package declaration can supply this type name in another build without being a use of it. */
export const goUnprovenPackageTypeCounterpart: NonNullable<MemberLookupPolicy["unprovenDeclarationCounterpart"]> = (
  index,
  file,
  node,
  definition,
  definitionName,
) => {
  if (!goPackageTypeSpec(node) || !goPackageTypeSpec(definitionName)) return false;
  if (fileIdentityKey(file) === fileIdentityKey(definition.file)) return false;
  // path-identity: spelling -- the reference candidate and the peer set use indexed file spellings.
  return getCompilationUnitPeers(index, definition.file).files.has(file);
};

/** The package owns free functions; a concrete Go method belongs to its named receiver instead. */
function goCallableOwner(definition: SymbolDef): string | undefined {
  if (isGoPackageFunction(definition)) return "";
  if (definition.callable?.kind === "instance-method" && definition.callable.owner) return definition.callable.owner;
}

function goCallableCounterpart(
  index: ProjectIndex,
  definition: SymbolDef,
  normalize: LanguageSupport["normalizeIdentifier"],
  knownPeers?: CompilationUnitPeers,
): { definition?: SymbolDef; unprovenFile?: string } | undefined {
  const declaringOwner = goCallableOwner(definition);
  if (declaringOwner === undefined) return;
  const peers = knownPeers ?? getCompilationUnitPeers(index, definition.file);
  const owner = normalize(declaringOwner);
  const ownKey = fileIdentityKey(definition.file);
  let other: SymbolDef | undefined;
  let unreadable: string | undefined;
  for (const file of peers.files) {
    const fileKey = fileIdentityKey(file);
    if (index.byFile.get(fileKey)?.syntaxTreeUnavailableReason) unreadable ??= file;
    for (const candidate of moduleLocalDefinitionsNamed(index, file, definition.localName)) {
      if (fileKey === ownKey && candidate.range.start.index === definition.range.start.index) continue;
      const candidateOwner = goCallableOwner(candidate);
      if (candidateOwner === undefined || normalize(candidateOwner) !== owner) continue;
      if (other) return { unprovenFile: other.file };
      other = candidate;
    }
  }
  if (!other) return;
  if (!peers.complete || unreadable || !goCallableBuildTagPair(index, [definition, other])) {
    return { unprovenFile: unreadable ?? other.file };
  }
  return { definition: other };
}

export const goCallableDeclarationPairs: NonNullable<MemberLookupPolicy["callableDeclarationPairs"]> = (
  index,
  module,
  support,
) => {
  const tag = module.goBuildTag;
  if (!tag) return;
  const peers = getCompilationUnitPeers(index, module.file);
  if (!peers.complete) return;
  let hasOpposite = false;
  for (const file of peers.files) {
    const candidate = index.byFile.get(fileIdentityKey(file));
    if (candidate?.syntaxTreeUnavailableReason) return;
    hasOpposite ||= goBuildTagsOppose(tag, candidate?.goBuildTag);
  }
  if (!hasOpposite) return;
  let pairs: Array<readonly [SymbolDef, SymbolDef]> | undefined;
  for (const definition of module.locals) {
    const counterpart = goCallableCounterpart(index, definition, support.normalizeIdentifier, peers)?.definition;
    if (!counterpart) continue;
    const pair = goCallableBuildTagPair(index, [definition, counterpart]);
    if (pair?.[0] === definition) (pairs ??= []).push(pair);
  }
  return pairs;
};

export const GO_LITERAL_FIELD_UNPROVEN = "Go composite literal key has no proven field owner";
export const GO_LITERAL_FIELD_UNINDEXED = "Go composite literal key has no indexed direct field";

type GoTypeSite = Pick<BareNameUse, "index" | "file" | "mod" | "parsed"> & Partial<Pick<BareNameUse, "scopeIndex">>;
type ResolveGoType = (
  site: GoTypeSite,
  scopeIndex: BareNameUse["scopeIndex"],
  name: SyntaxNodeLike,
  qualified: boolean,
) => Promise<GoToResult | null>;

function resolveGoTypeAt(
  site: GoTypeSite,
  type: SyntaxNodeLike,
  resolveType: ResolveGoType,
): Promise<GoToResult | null> | null {
  const { index, file, mod, parsed } = site;
  const namedType = type.type === "generic_type" ? type.childForFieldName("type") : type;
  if (!namedType) return null;
  const qualified = namedType.type === "qualified_type";
  const typeName = qualified ? namedType.childForFieldName("name") : namedType;
  if (typeName?.type !== "type_identifier") return null;
  const scopeIndex = site.scopeIndex ?? getOrBuildScopeIndex(index, file, parsed.source, parsed.sup, mod, parsed.tree);
  if (qualified) {
    const qualifier = namedType.childForFieldName("package");
    if (!qualifier) return null;
    const binding = findClosestScopeBinding(scopeIndex, sliceText(qualifier, parsed.source), qualifier, parsed.sup);
    if (binding?.import?.kind !== "namespace" || typeof binding.import.resolved !== "string") return null;
  }
  return resolveType(site, scopeIndex, typeName, qualified);
}

function goTypeDeclarationNode(definition: SymbolDef, context: ParsedFileContext): SyntaxNodeLike | null {
  const start = definition.range.start.index;
  if (start === undefined) return null;
  const declaration = context.tree.rootNode.descendantForIndex(start, start).parent;
  return declaration?.type === "type_spec" || declaration?.type === "type_alias" ? declaration : null;
}

async function goTypeDeclaration(
  site: GoTypeSite,
  type: SyntaxNodeLike,
  resolveType: ResolveGoType,
): Promise<{ site: GoTypeSite; declaration: SyntaxNodeLike } | null> {
  const resolved = await resolveGoTypeAt(site, type, resolveType);
  if (resolved?.status !== "ok" || resolved.definition.kind !== SymbolKind.TypeAlias) return null;
  const { index } = site;
  const owner = resolved.definition;
  const ownerFileKey = fileIdentityKey(owner.file);
  let ownerSite = site;
  if (fileIdentityKey(site.file) !== ownerFileKey) {
    const mod = index.byFile.get(ownerFileKey);
    if (!mod) return null;
    const parsed = await tryEnsureParsedContextForIndex(index, owner.file);
    if (!parsed) return null;
    ownerSite = { index, file: owner.file, mod, parsed };
  }
  const declaration = goTypeDeclarationNode(owner, ownerSite.parsed);
  return declaration ? { site: ownerSite, declaration } : null;
}

function goCollectionSlot(type: SyntaxNodeLike, key: boolean): SyntaxNodeLike | null {
  if (type.type === "map_type") return type.childForFieldName(key ? "key" : "value");
  if (key) return null;
  switch (type.type) {
    case "slice_type":
    case "array_type":
    case "implicit_length_array_type":
      return type.childForFieldName("element");
    default:
      return null;
  }
}

/** A collection's type parameter reads the corresponding explicit argument, not a same-named caller type. */
function goCollectionTypeArgument(
  type: SyntaxNodeLike,
  declaration: SyntaxNodeLike,
  slot: SyntaxNodeLike,
  { source, sup }: ParsedFileContext,
): SyntaxNodeLike | null | undefined {
  if (slot.type !== "type_identifier") return undefined;
  const parameters = declaration.childForFieldName("type_parameters")?.namedChildren;
  if (!parameters?.length) return undefined;
  const name = sup.normalizeIdentifier(sliceText(slot, source));
  let position = 0;
  for (const parameter of parameters) {
    for (const declared of declaredNameNodes(parameter)) {
      if (sup.normalizeIdentifier(sliceText(declared, source)) === name) {
        const nodes = type.childForFieldName("type_arguments")?.namedChildren[position]?.namedChildren;
        return nodes?.length === 1 ? (nodes[0] ?? null) : null;
      }
      position += 1;
    }
  }
}

async function goElidedLiteralType(
  use: BareNameUse,
  resolveType: ResolveGoType,
): Promise<{ site: GoTypeSite; type: SyntaxNodeLike } | null> {
  const outer = goElidedLiteralContainer(use.node);
  if (!outer) return null;
  const direct = goCollectionSlot(outer.type, outer.key);
  if (direct) return { site: use, type: direct };
  let site: GoTypeSite = use;
  let type = outer.type;
  for (let depth = 0; depth < RECEIVER_HIERARCHY_DEPTH; depth += 1) {
    const collection = await goTypeDeclaration(site, type, resolveType);
    const body = collection?.declaration.childForFieldName("type");
    if (!collection || !body) return null;
    const element = goCollectionSlot(body, outer.key);
    if (!element) {
      // A type may name the collection indirectly. Resolve the next name at its own declaration.
      site = collection.site;
      type = body;
      continue;
    }
    const indirect = element.type === "pointer_type" ? element.namedChildren[0] : element;
    if (!indirect) return null;
    const argument = goCollectionTypeArgument(type, collection.declaration, indirect, collection.site.parsed);
    if (argument === null || (element.type === "pointer_type" && argument?.type === "pointer_type")) return null;
    return argument ? { site, type: argument } : { site: collection.site, type: element };
  }
  return null;
}

/** Prove a composite literal key's direct field without falling back to a bare binding. */
export async function resolveGoLiteralField(
  use: BareNameUse,
  type: SyntaxNodeLike | "elided",
  resolveType: ResolveGoType,
  deps: MemberLookupDeps,
): Promise<GoToResult | undefined> {
  const { index, file, name } = use;
  const unproven = { status: "not_found", reason: GO_LITERAL_FIELD_UNPROVEN } as const;
  const elided = type === "elided";
  const target = elided ? await goElidedLiteralType(use, resolveType) : { site: use, type };
  if (!target) return unproven;
  const named = elided && target.type.type === "pointer_type" ? target.type.namedChildren[0] : target.type;
  if (!named) return unproven;
  const owner = await goTypeDeclaration(target.site, named, resolveType);
  const body = owner?.declaration.childForFieldName("type");
  if (!body || !owner) return unproven;
  switch (body.type) {
    case "array_type":
    case "slice_type":
    case "map_type":
      // The key is an expression, so the existing lexical lookup decides what it names.
      return elided ? unproven : undefined;
    case "struct_type":
      if (owner.declaration.type === "type_spec") break;
      return unproven;
    default:
      return unproven;
  }
  const { mod: module, parsed: context } = owner.site;
  const sameFile = fileIdentityKey(file) === fileIdentityKey(module.file);
  const visible =
    sameFile ||
    context.sup.exportedNamePattern?.test(name) ||
    // path-identity: spelling -- The owner module and the compilation peers use the same indexed file spelling.
    getCompilationUnitPeers(index, file).files.has(module.file);
  const noField = { status: "not_found", reason: "No matching direct Go struct field" } as const;
  if (!visible) return noField;
  const normalize = context.sup.normalizeIdentifier;
  const matches = deps.findDirectLocalsWithinNode(module.locals, name, body, context, normalize);
  if (matches.length > 1) return unproven;
  const field = matches[0];
  const fieldStart = field?.range.start.index;
  if (
    field &&
    fieldStart !== undefined &&
    goDeclaresStructField(context.tree.rootNode.descendantForIndex(fieldStart, fieldStart))
  ) {
    return okGoToResult(index, field, { resolution: "member-access", confidence: "high" });
  }
  const key = normalize(name);
  let canBePromoted = false;
  for (const type of goEmbeddedStructTypes(body)) {
    canBePromoted = true;
    const head = type.type === "generic_type" ? type.childForFieldName("type") : type;
    const embeddedName = head?.type === "qualified_type" ? head.childForFieldName("name") : head;
    if (embeddedName?.type !== "type_identifier") continue;
    if (normalize(sliceText(embeddedName, context.source)) !== key) continue;
    // An implicitly named field follows the embedded type's name, as read at its declaration, not at the key.
    const embedded = await resolveGoTypeAt(owner.site, type, resolveType);
    return embedded?.status === "ok" && embedded.definition.kind === SymbolKind.TypeAlias ? embedded : unproven;
  }
  return canBePromoted ? { status: "not_found", reason: GO_LITERAL_FIELD_UNINDEXED } : noField;
}

function goTypeSpecNamed(
  root: SyntaxNodeLike,
  typeName: string,
  source: string,
  normalizeIdentifier: (name: string) => string,
): SyntaxNodeLike | null {
  const normalized = normalizeIdentifier(typeName);
  for (const declaration of root.namedChildren) {
    if (declaration.type !== "type_declaration") continue;
    for (const spec of declaration.namedChildren) {
      if (spec.type !== "type_spec") continue;
      const name = spec.childForFieldName("name");
      if (name && normalizeIdentifier(sliceText(name, source)) === normalized) return spec;
    }
  }
  return null;
}

/** Types this package-level Go struct embeds as nameless fields. */
export function goEmbeddedTypeNames(definition: SymbolDef, targetContext: ParsedFileContext): string[] {
  const spec = goTypeDeclarationNode(definition, targetContext);
  if (spec?.parent?.parent?.type !== "source_file") return [];
  const typeNode = spec.childForFieldName("type");
  return typeNode?.type === "struct_type" ? goEmbeddedStructNames(typeNode, targetContext) : [];
}

function* goEmbeddedStructTypes(typeNode: SyntaxNodeLike): IterableIterator<SyntaxNodeLike> {
  const list = typeNode.namedChildren.find((child) => child.type === "field_declaration_list");
  if (!list) return;
  for (const field of list.namedChildren) {
    if (field.type !== "field_declaration" || field.childForFieldName("name")) continue;
    const type = field.childForFieldName("type");
    if (type) yield type;
  }
}

function goEmbeddedStructNames(typeNode: SyntaxNodeLike, targetContext: ParsedFileContext): string[] {
  const names: string[] = [];
  for (const type of goEmbeddedStructTypes(typeNode)) {
    const named = unwrapNamedType(type, targetContext.sup);
    if (named) names.push(sliceText(named, targetContext.source));
  }
  return names;
}

function goImportedStructTypeExposure(
  module: ModuleIndex,
  context: ParsedFileContext,
  declaringPackage: ReadonlySet<string>,
  typeName: string,
): "embedded" | readonly string[] | undefined {
  const normalize = context.sup.normalizeIdentifier;
  const name = normalize(typeName);
  let namedFields: string[] | undefined;
  for (const def of module.locals) {
    if (def.kind !== SymbolKind.TypeAlias || def.functionScoped) continue;
    const spec = goTypeDeclarationNode(def, context);
    if (spec?.parent?.parent?.type !== "source_file") continue;
    const body = spec.childForFieldName("type");
    if (body?.type !== "struct_type") continue;
    const fields = body.namedChildren.find((child) => child.type === "field_declaration_list");
    for (const field of fields?.namedChildren ?? []) {
      if (field.type !== "field_declaration") continue;
      let type = field.childForFieldName("type");
      if (type?.type === "pointer_type") type = type.namedChildren[0] ?? null;
      const head = type?.type === "generic_type" ? type.childForFieldName("type") : type;
      if (head?.type !== "qualified_type") continue;
      const embedded = head.childForFieldName("name");
      if (!embedded || normalize(embedded.text) !== name) continue;
      const qualifier = head.childForFieldName("package");
      if (!qualifier) continue;
      const namespace = normalize(qualifier.text);
      if (
        module.imports.some(
          (binding) =>
            binding.kind === "namespace" &&
            normalize(binding.localNS) === namespace &&
            typeof binding.resolved === "string" &&
            declaringPackage.has(binding.resolved),
        )
      ) {
        if (!field.childForFieldName("name")) return "embedded";
        for (const fieldName of field.namedChildren) {
          if (fieldName.type !== "field_identifier") continue;
          if (context.sup.exportedNamePattern?.test(normalize(fieldName.text))) {
            (namedFields ??= []).push(fieldName.text);
          }
        }
      }
    }
  }
  return namedFields;
}

function goUncheckedPromotionFile(
  index: ProjectIndex,
  embeddingFile: string,
  support: LanguageSupport,
  member: readonly string[],
): string | undefined {
  const peers = getCompilationUnitPeers(index, embeddingFile).files;
  let uncheckedImporter: string | undefined;
  for (const peer of peers) {
    for (const importer of candidateFilesImportingTarget(index.referenceCandidates, peer) ?? []) {
      if (bloomFilterMayContainName(index.bloomFilters?.get(fileIdentityKey(importer)), support, member)) {
        return importer;
      }
      // Even without a use here, the importing package can expose the promoted member to its own importers.
      uncheckedImporter ??= importer;
    }
    if (bloomFilterMayContainName(index.bloomFilters?.get(fileIdentityKey(peer)), support, member)) return peer;
  }
  return uncheckedImporter;
}

/** A named field can carry the type through another package without promoting its members. */
function goUncheckedIndirectFieldFile(
  index: ProjectIndex,
  exposingFile: string,
  support: LanguageSupport,
  member: readonly string[],
  exposure: readonly string[],
  checkedKeys: ReadonlySet<string>,
): string | undefined {
  const pending = [exposingFile];
  const visited = new Set<string>();
  for (const file of pending) {
    for (const peer of getCompilationUnitPeers(index, file).files) {
      const peerKey = fileIdentityKey(peer);
      if (visited.has(peerKey)) continue;
      visited.add(peerKey);
      for (const importer of candidateFilesImportingTarget(index.referenceCandidates, peer) ?? []) {
        const key = fileIdentityKey(importer);
        if (!checkedKeys.has(key)) {
          const bloom = index.bloomFilters?.get(key);
          // A named field does not promote its members: a use also needs to reach that field.
          if (
            bloomFilterMayContainName(bloom, support, exposure) &&
            bloomFilterMayContainName(bloom, support, member)
          ) {
            return importer;
          }
        }
        if (!visited.has(key)) pending.push(importer);
      }
    }
  }
}

/** Only a single, local type name embeds a package interface through this lookup, not a union or approximation. */
function goEmbeddedMethodOwnerNames(spec: SyntaxNodeLike, context: ParsedFileContext): string[] {
  const body = spec.childForFieldName("type");
  if (body?.type === "struct_type") return goEmbeddedStructNames(body, context);
  const names: string[] = [];
  if (body?.type !== "interface_type") return names;
  for (const element of body.namedChildren) {
    if (element.type !== "type_elem") continue;
    const base = element.child(0);
    if (base?.type === "type_identifier" && !element.child(1)) names.push(sliceText(base, context.source));
  }
  return names;
}

const UNREADABLE_PACKAGE_REASON = "Syntax tree unavailable for a file of the receiver's package";

/** One file of a Go package that the lookup can read, with its parsed syntax. */
type GoPackageFile = { module: ModuleIndex; context: ParsedFileContext };

/**
 * One file of a Go package, with its parsed syntax; a peer file of another language declares no Go member. A file
 * whose syntax tree is unavailable (over the projection limit) is `"unreadable"`: it declares no member this lookup
 * can see, so it is skipped, as the reference scan skips it and reports it in the coverage.
 */
async function goPackageFile(index: ProjectIndex, file: string): Promise<GoPackageFile | "unreadable" | null> {
  const module = index.byFile.get(fileIdentityKey(file));
  if (!module) return null;
  const context = await tryEnsureParsedContextForIndex(index, file);
  if (!context) return "unreadable";
  return context.sup.id === "go" ? { module, context } : null;
}

/** Why an unreadable file may hide members of a receiver type in this package. */
export function goUnreadableReceiverPackage(index: ProjectIndex, receiverFile: string): Promise<string | undefined>;
export function goUnreadableReceiverPackage(
  index: ProjectIndex,
  receiverFile: string,
  isUnreadable: (file: string) => boolean,
): string | undefined;
export function goUnreadableReceiverPackage(
  index: ProjectIndex,
  receiverFile: string,
  isUnreadable?: (file: string) => boolean,
): string | undefined | Promise<string | undefined> {
  const peers = getCompilationUnitPeers(index, receiverFile).files;
  if (isUnreadable) {
    for (const file of peers) {
      if (isUnreadable(file)) return UNREADABLE_PACKAGE_REASON;
    }
    return undefined;
  }
  return Promise.all([...peers].map((file) => tryEnsureParsedContextForIndex(index, file))).then((files) =>
    files.includes(null) ? UNREADABLE_PACKAGE_REASON : undefined,
  );
}

type GoMemberNames = Map<string, SymbolDef[]>;
type GoReceiverMemberTable = {
  members: Map<string, GoMemberNames>;
  embedded: Map<string, string[]>;
  skippedUnreadable: boolean;
};
type GoReceiverMemberMemos = {
  tables: Map<string, Promise<GoReceiverMemberTable | null>>;
  selections: Map<string, Promise<SymbolDef | undefined>>;
};
const goReceiverMemberMemos = new WeakMap<ProjectIndex, GoReceiverMemberMemos>();
const NO_GO_MEMBERS: readonly SymbolDef[] = [];

type GoFileMembers = { methods: GoMemberNames; direct: SymbolDef[] };
const goFileMembersByLocals = new WeakMap<readonly SymbolDef[], GoFileMembers>();

function addGoMember(names: GoMemberNames, name: string, member: SymbolDef): void {
  const defs = names.get(name);
  if (defs) defs.push(member);
  else names.set(name, [member]);
}

function goFileMembers(locals: readonly SymbolDef[], normalize: LanguageSupport["normalizeIdentifier"]): GoFileMembers {
  let facts = goFileMembersByLocals.get(locals);
  if (facts) return facts;
  facts = { methods: new Map(), direct: [] };
  for (const def of locals) {
    if (def.callable?.kind === "instance-method") addGoMember(facts.methods, normalize(def.callable.owner), def);
    else if (def.isMember || (def.kind === SymbolKind.Variable && !def.functionScoped)) facts.direct.push(def);
  }
  goFileMembersByLocals.set(locals, facts);
  return facts;
}

/** The method or embedded member `member` of the Go type `receiverDef`, across the files of its package. */
export const selectGoReceiverMember: NonNullable<OwnerHooks["receiverMembers"]> = (
  index,
  receiverDef,
  member,
  receiverContext,
  _locals,
  _normalizeIdentifier,
  knownArgumentCount,
  deps,
) => {
  let memo = goReceiverMemberMemos.get(index);
  if (!memo) {
    memo = { tables: new Map(), selections: new Map() };
    goReceiverMemberMemos.set(index, memo);
  }
  const owner = definitionIdentityKey(receiverDef);
  const selectedName = receiverContext.sup.normalizeIdentifier(member);
  const key = `${owner}\0${selectedName}\0${knownArgumentCount ?? ""}`;
  const selections = memo.selections;
  const hit = selections.get(key);
  if (hit) {
    linkMemoEntry(index, selections, key);
    return hit;
  }
  const table = memo.tables;
  const selected = computeMemoEntryAsync(index, selections, key, async () => {
    try {
      const facts = await goReceiverTable(index, table, owner, receiverDef, receiverContext, deps);
      if (!facts) return undefined;
      return selectGoMember(receiverDef, receiverContext, selectedName, knownArgumentCount, facts);
    } catch (error) {
      selections.delete(key);
      throw error;
    }
  });
  selections.set(key, selected);
  return selected;
};

function goReceiverTable(
  index: ProjectIndex,
  memo: GoReceiverMemberMemos["tables"],
  key: string,
  receiverDef: SymbolDef,
  receiverContext: ParsedFileContext,
  deps: MemberLookupDeps,
): Promise<GoReceiverMemberTable | null> {
  const hit = memo.get(key);
  if (hit) {
    linkMemoEntry(index, memo, key);
    return hit;
  }
  const table = computeMemoEntryAsync(index, memo, key, () =>
    readGoReceiverMemberTable(index, receiverDef, receiverContext, deps).catch((error: unknown) => {
      memo.delete(key);
      throw error;
    }),
  );
  memo.set(key, table);
  return table;
}

async function readGoReceiverMemberTable(
  index: ProjectIndex,
  receiverDef: SymbolDef,
  receiverContext: ParsedFileContext,
  deps: MemberLookupDeps,
): Promise<GoReceiverMemberTable | null> {
  // An unproven receiver may resolve to its value binding. Only a package-level type can own package methods.
  const spec = goTypeDeclarationNode(receiverDef, receiverContext);
  if (spec?.parent?.parent?.type !== "source_file") return null;
  const normalizeIdentifier = receiverContext.sup.normalizeIdentifier;
  const peers = getCompilationUnitPeers(index, receiverDef.file);
  const files = await Promise.all([...peers.files].map((file) => goPackageFile(index, file)));
  const contexts = files.filter((file) => file !== null && file !== "unreadable");
  const skippedUnreadable = files.includes("unreadable");
  const members = new Map<string, GoMemberNames>();
  const embedded = new Map<string, string[]>();
  const seen = new Set<string>();
  let level = [receiverDef.localName];
  for (let depth = 0; depth < RECEIVER_HIERARCHY_DEPTH && level.length; depth += 1) {
    const next: string[] = [];
    for (const typeName of level) {
      if (seen.has(typeName)) continue;
      seen.add(typeName);
      const receiverName = normalizeIdentifier(typeName);
      const matches: GoMemberNames = new Map();
      const bases: string[] = [];
      for (const { module, context } of contexts) {
        const normalize = context.sup.normalizeIdentifier;
        const fileMembers = goFileMembers(module.locals, normalize);
        const methods = fileMembers.methods.get(receiverName);
        if (methods) {
          for (const method of methods) addGoMember(matches, normalize(method.localName), method);
        }
        const spec = goTypeSpecNamed(context.tree.rootNode, typeName, context.source, normalize);
        if (!spec) continue;
        const body = spec.childForFieldName("type");
        for (const member of deps.findDirectLocalsWithinNode(fileMembers.direct, undefined, spec, context, normalize)) {
          // Go's indexed fields are variables without isMember. Do not admit a field of a nested struct.
          if (!member.isMember) {
            const name = deps.nameNodeForDef(context, member);
            if (!name || !goDeclaresStructField(name) || name.parent?.parent?.parent?.id !== body?.id) continue;
          }
          addGoMember(matches, normalize(member.localName), member);
        }
        for (const base of goEmbeddedMethodOwnerNames(spec, context)) {
          if (!bases.includes(base)) bases.push(base);
          if (!seen.has(base) && !next.includes(base)) next.push(base);
        }
      }
      if (peers.complete && !skippedUnreadable) {
        for (const [name, definitions] of matches) {
          const concretePair =
            definitions.length === 2 && definitions.every((def) => def.callable?.kind === "instance-method");
          if (!concretePair) continue;
          const pair = goCallableBuildTagPair(index, definitions);
          if (pair) matches.set(name, [pair[0]]);
        }
      }
      members.set(typeName, matches);
      embedded.set(typeName, bases);
    }
    level = next;
  }
  return { members, embedded, skippedUnreadable };
}

function selectGoMember(
  receiverDef: SymbolDef,
  context: ParsedFileContext,
  member: string,
  knownArgumentCount: number | undefined,
  { members, embedded, skippedUnreadable }: GoReceiverMemberTable,
): SymbolDef | undefined {
  const normalizeIdentifier = context.sup.normalizeIdentifier;
  const model: MemberModel<string, SymbolDef> = {
    ownerKey: (owner) => owner,
    members: (owner) => members.get(owner)?.get(member) ?? NO_GO_MEMBERS,
    supertypes: (owner) => embedded.get(owner) ?? [],
    name: (def) => normalizeIdentifier(def.localName),
    key: (def) => def.callable?.key ?? definitionIdentityKey(def),
    callable: (def) => def.callable,
    scope: () => "any",
    visible: () => true,
  };
  const selected = selectMember([receiverDef.localName], model, {
    name: member,
    argumentCount: knownArgumentCount ?? null,
    scope: "any",
    useFile: receiverDef.file,
    keepUniqueArityMismatch: true,
  });
  if (selected.status !== "unique") return undefined;
  // Go lets a method declared on the type hide a promoted one. An unreadable file may declare that method, so a member
  // found only through embedding is not proven; one declared on the type itself cannot have a same-named rival.
  const declaredOnType = members.get(receiverDef.localName)?.get(member)?.includes(selected.member);
  if (skippedUnreadable && !declaredOnType) return undefined;
  return selected.member;
}
