import type { SyntaxNodeLike } from "../../languages/types.js";
import { foldPhpIdentifierCase } from "../../util/identifiers.js";
import { fileIdentityKey } from "../../util/paths.js";
import { isJvmLanguage } from "../../util/syntax-tree.js";
import { isDeclaredSymbol } from "../declarations.js";
import {
  isPrivateDeclaration,
  isSwiftCrossFileHiddenSharedOwnerMember,
  isSwiftFileHiddenSharedOwnerMember,
} from "../declaration-visibility.js";
import { canonicalPhpReferenceNames, phpTraitUseDeclarations, phpTraitUseNames } from "../navigation-php.js";
import { moduleLocalDefinitionsNamed } from "../navigation-resolve.js";
import { ignoreQueryParseFailure } from "../parsed-cache.js";
import { referenceModuleTable } from "../reference-query-index.js";
import { phpNamespaceSymbolIndexFor, resolvePhpTraitUse } from "../php-namespace-symbols.js";
import { SymbolKind, type ProjectIndex, type SymbolDef } from "../types.js";
import type { MemberLookupPolicy, MemberOwnerRef } from "./types.js";

type RenameHook = NonNullable<MemberLookupPolicy["renameCompanions"]>;
type Rules = {
  properties?: true;
  implicitBase?: string;
  constructorName?: string;
  methodsWithoutMemberFlag?: true;
  classOnly?: true;
  staticMembers?: "exclude";
  sharedParts?: true;
  marked?: (name: SyntaxNodeLike) => boolean | undefined;
  virtualMember?: (name: SyntaxNodeLike) => boolean;
  indexedOverrideRequiresFamilyRename?: true;
  indexedMethods?: "php" | "swift";
  hidden?: (name: SyntaxNodeLike, owner: MemberOwnerRef) => boolean;
  unmarked?: false | ((base: string, owner: MemberOwnerRef, member: string, declaration: SyntaxNodeLike) => boolean);
  unresolvedBase?(
    index: ProjectIndex,
    spelling: string,
    owner: MemberOwnerRef,
    target: SymbolDef,
  ): { name: string; project?: true } | undefined;
  composedBases?(
    args: Parameters<RenameHook>[0],
    owner: MemberOwnerRef,
    unresolved: (spelling: string) => void,
  ): Promise<readonly MemberOwnerRef[]>;
};

const childrenOf = (node: SyntaxNodeLike | null | undefined, type: string) =>
  node?.namedChildren.find((child) => child.type === type)?.namedChildren;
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
  return left === right || (isJvmLanguage(left) && isJvmLanguage(right));
}

export const outsideContract = (spelling: string) =>
  `Renaming this member may break its contract with the outside supertype ${spelling}.`;
