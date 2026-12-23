/**
 * Rust receiver members: the methods of every `impl` block in the receiver type's own file, then the provided methods
 * of the traits those blocks implement. This module imports no navigation module: those import the policy registry,
 * so the helpers it needs arrive as `deps`.
 */
import {
  getMemberAccessParts,
  rustTokenTreeHoldsExpressions,
  rustTokenTreeNameFollowsSeparator,
} from "../../util/member-access.js";
import { AMBIGUOUS_RECEIVER_MEMBER_REASON } from "../ambiguous-resolution.js";
import { okGoToResult } from "../navigation-provenance.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { isCommentNode, toRange } from "../../util/ast.js";
import { bloomFilterMayContainName } from "../../util/bloom-filter.js";
import {
  rustFieldReadSelector,
  rustMacroFieldSelector,
  rustMacroMethodCallSelector,
} from "../scope-binding-policies/rust-binding.js";
import { rustStructFieldOwner } from "../scope-binding-policies/rust-pattern-syntax.js";
import {
  rustConstructionType,
  rustFileImpls,
  rustImplTarget,
  rustTraitVisible,
  rustWrittenTypeOwner,
} from "./rust-receiver.js";
import { fileIdentityKey } from "../../util/paths.js";
import { tryEnsureParsedContextForIndex } from "../parsed-cache.js";
import { candidateFilesImportingTarget } from "../reference-candidates.js";
import { definitionIdentityKey } from "../reference-context.js";
import { SymbolKind, type ModuleIndex, type SymbolDef } from "../types.js";
import type { ParsedFileContext } from "../parse-context.js";
import type { MemberLookupPolicy, ReceiverAccessContext, ReceiverHooks } from "./types.js";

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

function rustConditionalMacro(node: SyntaxNodeLike): boolean {
  for (let sibling = node.previousNamedSibling; sibling; sibling = sibling.previousNamedSibling) {
    if (isCommentNode(sibling)) continue;
    if (sibling.type !== "attribute_item") break;
    const name = sibling.namedChildren[0]?.namedChildren[0]?.text;
    if (name === "cfg" || name === "cfg_attr") return true;
  }
  return false;
}

/** Renaming just one conditional declaration can leave another configuration broken. */
export const rustMacroFamilyUnproven: NonNullable<MemberLookupPolicy["referenceFamilyUnproven"]> = (
  declaration,
  _module,
  { sup },
) => {
  const macro = declaration.parent;
  if (macro?.type !== "macro_definition" || !macro.parent) return false;
  const name = sup.normalizeIdentifier(declaration.text);
  const conditional = rustConditionalMacro(macro);
  return macro.parent.namedChildren.some((sibling) => {
    if (sibling.type !== "macro_definition" || sibling.id === macro.id) return false;
    const other = sibling.childForFieldName("name");
    return !!other && sup.normalizeIdentifier(other.text) === name && (conditional || rustConditionalMacro(sibling));
  });
};

/** A trait outside the index cannot be renamed through its implementing method. */
export const rustUnprovenDeclarationFile: NonNullable<MemberLookupPolicy["findUnprovenReferenceFile"]> = async (
  index,
  definition,
  declaration,
  context,
  hasReference,
) => {
  const scope = declaration.parent?.parent?.parent;
  if (declaration.parent?.type === "function_item" && scope?.type === "impl_item" && scope.childForFieldName("trait")) {
    const module = index.byFile.get(fileIdentityKey(definition.file));
    const impl = module && (await rustImplTarget(index, module, context, scope));
    if (!impl?.trait) return definition.file;
  }
  // Importers of the module file need not reference the source file that declares `mod name;`.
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
  if (rustStructFieldOwner(declaration)) {
    return (
      rustFieldReadSelector(node) ||
      !!rustDesignatorOwner(node) ||
      (rustMacroFieldSelector(node) && !rustMacroMethodCallSelector(node))
    );
  }
  const owner = declaration.parent?.parent?.parent;
  if (owner?.type === "enum_item") return true;
  if (owner?.type !== "impl_item" && owner?.type !== "trait_item") return false;
  if (field) return !rustFieldReadSelector(node);
  if (access?.type === "scoped_identifier") return access.childForFieldName("name")?.id === node.id;
  return rustMacroMethodCallSelector(node) || rustTokenTreeNameFollowsSeparator(node, "::");
};

