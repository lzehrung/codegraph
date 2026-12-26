import { isJsTsLanguage } from "../../languages/js-family.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { foldPhpIdentifierCase } from "../../util/identifiers.js";
import { fileIdentityKey } from "../../util/paths.js";
import { isJvmLanguage } from "../../util/syntax-tree.js";
import { isDeclaredSymbol } from "../declarations.js";
import { isPrivateDeclaration, isSwiftFileHiddenSharedOwnerMember } from "../declaration-visibility.js";
import { canonicalPhpReferenceNames } from "../navigation-php.js";
import { moduleLocalDefinitionsNamed } from "../navigation-resolve.js";
import { ignoreQueryParseFailure } from "../parsed-cache.js";
import { referenceModuleTable, reverseReachableModules } from "../reference-query-index.js";
import { SymbolKind, type ProjectIndex, type SymbolDef } from "../types.js";
import type { MemberLookupDeps, MemberLookupPolicy, MemberOwnerRef } from "./types.js";

type RenameHook = NonNullable<MemberLookupPolicy["renameCompanions"]>;
type Rules = {
  properties?: true;
  implicitBase?: string;
  constructorName?: string;
  methodsWithoutMemberFlag?: true;
  classOnly?: true;
  staticMembers?: "exclude" | "class-only";
  sharedParts?: true;
  marked?: (name: SyntaxNodeLike) => boolean | undefined;
  virtualMember?: (name: SyntaxNodeLike) => boolean;
  indexedOverrideRequiresFamilyRename?: true;
  projectMethodNames?: true;
  hidden?: (name: SyntaxNodeLike, owner: MemberOwnerRef) => boolean;
  unmarked?: false | ((base: string, owner: MemberOwnerRef, member: string) => boolean);
};

const childrenOf = (node: SyntaxNodeLike | null | undefined, type: string) =>
  node?.namedChildren.find((child) => child.type === type)?.namedChildren;
const hasModifier = (name: SyntaxNodeLike, type: string, text: string) =>
  name.parent?.namedChildren.some((node) => node.type === type && node.text === text) ?? false;
function overrideModifier(name: SyntaxNodeLike) {
  let declaration = name.parent;
  while (declaration?.type === "pattern" || declaration?.type === "variable_declaration")
    declaration = declaration.parent;
  return childrenOf(declaration, "modifiers")?.some((m) => m.type === "member_modifier" && m.text === "override");
}

function cppPrivate(name: SyntaxNodeLike, { container }: MemberOwnerRef): boolean {
  let member = name;
  while (member.parent && member.parent.parent !== container) member = member.parent;
  for (let sibling = member.previousNamedSibling; sibling; sibling = sibling.previousNamedSibling) {
    if (sibling.type === "access_specifier") return sibling.text === "private";
  }
  return container.type === "class_specifier";
}

const cppOverride = (name: SyntaxNodeLike) =>
  name.parent?.namedChildren.some((node) => node.type === "virtual_specifier") ?? false;
function cppVirtual(name: SyntaxNodeLike): boolean {
  for (let part: SyntaxNodeLike | null = name; part && part.type !== "field_declaration_list"; part = part.parent) {
    for (let token = part.previousSibling; token; token = token.previousSibling) {
      if (token.type === "virtual") return true;
    }
  }
  return false;
}

function rubyPrivate(name: SyntaxNodeLike): boolean {
  const method = name.parent;
  if (method?.type !== "method") return false;
  const wrapper = method.parent?.parent;
  if (wrapper?.type === "call" && wrapper.childForFieldName("method")?.text === "private") return true;
  for (let sibling = method.previousNamedSibling; sibling; sibling = sibling.previousNamedSibling) {
    if (sibling.type !== "identifier") continue;
    if (sibling.text === "private") return true;
    if (sibling.text === "protected" || sibling.text === "public") return false;
  }
  return false;
}

function sameTypeLanguage(left: string, right: string): boolean {
  return (
    left === right || (isJsTsLanguage(left) && isJsTsLanguage(right)) || (isJvmLanguage(left) && isJvmLanguage(right))
  );
}

const outsideContract = (spelling: string) =>
  `Renaming this member may break its contract with the outside supertype ${spelling}.`;
const PROJECT_OVERRIDE = "Rename the overriding member and its project base member together.";
const projectContract = (name: string) => `The override link to the project type ${name} could not be proven.`;
type ProjectPartner = SymbolDef & { unprovenReason?: string };

