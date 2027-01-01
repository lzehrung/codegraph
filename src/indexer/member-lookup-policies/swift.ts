/**
 * Swift additions to member navigation, to the call edges of resolved member calls, and to reference collection. This
 * module imports no navigation module: those import the policy registry, so the helpers it needs arrive as `deps`.
 */
import { realpath } from "node:fs/promises";
import { readConfinedUtf8File } from "../../util/confined-file.js";
import { listProjectFiles } from "../../util/project-files.js";
import { isEngineModule } from "../../engine/modules.js";
import { supportForFileWithoutHeaderSample } from "../../languages.js";
import { constructionTypeName, declaresMembers } from "../../graphs/symbol-graph-detailed/receiver-calls.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { engineFileOf } from "../../engine/view.js";
import { fieldIncludesNode, isCommentNode } from "../../util/ast.js";
import {
  isSwiftBareName,
  isSwiftCallArgumentLabel,
  isSwiftCallee,
  isSwiftInvocableVariable,
  isSwiftShorthandCallee,
  isSwiftShorthandCase,
  isSwiftTypeName,
  swiftCallLabels,
  swiftLabelsFit,
  swiftNameMayBeRebound,
  swiftParametersAcceptLabels,
} from "../../util/swift-tree.js";
import { normalizeSwiftIdentifier } from "../../util/identifiers.js";
import { MEMBER_ACCESS_ROWS } from "../../util/member-access-tables.js";
import { fileIdentityKey } from "../../util/paths.js";
import { getCompilationUnitPeers } from "../compilation-units.js";
import {
  isPrivateDeclaration,
  isSwiftCrossFileHiddenSharedOwnerMember,
  isSwiftFileHiddenSharedOwnerMember,
} from "../declaration-visibility.js";
import { getOrBuildScopeIndex } from "../navigation-local.js";
import type { ParsedFileContext } from "../parse-context.js";
import { ensureParsedContextForIndex, ignoreQueryParseFailure, rethrowStaleQuerySource } from "../parsed-cache.js";
import { perIndexCache } from "../reference-query-index.js";
import {
  isSwiftCaptureRead,
  isSwiftShorthandBindingName,
  swiftOptionalBindingSubject,
} from "../scope-binding-policies/swift-binding.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import { getSharedOwnerIdentity, sharedOwnerCanUseMembers } from "../shared-owner-identity.js";
import { isSwiftExtensionContainer, swiftSharedOwnerRules, swiftCrossFileMemberHidden } from "./swift-owner.js";
import { SymbolKind, type ModuleIndex, type ProjectIndex, type SymbolDef } from "../types.js";
import type {
  MemberLookupDeps,
  MemberLookupPolicy,
  MemberOwnerRef,
  MemberUse,
  ReceiverSyntaxRules,
  UnprovenReferenceContext,
} from "./types.js";
import { externalSupertypeRenames } from "./external-supertype-rename.js";
import { swiftPropertyRenameCompanions } from "./swift-property-witness.js";

const BUILDER_METHODS = new Set([
  "buildBlock",
  "buildExpression",
  "buildOptional",
  "buildEither",
  "buildArray",
  "buildLimitedAvailability",
  "buildFinalResult",
  "buildPartialBlock",
]);

function hasSwiftAttribute(owner: SyntaxNodeLike, attribute: string): boolean {
  return (
    owner.namedChildren
      .find((node) => node.type === "modifiers")
      ?.namedChildren.some((node) => {
        if (node.type !== "attribute") return false;
        const name = node.namedChildren[0]?.text;
        return name === attribute || name === `Swift.${attribute}`;
      }) ?? false
  );
}

function listsSwiftBase(owner: SyntaxNodeLike, base: string): boolean {
  return owner.namedChildren.some(
    (node) => node.type === "inheritance_specifier" && (node.text === base || node.text === `Swift.${base}`),
  );
}

type SwiftRenameArgs = Parameters<NonNullable<MemberLookupPolicy["renameCompanions"]>>[0];

/** Names Swift can use without a written reference, in addition to ordinary protocol witnesses. */
async function swiftImplicitNameReason({ index, target, deps }: SwiftRenameArgs): Promise<string | undefined> {
  if (!target.isMember) return undefined;
  const name = normalizeSwiftIdentifier(target.localName);
  const method = target.kind === SymbolKind.Function;
  if (method && (name === "callAsFunction" || name === "dynamicallyCall")) {
    return `Swift can call "${name}" without writing its name.`;
  }
  const builder = method && BUILDER_METHODS.has(name);
  if (!builder && target.kind !== SymbolKind.Variable) return undefined;
  const ref = await deps.keywordClassRefFromDef(index, target).catch(ignoreQueryParseFailure);
  if (!ref) return undefined;
  const { file, container, context } = ref;
  const token = deps.nameNodeForDef(context, target);
  if (token?.parent?.type === "enum_entry") {
    let value = token.nextSibling;
    while (value && isCommentNode(value)) value = value.nextSibling;
    if (value?.type === "=") {
      value = value.nextSibling;
      while (value && isCommentNode(value)) value = value.nextSibling;
      if (value?.type.endsWith("string_literal")) return undefined;
    }
    const synthesis = "Swift derives this case's string value from its name.";
    if (listsSwiftBase(container, "String") || listsSwiftBase(container, "CodingKey")) return synthesis;
    const parts = await deps.resolveSharedOwnerContainers({
      index,
      ownerFile: file,
      ownerContainer: container,
      ownerSource: context.source,
      languageId: "swift",
    });
    return parts.some((part) => listsSwiftBase(part.container, "CodingKey")) ? synthesis : undefined;
  }

  const wrapper = target.kind === SymbolKind.Variable && (name === "wrappedValue" || name === "projectedValue");
  if ((!builder && !wrapper) || deps.hasStaticModifier(target, context, container) !== builder) return undefined;
  const attribute = builder ? "resultBuilder" : "propertyWrapper";
  const reason = `Swift uses "${name}" for @${attribute}.`;
  if (hasSwiftAttribute(container, attribute)) return reason;
  if (!isSwiftExtensionContainer(container, context.source)) return undefined;
  const parts = await deps.resolveSharedOwnerContainers({
    index,
    ownerFile: file,
    ownerContainer: container,
    ownerSource: context.source,
    languageId: "swift",
  });
  return parts.some((part) => hasSwiftAttribute(part.container, attribute)) ? reason : undefined;
}

