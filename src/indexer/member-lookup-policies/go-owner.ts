/**
 * Go receiver members: the methods a package declares on a type in any of its files, and the members of the types the
 * type embeds. This module imports no navigation module: those import the policy registry, so the helpers it needs
 * arrive as `deps`.
 */
import type { LanguageSupport } from "../../languages.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { sliceText } from "../../util/ast.js";
import { bloomFilterMayContainName } from "../../util/bloom-filter.js";
import { fileIdentityKey } from "../../util/paths.js";
import { getCompilationUnitPeers, type CompilationUnitPeers } from "../compilation-units.js";
import { goBuildTagsOppose, goBuildTagPair, isGoPackageFunction, isGoPackageVariable } from "../go-build-tags.js";
import { namedImportStageFor } from "../name-import-stages/index.js";
import type { BareNameUse } from "../name-resolution-types.js";
import { definitionForBinding, getOrBuildScopeIndex } from "../navigation-local.js";
import { moduleLocalDefinitionsNamed, resolveExport } from "../navigation-resolve.js";
import { okGoToResult } from "../navigation-provenance.js";
import type { ParsedFileContext } from "../parse-context.js";
import { tryEnsureParsedContextForIndex } from "../parsed-cache.js";
import { goDeclaresStructField, goElidedLiteralContainer } from "../scope-binding-policies/go-binding.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import { RECEIVER_HIERARCHY_DEPTH } from "../shared.js";
import { declaredNameNodes } from "../type-parameters.js";
import { SymbolKind, type GoToResult, type ModuleIndex, type ProjectIndex, type SymbolDef } from "../types.js";
import type { MemberLookupDeps, MemberLookupPolicy } from "./types.js";
import { goNominalReceiverType } from "./go-receiver.js";

function goPackageTypeSpec(name: SyntaxNodeLike): SyntaxNodeLike | null {
  if (name.type !== "type_identifier") return null;
  const spec = name.parent;
  if (spec?.type !== "type_spec" && spec?.type !== "type_alias") return null;
  if (spec.parent?.parent?.type !== "source_file") return null;
  return spec.childForFieldName("name")?.id === name.id ? spec : null;
}

/** The package owns free functions; a concrete Go method belongs to its named receiver instead. */
function goCallableOwner(definition: SymbolDef): string | undefined {
  if (isGoPackageFunction(definition)) return "";
  if (definition.callable?.kind === "instance-method" && definition.callable.owner) return definition.callable.owner;
}

/**
 * Two files can declare one package variable or constant only when a build constraint picks one of them. The uses then
 * belong to both, so the uses of one declaration are never complete.
 */
function goVariableCounterpart(index: ProjectIndex, definition: SymbolDef): { unprovenFile: string } | undefined {
  if (!isGoPackageVariable(definition)) return;
  const ownKey = fileIdentityKey(definition.file);
  for (const file of getCompilationUnitPeers(index, definition.file).files) {
    if (fileIdentityKey(file) === ownKey) continue;
    if (moduleLocalDefinitionsNamed(index, file, definition.localName).some(isGoPackageVariable)) {
      return { unprovenFile: file };
    }
  }
}