/** A written ancestor or descendant, not an unrelated owner declaring the same spelling. */
export async function projectMemberPartner(
  index: ProjectIndex,
  target: SymbolDef,
  owner: MemberOwnerRef,
  deps: MemberLookupDeps,
  memberOf: (part: MemberOwnerRef) => SymbolDef | undefined,
): Promise<ProjectPartner | undefined> {
  const key = (part: MemberOwnerRef) => `${fileIdentityKey(part.file)}:${part.container.startIndex}`;
  const origin = key(owner);
  const normalize = owner.context.sup.normalizeIdentifier;
  const ownerName = normalize(owner.container.childForFieldName("name")?.text ?? "");
  async function ancestor(start: MemberOwnerRef, match: typeof memberOf, seen: Set<string>, unproven?: SymbolDef) {
    const startKey = key(start);
    if (seen.has(startKey)) return;
    seen.add(startKey);
    const work = [start];
    for (const part of work) {
      let uncertain = false;
      const bases = await deps.baseOwnersOf(index, part, {
        classOnly: false,
        lexical: true,
        unresolved(spelling, simpleName) {
          if (unproven && simpleName && spelling.includes(".") && normalize(simpleName) === ownerName) uncertain = true;
        },
      });
      if (uncertain && unproven) return { ...unproven, unprovenReason: projectContract(ownerName) };
      for (const base of bases) {
        const id = key(base);
        if (seen.has(id)) continue;
        seen.add(id);
        const member = match(base);
        if (member) return member;
        work.push(base);
      }
    }
  }
  const inherited = await ancestor(owner, memberOf, new Set());
  if (inherited) return inherited;
  const checked = new Set([origin]);
  const unrelated = new Set<string>();
  for (const { file } of reverseReachableModules(index, [owner.file], { throughImports: true }).modules) {
    for (const candidate of moduleLocalDefinitionsNamed(index, file, target.localName)) {
      if (candidate.kind !== target.kind || !candidate.isMember) continue;
      const part = await deps.keywordClassRefFromDef(index, candidate).catch(ignoreQueryParseFailure);
      if (!part || part.context.sup.id !== owner.context.sup.id || checked.has(key(part))) continue;
      checked.add(key(part));
      const member = memberOf(part);
      if (!member) continue;
      const found = await ancestor(part, (base) => (key(base) === origin ? member : undefined), unrelated, member);
      if (found) return found;
    }
  }
}