function rustDesignatorOwner(node: SyntaxNodeLike): SyntaxNodeLike | null {
  const parent = node.parent;
  if (parent?.type === "field_initializer" && parent.childForFieldName("field")?.id === node.id) {
    return parent.parent?.parent?.childForFieldName("name") ?? null;
  }
  if (parent?.type === "field_pattern" && parent.childForFieldName("name")?.id === node.id) {
    return parent.parent?.childForFieldName("type") ?? null;
  }
  return parent?.type === "shorthand_field_initializer"
    ? (parent.parent?.parent?.childForFieldName("name") ?? null)
    : null;
}

/**
 * A token the lookups cannot place by itself: a shorthand or raw struct label cannot be renamed apart from its value, and
 * a bare name in raw macro tokens can become a method name when the macro expands (`extract!(prefix)`), whatever the
 * name resolves to there.
 */
export const rustUnplacedSpelling: NonNullable<MemberLookupPolicy["unprovenDeclarationCounterpart"]> = (
  _index,
  _file,
  node,
  _definition,
  declaration,
) => {
  if (rustStructFieldOwner(declaration)) {
    return (
      node.type === "shorthand_field_identifier" ||
      node.parent?.type === "shorthand_field_initializer" ||
      (node.type === "identifier" && node.parent?.type === "token_tree" && node.parent.child(0)?.type === "{")
    );
  }
  const owner = declaration.parent?.parent?.parent;
  const tokens = node.parent;
  return (
    (owner?.type === "impl_item" || owner?.type === "trait_item") &&
    node.type === "identifier" &&
    tokens?.type === "token_tree" &&
    !rustTokenTreeHoldsExpressions(tokens) &&
    !rustTokenTreeNameFollowsSeparator(node)
  );
};

const NO_RUST_MEMBER = { status: "not_found", reason: "Rust member owner or declaration is not proven" } as const;
const AMBIGUOUS_RUST_MEMBER = { status: "not_found", reason: AMBIGUOUS_RECEIVER_MEMBER_REASON } as const;

/** Goto, reference verification and graph calls use the same field/method and impl-owner checks. */
export const resolveRustAccess: NonNullable<ReceiverHooks["resolveAccess"]> = async (site) => {
  const { index, mod, node, sup, deps, loadParsedFile } = site;
  const access = node.parent;
  if (!access) return undefined;
  const dot = access.type === "field_expression";
  const associated = access.type === "scoped_identifier";
  const designator = node.type === "field_identifier" ? rustDesignatorOwner(node) : null;
  if (!dot && !associated && !designator) return undefined;
  const { object, property } = getMemberAccessParts(sup, access);
  if (!designator && (!object || property?.id !== node.id)) return undefined;
  // A `self::` path names the current module, not the receiver's type.
  if (associated && object?.type === "self") return undefined;
  const name = sup.normalizeIdentifier(node.text);
  const read = !!designator || (dot && rustFieldReadSelector(node));
  const spelledType = designator ?? (associated || object?.type === "self" ? object : null);
  const explicit = spelledType ?? (object?.type !== "identifier" && object ? rustConstructionType(object) : null);
  let owner: SymbolDef | null | undefined;
  if (explicit) owner = await rustWrittenTypeOwner(index, mod, site, explicit);
  else if (object) {
    owner = await site.resolveWrittenOwner(object);
    if (owner === undefined && object.type === "identifier")
      owner = await rustWrittenTypeOwner(index, mod, site, object);
  }
  if (!owner) return associated ? undefined : NO_RUST_MEMBER;
  const module = index.byFile.get(fileIdentityKey(owner.file));
  const parsed =
    module === mod
      ? site
      : await (loadParsedFile ? loadParsedFile(owner.file) : tryEnsureParsedContextForIndex(index, owner.file));
  if (!module || !parsed) return NO_RUST_MEMBER;
  const container = deps.nameNodeForDef(parsed, owner)?.parent;
  if (!container) return NO_RUST_MEMBER;
  const direct =
    read || container.type === "enum_item" || container.type === "trait_item"
      ? deps.findDirectLocalsWithinNode(module.locals, name, container, parsed, sup.normalizeIdentifier)
      : [];
  if (direct.length > 1) return AMBIGUOUS_RUST_MEMBER;
  const selected =
    !direct.length && !read ? await rustImplMember(site, owner, module, parsed, name, dot, object) : undefined;
  if (selected === null) return AMBIGUOUS_RUST_MEMBER;
  if (selected?.providedBy && !(await rustTraitVisible(index, { mod, parsed: site, node }, selected.providedBy)))
    return NO_RUST_MEMBER;
  const hit = direct[0] ?? selected?.def;
  if (!hit) return NO_RUST_MEMBER;
  return okGoToResult(index, hit, {
    via: { exportedName: node.text },
    resolution: "member-access",
    confidence: "medium",
  });
};