function goCallableCounterpart(
  index: ProjectIndex,
  definition: SymbolDef,
  normalize: LanguageSupport["normalizeIdentifier"],
  knownPeers?: CompilationUnitPeers,
): { definition?: SymbolDef; unprovenFile?: string } | undefined {
  const declaringOwner = goCallableOwner(definition);
  if (declaringOwner === undefined) return goVariableCounterpart(index, definition);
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
  if (!peers.complete || unreadable || !goBuildTagPair(index, [definition, other])) {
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
    const pair = goBuildTagPair(index, [definition, counterpart]);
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

type GoOwner = { definition: SymbolDef; site: GoTypeSite; declaration: SyntaxNodeLike };

async function goTypeOwner(site: GoTypeSite, definition: SymbolDef): Promise<GoOwner | null> {
  if (definition.kind !== SymbolKind.TypeAlias || definition.typeParameter) return null;
  const key = fileIdentityKey(definition.file);
  if (fileIdentityKey(site.file) !== key) {
    const mod = site.index.byFile.get(key);
    const parsed = mod && (await tryEnsureParsedContextForIndex(site.index, mod.file));
    if (!mod || !parsed) return null;
    site = { index: site.index, file: mod.file, mod, parsed };
  }
  const declaration = goTypeDeclarationNode(definition, site.parsed);
  return declaration ? { definition, site, declaration } : null;
}

/** Nominal aliases are readable from package syntax even when not indexed as exports. */
async function goUnindexedAlias(site: GoTypeSite, file: string, name: SyntaxNodeLike): Promise<SymbolDef | null> {
  const { index, parsed } = site;
  const peers = getCompilationUnitPeers(index, file);
  if (!peers.complete) return null;
  let alias: SymbolDef | null = null;
  for (const peer of peers.files) {
    const key = fileIdentityKey(peer);
    if (!bloomFilterMayContainName(index.bloomFilters?.get(key), parsed.sup, [name.text])) continue;
    const source = await goPackageFile(index, peer);
    if (!source || source === "unreadable") return null;
    const scope = getOrBuildScopeIndex(
      index,
      peer,
      source.context.source,
      source.context.sup,
      source.module,
      source.context.tree,
    );
    const candidates = scope.bindings.get(parsed.sup.normalizeIdentifier(name.text));
    for (const binding of candidates ?? []) {
      const spec = binding.node && goPackageTypeSpec(binding.node);
      if (!spec || !binding.def) continue;
      if (spec.type !== "type_alias" || alias) return null;
      alias = { file: peer, localName: binding.name, kind: SymbolKind.TypeAlias, range: binding.def };
    }
  }
  return alias;
}

async function goNamedOwner(
  site: GoTypeSite,
  { name, qualifier }: NonNullable<ReturnType<typeof goNominalReceiverType>>,
): Promise<GoOwner | null> {
  const { index, file, mod, parsed } = site;
  const scope = site.scopeIndex ?? getOrBuildScopeIndex(index, file, parsed.source, parsed.sup, mod, parsed.tree);
  const spelling = qualifier ?? name;
  const binding = findClosestScopeBinding(scope, spelling.text, spelling, parsed.sup);
  let def: SymbolDef | null;
  if (qualifier) {
    const imported = binding?.import;
    if (imported?.kind !== "namespace" || typeof imported.resolved !== "string") return null;
    if (!parsed.sup.exportedNamePattern?.test(name.text)) return null;
    const selected = resolveExport(index, imported.resolved, name.text, { allowLocalFallback: false });
    def = selected?.kind === "resolved" ? selected.def : await goUnindexedAlias(site, imported.resolved, name);
  } else if (binding && !binding.import) {
    def = definitionForBinding(binding, file, name, parsed.sup);
  } else {
    const selected = namedImportStageFor(parsed.sup.id)(
      index,
      mod,
      file,
      parsed.sup,
      name.text,
      undefined,
      name.startIndex,
    );
    def = selected?.status === "ok" ? selected.definition : await goUnindexedAlias(site, file, name);
  }
  return def && goTypeOwner(site, def);
}

/** Field names use the spelling of the generic head, without proving an instantiated receiver. */
function goEmbeddedNominalType(type: SyntaxNodeLike) {
  let head: SyntaxNodeLike | undefined = type;
  if (head.type === "pointer_type") head = head.namedChildren.find((child) => child.type !== "comment");
  if (head?.type === "generic_type") head = head.childForFieldName("type") ?? undefined;
  return head ? goNominalReceiverType(head) : null;
}

/** An implicit field's editable name belongs to the type or alias it spells, not to its underlying type. */
async function goEmbeddedTypeTarget(
  site: GoTypeSite,
  nominal: NonNullable<ReturnType<typeof goEmbeddedNominalType>>,
): Promise<SymbolDef | null> {
  const owner = await goNamedOwner(site, nominal);
  if (!owner) return null;
  const { definition } = owner;
  const candidates = moduleLocalDefinitionsNamed(site.index, owner.site.file, definition.localName);
  return candidates.find((candidate) => candidate.range.start.index === definition.range.start.index) ?? null;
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
    const embedded = goEmbeddedNominalType(type);
    if (!embedded || normalize(embedded.name.text) !== key) continue;
    const target = await goEmbeddedTypeTarget(owner.site, embedded);
    return target ? okGoToResult(index, target, { resolution: "member-access", confidence: "high" }) : unproven;
  }
  return canBePromoted ? { status: "not_found", reason: GO_LITERAL_FIELD_UNINDEXED } : noField;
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