async function supertypeRenameReason(args: Parameters<RenameHook>[0], rules: Rules) {
  const { index, deps, target } = args;
  if (!target.isMember && !rules.methodsWithoutMemberFlag) return undefined;
  const property = rules.properties && target.kind === SymbolKind.Variable;
  if (!property && target.kind !== SymbolKind.Function) return undefined;
  const owner = await deps.keywordClassRefFromDef(index, target).catch(ignoreQueryParseFailure);
  if (!owner) return undefined;
  const { context, container } = owner;
  const name = deps.nameNodeForDef(context, target);
  if (!name || name.parent?.type === "constructor_declaration") return undefined;
  const { id, normalizeIdentifier } = context.sup;
  const member = normalizeIdentifier(target.localName);
  if (member === rules.constructorName) return undefined;
  if (rules.methodsWithoutMemberFlag && member === normalizeIdentifier(container.childForFieldName("name")?.text ?? ""))
    return undefined;
  const marked = rules.marked?.(name);
  const acceptsUnmarked = rules.unmarked || undefined;
  const mayImplement = rules.unmarked !== false && !rules.hidden?.(name, owner) && !isPrivateDeclaration(id, name);
  if (!marked && !mayImplement && !rules.virtualMember) return undefined;
  const isStatic = rules.staticMembers && deps.hasStaticModifier(target, context, container);
  if (isStatic && rules.staticMembers === "exclude") return undefined;
  let outside: string | undefined;
  let possibleProjectType: string | undefined;
  let indexedMatch = false;
  const arity = target.callable?.arity?.maxArgs;
  const matchingMember = (part: MemberOwnerRef, match: "signature" | "virtual" | "name" = "signature") => {
    const { module, container, context } = part;
    const candidates = deps.findDirectLocalsWithinNode(
      module.locals,
      member,
      container,
      context,
      context.sup.normalizeIdentifier,
    );
    return candidates.find((candidate) => {
      const other = candidate.callable?.arity?.maxArgs;
      if (candidate.kind !== target.kind) return false;
      if (match !== "name" && arity !== undefined && other !== undefined && arity !== other) return false;
      if (rules.staticMembers && !!isStatic !== deps.hasStaticModifier(candidate, context, container)) return false;
      if (match !== "virtual" && rules.methodsWithoutMemberFlag) return true; // C++ can override a private base member.
      const token = deps.nameNodeForDef(context, candidate);
      if (match === "virtual") return !!token && !!(rules.marked?.(token) || rules.virtualMember?.(token));
      return !!token && !rules.hidden?.(token, part) && !isPrivateDeclaration(context.sup.id, token);
    });
  };
  if (rules.projectMethodNames && target.kind === SymbolKind.Function) {
    const partner = await projectMemberPartner(index, target, owner, deps, (part) => matchingMember(part, "name"));
    if (partner) return partner;
  }
  const todo = [{ owner, ancestor: false }];
  const seen = new Set<string>();
  for (const { owner: part, ancestor } of todo) {
    const key = `${fileIdentityKey(part.file)}:${part.container.startIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (marked && ancestor) indexedMatch ||= !!matchingMember(part);
    // The base member alone makes this an override, with or without the keyword.
    if (ancestor && rules.virtualMember && !marked && matchingMember(part, "virtual")) return PROJECT_OVERRIDE;
    if (rules.sharedParts) {
      const peers = await deps.resolveSharedOwnerContainers({
        index,
        ownerFile: part.file,
        ownerContainer: part.container,
        ownerSource: part.context.source,
        languageId: id,
      });
      for (const peer of peers) todo.push({ owner: peer, ancestor });
    }
    let unresolved: { spelling: string; simpleName: string | undefined }[] | undefined;
    const bases = await deps.baseOwnersOf(index, part, {
      classOnly: !!(rules.classOnly || isStatic),
      unresolved(spelling, simpleName) {
        if (marked || mayImplement) (unresolved ??= []).push({ spelling, simpleName });
      },
    });
    for (const { spelling, simpleName } of unresolved ?? []) {
      let projectType: string | undefined;
      if (simpleName) {
        for (const file of referenceModuleTable(index).entries) {
          for (const candidate of moduleLocalDefinitionsNamed(index, file.file, simpleName)) {
            if (!deps.declaresMembers(candidate) || !isDeclaredSymbol(candidate)) continue;
            if (candidate.cTag === "reference") continue;
            const ref = await deps.keywordClassRefFromDef(index, candidate).catch(ignoreQueryParseFailure);
            if (!sameTypeLanguage(part.context.sup.id, ref?.context.sup.id ?? file.support?.id ?? "")) continue;
            projectType ??= candidate.localName;
            // A name-only candidate is not an ancestor: check only the members it declares itself.
            const name = ref?.container.childForFieldName("name");
            const offset = candidate.range.start.index;
            const isOwnDeclaration =
              name && offset !== undefined && offset >= name.startIndex && offset < name.endIndex;
            if (ref && isOwnDeclaration && matchingMember(ref)) return projectContract(candidate.localName);
          }
        }
      }
      if (projectType) possibleProjectType ??= projectType;
      else {
        outside ??= spelling;
        if (mayImplement && acceptsUnmarked?.(spelling, part, member) !== false) return outsideContract(spelling);
      }
    }
    for (const base of bases) todo.push({ owner: base, ancestor: true });
  }
  if (!marked && rules.virtualMember?.(name)) {
    const offset = container.childForFieldName("name")?.startIndex;
    const def = owner.module.locals.find(
      (local) => local.kind === SymbolKind.Class && local.range.start.index === offset,
    );
    const descendants = def && args.relatedTypes(def, "sub");
    const reason = "Rename the member and its project overrides together.";
    if (!descendants?.complete) return reason;
    for (const subtype of descendants.definitions) {
      const part = await deps.keywordClassRefFromDef(index, subtype).catch(ignoreQueryParseFailure);
      if (!part || matchingMember(part, "name")) return reason;
    }
  }
  if (!marked) return undefined;
  if (indexedMatch) return rules.indexedOverrideRequiresFamilyRename ? PROJECT_OVERRIDE : undefined;
  if (possibleProjectType) return projectContract(possibleProjectType);
  const spelling = outside ?? rules.implicitBase;
  return spelling ? outsideContract(spelling) : "The override has no matching member in an indexed supertype.";
}

function withOutsideSupertype(rules: Rules, existing?: RenameHook): RenameHook {
  return async (args) => {
    const companions = existing ? await existing(args) : undefined;
    const reason = await supertypeRenameReason(args, rules);
    if (!reason) return companions;
    const result = { ...companions, definitions: companions?.definitions ?? [] };
    return typeof reason === "string"
      ? { ...result, supertypeReason: reason }
      : { ...result, supertypeReason: reason.unprovenReason ?? PROJECT_OVERRIDE, unprovenSite: reason };
  };
}

const ts = withOutsideSupertype({
  properties: true,
  constructorName: "constructor",
  staticMembers: "class-only",
  marked: (name) => hasModifier(name, "override_modifier", "override"),
  hidden: (name) =>
    name.type === "private_property_identifier" || hasModifier(name, "accessibility_modifier", "private"),
});
const javaEmpty = ["Object", "Cloneable", "java.lang.Object", "java.io.Serializable", "java.lang.Cloneable"];
const pythonEmpty = ["object", "abc.ABC", "typing.Generic", "typing.Protocol", "typing_extensions.Protocol"];
const javaMarkers = ["Override", "java.lang.Override"];
const pythonMarkers = ["override", "typing.override", "typing_extensions.override"];
const phpMarker = (node: SyntaxNodeLike) =>
  ["override", "\\override"].includes(foldPhpIdentifierCase(node.namedChildren[0]?.text ?? ""));
const swift: Rules = {
  properties: true,
  sharedParts: true,
  marked: overrideModifier,
  hidden: (name, owner) => isSwiftFileHiddenSharedOwnerMember(owner.context.sup.id, name),
  unmarked(base, { container }) {
    if (["Sendable", "AnyObject", "Swift.Sendable", "Swift.AnyObject"].includes(base)) return false;
    const rawValueType = /^(?:Swift\.)?(?:String|Character|Float|Double|U?Int(?:8|16|32|64)?)$/u.test(base);
    return !rawValueType || container.childForFieldName("declaration_kind")?.text !== "enum";
  },
};

const cppOutsideSupertype = withOutsideSupertype({
  methodsWithoutMemberFlag: true,
  staticMembers: "exclude",
  hidden: cppPrivate,
  marked: cppOverride,
  virtualMember: cppVirtual,
  indexedOverrideRequiresFamilyRename: true,
});

export const externalSupertypeRenames = {
  cpp: (args: Parameters<RenameHook>[0]) => cppOutsideSupertype({ ...args, target: args.declaration ?? args.target }),
  java: withOutsideSupertype({
    implicitBase: "Object",
    staticMembers: "exclude",
    marked: (name) =>
      childrenOf(name.parent, "modifiers")?.some((n) => javaMarkers.includes(n.childForFieldName("name")?.text ?? "")),
    unmarked: (base, owner) =>
      !javaEmpty.includes(owner.module.imports.find((imp) => imp.kind === "named" && imp.local === base)?.from ?? base),
  }),
  kotlin: withOutsideSupertype({ properties: true, unmarked: false, marked: overrideModifier, implicitBase: "Any" }),
  php: withOutsideSupertype({
    constructorName: "__construct",
    marked: (name) => childrenOf(name.parent, "attribute_list")?.some((group) => group.namedChildren.some(phpMarker)),
    hidden: (name) => hasModifier(name, "visibility_modifier", "private"),
    // Countable has exactly one requirement. Unknown interfaces do not prove an unmarked method is a witness.
    unmarked(base, { context, container, module }, member) {
      if (foldPhpIdentifierCase(member) !== "count") return false;
      const { source, tree } = context;
      const [canonical] = canonicalPhpReferenceNames(base, source, tree, container, {
        imports: module.imports,
        role: "class",
      });
      return !!canonical && foldPhpIdentifierCase(canonical) === "countable";
    },
  }),
  python: withOutsideSupertype({
    properties: true,
    projectMethodNames: true,
    constructorName: "__init__",
    implicitBase: "object",
    marked: (name) =>
      name.parent?.parent?.namedChildren.some(
        (node) => node.type === "decorator" && pythonMarkers.includes(node.namedChildren[0]?.text ?? ""),
      ),
    hidden: (name) => name.text.startsWith("__") && !name.text.endsWith("__"),
    unmarked(base, owner) {
      const dot = base.indexOf(".");
      if (dot !== -1) {
        const qualifier = base.slice(0, dot);
        const alias = owner.module.imports.find(
          (imp) => imp.kind === "namespace" && imp.explicitAlias && imp.localNS === qualifier,
        );
        return !pythonEmpty.includes(alias ? alias.from + base.slice(dot) : base);
      }
      const binding = owner.module.imports.find((imp) => imp.kind === "named" && imp.local === base);
      return !pythonEmpty.includes(binding?.kind === "named" ? `${binding.from}.${binding.imported}` : base);
    },
  }),
  ruby: withOutsideSupertype({ constructorName: "initialize", hidden: rubyPrivate, classOnly: true }),
  swift: (existing: RenameHook) => withOutsideSupertype(swift, existing),
  ts,
};