/** One inherent method, else one method of a trait impl, else one provided method of an implemented project trait. */
async function rustImplMember(
  site: ReceiverAccessContext,
  owner: SymbolDef,
  module: ModuleIndex,
  parsed: ParsedFileContext,
  name: string,
  instance: boolean,
  receiver: SyntaxNodeLike | null,
): Promise<{ def: SymbolDef; providedBy?: SymbolDef } | null | undefined> {
  const { index, deps } = site;
  let ownImpl = receiver?.type === "self" || receiver?.text === "Self" ? receiver.parent : null;
  while (ownImpl && ownImpl.type !== "impl_item") ownImpl = ownImpl.parent;
  const normalize = parsed.sup.normalizeIdentifier;
  // A `.` call needs a method that takes `self`.
  const callable = (def: SymbolDef): boolean =>
    !instance ||
    (def.kind === SymbolKind.Function &&
      !!deps
        .nameNodeForDef(parsed, def)
        ?.parent?.childForFieldName("parameters")
        ?.namedChildren.some(
          (parameter) => parameter.type === "self_parameter" || parameter.childForFieldName("pattern")?.type === "self",
        ));
  const isFunction = (def: SymbolDef): boolean => def.kind === SymbolKind.Function;
  const inherent: SymbolDef[] = [];
  const implemented: SymbolDef[] = [];
  const provided: { def: SymbolDef; providedBy: SymbolDef }[] = [];
  for (const { start, end, def: target, open, trait } of await rustFileImpls(index, module, parsed)) {
    if (definitionIdentityKey(target) !== definitionIdentityKey(owner)) continue;
    const impl = parsed.tree.rootNode.descendantForIndex(start, end);
    const own: SymbolDef[] = [];
    deps.appendDirectKeywordMembers(module.locals, name, impl, parsed, normalize, callable, own);
    // A specialized impl's member applies to its own instantiation, proven only inside that impl.
    if (own.length && !open && (module !== site.mod || ownImpl?.startIndex !== start)) return;
    if (!impl.childForFieldName("trait")) inherent.push(...own);
    else if (own.length) implemented.push(...own);
    else if (open && trait) {
      const ref = await deps.keywordClassRefFromDef(index, trait);
      if (ref?.container.type !== "trait_item") continue;
      const found: SymbolDef[] = [];
      deps.appendDirectKeywordMembers(
        ref.module.locals,
        name,
        ref.container,
        ref.context,
        normalize,
        isFunction,
        found,
      );
      for (const def of found) provided.push({ def, providedBy: trait });
    }
  }
  const [only, ...others] = inherent.length ? inherent : implemented;
  if (only) return others.length ? null : { def: only };
  return provided.length > 1 ? null : provided[0];
}