const swiftRenameCompanions = externalSupertypeRenames.swift(async (args) => {
  const unprovenReason = await swiftImplicitNameReason(args);
  return unprovenReason ? { definitions: [], unprovenReason } : swiftPropertyRenameCompanions(args);
});

/** The written type or initializer next to this binding, not the first value in a grouped declaration. */
function swiftBindingSyntax(name: SyntaxNodeLike): SyntaxNodeLike | null {
  const parent = name.parent;
  if (parent?.type === "parameter" || parent?.type === "lambda_parameter") {
    let type: SyntaxNodeLike | null = null;
    for (let index = 0, child; (child = parent.child(index)); index += 1) {
      if (child.startIndex < name.endIndex) continue;
      if (child.type === "...") return null;
      if (fieldIncludesNode(parent, "name", child)) type = child;
    }
    return type;
  }
  if (parent?.type !== "pattern") return null;
  const declaration = parent.parent;
  if (parent.childForFieldName("bound_identifier")?.id !== name.id) return null;
  if (declaration?.type === "for_statement") {
    if (declaration.childForFieldName("item")?.id !== parent.id) return null;
    for (const child of declaration.namedChildren) {
      if (child.startIndex < parent.endIndex || isCommentNode(child)) continue;
      return child.type === "type_annotation" ? child : null;
    }
    return null;
  }
  if (declaration?.type !== "property_declaration" && declaration?.type !== "protocol_property_declaration") {
    return null;
  }
  for (let index = 0, child; (child = declaration.child(index)); index += 1) {
    if (child.startIndex < parent.endIndex) continue;
    if (child.type === "," || child.type === "ERROR") return null;
    if (child.type === "type_annotation" || fieldIncludesNode(declaration, "value", child)) return child;
  }
  return null;
}

/** The final segment names the type itself; its generic arguments do not supply a different owner. */
function swiftNominalReceiverType(type: SyntaxNodeLike | null): SyntaxNodeLike | null {
  if (type?.type === "opaque_type" || type?.type === "existential_type") type = type.namedChildren[0] ?? null;
  if (type?.type !== "user_type") return null;
  return type.namedChildren.findLast((child) => child.type === "type_identifier") ?? null;
}

function swiftOuterBindingName(
  index: ProjectIndex,
  mod: ModuleIndex,
  { source, sup, tree }: ParsedFileContext,
  use: SyntaxNodeLike,
  spelling = use.text,
): SyntaxNodeLike | null {
  const scope = getOrBuildScopeIndex(index, mod.file, source, sup, mod, tree);
  const binding = findClosestScopeBinding(scope, spelling, use, sup);
  return binding?.kind === "local" || binding?.kind === "param" ? (binding.node ?? null) : null;
}

const swiftWrittenType: NonNullable<ReceiverSyntaxRules["writtenType"]> = (name, nullableAccess, at) => {
  if (!at) return null;
  const { parsed, index, mod } = at;
  const subject = swiftOptionalBindingSubject(name);
  if (subject?.type === "as_expression") {
    return subject.childForFieldName("expr") && subject.child(1)?.child(0)?.type === "as?"
      ? swiftNominalReceiverType(subject.childForFieldName("name"))
      : null;
  }
  const shorthand = subject?.type === "value_binding_pattern";
  if (subject && !shorthand && subject.type !== "simple_identifier") return null;
  let declaration = subject
    ? swiftOuterBindingName(index, mod, parsed, subject, shorthand ? name.text : subject.text)
    : name;
  if (!declaration) return null;
  const capture = declaration.parent?.type === "capture_list_item" ? declaration.parent : null;
  let weak = false;
  if (capture) {
    const value = capture.childForFieldName("value") ?? declaration;
    if (value.type !== "simple_identifier") return null;
    declaration = swiftOuterBindingName(index, mod, parsed, value);
    if (!declaration) return null;
    weak = capture.namedChildren.some(
      (child) => child.type === "ownership_modifier" && child.child(0)?.type === "weak",
    );
  }
  const evidence = swiftBindingSyntax(declaration);
  if (!evidence) return null;
  const annotation = evidence.type === "type_annotation";
  const type = annotation ? evidence.childForFieldName("name") : evidence;
  const optional = type?.type === "optional_type";
  const implicitlyUnwrapped = type?.parent?.childForFieldName("type")?.type === "!";
  if ((optional || weak) && !nullableAccess && !subject) return null;
  if (subject && !optional && !weak && !implicitlyUnwrapped) return null;
  if (annotation || declaration.parent?.type !== "pattern") {
    return swiftNominalReceiverType(optional ? (type?.childForFieldName("wrapped") ?? null) : type);
  }
  return constructionTypeName(evidence, parsed.source, parsed.sup, {
    policy: swiftMemberLookupPolicy,
    access: MEMBER_ACCESS_ROWS.swift,
  });
};

