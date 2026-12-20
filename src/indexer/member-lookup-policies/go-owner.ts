/**
 * Go receiver members: the methods a package declares on a type in any of its files, and the members of the types the
 * type embeds. This module imports no navigation module: those import the policy registry, so the helpers it needs
 * arrive as `deps`.
 */
import { unwrapNamedType } from "../../graphs/symbol-graph-detailed/receiver-calls.js";
import type { LanguageSupport } from "../../languages.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { sliceText } from "../../util/ast.js";
import { bloomFilterMayContainName } from "../../util/bloom-filter.js";
import { fileIdentityKey } from "../../util/paths.js";
import { getCompilationUnitPeers } from "../compilation-units.js";
import type { BareNameUse } from "../name-resolution-types.js";
import { getOrBuildScopeIndex } from "../navigation-local.js";
import { selectMember, type MemberModel } from "../member-selection.js";
import { okGoToResult } from "../navigation-provenance.js";
import type { ParsedFileContext } from "../parse-context.js";
import { tryEnsureParsedContextForIndex } from "../parsed-cache.js";
import { candidateFilesImportingTarget } from "../reference-candidates.js";
import { definitionIdentityKey } from "../reference-context.js";
import { referenceModuleTable } from "../reference-query-index.js";
import { goDeclaresStructField, goElidedLiteralContainer } from "../scope-binding-policies/go-binding.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import { findLocalsWithinNode, RECEIVER_HIERARCHY_DEPTH } from "../shared.js";
import { declaredNameNodes } from "../type-parameters.js";
import { SymbolKind, type GoToResult, type ModuleIndex, type ProjectIndex, type SymbolDef } from "../types.js";
import type { MemberLookupDeps, MemberLookupPolicy, OwnerHooks } from "./types.js";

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

function goFieldReferenceFileKeys(index: ProjectIndex, definition: SymbolDef, support: LanguageSupport): Set<string> {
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
  return keys;
}

const GO_FIELD_REFERENCES = {
  candidateFileKeys: goFieldReferenceFileKeys,
};

export const goFieldReferenceSyntax: NonNullable<MemberLookupPolicy["syntaxOnlyReceiverReferences"]> = (name) =>
  goDeclaresStructField(name) ? GO_FIELD_REFERENCES : undefined;

function goPackageTypeSpec(name: SyntaxNodeLike): SyntaxNodeLike | null {
  if (name.type !== "type_identifier") return null;
  const spec = name.parent;
  if (spec?.type !== "type_spec" && spec?.type !== "type_alias") return null;
  if (spec.parent?.parent?.type !== "source_file") return null;
  return spec.childForFieldName("name")?.id === name.id ? spec : null;
}

