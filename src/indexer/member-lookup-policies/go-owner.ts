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
import { selectMember, type MemberModel } from "../member-selection.js";
import type { ParsedFileContext } from "../parse-context.js";
import { tryEnsureParsedContextForIndex } from "../parsed-cache.js";
import { candidateFilesImportingTarget } from "../reference-candidates.js";
import { definitionIdentityKey } from "../reference-context.js";
import { referenceModuleTable } from "../reference-query-index.js";
import { goDeclaresStructField, goPotentialLiteralFieldKey } from "../scope-binding-policies/go-binding.js";
import { findLocalsWithinNode, RECEIVER_HIERARCHY_DEPTH } from "../shared.js";
import { SymbolKind, type ModuleIndex, type ProjectIndex, type SymbolDef } from "../types.js";
import type { MemberLookupPolicy, OwnerHooks } from "./types.js";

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
  unprovenUse: goPotentialLiteralFieldKey,
};

export const goFieldReferenceSyntax: NonNullable<MemberLookupPolicy["syntaxOnlyReceiverReferences"]> = (name) =>
  goDeclaresStructField(name) ? GO_FIELD_REFERENCES : undefined;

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
  let found: SyntaxNodeLike | null = null;
  const visit = (node: SyntaxNodeLike): boolean => {
    if (node.type === "type_spec") {
      const name = node.childForFieldName("name");
      if (name && normalizeIdentifier(sliceText(name, source)) === normalized) {
        found = node;
        return false;
      }
    }
    for (const child of node.namedChildren) {
      if (!visit(child)) return false;
    }
    return true;
  };
  visit(root);
  return found;
}

/** The names of the types that the Go type `typeName`, declared in `targetContext`, embeds as nameless fields. */
export function goEmbeddedTypeNames(
  typeName: string,
  targetContext: ParsedFileContext,
  normalizeIdentifier: (name: string) => string,
): string[] {
  const spec = goTypeSpecNamed(targetContext.tree.rootNode, typeName, targetContext.source, normalizeIdentifier);
  if (!spec) return [];
  const typeNode = spec.childForFieldName("type");
  return typeNode?.type === "struct_type" ? goEmbeddedStructNames(typeNode, targetContext) : [];
}

function goEmbeddedStructNames(typeNode: SyntaxNodeLike, targetContext: ParsedFileContext): string[] {
  const names: string[] = [];
  const visit = (node: SyntaxNodeLike): void => {
    if (node.type === "field_declaration") {
      if (node.childForFieldName("name")) return;
      const fieldType = node.childForFieldName("type");
      const named = fieldType ? unwrapNamedType(fieldType, targetContext.sup) : null;
      if (named) names.push(sliceText(named, targetContext.source));
      return;
    }
    for (const child of node.namedChildren) visit(child);
  };
  visit(typeNode);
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

/** Why a member of the Go type `receiverDef` cannot be ruled out: a file of its package has no syntax tree. */
export async function goUnreadableReceiverPackage(
  index: ProjectIndex,
  receiverDef: SymbolDef,
): Promise<string | undefined> {
  const peers = getCompilationUnitPeers(index, receiverDef.file).files;
  const files = await Promise.all([...peers].map((file) => goPackageFile(index, file)));
  return files.includes("unreadable") ? UNREADABLE_PACKAGE_REASON : undefined;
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