/** The struct whose synthesized initializer can use this stored property's name. */
function swiftMemberwiseOwner(name: SyntaxNodeLike): SyntaxNodeLike | null {
  const pattern = name.parent;
  const declaration = pattern?.parent;
  const body = declaration?.parent;
  const owner = body?.parent;
  if (pattern?.type !== "pattern" || pattern.childForFieldName("bound_identifier")?.id !== name.id) return null;
  if (declaration?.type !== "property_declaration" || body?.type !== "class_body") return null;
  if (owner?.childForFieldName("declaration_kind")?.type !== "struct") return null;
  if (declaration.childForFieldName("computed_value")) return null;
  const modifiers = declaration.namedChildren[0];
  if (
    modifiers?.type === "modifiers" &&
    modifiers.namedChildren.some((node) => node.child(0)?.type === "static" || node.child(0)?.type === "lazy")
  ) {
    return null;
  }
  const binding = declaration.namedChildren.find((node) => node.type === "value_binding_pattern");
  if (binding?.childForFieldName("mutability")?.type === "let") {
    for (let node = pattern.nextSibling; node && node.type !== ","; node = node.nextSibling) {
      if (fieldIncludesNode(declaration, "value", node)) return null;
    }
  }
  if (body.namedChildren.some((node) => node.type === "init_declaration")) return null;
  return owner.childForFieldName("name");
}

function swiftCallHeadName(callee: SyntaxNodeLike | null): SyntaxNodeLike | null {
  if (callee?.type === "simple_identifier") return callee;
  if (callee?.type === "navigation_expression") {
    return callee.childForFieldName("suffix")?.childForFieldName("suffix") ?? null;
  }
  if (callee?.type === "prefix_expression" && callee.child(0)?.type === ".") {
    return callee.childForFieldName("target");
  }
  return swiftNominalReceiverType(callee);
}

async function swiftMemberwiseLabelUnproven(
  node: SyntaxNodeLike,
  declaration: SyntaxNodeLike,
  { index, definition, resolve, deps }: UnprovenReferenceContext,
): Promise<boolean> {
  const args = node.parent?.parent?.parent;
  const suffix = args?.type === "value_arguments" && args.child(0)?.type === "(" ? args.parent : node.parent;
  const call = suffix?.parent;
  if (call?.type !== "call_expression" && call?.type !== "constructor_expression") return false;
  let callee = call.namedChildren[0] ?? null;
  if (callee?.type === "call_expression") callee = callee.namedChildren[0] ?? null;
  let name = swiftCallHeadName(callee);
  if (!name) return false;
  const init = normalizeSwiftIdentifier(name.text) === "init";
  if (init && callee?.type === "navigation_expression") {
    name = swiftCallHeadName(callee.childForFieldName("target"));
    if (!name) return false;
  }
  const owner = swiftMemberwiseOwner(declaration);
  if (!owner) return false;
  const spelling = normalizeSwiftIdentifier(name.text);
  const target = await resolve(name);
  if (!target) return init || spelling === "Self" || spelling === normalizeSwiftIdentifier(owner.text);
  const nominal = target.kind === SymbolKind.TypeAlias ? await deps.typeAliasTarget(index, target) : target;
  if (!nominal) return true;
  return (
    declaresMembers(nominal) &&
    nominal.range.start.index === owner.startIndex &&
    fileIdentityKey(nominal.file) === fileIdentityKey(definition.file)
  );
}

/** A bare name in a type body can come from an unindexed base type, to which a project extension adds the member. */
async function swiftInheritedExtensionUseUnproven(
  node: SyntaxNodeLike,
  { index, definition, deps }: UnprovenReferenceContext,
): Promise<boolean> {
  if (node.type !== "simple_identifier" || node.parent?.type === "navigation_suffix") return false;
  if (!definition.isMember || !deps.nearestMemberContainer(node)) return false;
  const context = await ensureParsedContextForIndex(index, definition.file);
  const name = deps.nameNodeForDef(context, definition);
  const container = name && deps.nearestMemberContainer(name);
  if (!container || !isSwiftExtensionContainer(container, context.source)) return false;
  const parts = await deps.resolveSharedOwnerContainers({
    index,
    ownerFile: definition.file,
    ownerContainer: container,
    ownerSource: context.source,
    languageId: "swift",
  });
  return parts.every((part) => isSwiftExtensionContainer(part.container, part.context.source));
}

/** Whether the declaration of the Swift variable `member` proves a call of it: an enum case or a function value. */
async function variableIsInvocable(index: ProjectIndex, member: SymbolDef, deps: MemberLookupDeps): Promise<boolean> {
  try {
    const context = await ensureParsedContextForIndex(index, member.file);
    const name = deps.nameNodeForDef(context, member);
    return !!name && isSwiftInvocableVariable(name);
  } catch (error) {
    rethrowStaleQuerySource(error);
    return false;
  }
}

/** The type annotation a Swift property writes, whitespace removed; null when it writes none. */
async function writtenPropertyType(
  index: ProjectIndex,
  def: SymbolDef,
  deps: MemberLookupDeps,
): Promise<string | null> {
  try {
    const context = await ensureParsedContextForIndex(index, def.file);
    const name = deps.nameNodeForDef(context, def);
    const declaration = name?.parent?.type === "pattern" ? name.parent.parent : null;
    const annotation = declaration?.namedChildren.find((child) => child.type === "type_annotation");
    return annotation ? annotation.text.replace(/\s+/g, "") : null;
  } catch (error) {
    rethrowStaleQuerySource(error);
    return null;
  }
}

/** Whether two Swift properties write the same type, so a default implements the requirement it shares a name with. */
async function sameWrittenPropertyType(
  index: ProjectIndex,
  left: SymbolDef,
  right: SymbolDef,
  deps: MemberLookupDeps,
): Promise<boolean> {
  const leftType = await writtenPropertyType(index, left, deps);
  return leftType !== null && leftType === (await writtenPropertyType(index, right, deps));
}

/** A Swift subscript or plain read names a value; only a call invokes its callee. */
function useOf(memberNode: SyntaxNodeLike): MemberUse {
  if (isSwiftTypeName(memberNode)) return "type";
  return isSwiftCallee(memberNode) ? "call" : "value";
}

/**
 * Swift private members are lexical to their type, its same-file extensions, and the types nested in either (so also
 * an extension of a nested type); fileprivate is file-wide. An extension header names an existing type: it is no
 * member of that type, or of any type that inherits from it.
 */
