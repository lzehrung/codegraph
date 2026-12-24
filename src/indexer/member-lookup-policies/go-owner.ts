/**
 * Go receiver members: the methods a package declares on a type in any of its files, and the members of the types the
 * type embeds. This module imports no navigation module: those import the policy registry, so the helpers it needs
 * arrive as `deps`.
 */
import type { LanguageSupport } from "../../languages.js";
import { computeMemoEntryAsync, linkMemoEntry } from "../dependency-recorder.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { sliceText, toRange } from "../../util/ast.js";
import { bloomFilterMayContainName } from "../../util/bloom-filter.js";
import { fileIdentityKey } from "../../util/paths.js";
import { getCompilationUnitPeers, type CompilationUnitPeers } from "../compilation-units.js";
import {
  goBuildTagsOppose,
  goBuildTagPair,
  goMethodReceiverName,
  isGoPackageFunction,
  isGoPackageVariable,
} from "../go-build-tags.js";
import { namedImportStageFor } from "../name-import-stages/index.js";
import type { BareNameUse } from "../name-resolution-types.js";
import { definitionForBinding, getOrBuildScopeIndex } from "../navigation-local.js";
import { moduleLocalDefinitionsNamed, resolveExport } from "../navigation-resolve.js";
import { okGoToResult } from "../navigation-provenance.js";
import type { ParsedFileContext } from "../parse-context.js";
import { tryEnsureParsedContextForIndex } from "../parsed-cache.js";
import { candidateFilesImportingTarget } from "../reference-candidates.js";
import { definitionIdentityKey } from "../reference-context.js";
import { modulesInDirectory, referenceModuleTable } from "../reference-query-index.js";
import {
  goAnonymousStructFieldOwner,
  goDeclaresStructField,
  goRangeBinding,
  goPotentialLiteralFieldKey,
  goElidedLiteralContainer,
} from "../scope-binding-policies/go-binding.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import { RECEIVER_HIERARCHY_DEPTH } from "../shared.js";
import { declaredNameNodes } from "../type-parameters.js";
import {
  SymbolKind,
  type GoToResult,
  type ModuleIndex,
  type ProjectIndex,
  type Reference,
  type SymbolDef,
} from "../types.js";
import type { AccessTraversalRules, MemberLookupDeps, MemberLookupPolicy, OwnerHooks } from "./types.js";
import { acceptsGoNominalReceiver, goNominalReceiverType, goValueMemberBody, goWrittenType } from "./go-receiver.js";
import { GO_STANDARD_INTERFACE_METHODS } from "./go-standard-interfaces.js";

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
  // The predeclared error interface requires no import and has no indexed declaration.
  if (name === "Error" && target.callable?.arity?.maxArgs === 0) return IMPLICIT_SATISFACTION;
  // Unexported methods of the same spelling in different packages are different Go names. Exported methods can satisfy
  // an interface even when it and the concrete type are brought together by a third package.
  const exported = parsed.sup.exportedNamePattern?.test(name);
  if (exported && GO_STANDARD_INTERFACE_METHODS.has(name)) return IMPLICIT_SATISFACTION;
  const peers = exported ? undefined : getCompilationUnitPeers(index, target.file).files;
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
    if (!bloomFilterMayContainName(index.bloomFilters?.get(key), support, spellings)) continue;
    const context = await tryEnsureParsedContextForIndex(index, module.file);
    if (!context) continue;
    const exposure = goImportedStructTypeExposure(module, context, peers, owner.text);
    if (!exposure) continue;
    const unprovenFile =
      exposure === "embedded"
        ? goUncheckedPromotionFile(index, module.file, support, member)
        : goUncheckedIndirectFieldFile(
            index,
            module.file,
            support,
            member,
            keys,
            exposure === "forwarded" ? undefined : exposure,
          );
    if (unprovenFile) return unprovenFile;
  }
}

const GO_FIELD_REFERENCES = {
  candidates: goFieldReferenceCandidates,
};

