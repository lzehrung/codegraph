import type { CallableArity, CallableIdentity } from "../languages/callable-arity.js";
import type { SyntaxNodeLike } from "../languages/types.js";
import type { SymbolDef } from "./types.js";
import { typescriptCollapsedOverloadTarget } from "./ts-callables.js";
import { ecmaPrivateNameKey, foldPhpIdentifierCase } from "../util/identifiers.js";
import type { MemberScope, MemberSelectionOptions } from "./member-selection-types.js";

type PrivateNameResolution =
  | { status: "resolved"; definitions: SymbolDef[]; target: SymbolDef | null; owner: SyntaxNodeLike }
  | { status: "ambiguous"; owner: SyntaxNodeLike }
  | { status: "not_found" };

/** Accessor and static modifiers are syntax children before the private declaration's name. */
function privateMemberModifiers(
  declaration: SyntaxNodeLike,
  name: SyntaxNodeLike,
): { accessor: "get" | "set" | null; isStatic: boolean } {
  let accessor: "get" | "set" | null = null;
  let isStatic = false;
  for (let index = 0; ; index += 1) {
    const child = declaration.child(index);
    if (!child || child.startIndex >= name.startIndex) break;
    if (child.type === "get" || child.type === "set") accessor = child.type;
    if (child.type === "static") isStatic = true;
  }
  return { accessor, isStatic };
}

/**
 * Private names belong to the nearest enclosing class body that declares them, independently of
 * the receiver's type. An unindexed or conflicting declaration still shadows outer classes.
 */
export function resolveEcmaPrivateName(
  node: SyntaxNodeLike,
  locals: readonly SymbolDef[],
  requestedName?: string,
): PrivateNameResolution {
  if (node.type !== "private_property_identifier") return { status: "not_found" };
  const name = ecmaPrivateNameKey(requestedName ?? node.text);
  for (let body = node.parent; body; body = body.parent) {
    if (body.type !== "class_body") continue;
    const definitions: SymbolDef[] = [];
    const accessorKinds: string[] = [];
    let overloadStatic: boolean | undefined;
    let validOverloadGroup = true;
    for (const member of body.namedChildren) {
      const declaredName = member.childForFieldName("name") ?? member.childForFieldName("property");
      if (declaredName?.type !== "private_property_identifier") continue;
      if (ecmaPrivateNameKey(declaredName.text) !== name) continue;
      const definition = locals.find(
        (local) =>
          local.range.start.index === declaredName.startIndex && local.range.end.index === declaredName.endIndex,
      );
      if (!definition) return { status: "ambiguous", owner: body };
      definitions.push(definition);
      const { accessor, isStatic } = privateMemberModifiers(member, declaredName);
      if (accessor) accessorKinds.push(`${isStatic ? "static:" : "instance:"}${accessor}`);
      if (overloadStatic === undefined) overloadStatic = isStatic;
      if (overloadStatic !== isStatic) validOverloadGroup = false;
      const signature = member.type === "method_signature" && definition.callable?.role === "signature";
      const implementation = member.type === "method_definition" && definition.callable?.role === "implementation";
      if (accessor || (!signature && !implementation)) validOverloadGroup = false;
    }
    if (!definitions.length) continue;
    if (definitions.length === 1) return { status: "resolved", definitions, target: definitions[0]!, owner: body };
    const instanceAccessorPair = accessorKinds.includes("instance:get") && accessorKinds.includes("instance:set");
    const staticAccessorPair = accessorKinds.includes("static:get") && accessorKinds.includes("static:set");
    const accessorPair = definitions.length === 2 && (instanceAccessorPair || staticAccessorPair);
    if (accessorPair) return { status: "resolved", definitions, target: null, owner: body };
    if (validOverloadGroup) {
      const implementation = typescriptCollapsedOverloadTarget(definitions, (definition) => definition.callable);
      if (implementation) return { status: "resolved", definitions, target: implementation, owner: body };
    }
    return { status: "ambiguous", owner: body };
  }
  return { status: "not_found" };
}