function swiftMemberVisible(
  useFile: string,
  use: SyntaxNodeLike,
  member: SymbolDef,
  memberContext: ParsedFileContext,
  deps: MemberLookupDeps,
): boolean {
  if (member.swiftExtensionOwner) return false;
  const name = deps.nameNodeForDef(memberContext, member);
  if (!name) return false;
  if (isSwiftCrossFileHiddenSharedOwnerMember("swift", useFile, member.file, name)) return false;
  if (!isPrivateDeclaration("swift", name)) return true;
  if (fileIdentityKey(useFile) !== fileIdentityKey(member.file)) return false;
  const owner = deps.nearestMemberContainer(name);
  if (!owner) return true;
  if (use.startIndex >= owner.startIndex && use.endIndex <= owner.endIndex) return true;
  const useOwner = deps.nearestMemberContainer(use);
  if (!useOwner) return false;
  const memberIdentity = getSharedOwnerIdentity(owner, memberContext.source, "swift", member.file);
  const useIdentity = getSharedOwnerIdentity(useOwner, memberContext.source, "swift", useFile);
  if (!memberIdentity || !useIdentity) return false;
  if (sharedOwnerCanUseMembers(useIdentity, memberIdentity)) return true;
  return memberIdentity.swiftConstraint === undefined && useIdentity.fullPath.startsWith(`${memberIdentity.fullPath}.`);
}

type RenameGraph = Parameters<NonNullable<MemberLookupPolicy["renameLinkageUnproven"]>>[0];

/**
 * A Swift witness and a protocol requirement/default can be selected by different
 * static receiver types. Until their complete callable family is proven, do not
 * merge graph members by name or call a concrete-only rename safe.
 */
function swiftProtocolRenameUnproven(graph: RenameGraph, target: SymbolDef, targetId: string): boolean {
  if (target.kind !== SymbolKind.Function) return false;
  if (!graph.nodes.has(targetId)) return !!target.isMember;

  const owners = new Set<string>();
  const namedOwners = new Set<string>();
  const parents = new Map<string, Array<{ id: string; relation: "extends" | "implements" }>>();
  const children = new Map<string, string[]>();
  const protocolRoots = new Set<string>();
  const name = normalizeSwiftIdentifier(target.localName);
  for (const edge of graph.edges) {
    if (edge.label === "member_of") {
      if (edge.from === targetId) owners.add(edge.to);
      const member = graph.nodes.get(edge.from);
      if (member && normalizeSwiftIdentifier(member.name) === name) namedOwners.add(edge.to);
      continue;
    }
    if (edge.label !== "extends" && edge.label !== "implements") continue;
    const bases = parents.get(edge.from);
    const base: { id: string; relation: "extends" | "implements" } = { id: edge.to, relation: edge.label };
    if (bases) bases.push(base);
    else parents.set(edge.from, [base]);
    if (edge.label === "implements") {
      protocolRoots.add(edge.to);
      continue;
    }
    const descendants = children.get(edge.to);
    if (descendants) descendants.push(edge.from);
    else children.set(edge.to, [edge.from]);
  }
  if (!owners.size) return !!target.isMember;

  const protocols = new Set(protocolRoots);
  const protocolQueue = [...protocolRoots];
  for (let cursor = 0; cursor < protocolQueue.length; cursor += 1) {
    for (const parent of parents.get(protocolQueue[cursor]!) ?? []) {
      if (parent.relation !== "extends" || protocols.has(parent.id)) continue;
      protocols.add(parent.id);
      protocolQueue.push(parent.id);
    }
  }
  if ([...owners].some((owner) => protocols.has(owner))) return true;

  const related = new Set(owners);
  const descendants = [...owners];
  for (let cursor = 0; cursor < descendants.length; cursor += 1) {
    for (const child of children.get(descendants[cursor]!) ?? []) {
      if (related.has(child)) continue;
      related.add(child);
      descendants.push(child);
    }
  }
  const ancestors = [...related];
  for (let cursor = 0; cursor < ancestors.length; cursor += 1) {
    for (const parent of parents.get(ancestors[cursor]!) ?? []) {
      if (parent.relation !== "extends" || related.has(parent.id)) continue;
      related.add(parent.id);
      ancestors.push(parent.id);
    }
  }
  const contracts = new Set<string>();
  const queue: string[] = [];
  for (const owner of related) {
    for (const parent of parents.get(owner) ?? []) {
      if (parent.relation !== "implements" || contracts.has(parent.id)) continue;
      contracts.add(parent.id);
      queue.push(parent.id);
    }
  }
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const contract = queue[cursor]!;
    if (namedOwners.has(contract)) return true;
    for (const parent of parents.get(contract) ?? []) {
      if (parent.relation !== "extends" || contracts.has(parent.id)) continue;
      contracts.add(parent.id);
      queue.push(parent.id);
    }
  }
  return false;
}

/**
 * The one enum case or static member `name` that a Swift type declares in its body or its extensions. An `OptionSet`
 * literal element has to name a type that lists `OptionSet` among its bases. A call (`.make(1)`) names an enum case, a
 * function, or a function-valued variable.
 */