async function goEmbeddedReferenceCandidates(
  index: ProjectIndex,
  definition: SymbolDef,
  aliasUnproven: boolean,
  support: LanguageSupport,
  references: readonly Reference[],
) {
  const keys = new Set<string>();
  const spellings = [definition.localName];
  const add = (file: string): void => {
    const key = fileIdentityKey(file);
    if (bloomFilterMayContainName(index.bloomFilters?.get(key), support, spellings)) keys.add(key);
  };
  const exported = support.exportedNamePattern?.test(definition.localName);
  const importers = (file: string) => candidateFilesImportingTarget(index.referenceCandidates, file) ?? [];
  for (const file of getCompilationUnitPeers(index, definition.file).files) {
    add(file);
    if (exported) for (const importer of importers(file)) add(importer);
  }
  const embedders = new Set<readonly ModuleIndex[]>();
  const consumers = new Set<readonly ModuleIndex[]>();
  let unreadable: string | undefined;
  if (exported) {
    // Only a proven type reference in an embedded field can expose that field to another package.
    for (const { file, range } of references) {
      const start = range.start.index;
      if (start === undefined || !keys.has(fileIdentityKey(file))) continue;
      const peers = modulesInDirectory(index, file);
      if (embedders.has(peers)) continue;
      const context = await tryEnsureParsedContextForIndex(index, file);
      if (!context) {
        unreadable ??= file;
        continue;
      }
      if (!goEmbeddedFieldType(context.tree.rootNode.descendantForIndex(start, start))) continue;
      embedders.add(peers);
      for (const peer of peers) {
        add(peer.file);
        for (const importer of importers(peer.file)) consumers.add(modulesInDirectory(index, importer));
      }
    }
    for (const peers of consumers) for (const peer of peers) add(peer.file);
  }
  return {
    keys,
    findUnprovenFile() {
      // Forwarding aliases are not package exports, so extra selector sites cannot prove a complete set.
      if (aliasUnproven) return definition.file;
      if (unreadable) return unreadable;
      // A consumer can pass the wrapper on; a more distant importer is not a proven candidate set.
      for (const peers of consumers) {
        for (const peer of peers) {
          for (const importer of importers(peer.file)) {
            const next = modulesInDirectory(index, importer);
            if (embedders.has(next) || consumers.has(next)) continue;
            if (bloomFilterMayContainName(index.bloomFilters?.get(fileIdentityKey(importer)), support, spellings)) {
              return importer;
            }
          }
        }
      }
    },
  };
}

function goSelectorCanNameEmbeddedType(node: SyntaxNodeLike, notCallable: boolean): boolean {
  const selector = node.parent;
  if (selector?.type !== "selector_expression") return false;
  if (!notCallable) return true;
  const call = selector.parent;
  if (call?.type !== "call_expression") return true;
  return call.childForFieldName("function")?.id !== selector.id;
}

export const goReceiverReferenceSyntax: NonNullable<MemberLookupPolicy["receiverReferenceSyntax"]> = (name) => {
  if (goDeclaresStructField(name)) return GO_FIELD_REFERENCES;
  const spec = goPackageTypeSpec(name);
  if (!spec) return;
  const body = spec.childForFieldName("type");
  const notCallable = body?.type === "struct_type" || body?.type === "interface_type";
  const forwardingAlias = spec.type === "type_alias" && !!body && !!goEmbeddedNominalType(body);
  return {
    additionalSites: {
      includes(node) {
        if (node.type !== "field_identifier") return goPotentialLiteralFieldKey(node);
        return goSelectorCanNameEmbeddedType(node, notCallable);
      },
    },
    candidates(index, definition, _name, support, references, counterpart) {
      return goEmbeddedReferenceCandidates(index, definition, forwardingAlias && !counterpart, support, references);
    },
  };
};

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
    // Forwarding aliases bind in the file's scope even when they are not in the package export table.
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

async function goNominalOwner(site: GoTypeSite, type: SyntaxNodeLike): Promise<GoOwner | null> {
  // An embedded pointer spells the star on the field, not on its type node.
  let pointer = type.parent?.type === "field_declaration" && type.parent.child(0)?.type === "*";
  for (let depth = 0; depth < RECEIVER_HIERARCHY_DEPTH; depth++) {
    const nominal = goNominalReceiverType(type, true);
    if (!nominal || (pointer && nominal.pointer)) return null;
    pointer ||= !!nominal.pointer;
    const owner = await goNamedOwner(site, nominal);
    if (!owner) return null;
    const body = owner.declaration.childForFieldName("type");
    if (!body) return null;
    if (owner.declaration.type === "type_spec")
      return acceptsGoNominalReceiver(owner.declaration, pointer) ? owner : null;
    site = owner.site;
    type = body;
  }
  return null;
}

