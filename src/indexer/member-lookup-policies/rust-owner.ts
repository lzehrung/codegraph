/**
 * Rust receiver members: the methods of every `impl` block whose self type is the receiver type, then the provided
 * methods of the traits those blocks implement. This module imports no navigation module: those import the policy
 * registry, so the helpers it needs arrive as `deps`.
 */
import { rustImplSelfTypeNode } from "../../graphs/symbol-graph-detailed/receiver-calls.js";
import type { LanguageSupport } from "../../languages.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { sliceText, toRange } from "../../util/ast.js";
import { bloomFilterMayContainName } from "../../util/bloom-filter.js";
import { rustFieldReadSelector, rustMacroMethodCallSelector } from "../scope-binding-policies/rust-binding.js";
import { fileIdentityKey } from "../../util/paths.js";
import { tryEnsureParsedContextForIndex } from "../parsed-cache.js";
import { candidateFilesImportingTarget } from "../reference-candidates.js";
import { selectMember, type MemberModel } from "../member-selection.js";
import { definitionIdentityKey } from "../reference-context.js";
import type { SymbolDef } from "../types.js";
import type { MemberLookupPolicy, OwnerHooks } from "./types.js";

/** A nonterminal segment in `use a::b::C`, `a::b::C`, or `use a::b::{C}`. */
function rustModulePathSegment(node: SyntaxNodeLike): boolean {
  let prefix = node;
  let parent = node.parent;
  if (parent?.type === "scoped_identifier" && parent.childForFieldName("name")?.id === node.id) {
    prefix = parent;
    parent = parent.parent;
  }
  return (
    (parent?.type === "scoped_identifier" ||
      parent?.type === "scoped_type_identifier" ||
      parent?.type === "scoped_use_list") &&
    parent.childForFieldName("path")?.id === prefix.id
  );
}

/** Importers of the module file need not reference the source file that declares `mod name;`. */
export const rustUnprovenModuleFile: NonNullable<MemberLookupPolicy["findUnprovenReferenceFile"]> = async (
  index,
  definition,
  declaration,
  context,
  hasReference,
) => {
  if (declaration.parent?.type !== "mod_item") return;
  const { normalizeIdentifier } = context.sup;
  const name = normalizeIdentifier(definition.localName);
  const mod = index.byFile.get(fileIdentityKey(definition.file));
  const moduleBinding = mod?.imports.find(
    (binding) =>
      binding.kind === "namespace" &&
      normalizeIdentifier(binding.localNS) === name &&
      normalizeIdentifier(binding.from) === name,
  );
  if (typeof moduleBinding?.resolved !== "string") return;
  const importers = candidateFilesImportingTarget(index.referenceCandidates, moduleBinding.resolved);
  if (!importers) return;
  const spellings = [name];
  for (const file of importers) {
    if (!bloomFilterMayContainName(index.bloomFilters?.get(fileIdentityKey(file)), context.sup, spellings)) continue;
    const parsed = await tryEnsureParsedContextForIndex(index, file);
    if (!parsed) return file;
    const visit = (node: SyntaxNodeLike): boolean => {
      const pathName = node.type === "identifier" || node.type === "type_identifier";
      if (
        pathName &&
        rustModulePathSegment(node) &&
        normalizeIdentifier(node.text) === name &&
        !hasReference(file, toRange(node))
      ) {
        return true;
      }
      for (const child of node.namedChildren) {
        if (visit(child)) return true;
      }
      return false;
    };
    if (visit(parsed.tree.rootNode)) return file;
  }
};

export const rustUnprovenReference: NonNullable<MemberLookupPolicy["unprovenReference"]> = (
  node,
  _reason,
  declaration,
) => {
  if (declaration.parent?.type === "mod_item") return rustModulePathSegment(node);
  const access = node.parent;
  const field = access?.type === "field_expression" && access.childForFieldName("field")?.id === node.id;
  if (!field && access?.type !== "token_tree") return false;
  const owner = declaration.parent?.parent?.parent;
  if (owner?.type !== "impl_item" && owner?.type !== "trait_item") return false;
  if (!field) return rustMacroMethodCallSelector(node);
  // The nominal type's own declaration cannot rule out methods from Deref or a separate impl.
  return !rustFieldReadSelector(node);
};