async function swiftContextualMember(
  index: ProjectIndex,
  ref: MemberOwnerRef,
  name: string,
  optionSet: boolean,
  labels: readonly string[] | null,
  call: boolean,
  deps: MemberLookupDeps,
): Promise<SymbolDef | undefined> {
  const peers = await deps.resolveSharedOwnerContainers({
    index,
    ownerFile: ref.file,
    ownerContainer: ref.container,
    ownerSource: ref.context.source,
    languageId: "swift",
  });
  const owners = [ref, ...peers];
  const listsOptionSet = (owner: MemberOwnerRef): boolean =>
    owner.container.namedChildren.some(
      (child) => child.type === "inheritance_specifier" && child.text.trim() === "OptionSet",
    );
  if (optionSet && !owners.some(listsOptionSet)) return undefined;
  const members = new Set<SymbolDef>();
  for (const owner of owners) {
    const normalize = owner.context.sup.normalizeIdentifier;
    for (const local of deps.findDirectLocalsWithinNode(
      owner.module.locals,
      name,
      owner.container,
      owner.context,
      normalize,
    )) {
      const nameNode = deps.nameNodeForDef(owner.context, local);
      const isCase = nameNode?.parent?.type === "enum_entry";
      const isValue = local.kind === SymbolKind.Variable || local.kind === SymbolKind.Function;
      const parameters = local.kind === SymbolKind.Function ? local.callable?.swiftParameters : undefined;
      // Argument labels pick among same-named static functions without ranking their types.
      const labelsFit = !labels || !parameters || swiftParametersAcceptLabels(parameters, labels);
      // A variable holds a value, so a call names it only when its declaration is a function.
      const callFits =
        !call || local.kind === SymbolKind.Function || (!!nameNode && isSwiftInvocableVariable(nameNode));
      const staticValue =
        isValue && labelsFit && callFits && deps.hasStaticModifier(local, owner.context, owner.container);
      if (isCase || staticValue) members.add(local);
    }
  }
  return members.size === 1 ? [...members][0] : undefined;
}

/**
 * A static or class variable or function of a type: the leading-dot names a bare lookup may keep without a context. A
 * call (`.make(1)`) can only name a function or a function-valued variable.
 */
async function isSwiftStaticMember(
  index: ProjectIndex,
  def: SymbolDef,
  call: boolean,
  deps: MemberLookupDeps,
): Promise<boolean> {
  const isValue = def.kind === SymbolKind.Variable || def.kind === SymbolKind.Function;
  // A resolution's definition omits `isMember`; the indexed local carries it.
  const local = index.byFile
    .get(fileIdentityKey(def.file))
    ?.locals.find(
      (candidate) => candidate.range.start.index === def.range.start.index && candidate.localName === def.localName,
    );
  if (!local?.isMember || !isValue) return false;
  let context: ParsedFileContext;
  try {
    context = await ensureParsedContextForIndex(index, def.file);
  } catch (error) {
    rethrowStaleQuerySource(error);
    return false;
  }
  const name = deps.nameNodeForDef(context, def);
  const container = name ? deps.nearestMemberContainer(name) : null;
  if (!name || !container || name.parent?.type === "enum_entry") return false;
  if (!deps.hasStaticModifier(def, context, container)) return false;
  if (!call) return true;
  // The lookup that found a function already judged its labels, so a function is callable.
  return def.kind === SymbolKind.Function || isSwiftInvocableVariable(name);
}

const NO_ASSOCIATED_TYPES: ReadonlySet<string> = new Set();
/** Associated-type names of one owner, reused across the overload pairs of one index. */
const associatedTypesByIndex = new WeakMap<ProjectIndex, Map<string, ReadonlySet<string>>>();
/** Protocol refinement is shallow; the cap only stops a cyclic base clause. */
const SWIFT_ASSOCIATED_TYPE_WALK_LIMIT = 32;

/** Dotted type chains in a parameter spelling, whitespace already removed. */
function swiftTypeChains(type: string): RegExpMatchArray[] {
  return [...type.matchAll(/[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*/gu)];
}

function typeChainHead(chain: string): string {
  const dot = chain.indexOf(".");
  return dot < 0 ? chain : chain.slice(0, dot);
}

function typeMentionsStandIn(type: string, standIns: ReadonlySet<string>): boolean {
  return swiftTypeChains(type).some((chain) => standIns.has(typeChainHead(chain[0])));
}

/** Advance past one Swift type in `text` from `start`, keeping `()`, `[]`, `<>` balanced. */
function advanceSwiftType(text: string, start: number, nextLiteral: string): number {
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (paren === 0 && bracket === 0 && angle === 0) {
      if (nextLiteral && text.startsWith(nextLiteral, i)) break;
      if (ch === "," || ch === ")" || ch === "]" || ch === ">" || ch === ":" || ch === "=") break;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")") {
      if (paren === 0) break;
      paren -= 1;
    } else if (ch === "[") bracket += 1;
    else if (ch === "]") {
      if (bracket === 0) break;
      bracket -= 1;
    } else if (ch === "<") angle += 1;
    else if (ch === ">") {
      if (angle === 0) break;
      angle -= 1;
    }
    i += 1;
  }
  return i > start && paren === 0 && bracket === 0 && angle === 0 ? i : -1;
}

/**
 * Whether `derived` fills `inherited` when each stand-in chain (`Item`, `Self`, `T`) matches one balanced Swift type
 * without crossing unenclosed punctuation such as tuple or generic commas.
 */
function inheritedTypeFits(inherited: string, derived: string, standIns: ReadonlySet<string>): boolean {
  const tokens: Array<{ kind: "lit"; text: string } | { kind: "standin" }> = [];
  let cursor = 0;
  for (const chain of swiftTypeChains(inherited)) {
    const text = chain[0];
    const at = chain.index ?? cursor;
    if (at > cursor) tokens.push({ kind: "lit", text: inherited.slice(cursor, at) });
    tokens.push(standIns.has(typeChainHead(text)) ? { kind: "standin" } : { kind: "lit", text });
    cursor = at + text.length;
  }
  if (cursor < inherited.length) tokens.push({ kind: "lit", text: inherited.slice(cursor) });

  const matchAt = (tokIndex: number, pos: number): boolean => {
    if (tokIndex === tokens.length) return pos === derived.length;
    const token = tokens[tokIndex]!;
    if (token.kind === "lit") {
      return derived.startsWith(token.text, pos) && matchAt(tokIndex + 1, pos + token.text.length);
    }
    const next = tokens[tokIndex + 1];
    const nextLit = next?.kind === "lit" ? next.text : "";
    const end = advanceSwiftType(derived, pos, nextLit);
    return end > pos && matchAt(tokIndex + 1, end);
  };
  return matchAt(0, 0);
}