/** A same-package alias can supply the same public name in another build, not a use of this declaration. */
export const goUnprovenPackageTypeCounterpart: NonNullable<MemberLookupPolicy["unprovenDeclarationCounterpart"]> = (
  index,
  file,
  node,
  definition,
  definitionName,
) => {
  const candidate = goPackageTypeSpec(node);
  if (!candidate) return false;
  const declared = goPackageTypeSpec(definitionName);
  if (!declared || (candidate.type !== "type_alias" && declared.type !== "type_alias")) return false;
  if (fileIdentityKey(file) === fileIdentityKey(definition.file)) return false;
  // path-identity: spelling -- the reference candidate and the peer set use indexed file spellings.
  return getCompilationUnitPeers(index, definition.file).files.has(file);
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

function goMethodReceiverTypeName(methodNode: SyntaxNodeLike, source: string, sup: LanguageSupport): string | null {
  const receiver = methodNode.childForFieldName("receiver");
  if (!receiver) return null;
  const parameter =
    receiver.namedChildren.find((child) => child.type === "parameter_declaration") ?? receiver.namedChildren[0] ?? null;
  const typeNode = parameter?.childForFieldName("type") ?? null;
  if (!typeNode) return null;
  const named = unwrapNamedType(typeNode, sup);
  return named ? sliceText(named, source) : null;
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

function goMethodsNamedOnType(
  locals: readonly SymbolDef[],
  member: string,
  typeName: string,
  targetContext: ParsedFileContext,
  normalizeIdentifier: (name: string) => string,
): SymbolDef[] {
  const matches: SymbolDef[] = [];
  const visit = (node: SyntaxNodeLike): void => {
    if (node.type === "method_declaration") {
      const receiverType = goMethodReceiverTypeName(node, targetContext.source, targetContext.sup);
      const nameNode = node.childForFieldName("name");
      if (nameNode && receiverType && normalizeIdentifier(receiverType) === normalizeIdentifier(typeName)) {
        // The method's own name, never a same-named local declared in its body.
        for (const local of findLocalsWithinNode(locals, member, nameNode, normalizeIdentifier)) {
          if (!matches.includes(local)) matches.push(local);
        }
      }
      return;
    }
    for (const child of node.namedChildren) visit(child);
  };
  visit(targetContext.tree.rootNode);
  return matches;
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

/** The method or embedded member `member` of the Go type `receiverDef`, across the files of its package. */
export const selectGoReceiverMember: NonNullable<OwnerHooks["receiverMembers"]> = async (
  index,
  receiverDef,
  member,
  receiverContext,
  _locals,
  _normalizeIdentifier,
  knownArgumentCount,
  deps,
) => {
  // A function-local type cannot declare package methods, and a package type with its name is not its owner.
  const spec = goTypeDeclarationNode(receiverDef, receiverContext);
  if (spec && spec.parent?.parent?.type !== "source_file") return undefined;
  const normalizeIdentifier = receiverContext.sup.normalizeIdentifier;
  const peers = getCompilationUnitPeers(index, receiverDef.file).files;
  const files = await Promise.all([...peers].map((file) => goPackageFile(index, file)));
  const contexts = files.filter((file) => file !== null && file !== "unreadable");
  const skippedUnreadable = files.includes("unreadable");
  const members = new Map<string, SymbolDef[]>();
  const embedded = new Map<string, string[]>();
  const seen = new Set<string>();
  let level = [receiverDef.localName];
  for (let depth = 0; depth < RECEIVER_HIERARCHY_DEPTH && level.length; depth += 1) {
    const next: string[] = [];
    for (const typeName of level) {
      if (seen.has(typeName)) continue;
      seen.add(typeName);
      const matches: SymbolDef[] = [];
      const bases: string[] = [];
      for (const { module, context } of contexts) {
        const normalize = context.sup.normalizeIdentifier;
        matches.push(...goMethodsNamedOnType(module.locals, member, typeName, context, normalize));
        const spec = goTypeSpecNamed(context.tree.rootNode, typeName, context.source, normalize);
        if (!spec) continue;
        matches.push(
          ...deps
            .findDirectLocalsWithinNode(module.locals, member, spec, context, normalize)
            .filter((def) => def.isMember),
        );
        for (const base of goEmbeddedMethodOwnerNames(spec, context)) {
          if (!bases.includes(base)) bases.push(base);
          if (!seen.has(base) && !next.includes(base)) next.push(base);
        }
      }
      members.set(typeName, matches);
      embedded.set(typeName, bases);
    }
    level = next;
  }
  const model: MemberModel<string, SymbolDef> = {
    ownerKey: (owner) => owner,
    members: (owner) => members.get(owner) ?? [],
    supertypes: (owner) => embedded.get(owner) ?? [],
    name: (def) => normalizeIdentifier(def.localName),
    key: (def) => def.callable?.key ?? definitionIdentityKey(def),
    callable: (def) => def.callable,
    scope: () => "any",
    visible: () => true,
  };
  const selected = selectMember([receiverDef.localName], model, {
    name: normalizeIdentifier(member),
    argumentCount: knownArgumentCount ?? null,
    scope: "any",
    useFile: receiverDef.file,
    keepUniqueArityMismatch: true,
  });
  if (selected.status !== "unique") return undefined;
  // Go lets a method declared on the type hide a promoted one. An unreadable file may declare that method, so a member
  // found only through embedding is not proven; one declared on the type itself cannot have a same-named rival.
  const declaredOnType = members.get(receiverDef.localName)?.includes(selected.member);
  if (skippedUnreadable && !declaredOnType) return undefined;
  return selected.member;
};