/**
 * Every Rust `impl` block whose self type is `typeName`, across inherent (`impl Circle`),
 * trait (`impl Shape for Circle`), and generic (`impl<T> Box<T>`) forms. The shared
 * self-type extraction keeps navigation and detailed-graph member ownership in agreement.
 */
function findRustImplsForType(
  root: SyntaxNodeLike,
  typeName: string,
  source: string,
  sup: LanguageSupport,
): SyntaxNodeLike[] {
  const normalized = sup.normalizeIdentifier(typeName);
  const found: SyntaxNodeLike[] = [];
  const visit = (node: SyntaxNodeLike): void => {
    if (node.type === "impl_item") {
      const selfType = rustImplSelfTypeNode(node, sup);
      if (selfType && sup.normalizeIdentifier(sliceText(selfType, source)) === normalized) found.push(node);
    }
    for (const child of node.namedChildren) visit(child);
  };
  visit(root);
  return found;
}

/** The method `member` of the Rust type `receiverDef`: an inherent method, then an implemented trait's own. */
export const selectRustReceiverMember: NonNullable<OwnerHooks["receiverMembers"]> = async (
  index,
  receiverDef,
  member,
  context,
  locals,
  _normalizeIdentifier,
  knownArgumentCount,
  deps,
) => {
  const inherent: SymbolDef[] = [];
  const implemented: SymbolDef[] = [];
  const traitMembers = new Map<string, SymbolDef[]>();
  const traitOwners: string[] = [];
  const module = index.byFile.get(fileIdentityKey(receiverDef.file));
  if (!module) return undefined;
  for (const impl of findRustImplsForType(context.tree.rootNode, receiverDef.localName, context.source, context.sup)) {
    const self = rustImplSelfTypeNode(impl, context.sup);
    const trait = impl.namedChildren.find((child) => child.type === "type_identifier" && child.id !== self?.id);
    const target = trait ? implemented : inherent;
    deps.appendDirectKeywordMembers(locals, member, impl, context, context.sup.normalizeIdentifier, undefined, target);
    if (!trait) continue;
    const traitName = sliceText(trait, context.source);
    const traitDef = deps.resolveTypeContainer(index, module, traitName, context.sup.normalizeIdentifier);
    if (!traitDef) continue;
    const ref = await deps.keywordClassRefFromDef(index, traitDef);
    if (!ref || ref.container.type !== "trait_item") continue;
    const key = definitionIdentityKey(traitDef);
    if (traitMembers.has(key)) continue;
    const matches: SymbolDef[] = [];
    deps.appendDirectKeywordMembers(
      ref.module.locals,
      member,
      ref.container,
      ref.context,
      ref.context.sup.normalizeIdentifier,
      undefined,
      matches,
    );
    traitMembers.set(key, matches);
    traitOwners.push(key);
  }
  const model: MemberModel<string, SymbolDef> = {
    ownerKey: (owner) => owner,
    members: (owner) => {
      if (owner === "inherent") return inherent;
      if (owner === "implemented") return implemented;
      return traitMembers.get(owner) ?? [];
    },
    supertypes: (owner) => {
      if (owner === "type") return ["inherent"];
      if (owner === "inherent") return ["implemented"];
      return owner === "implemented" ? traitOwners : [];
    },
    name: (def) => context.sup.normalizeIdentifier(def.localName),
    key: (def) => def.callable?.key ?? definitionIdentityKey(def),
    callable: (def) => def.callable,
    scope: () => "any",
    visible: () => true,
  };
  const selected = selectMember(["type"], model, {
    name: context.sup.normalizeIdentifier(member),
    argumentCount: knownArgumentCount ?? null,
    scope: "any",
    useFile: receiverDef.file,
    keepUniqueArityMismatch: true,
  });
  return selected.status === "unique" ? selected.member : undefined;
};