function addAssociatedTypeNames(protocol: SyntaxNodeLike, names: Set<string>): void {
  const body =
    protocol.childForFieldName("body") ?? protocol.namedChildren.find((child) => child.type === "protocol_body");
  const members = body ? body.namedChildren : protocol.namedChildren;
  for (const member of members) {
    if (member.type !== "associatedtype_declaration") continue;
    const name =
      member.childForFieldName("name") ?? member.namedChildren.find((part) => part.type === "type_identifier");
    if (name) names.add(name.text);
  }
}

/** Associated types of the protocol that declares `start`, and of the project protocols it refines. */
async function protocolAssociatedTypeNames(
  index: ProjectIndex,
  start: MemberOwnerRef,
  deps: MemberLookupDeps,
): Promise<ReadonlySet<string>> {
  const names = new Set<string>();
  const seen = new Set<string>();
  const peers = await deps.resolveSharedOwnerContainers({
    index,
    ownerFile: start.file,
    ownerContainer: start.container,
    ownerSource: start.context.source,
    languageId: "swift",
  });
  const queue = [start, ...peers];
  for (let cursor = 0; cursor < queue.length && cursor < SWIFT_ASSOCIATED_TYPE_WALK_LIMIT; cursor += 1) {
    const current = queue[cursor]!;
    const id = `${fileIdentityKey(current.file)}:${current.container.startIndex}:${current.container.endIndex}`;
    if (seen.has(id)) continue;
    seen.add(id);
    if (current.container.type !== "protocol_declaration") continue;
    addAssociatedTypeNames(current.container, names);
    const bases = await deps.baseOwnersOf(index, current);
    for (const base of bases) queue.push(base);
  }
  return names;
}

async function swiftAssociatedTypeNames(
  index: ProjectIndex,
  inherited: SymbolDef,
  deps: MemberLookupDeps,
): Promise<ReadonlySet<string>> {
  let owner: MemberOwnerRef | null;
  try {
    owner = await deps.keywordClassRefFromDef(index, inherited);
  } catch (error) {
    rethrowStaleQuerySource(error);
    return NO_ASSOCIATED_TYPES;
  }
  if (!owner) return NO_ASSOCIATED_TYPES;
  const key = `${fileIdentityKey(owner.file)}:${owner.container.startIndex}:${owner.container.endIndex}`;
  let byOwner = associatedTypesByIndex.get(index);
  if (!byOwner) {
    byOwner = new Map();
    associatedTypesByIndex.set(index, byOwner);
  }
  const cached = byOwner.get(key);
  if (cached) return cached;
  const names = await protocolAssociatedTypeNames(index, owner, deps);
  byOwner.set(key, names);
  return names;
}

/**
 * A parameter the inherited member spells with `Self`, an associated type, or a generic parameter is the same
 * signature as the witness's spelling of that position. `undefined` when the spelling names none of those.
 */
async function swiftGenericParameterFit(
  index: ProjectIndex,
  inherited: SymbolDef,
  inheritedType: string,
  derivedType: string,
  typeParameters: ReadonlySet<string>,
  deps: MemberLookupDeps,
): Promise<boolean | undefined> {
  const standIns = new Set(typeParameters);
  standIns.add("Self");
  if (inheritedType === derivedType) {
    if (typeMentionsStandIn(inheritedType, standIns)) return true;
    return undefined;
  }
  if (!typeMentionsStandIn(inheritedType, standIns)) {
    const associated = await swiftAssociatedTypeNames(index, inherited, deps);
    if (!associated.size) return undefined;
    for (const name of associated) standIns.add(name);
    if (!typeMentionsStandIn(inheritedType, standIns)) return undefined;
  }
  return inheritedTypeFits(inheritedType, derivedType, standIns);
}

// Bases can lead outside the receiver's directory. Only a project-wide miss can skip the whole hierarchy.
const swiftKeywordMemberNames = perIndexCache((index) => {
  const names = new Set<string>();
  const types = new Set<string>();
  for (const module of index.byFile.values()) {
    if (isEngineModule(module)) continue;
    for (const def of module.locals) {
      const name = normalizeSwiftIdentifier(def.localName);
      names.add(name);
      if (def.isMember && declaresMembers(def)) types.add(name);
    }
  }
  return { names, types };
});

/** Resources are not source modules. Only keep a word and the file that mentions it, never the resource value. */
const swiftResourceNames = perIndexCache(async (index) => {
  const names = new Map<string, string>();
  const root = index.projectRoot;
  if (!root) return names;
  const files = await listProjectFiles(root, ["**/*.storyboard", "**/*.xib", "**/*.strings"]);
  if (!files.length) return names;
  const realRoot = await realpath(root);
  for (const file of files) {
    const text = await readConfinedUtf8File(realRoot, root, file);
    for (const [word] of text.matchAll(/[_\p{ID_Start}][_\p{ID_Continue}]*/gu)) names.set(word, file);
  }
  return names;
});