export async function resolveGoWrittenType(
  index: ProjectIndex,
  mod: ModuleIndex,
  parsed: ParsedFileContext,
  type: SyntaxNodeLike,
): Promise<SymbolDef | null> {
  const { file } = mod;
  const range = goRangeBinding(type);
  if (range) {
    const collection = range.childForFieldName("right");
    if (collection?.type !== "identifier") return null;
    const scope = getOrBuildScopeIndex(index, file, parsed.source, parsed.sup, mod, parsed.tree);
    const binding = findClosestScopeBinding(scope, collection.text, collection, parsed.sup);
    const declared = binding?.node && goWrittenType(binding.node);
    if (!declared) return null;
    const first = range.childForFieldName("left")?.namedChildren.find((child) => child.type !== "comment");
    const slot = goCollectionSlot(declared, first?.id === type.id);
    return slot
      ? ((await goNominalOwner({ index, file, mod, parsed, scopeIndex: scope }, slot))?.definition ?? null)
      : null;
  }
  return (await goNominalOwner({ index, file, mod, parsed }, type))?.definition ?? null;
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

function* goEmbeddedStructTypes(typeNode: SyntaxNodeLike): IterableIterator<SyntaxNodeLike> {
  const list = typeNode.namedChildren.find((child) => child.type === "field_declaration_list");
  if (!list) return;
  for (const field of list.namedChildren) {
    if (field.type !== "field_declaration" || field.childForFieldName("name")) continue;
    const type = field.childForFieldName("type");
    if (type) yield type;
  }
}

function goImportedStructTypeExposure(
  module: ModuleIndex,
  context: ParsedFileContext,
  declaringPackage: ReadonlySet<string>,
  typeName: string,
): "embedded" | "forwarded" | readonly string[] | undefined {
  const normalize = context.sup.normalizeIdentifier;
  const name = normalize(typeName);
  const importsType = (written: SyntaxNodeLike | null): boolean => {
    const type =
      written?.type === "pointer_type" ? written.namedChildren.find((node) => node.type !== "comment") : written;
    const head = type?.type === "generic_type" ? type.childForFieldName("type") : type;
    const qualified = head?.type === "qualified_type";
    const spelling = qualified ? head.childForFieldName("name") : head;
    if (spelling?.type !== "type_identifier" || normalize(spelling.text) !== name) return false;
    const qualifier = qualified ? head.childForFieldName("package") : null;
    const namespace = qualifier && normalize(qualifier.text);
    return module.imports.some(
      (binding) =>
        typeof binding.resolved === "string" &&
        declaringPackage.has(binding.resolved) &&
        (qualified
          ? binding.kind === "namespace" && normalize(binding.localNS) === namespace
          : binding.kind === "star"),
    );
  };
  let namedFields: string[] | undefined;
  for (const declaration of context.tree.rootNode.namedChildren) {
    const result = declaration.childForFieldName("result");
    if (
      importsType(result) ||
      (result?.type === "parameter_list" &&
        result.namedChildren.some((entry) => importsType(entry.childForFieldName("type"))))
    )
      return "forwarded";
    if (declaration.type === "var_declaration") {
      const specs = declaration.namedChildren.find((entry) => entry.type === "var_spec_list") ?? declaration;
      if (specs.namedChildren.some((spec) => importsType(spec.childForFieldName("type")))) return "forwarded";
    }
    if (declaration.type !== "type_declaration") continue;
    for (const spec of declaration.namedChildren) {
      const body = spec.childForFieldName("type");
      if (importsType(body)) return "forwarded";
      if (body?.type !== "struct_type") continue;
      const fields = body.namedChildren.find((child) => child.type === "field_declaration_list");
      for (const field of fields?.namedChildren ?? []) {
        if (field.type !== "field_declaration" || !importsType(field.childForFieldName("type"))) continue;
        if (!field.childForFieldName("name")) return "embedded";
        for (const fieldName of field.namedChildren) {
          if (fieldName.type === "field_identifier") (namedFields ??= []).push(fieldName.text);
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

/** A written exposure can carry the type through other packages without promoting its members. */
function goUncheckedIndirectFieldFile(
  index: ProjectIndex,
  exposingFile: string,
  support: LanguageSupport,
  member: readonly string[],
  checkedKeys: ReadonlySet<string>,
  exposure?: readonly string[],
): string | undefined {
  for (const key of goImportingPackageKeys(index, exposingFile)) {
    if (checkedKeys.has(key)) continue;
    const bloom = index.bloomFilters?.get(key);
    if (exposure && !bloomFilterMayContainName(bloom, support, exposure)) continue;
    // path-identity: file-key -- The package walk yields file identity keys.
    if (bloomFilterMayContainName(bloom, support, member)) return index.byFile.get(key)?.file;
  }
}

/** Walk package peers and their importers, including paths through intermediate packages. */
function* goImportingPackageKeys(index: ProjectIndex, root: string): IterableIterator<string> {
  const pending = [root];
  const visited = new Set<string>();
  for (const file of pending) {
    for (const peer of getCompilationUnitPeers(index, file).files) {
      const key = fileIdentityKey(peer);
      if (visited.has(key)) continue;
      visited.add(key);
      yield key;
      for (const importer of candidateFilesImportingTarget(index.referenceCandidates, peer) ?? []) {
        if (!visited.has(fileIdentityKey(importer))) pending.push(importer);
      }
    }
  }
}

/** An interface element embeds a single named type, not a union or approximation. */
function* goEmbeddedTypes(body: SyntaxNodeLike): IterableIterator<SyntaxNodeLike> {
  if (body.type === "struct_type") yield* goEmbeddedStructTypes(body);
  if (body.type !== "interface_type") return;
  for (const element of body.namedChildren) {
    if (element.type !== "type_elem") continue;
    const base = element.child(0);
    if (base && !element.child(1) && base.type === "type_identifier") yield base;
  }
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
  members: GoMemberNames;
  body: SyntaxNodeLike;
  site: GoTypeSite;
  incomplete: boolean;
};
type GoReceiverMemberMemos = {
  tables: Map<string, Promise<GoReceiverMemberTable | null>>;
  selections: Map<string, Promise<SymbolDef | undefined>>;
};
const goReceiverMemberMemos = new WeakMap<ProjectIndex, GoReceiverMemberMemos>();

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

function goEmbeddedFieldType(name: SyntaxNodeLike): SyntaxNodeLike | null {
  if (name.type !== "type_identifier") return null;
  let type: SyntaxNodeLike = name;
  if (type.parent?.type === "qualified_type") type = type.parent;
  if (type.parent?.type === "generic_type") type = type.parent;
  if (type.parent?.type === "pointer_type") type = type.parent;
  const field = type.parent;
  if (field?.type !== "field_declaration" || field.childForFieldName("name")) return null;
  return field.childForFieldName("type") ?? type;
}

// Android, iOS and illumos are not independent tags (they imply linux, darwin and solaris).
const GOOS = /^(aix|darwin|dragonfly|freebsd|js|linux|netbsd|openbsd|plan9|solaris|wasip1|windows)$/u;
function goRenameTagsOppose(left = "", right = ""): boolean {
  return left !== right && (goBuildTagsOppose(left, right) || (GOOS.test(left) && GOOS.test(right)));
}

function* goRenameMatches({ index, file, mod, parsed }: GoTypeSite, body: SyntaxNodeLike, key: string, tag?: string) {
  const normalize = parsed.sup.normalizeIdentifier;
  const list = body.namedChildren.find((child) => child.type === "field_declaration_list");
  for (const field of list?.namedChildren ?? []) {
    if (field.type !== "field_declaration") continue;
    const type = !field.childForFieldName("name") && field.childForFieldName("type");
    const embedded = type && goEmbeddedNominalType(type)?.name;
    if (embedded && normalize(embedded.text) === key) yield { file, range: toRange(embedded) };
    for (const child of field.namedChildren)
      if (child.type === "field_identifier" && normalize(child.text) === key) yield { file, range: toRange(child) };
  }
  const name = body.parent?.childForFieldName("name");
  if (!name || goPackageTypeSpec(name)?.type !== "type_spec") return;
  const owner = normalize(name.text);
  for (const peer of getCompilationUnitPeers(index, file).files) {
    const module = index.byFile.get(fileIdentityKey(peer));
    if (!module || goRenameTagsOppose(mod.goBuildTag, module.goBuildTag)) continue;
    if (goRenameTagsOppose(tag, module.goBuildTag)) continue;
    for (const method of goFileMembers(module.locals, normalize).methods.get(owner) ?? [])
      if (normalize(method.localName) === key) yield method;
  }
}

/** An embedded field's written type head is also its declaration in the struct's member namespace. */
export const goRenameMemberCollisions: NonNullable<MemberLookupPolicy["renameMemberCollisions"]> = async function* (
  index,
  target,
  newName,
  references,
) {
  const renamesType = target.kind === SymbolKind.TypeAlias;
  const renamesMethod = target.callable?.kind === "instance-method";
  if (!renamesType && !renamesMethod && target.kind !== SymbolKind.Variable) return;
  for (const { file, range } of renamesType ? references : [target]) {
    const start = range.start.index;
    const mod = index.byFile.get(fileIdentityKey(file));
    const parsed = mod && start !== undefined && (await tryEnsureParsedContextForIndex(index, file));
    if (!mod || !parsed || start === undefined) continue;
    const name = parsed.tree.rootNode.descendantForIndex(start, start);
    const key = parsed.sup.normalizeIdentifier(newName);
    if (key === parsed.sup.normalizeIdentifier(target.localName)) return;
    const site = { index, file, mod, parsed };
    if (renamesMethod) {
      const receiver = name.parent && goMethodReceiverName(name.parent);
      const owner = receiver && (await goNamedOwner(site, { name: receiver }));
      const body = owner && owner.declaration.childForFieldName("type");
      if (owner && body) yield* goRenameMatches(owner.site, body, key, mod.goBuildTag);
      continue;
    }
    const type = renamesType ? goEmbeddedFieldType(name) : name;
    if (!type || (!renamesType && !goDeclaresStructField(name))) continue;
    const field = type.parent;
    const body = (field?.type === "pointer_type" ? field.parent : field)?.parent?.parent;
    if (body?.type === "struct_type") yield* goRenameMatches(site, body, key);
  }
};

/** The synthetic field is useful as a written receiver but is not itself a public symbol. */
export const goReceiverMemberTarget: NonNullable<OwnerHooks["receiverMemberTarget"]> = (index, member, parsed) => {
  if (member.kind !== SymbolKind.Variable || member.isMember) return;
  const start = member.range.start.index;
  if (start === undefined) return;
  const type = goEmbeddedFieldType(parsed.tree.rootNode.descendantForIndex(start, start));
  const nominal = type && goEmbeddedNominalType(type);
  if (!nominal) return;
  const mod = index.byFile.get(fileIdentityKey(member.file));
  return mod ? goEmbeddedTypeTarget({ index, file: member.file, mod, parsed }, nominal) : null;
};

/** The method or embedded member `member` of the Go type `receiverDef`, across the files of its package. */
export const selectGoReceiverMember: NonNullable<OwnerHooks["receiverMembers"]> = (
  index,
  receiverDef,
  member,
  receiverContext,
  _locals,
  _normalizeIdentifier,
  _knownArgumentCount,
  deps,
) => {
  if (receiverDef.kind === SymbolKind.Variable) {
    const name = deps.nameNodeForDef(receiverContext, receiverDef);
    const body = name && goValueMemberBody(name);
    const mod = body && index.byFile.get(fileIdentityKey(receiverDef.file));
    if (!body || !mod) return;
    const { source, sup, tree } = receiverContext;
    return selectGoAnonymousBodyMember(body, body, member, mod.file, sup, () =>
      getOrBuildScopeIndex(index, mod.file, source, sup, mod, tree),
    );
  }
  let memo = goReceiverMemberMemos.get(index);
  if (!memo) {
    memo = { tables: new Map(), selections: new Map() };
    goReceiverMemberMemos.set(index, memo);
  }
  const owner = definitionIdentityKey(receiverDef);
  const selectedName = receiverContext.sup.normalizeIdentifier(member);
  const key = `${owner}\0${selectedName}`;
  const selections = memo.selections;
  const hit = selections.get(key);
  if (hit) {
    linkMemoEntry(index, selections, key);
    return hit;
  }
  const selected = computeMemoEntryAsync(index, selections, key, async () => {
    try {
      return await selectGoMember(index, memo.tables, receiverDef, receiverContext, selectedName, deps);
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
  // Only a package-level type can own package methods.
  const spec = goTypeDeclarationNode(receiverDef, receiverContext);
  if (spec?.type !== "type_spec" || spec.parent?.parent?.type !== "source_file") return null;
  const body = spec.childForFieldName("type");
  const module = index.byFile.get(fileIdentityKey(receiverDef.file));
  if (!module || !body) return null;
  const normalize = receiverContext.sup.normalizeIdentifier;
  const receiverName = normalize(receiverDef.localName);
  const peers = getCompilationUnitPeers(index, receiverDef.file);
  const files = await Promise.all([...peers.files].map((file) => goPackageFile(index, file)));
  let incomplete = !peers.complete || files.includes("unreadable");
  const members: GoMemberNames = new Map();
  for (const peer of files) {
    if (!peer || peer === "unreadable") continue;
    const facts = goFileMembers(peer.module.locals, normalize);
    const methods = facts.methods.get(receiverName);
    if (methods) for (const method of methods) addGoMember(members, normalize(method.localName), method);
    if (peer.module !== module) {
      if (
        module.goBuildTag &&
        goTypeSpecNamed(peer.context.tree.rootNode, receiverName, peer.context.source, normalize)
      )
        incomplete = true;
      continue;
    }
    for (const member of deps.findDirectLocalsWithinNode(facts.direct, undefined, spec, peer.context, normalize)) {
      // Do not admit fields of a nested struct.
      const name = deps.nameNodeForDef(peer.context, member);
      if (!name || (!member.isMember && name.parent?.parent?.parent?.id !== body.id)) continue;
      addGoMember(members, normalize(member.localName), member);
    }
  }
  if (peers.complete && !files.includes("unreadable")) {
    for (const [name, definitions] of members) {
      if (definitions.length !== 2 || !definitions.every((def) => def.callable?.kind === "instance-method")) continue;
      const pair = goBuildTagPair(index, definitions);
      if (pair) members.set(name, [pair[0]]);
    }
  }
  // An embedded field's declaration is its type token; it has no separate name in the grammar.
  if (body.type === "struct_type") {
    for (const embedded of goEmbeddedStructTypes(body)) {
      const name = goEmbeddedNominalType(embedded)?.name;
      if (!name) continue;
      addGoMember(members, normalize(name.text), {
        file: module.file,
        localName: name.text,
        kind: SymbolKind.Variable,
        range: toRange(name),
      });
    }
  }
  return { members, body, site: { index, mod: module, file: module.file, parsed: receiverContext }, incomplete };
}

async function selectGoMember(
  index: ProjectIndex,
  memo: GoReceiverMemberMemos["tables"],
  def: SymbolDef,
  parsed: ParsedFileContext,
  member: string,
  deps: MemberLookupDeps,
): Promise<SymbolDef | undefined> {
  type Route = { def: SymbolDef; parsed: ParsedFileContext; repeated?: true };
  let level = new Map<string, Route>([[definitionIdentityKey(def), { def, parsed }]]);
  const shallower = new Set<string>();
  for (let depth = 0; depth < RECEIVER_HIERARCHY_DEPTH && level.size; depth++) {
    let selected: SymbolDef | undefined;
    const tables: Array<{ table: GoReceiverMemberTable; route: Route }> = [];
    for (const [key, route] of level) {
      shallower.add(key);
      const table = await goReceiverTable(index, memo, key, route.def, route.parsed, deps);
      if (!table || (depth && table.incomplete)) return;
      const matches = table.members.get(member);
      if (matches?.length) {
        if (selected || matches.length !== 1 || route.repeated) return;
        selected = matches[0];
      }
      tables.push({ table, route });
    }
    if (selected) return selected;
    const next = new Map<string, Route>();
    for (const { table, route } of tables) {
      if (table.incomplete) return;
      for (const type of goEmbeddedTypes(table.body)) {
        const base = await goNominalOwner(table.site, type);
        if (!base) return;
        const def = base.definition;
        const key = definitionIdentityKey(def);
        if (shallower.has(key)) continue;
        const previous = next.get(key);
        if (previous) previous.repeated = true;
        else next.set(key, { def, parsed: base.site.parsed, ...(route.repeated ? { repeated: true } : {}) });
      }
    }
    level = next;
  }
}