/** A consumer supplies indexed owners or graph ownership edges without changing lookup order. */
export type MemberModel<Owner, Member> = {
  ownerKey(owner: Owner): string;
  members(owner: Owner): readonly Member[];
  supertypes(owner: Owner, classOnly: boolean): readonly Owner[];
  name(member: Member): string;
  key(member: Member): string;
  callable(member: Member): CallableIdentity | undefined;
  /** Kotlin function-valued properties participate in call selection without becoming method declarations. */
  invocationArity?(member: Member): CallableArity | null | undefined;
  scope(member: Member): MemberScope;
  visible(member: Member, useFile: string): boolean;
  /** PHP traits compose into a class ahead of inherited base members. */
  isTraitOwner?(owner: Owner): boolean;
  /** An abstract PHP trait method requires an implementation from the class or its ancestors. */
  isAbstractTraitMember?(member: Member): boolean;
  /**
   * A PHP interface: it declares members for the classes that implement it and never supplies one, so a class reads a
   * member from its own body, its composed owners, and its parent classes first. Selection reads such an owner only when
   * no class or composed owner of the hierarchy declares the name.
   */
  isContractOwner?(owner: Owner): boolean;
  /** A PHP adaptation with no own declaration blocks only that name, including through subclasses. */
  unresolvedMember?(owner: Owner, name: string): boolean;
  /**
   * A PHP owner `use`s a trait that no indexed declaration names. Its members are unknown, so when no member composed
   * into the owner is named, an inherited one is not proven to be the one the owner resolves.
   */
  composesUnprovenTrait?(owner: Owner): boolean;
  /** Only needed by languages that inherit otherwise hidden overloads. */
  sameSignature?(derived: Member, inherited: Member): boolean;
  /** Syntax-specific call compatibility beyond argument count; an unproven shape keeps the candidate. */
  acceptsCall?(member: Member): boolean;
  /**
   * Whether the call's syntax fits this member when only the argument count may differ (labels agree, trailing
   * parameters are omitted or extra unlabeled arguments are passed). Labels never reject a lone candidate: it stays
   * the target of a call whose count fits it, and of a miscounted call where `keepUniqueArityMismatch` allows. Among
   * competing candidates a label that does not fit rejects one; when labels fit none, the one candidate whose argument
   * count fits stands in, as it did before labels were considered. Defaults to `acceptsCall`, so only a language that
   * separates a label mismatch from a count mismatch sets it.
   */
  fitsCall?(member: Member): boolean;
};

export type MemberSelection<Member> =
  | { status: "none"; named: false }
  | { status: "unique"; named: true; member: Member }
  | {
      status: "ambiguous";
      named: true;
      /** Every named member rejects the call and none stands in for it: the name is hidden, not contested. */
      inapplicable?: true;
      /** No composed trait names the member, but a trait that no indexed declaration names may still declare it. */
      unprovenTrait?: true;
    };

const MAX_DEPTH = 16;

function accepts(range: CallableArity | null | undefined, count: number | null): boolean {
  return count === null || !range || (count >= range.minArgs && (range.maxArgs === null || count <= range.maxArgs));
}
/** Whether the call's argument count fits the member, whatever its labels. */
function acceptsCount<Owner, Member>(model: MemberModel<Owner, Member>, member: Member, count: number | null): boolean {
  return accepts(model.callable(member)?.arity ?? model.invocationArity?.(member), count);
}
/**
 * Where labels cannot choose a stand-in among competing candidates, the argument count does: the one candidate whose
 * count fits, as it did before labels were considered. Only a language with labels (`fitsCall`) asks.
 */
function onlyCountFit<Owner, Member>(
  model: MemberModel<Owner, Member>,
  candidates: readonly Member[],
  count: number | null,
): Member | undefined {
  if (!model.fitsCall || candidates.length < 2) return undefined;
  let found: Member | undefined;
  for (const member of candidates) {
    if (!acceptsCount(model, member, count)) continue;
    if (found !== undefined) return undefined;
    found = member;
  }
  return found;
}