export const swiftMemberLookupPolicy: MemberLookupPolicy = {
  separateMemberScopes: true,
  selection: { normalizeIdentifier: normalizeSwiftIdentifier },
  ownerResolution: {
    shared: swiftSharedOwnerRules,
    mayDeclareKeywordMember(index, name, use) {
      const { names, types } = swiftKeywordMemberNames(index);
      return (use === "type" ? types : names).has(normalizeSwiftIdentifier(name));
    },
    lookup: { hierarchy: true },
    memberHidden: swiftCrossFileMemberHidden,
    sharedMemberHidden: swiftCrossFileMemberHidden,
    aliasesReachDeclarations: true,
    nestedTypePaths: true,
  },
  receiverResolution: {
    implicit: {
      names: "all",
      enclosingTypes: (node) =>
        isSwiftTypeName(node) ||
        isSwiftCallee(node) ||
        (node.parent?.type === "navigation_expression" && node.parent.namedChildren[0]?.id === node.id),
    },
    ownMemberMissReason: "No matching Swift member definition",
    access: { positionedReceiverNames: true },
    syntax: {
      writtenType: swiftWrittenType,
      externalExtensionName(name, typeOnly) {
        if (!typeOnly) return name.type === "simple_identifier";
        if (!isSwiftTypeName(name) || name.parent?.namedChildren.length !== 1) return false;
        const spelling = name.parent.parent?.type;
        return spelling !== "existential_type" && spelling !== "opaque_type";
      },
      nullableReceiver(receiver) {
        if (receiver.type === "postfix_expression" && receiver.childForFieldName("operation")?.type === "bang") {
          return receiver.childForFieldName("target");
        }
        return receiver.nextSibling?.type === "?" ? receiver : null;
      },
      receiverOmissionsUnproven: true,
      outerInstanceBoundary: () => true,
    },
  },
  receiverDeclaredTypeSurvivesAssignment: true,
  async callEdge(index, member, callee, source, deps) {
    // A call of a type constructs it.
    if (deps.declaresMembers(member)) return "instantiates";
    if (!deps.memberAcceptsCallAt(index, member, callee, source, "swift")) return null;
    // A property holds a value, so a call of that name is another declaration's unless the property is a function.
    if (member.kind === SymbolKind.Variable && !(await variableIsInvocable(index, member, deps))) return null;
    return "calls";
  },
  dottedCallsUseMemberLookup: true,
  qualifiedConstruction: true,
  isStaticDeclaration: (node) => node.type === "enum_entry",
  parametersAreDirectChildren: (declaration) =>
    declaration.type === "function_declaration" || declaration.type === "protocol_function_declaration",
  genericParameterFit: ({ index, inherited, inheritedType, derivedType, typeParameters, deps }) =>
    swiftGenericParameterFit(index, inherited, inheritedType, derivedType, typeParameters, deps),
  verifiesCallableReferences: true,
  async hidesMemberFromFile(index, file, expected, hasEquivalents) {
    if (!expected.isMember || hasEquivalents || fileIdentityKey(file) === fileIdentityKey(expected.file)) return false;
    try {
      const declaration = await ensureParsedContextForIndex(index, expected.file);
      const start = expected.range.start.index;
      if (start === undefined) return false;
      const name = declaration.tree.rootNode.descendantForIndex(start, expected.range.end.index ?? start);
      return isSwiftFileHiddenSharedOwnerMember("swift", name);
    } catch (error) {
      rethrowStaleQuerySource(error);
      return false;
    }
  },
  visibleThroughUnit(index, file, definitions) {
    const peers = [...getCompilationUnitPeers(index, file).files].map((peer) => fileIdentityKey(peer));
    return definitions.some((definition) => peers.includes(fileIdentityKey(definition.file)));
  },
  // Swift has no cross-language member binding. A same-named unresolved Swift use can make coverage partial only for
  // a visible Swift unit candidate.
  uncertaintyRelevant(index, expected, equivalents, definitionVisible) {
    const isSwiftFile = (definition: SymbolDef): boolean =>
      supportForFileWithoutHeaderSample(definition.file, index.languageExtensions)?.id === "swift";
    return (isSwiftFile(expected) || equivalents.some(isSwiftFile)) && definitionVisible();
  },
  unprovenReference(node, reason, declaration, context) {
    if (isSwiftShorthandCase(node) && reason === "Swift enum case type is unproven") return true;
    if (isSwiftCallArgumentLabel(node)) return swiftMemberwiseLabelUnproven(node, declaration, context);
    return swiftInheritedExtensionUseUnproven(node, context);
  },
  async contextualMember(index, target, use, deps) {
    const labels = swiftCallLabels(use.node);
    const call = isSwiftShorthandCallee(use.node);
    let ref: MemberOwnerRef | null;
    if ("owner" in target) {
      const nominal = await deps.typeAliasTarget(index, target.owner);
      ref = nominal ? await deps.keywordClassRefFromDef(index, nominal) : null;
    } else {
      ref = await deps.keywordClassRefFromNode(index, target.mod, target.node);
    }
    return ref ? await swiftContextualMember(index, ref, use.name, use.optionSet, labels, call, deps) : undefined;
  },
  async staticFallbackFits(index, definition, node, deps) {
    return await isSwiftStaticMember(index, definition, isSwiftShorthandCallee(node), deps);
  },
  renameLinkageUnproven(graph, target, targetId) {
    if (!swiftProtocolRenameUnproven(graph, target, targetId)) return undefined;
    return {
      unsupportedReason: "Swift protocol witness linkage is unproven.",
      ambiguityReason: "Swift protocol requirement or default linkage is not proven for rename.",
    };
  },
  renameCompanions(args) {
    if (engineFileOf(args.index, args.target.file)) return Promise.resolve(undefined);
    return swiftRenameCompanions(args);
  },
  engineFindsRelatives: true,
  engineUsePrefix(declared, written) {
    if ((written.startsWith("_") || written.startsWith("$")) && written.slice(1) === declared) return written[0];
    return undefined;
  },
  async engineContract(index, target, { obstacles, isOpen }) {
    if (isOpen || obstacles.length || target.functionScoped || !engineFileOf(index, target.file)) return undefined;
    const resource = (await swiftResourceNames(index)).get(target.localName);
    return resource && `The name "${target.localName}" also occurs in the resource ${resource}.`;
  },
  referenceFamilyUnproven: (name) =>
    isSwiftCaptureRead(name) ||
    (name.parent?.type === "capture_list_item" && normalizeSwiftIdentifier(name.text) === "self"),
  unprovenDeclarationCounterpart: (_index, _file, node, definition) => {
    if (isSwiftCaptureRead(node)) return "shared-reference";
    return definition.kind === SymbolKind.Variable && isSwiftShorthandBindingName(node);
  },
  async nestedMember(index, owner, name, useFile, deps) {
    return deps.declaresMembers(owner) ? await deps.nestedTypeOf(index, owner, name, useFile) : undefined;
  },
  useOf,
  memberAccessRules({ memberNode, receiverIsStaticType }) {
    const unbound = receiverIsStaticType && !isSwiftCallee(memberNode);
    return {
      anyScope: unbound,
      use: unbound ? "unbound" : useOf(memberNode),
      missReason: "No matching Swift member definition",
      unnameableMember: (member, isStatic) =>
        unbound && !member.callable && !isStatic() ? "No matching Swift static member definition" : undefined,
    };
  },
  memberWalk({ index, mod, node, member, start, deps }) {
    let labels: readonly string[] | null | undefined;
    const normalize = start.context.sup.normalizeIdentifier;
    return {
      spansHierarchy: true,
      memberVisible: (hit, hitContext) => swiftMemberVisible(mod.file, node, hit, hitContext, deps),
      async afterOwnerMatches(owner, walkStart, matches, visible, scopeByMember) {
        // A protocol and its extensions are one owner part, so its requirement and default can come from any file.
        for (const requirement of matches) {
          if (!visible.has(requirement)) continue;
          const requirementContext =
            fileIdentityKey(requirement.file) === fileIdentityKey(owner.file)
              ? owner.context
              : await ensureParsedContextForIndex(index, requirement.file);
          const requirementNode = deps.nameNodeForDef(requirementContext, requirement);
          const declaration =
            requirementNode?.parent?.type === "pattern" ? requirementNode.parent.parent : requirementNode?.parent;
          const isFunction = declaration?.type === "protocol_function_declaration";
          const isRequirement = isFunction || declaration?.type === "protocol_property_declaration";
          if (!isRequirement) continue;
          for (const implementation of matches) {
            if (implementation === requirement || !visible.has(implementation)) continue;
            if (scopeByMember.get(implementation) !== scopeByMember.get(requirement)) continue;
            // An implementation has the requirement's parameter types, or for a property its written type.
            const sameSignature = isFunction
              ? await deps.sameParameterTypes(index, implementation, requirement)
              : await sameWrittenPropertyType(index, requirement, implementation, deps);
            if (!sameSignature) continue;
            if (walkStart.container.type === "protocol_declaration") {
              visible.delete(implementation);
            } else {
              visible.delete(requirement);
              break;
            }
          }
        }
      },
      selectionUse(visible, use, scopeByMember) {
        if (use === "unbound") {
          // An unapplied `Type.member` cannot name an instance property.
          for (const def of visible) {
            if (def.kind === SymbolKind.Variable && scopeByMember.get(def) === "instance") visible.delete(def);
          }
          return use;
        }
        if (use !== "call" && use !== "value") return use;
        // A call names a callable and a read names a property, across every level of the hierarchy the walk visited.
        const wantsCallable = use === "call";
        const fitsUse = (def: SymbolDef): boolean => !!def.callable === wantsCallable;
        let someFit = false;
        let someMiss = false;
        for (const def of visible) {
          if (fitsUse(def)) someFit = true;
          else someMiss = true;
        }
        // A bare read that may name an unproven local cannot choose between a property and a method.
        const bareReadMayBeLocal = (): boolean =>
          isSwiftBareName(node) && swiftNameMayBeRebound(node, normalize(member), normalize);
        const hiddenByLocal = someFit && someMiss && use === "value" && bareReadMayBeLocal();
        if (hiddenByLocal) return undefined;
        if (someFit) {
          for (const def of visible) if (!fitsUse(def)) visible.delete(def);
        }
        return use;
      },
      // A Swift type holds one non-function member of a name and kind, so it hides an inherited one: a property
      // hides the property, and a typealias hides the protocol's associatedtype.
      hidesInherited: (a, b) => a.kind === b.kind && !a.callable && !b.callable,
      acceptsCall(def) {
        const parameters = def.callable?.swiftParameters;
        if (!parameters) return true;
        if (labels === undefined) labels = swiftCallLabels(node);
        return !labels || swiftParametersAcceptLabels(parameters, labels);
      },
      // A label the call spells wrongly proves another declaration; a wrong argument count does not.
      fitsCall(def) {
        const parameters = def.callable?.swiftParameters;
        if (!parameters) return true;
        if (labels === undefined) labels = swiftCallLabels(node);
        return !labels || swiftLabelsFit(parameters, labels);
      },
      standInAtFirstDeclaringLevel: true,
      partsShareBases: true,
      // `extension P where Self: Q` gives the extension's members the members of `Q`, a protocol or a class.
      async constraintBases(owner) {
        if (!isSwiftExtensionContainer(owner.container, owner.context.source)) return [];
        const constraints = owner.container.namedChildren.find((child) => child.type === "type_constraints");
        const found: MemberOwnerRef[] = [];
        for (const constraint of constraints?.namedChildren ?? []) {
          const rule = constraint.namedChildren[0];
          const [constrained, required] = rule?.type === "inheritance_constraint" ? rule.namedChildren : [];
          if (constrained?.text !== "Self") continue;
          // `Self: Q` names one type, and `Self: Q & R` each type of the composition.
          const named = required?.type === "protocol_composition_type" ? required.namedChildren : [required];
          for (const type of named) {
            const name = type?.type === "user_type" && type.namedChildren.length === 1 ? type.text : "";
            if (!name) continue;
            const declared = deps.resolveTypeContainer(index, owner.module, name, normalize);
            const target = declared ? await deps.typeAliasTarget(index, declared) : undefined;
            const ref = target ? await deps.keywordClassRefFromDef(index, target) : null;
            if (ref) found.push(ref);
          }
        }
        return found;
      },
    };
  },
  lexicalBinding(lookup) {
    if (lookup.scopeBindingIsImport()) return null;
    return lookup.binding();
  },
};