const PROJECT_OVERRIDE = "Rename the overriding member and its project base member together.";
const PROJECT_OVERRIDES = "Rename the member and its project overrides together.";
const projectContract = (name: string) => `The override link to the project type ${name} could not be proven.`;
const isSwiftStatic = (name: SyntaxNodeLike) =>
  childrenOf(name.parent, "modifiers")?.some((node) => node.type === "property_modifier" && node.text === "static");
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
  if ((rules.indexedMethods === "php" ? foldPhpIdentifierCase(member) : member) === rules.constructorName)
    return undefined;
  if (rules.methodsWithoutMemberFlag && member === normalizeIdentifier(container.childForFieldName("name")?.text ?? ""))
    return undefined;
  const marked = rules.marked?.(name);
  const acceptsUnmarked = rules.unmarked || undefined;
  const privateMember = isPrivateDeclaration(id, name);
  const hiddenMember = rules.hidden?.(name, owner);
  const mayImplement = rules.unmarked !== false && !hiddenMember && !privateMember;
  const indexedMethods = rules.indexedMethods;
  const checksIndexedMethod =
    !!indexedMethods &&
    !privateMember &&
    !property &&
    (indexedMethods === "php" ? !hiddenMember : !isSwiftStatic(name));
  if (!marked && !mayImplement && !rules.virtualMember && !checksIndexedMethod) return undefined;
  const isStatic = rules.staticMembers && deps.hasStaticModifier(target, context, container);
  if (isStatic) return undefined;
  let outside: string | undefined;
  let possibleProjectType: string | undefined;
  let indexedMatch = false;
  const methodIsStatic = checksIndexedMethod && deps.hasStaticModifier(target, context, container);
  const arity = target.callable?.arity?.maxArgs;
  const matchingMember = (
    part: MemberOwnerRef,
    match: "signature" | "virtual" | "name" | "base" | "override" = "signature",
  ) => {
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
      if (
        (match === "signature" || match === "virtual") &&
        arity !== undefined &&
        other !== undefined &&
        arity !== other
      )
        return false;
      if (rules.staticMembers && deps.hasStaticModifier(candidate, context, container)) return false;
      if (match !== "virtual" && rules.methodsWithoutMemberFlag) return true; // C++ can override a private base member.
      const token = deps.nameNodeForDef(context, candidate);
      if (match === "virtual") return !!token && !!(rules.marked?.(token) || rules.virtualMember?.(token));
      if (!token || isPrivateDeclaration(context.sup.id, token)) return false;
      const family = match === "base" || match === "override";
      if (!family || indexedMethods === "php") {
        if (rules.hidden?.(token, part)) return false;
        if (!family) return true;
      }
      if (args.includesDeclaration(candidate)) return false;
      if (indexedMethods === "swift") {
        if (isSwiftStatic(token)) return false;
        const hidden =
          match === "base"
            ? isSwiftCrossFileHiddenSharedOwnerMember(id, owner.file, part.file, token)
            : isSwiftCrossFileHiddenSharedOwnerMember(id, part.file, owner.file, name);
        if (hidden) return false;
      }
      return deps.hasStaticModifier(candidate, context, container) === methodIsStatic;
    });
  };
  const todo = [{ owner, ancestor: false }];
  const seen = new Set<string>();
  for (const { owner: part, ancestor } of todo) {
    const key = `${fileIdentityKey(part.file)}:${part.container.startIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (marked && ancestor) indexedMatch ||= !!matchingMember(part);
    if (ancestor && checksIndexedMethod && matchingMember(part, "base")) return PROJECT_OVERRIDE;
    if (!ancestor && checksIndexedMethod) {
      const offset = part.container.childForFieldName("name")?.startIndex;
      const nominal =
        offset === undefined
          ? undefined
          : part.module.locals.find((local) => deps.declaresMembers(local) && local.range.start.index === offset);
      if (nominal) {
        // PHP trait composition is recorded in the hierarchy, not in the declared class base clauses.
        const directions = indexedMethods === "php" ? (["super", "sub"] as const) : (["sub"] as const);
        for (const direction of directions) {
          const related = args.relatedTypes(nominal, direction);
          const reason = direction === "super" ? PROJECT_OVERRIDE : PROJECT_OVERRIDES;
          for (const definition of related?.definitions ?? []) {
            const ref = await deps.keywordClassRefFromDef(index, definition).catch(ignoreQueryParseFailure);
            if (ref && matchingMember(ref, direction === "super" ? "base" : "override")) return reason;
          }
          if (related && !related.complete) return reason;
        }
      }
    }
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
    const report = (spelling: string, simpleName?: string) => {
      if (marked || mayImplement) (unresolved ??= []).push({ spelling, simpleName });
    };
    const bases = await deps.baseOwnersOf(index, part, {
      classOnly: !!(rules.classOnly || isStatic),
      unresolved: report,
    });
    const composed = await rules.composedBases?.(args, part, report);
    for (const { spelling, simpleName } of unresolved ?? []) {
      if (rules.unresolvedBase) {
        const base = rules.unresolvedBase(index, spelling, part, target);
        if (base?.project) return projectContract(base.name);
        if (base) {
          outside ??= base.name;
          if (mayImplement) return outsideContract(base.name);
        }
        continue;
      }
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
        if (mayImplement && acceptsUnmarked?.(spelling, part, member, name) !== false) return outsideContract(spelling);
      }
    }
    for (const base of bases) todo.push({ owner: base, ancestor: true });
    if (composed) for (const base of composed) todo.push({ owner: base, ancestor: true });
  }
  if (!marked && rules.virtualMember?.(name)) {
    const offset = container.childForFieldName("name")?.startIndex;
    const def = owner.module.locals.find(
      (local) => local.kind === SymbolKind.Class && local.range.start.index === offset,
    );
    const descendants = def && args.relatedTypes(def, "sub");
    const reason = PROJECT_OVERRIDES;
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
    return { ...companions, definitions: companions?.definitions ?? [], supertypeReason: reason };
  };
}

const javaEmpty = ["Object", "Cloneable", "java.lang.Object", "java.io.Serializable", "java.lang.Cloneable"];
const javaMarkers = ["Override", "java.lang.Override"];
const phpMarker = (node: SyntaxNodeLike) =>
  ["override", "\\override"].includes(foldPhpIdentifierCase(node.namedChildren[0]?.text ?? ""));
// The members that known supertypes outside the index declare for others to fill.
const PHPUNIT_HOOKS =
  "setup teardown setupbeforeclass teardownafterclass assertpreconditions assertpostconditions " +
  "onnotsuccessfultest run runtest runbare count tostring getname $backupglobals $backupglobalsblacklist " +
  "$backupglobalsexcludelist $backupstaticattributes $preserveglobalstate $runtestinseparateprocess";
const PHP_THROWABLE_METHODS = "getmessage getcode getfile getline gettrace getprevious gettraceasstring __tostring";
const PHP_KNOWN_MEMBERS = new Map([
  ["stdclass", ""],
  ["countable", "count"],
  ["traversable", ""],
  ["iterator", "current key next rewind valid"],
  ["iteratoraggregate", "getiterator"],
  ["arrayaccess", "offsetexists offsetget offsetset offsetunset"],
  ["jsonserializable", "jsonserialize"],
  ["stringable", "__tostring"],
  ["throwable", PHP_THROWABLE_METHODS],
  ["exception", `${PHP_THROWABLE_METHODS} __construct __wakeup $message $code $file $line`],
  ["phpunit\\framework\\testcase", PHPUNIT_HOOKS],
]);

function phpPrivate(name: SyntaxNodeLike): boolean {
  let parent = name.parent;
  if (parent?.type === "variable_name") parent = parent.parent;
  if (parent?.type === "const_element" || parent?.type === "property_element") parent = parent.parent;
  return !!parent?.namedChildren.some((node) => node.type === "visibility_modifier" && node.text === "private");
}

const phpUnresolvedBase: NonNullable<Rules["unresolvedBase"]> = (index, spelling, owner, target) => {
  const { source, tree } = owner.context;
  const [name] = canonicalPhpReferenceNames(spelling, source, tree, owner.container, {
    imports: owner.module.imports,
    role: "class",
  });
  if (!name) return;
  const key = foldPhpIdentifierCase(name);
  if (phpNamespaceSymbolIndexFor(index)?.classes.has(key)) return { name, project: true };
  const members = PHP_KNOWN_MEMBERS.get(key);
  if (members === undefined) {
    // A runner finds a test by its name. No base asks for it.
    const discovered = owner.context.sup.identifierValidation?.discoveredTestNames;
    const isTest = discovered?.some(({ files, methods }) => files.test(target.file) && methods?.test(target.localName));
    return isTest ? undefined : { name };
  }
  if (` ${members} `.includes(` ${foldPhpIdentifierCase(target.localName)} `)) return { name };
};

const phpComposedBases: NonNullable<Rules["composedBases"]> = async ({ index, deps }, owner, unresolved) => {
  const refs: MemberOwnerRef[] = [];
  for (const use of phpTraitUseDeclarations(owner.container)) {
    for (const name of phpTraitUseNames(use)) {
      const def = resolvePhpTraitUse(index, owner.module, owner.context, name);
      const ref = def && (await deps.keywordClassRefFromDef(index, def).catch(ignoreQueryParseFailure));
      if (ref) refs.push(ref);
      else unresolved(name.text);
    }
  }
  return refs;
};

const swift: Rules = {
  properties: true,
  sharedParts: true,
  indexedMethods: "swift",
  marked: overrideModifier,
  hidden: (name, owner) => isSwiftFileHiddenSharedOwnerMember(owner.context.sup.id, name),
  unmarked(base, { container }, _member, declaration) {
    if (["Sendable", "AnyObject", "Swift.Sendable", "Swift.AnyObject"].includes(base)) return false;
    // The case is not a CodingKey witness. Swift's implicit-name guard handles its synthesized string value.
    if ((base === "CodingKey" || base === "Swift.CodingKey") && declaration.parent?.type === "enum_entry") return false;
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
  cpp: async (args: Parameters<RenameHook>[0]) => {
    const { kind, localName } = args.target;
    if (kind === SymbolKind.Function && (localName === "begin" || localName === "end")) {
      return {
        definitions: [],
        unprovenReason: `A C++ range-based for can call "${localName}" without a written use.`,
      };
    }
    return cppOutsideSupertype({ ...args, target: args.declaration ?? args.target });
  },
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
    properties: true,
    constructorName: "__construct",
    indexedMethods: "php",
    marked: (name) => childrenOf(name.parent, "attribute_list")?.some((group) => group.namedChildren.some(phpMarker)),
    hidden: phpPrivate,
    unresolvedBase: phpUnresolvedBase,
    composedBases: phpComposedBases,
  }),
  ruby: withOutsideSupertype({ constructorName: "initialize", hidden: rubyPrivate, classOnly: true }),
  swift: (existing: RenameHook) => withOutsideSupertype(swift, existing),
};