/** Fold equivalent declarations only after their overload signatures have been checked. */
function distinctCandidates<Owner, Member>(
  candidates: readonly Member[],
  model: MemberModel<Owner, Member>,
  count: number | null,
): readonly Member[] {
  if (candidates.length < 2) return candidates;
  const groups = new Map<string, Member[]>();
  for (const member of candidates) {
    const key = model.key(member);
    const group = groups.get(key);
    if (group) group.push(member);
    else groups.set(key, [member]);
  }
  const selected: Member[] = [];
  for (const group of groups.values()) {
    const implementation = group.filter((member) => model.callable(member)?.role === "implementation");
    if (implementation.length === 1 && group.length > 1) {
      const signatures = group.filter((member) => model.callable(member)?.role === "signature");
      if (signatures.length && !signatures.some((member) => accepts(model.callable(member)?.arity, count))) continue;
      selected.push(implementation[0]!);
      continue;
    }
    if (group.length > 1 && group.some((member) => model.callable(member)?.role)) {
      selected.push(...group);
      continue;
    }
    selected.push(group[0]!);
  }
  return selected;
}

/** A call keeps function-valued properties beside methods, while a plain read still names the property. */
function preferByUse<Owner, Member>(
  candidates: readonly Member[],
  model: MemberModel<Owner, Member>,
  options: MemberSelectionOptions,
): readonly Member[] {
  if (candidates.length < 2 || (!options.callSite && !options.valueRead)) return candidates;
  const matching = candidates.filter((member) =>
    options.callSite
      ? !!model.callable(member) || model.invocationArity?.(member) !== undefined
      : !model.callable(member),
  );
  return matching.length ? matching : candidates;
}

function memberNameMatches<Owner, Member>(
  member: Member,
  model: MemberModel<Owner, Member>,
  options: MemberSelectionOptions,
  queryName: string,
): boolean {
  const name = model.name(member);
  if (!options.caseInsensitiveCallableNames) {
    if (name === queryName) return true;
    return options.normalizeIdentifier ? options.normalizeIdentifier(name) === queryName : false;
  }
  if (model.callable(member)) return foldPhpIdentifierCase(name) === queryName;
  if (name === options.name) return true;
  return name.startsWith("$") && !options.name.startsWith("$") && name.slice(1) === options.name;
}
/** A hidden ancestor makes a mismatched shallow declaration no longer the only candidate. */
function hasNamedAncestor<Owner, Member>(
  level: readonly Owner[],
  model: MemberModel<Owner, Member>,
  options: MemberSelectionOptions,
  queryName: string,
  skipped: ((owner: Owner) => boolean) | undefined,
): boolean {
  const seen = new Set(level.map((owner) => model.ownerKey(owner)));
  let parents = level.flatMap((owner) => model.supertypes(owner, false));
  for (let depth = 0; depth < MAX_DEPTH && parents.length; depth += 1) {
    const next: Owner[] = [];
    for (const owner of parents) {
      const key = model.ownerKey(owner);
      if (seen.has(key) || skipped?.(owner)) continue;
      seen.add(key);
      for (const member of model.members(owner)) {
        if (
          memberNameMatches(member, model, options, queryName) &&
          model.visible(member, options.useFile) &&
          (!options.separateMemberScopes || options.scope === "any" || model.scope(member) === options.scope)
        )
          return true;
      }
      next.push(...model.supertypes(owner, false));
    }
    parents = next;
  }
  return false;
}

/**
 * PHP composes a trait into the class that uses it, and the traits it uses into that trait, so a composed member comes
 * before any inherited one. A hierarchy walk searches the `composed` owners of a depth, and theirs in turn, before the
 * `inherited` owners above it. Navigation and the detailed graph share this order.
 */
export function splitComposedOwners<Owner>(
  owners: readonly Owner[],
  isComposed: (owner: Owner) => boolean,
): { composed: Owner[]; inherited: Owner[] } {
  const composed: Owner[] = [];
  const inherited: Owner[] = [];
  for (const owner of owners) (isComposed(owner) ? composed : inherited).push(owner);
  return { composed, inherited };
}
/**
 * Level-order member lookup shared by navigation and the detailed call graph. Where the model marks contract owners
 * (`isContractOwner`), the walk first skips them: a member that a class or composed owner of the hierarchy declares is
 * the one the class inherits, at whatever depth. Only a name that none of them declares reads the contract owners, in
 * the same level order as every other owner.
 */
export function selectMember<Owner, Member>(
  starts: readonly Owner[],
  model: MemberModel<Owner, Member>,
  options: MemberSelectionOptions,
): MemberSelection<Member> {
  if (model.isContractOwner) {
    const fromClasses = walkMembers(starts, model, options, (owner) => !!model.isContractOwner?.(owner));
    if (fromClasses.named) return fromClasses;
  }
  return walkMembers(starts, model, options, undefined);
}

/** One level-order walk of `selectMember`, never entering a supertype that `skipped` names. */
function walkMembers<Owner, Member>(
  starts: readonly Owner[],
  model: MemberModel<Owner, Member>,
  options: MemberSelectionOptions,
  skipped: ((owner: Owner) => boolean) | undefined,
): MemberSelection<Member> {
  let level = options.startAtAncestor ? starts.flatMap((owner) => model.supertypes(owner, true)) : [...starts];
  if (skipped && options.startAtAncestor) level = level.filter((owner) => !skipped(owner));
  const visited = new Set(starts.map((owner) => model.ownerKey(owner)));
  const overloadState: {
    subclasses: Map<string, Set<string>>;
    declarations: Array<{ member: Member; owner: string }>;
    accepted: Array<{ member: Member; owner: string }>;
  } | null = options.inheritOverloads ? { subclasses: new Map(), declarations: [], accepted: [] } : null;
  let lenient: Member | undefined;
  // Whether a level nearer the receiver already declares the name.
  let nameDeclared = false;
  let named = false;
  const queryName = options.caseInsensitiveCallableNames
    ? foldPhpIdentifierCase(options.name)
    : (options.normalizeIdentifier?.(options.name) ?? options.name);
  const phpTraits = options.caseInsensitiveCallableNames ? model : undefined;
  const classOnly =
    !!options.classAncestorsOnly || (!!options.startAtAncestor && !options.caseInsensitiveCallableNames);
  const composing = phpTraits && (phpTraits.isTraitOwner || phpTraits.composesUnprovenTrait) ? phpTraits : undefined;
  // PHP searches the traits composed into a class, to any depth, before its parent (`splitComposedOwners`). The walk
  // stays at one inheritance depth while `level` holds composed traits, and the inherited owners wait in `deferred`.
  let composedLevel = false;
  let deferred: Owner[] = [];
  // The owners whose composed traits this depth searched, kept until a trait that no declaration names matters.
  let composition: Owner[] = [];
  let traitChain = 0;
  let depth = 0;
  while (level.length && depth < MAX_DEPTH) {
    const candidates: Member[] = [];
    const owners = overloadState ? new Map<Member, string>() : undefined;
    let unresolved = false;
    for (const owner of level) {
      const ownerKey = model.ownerKey(owner);
      if (composing?.composesUnprovenTrait) composition.push(owner);
      const composedTrait =
        phpTraits?.isTraitOwner?.(owner) && (composedLevel || depth !== 0 || options.startAtAncestor);
      let ownerNamed = false;
      for (const member of model.members(owner)) {
        if (!memberNameMatches(member, model, options, queryName) || !model.visible(member, options.useFile)) continue;
        if (composedTrait && phpTraits?.isAbstractTraitMember?.(member)) continue;
        ownerNamed = true;
        const matchesScope = options.scope === "any" || model.scope(member) === options.scope;
        if (matchesScope || !options.separateMemberScopes) named = true;
        if (matchesScope) {
          candidates.push(member);
          owners?.set(member, ownerKey);
        }
        if (options.firstDeclarationWins && (matchesScope || !options.separateMemberScopes)) break;
      }
      if (!ownerNamed && phpTraits?.unresolvedMember?.(owner, queryName)) unresolved = true;
    }
    if (unresolved) return { status: "ambiguous", named: true };
    const distinct = distinctCandidates(candidates, model, options.argumentCount);
    const byUse = preferByUse(distinct, model, options);
    const unique = model.acceptsCall ? byUse.filter((member) => model.acceptsCall?.(member)) : byUse;
    // Members that can stand in for a miscounted call. A lone candidate stays whatever its labels; a label that does
    // not fit rejects a candidate only when another one competes.
    let standIns = unique;
    if (model.fitsCall) standIns = byUse.length === 1 ? byUse : byUse.filter((member) => model.fitsCall?.(member));
    const standsInAlone = standIns.length === 1 && (!model.invocationArity || distinct.length === 1);
    if (!overloadState) {
      if (named) {
        let match: Member | undefined;
        for (const member of unique) {
          const arity = model.callable(member)?.arity ?? model.invocationArity?.(member);
          if (!accepts(arity, options.argumentCount)) continue;
          if (match !== undefined) return { status: "ambiguous", named: true };
          match = member;
        }
        if (match !== undefined) return { status: "unique", named: true, member: match };
        // No member accepts the call. A lone mismatched member still stands in for it unless an ancestor declares
        // the name too, which leaves the target open instead of proving the name hidden.
        const loneArityMismatch = options.keepUniqueArityMismatch && standsInAlone;
        if (loneArityMismatch) {
          if (hasNamedAncestor(level, model, options, queryName, skipped)) return { status: "ambiguous", named: true };
          return { status: "unique", named: true, member: standIns[0]! };
        }
        return { status: "ambiguous", named: true, inapplicable: true };
      }
    }
    if (overloadState) {
      for (const member of unique) {
        const owner = owners?.get(member) ?? "";
        const descendants = overloadState.subclasses.get(owner);
        if (
          overloadState.declarations.some(
            (entry) => descendants?.has(entry.owner) && model.sameSignature?.(entry.member, member),
          )
        )
          continue;
        overloadState.declarations.push({ member, owner });
        const arity = model.callable(member)?.arity ?? model.invocationArity?.(member);
        if (accepts(arity, options.argumentCount)) {
          overloadState.accepted.push({ member, owner });
        }
      }
      // A lone stand-in serves a miscounted call only where the language keeps one. A call that merely mislabels it
      // always reaches it: its count fits, and labels never reject a lone candidate.
      const standIn = standsInAlone ? standIns[0] : undefined;
      const mislabeledOnly =
        !!model.fitsCall && standIn !== undefined && acceptsCount(model, standIn, options.argumentCount);
      const mayStandIn = standIn !== undefined && (options.keepUniqueArityMismatch || mislabeledOnly);
      // The receiver's own type offers the stand-in, or, where the walk allows, the first level that declares the name.
      const standInLevel = options.standInAtFirstDeclaringLevel ? !nameDeclared : depth === 0;
      if (lenient === undefined && standInLevel) {
        const countPool = model.fitsCall && standIns.length ? standIns : byUse;
        lenient = mayStandIn ? standIn : onlyCountFit(model, countPool, options.argumentCount);
      }
      if (byUse.length) nameDeclared = true;
    }
    const next: Owner[] = [];
    for (const owner of level) {
      const child = model.ownerKey(owner);
      for (const parent of model.supertypes(owner, classOnly)) {
        if (skipped?.(parent)) continue;
        const key = model.ownerKey(parent);
        if (overloadState) {
          const descendants = overloadState.subclasses.get(key) ?? new Set<string>();
          descendants.add(child);
          for (const descendant of overloadState.subclasses.get(child) ?? []) descendants.add(descendant);
          overloadState.subclasses.set(key, descendants);
        }
        if (visited.has(key)) continue;
        visited.add(key);
        next.push(parent);
      }
    }
    if (composing) {
      const { composed, inherited } = splitComposedOwners(next, (owner) => !!composing.isTraitOwner?.(owner));
      deferred.push(...inherited);
      if (composed.length && traitChain < MAX_DEPTH) {
        level = composed;
        composedLevel = true;
        traitChain += 1;
        continue;
      }
      // No member composed into this depth is named, and a trait that no declaration names may still declare it.
      if (composition.some((owner) => composing.composesUnprovenTrait?.(owner))) {
        return { status: "ambiguous", named: true, unprovenTrait: true };
      }
      composition = [];
      composedLevel = false;
      traitChain = 0;
      level = deferred;
      deferred = [];
    } else {
      level = next;
    }
    depth += 1;
  }
  if (overloadState?.accepted.length === 1)
    return { status: "unique", named: true, member: overloadState.accepted[0]!.member };
  if (overloadState && overloadState.accepted.length > 1) return { status: "ambiguous", named: true };
  if (lenient !== undefined) return { status: "unique", named: true, member: lenient };
  return named ? { status: "ambiguous", named: true, inapplicable: true } : { status: "none", named: false };
}
