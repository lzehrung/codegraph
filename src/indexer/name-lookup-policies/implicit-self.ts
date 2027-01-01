/**
 * Swift, C#, Java, and Kotlin additions to the shared name lookup order: inside a type, a member
 * reached through the implicit `self`/`this` (including an inherited one) is settled by the
 * member lookup, which applies static scope and overload selection, and it takes precedence over
 * a same-named module-level name or import.
 */
import { NON_LEXICAL_SELECTOR_REASON, UNRESOLVED_QUALIFIED_TYPE_REASON } from "../ambiguous-resolution.js";
import { declaresMembers, nearestMemberContainer } from "../../graphs/symbol-graph-detailed/receiver-calls.js";
import { sliceText } from "../../util/ast.js";
import { isDirectKeywordMemberDeclaration } from "../navigation-goto.js";
import { definitionForBinding, findDeclarationNameNode } from "../navigation-local.js";
import { okGoToResult } from "../navigation-provenance.js";
import {
  type BareNameUse,
  type NameLookupPolicy,
  type NameLookupState,
  type NameResolution,
} from "../name-resolution-types.js";
import { type GoToResult, type SymbolDef } from "../types.js";
import {
  isSwiftCallArgumentLabel,
  isSwiftDeclarationLabel,
  isSwiftExtensionTypeName,
  isSwiftQualifiedExtensionSuffix,
  isSwiftQualifiedTypeSuffix,
  swiftQualifiedTypeSegments,
  isSwiftShorthandCase,
  isSwiftTypeName,
} from "../../util/swift-tree.js";
import {
  isSwiftCaptureRead,
  swiftConditionalSelfCaseSubject,
  swiftImplicitErrorScope,
  swiftUnprovenPatternScope,
} from "../scope-binding-policies/swift-binding.js";
import { swiftFreeCallableLookup } from "./swift-callable.js";
import { bindsTypeParameter } from "../type-parameters.js";

const implicitSelf = (state: NameLookupState, fallback: NameResolution | null): NameResolution => ({
  status: "deferred",
  request: { kind: "implicit-self-member", lookupName: state.lookupName },
  fallback,
});

const lexical = (state: NameLookupState, local: SymbolDef): GoToResult =>
  okGoToResult(state.use.index, local, { resolution: "exact", confidence: "high" });

/** The closest binding is declared in the file's top scope (module-level function or type). */
const bindsAtFileScope = ({ use, closestBinding }: NameLookupState): boolean =>
  !!closestBinding && use.scopeIndex.allScopes[0]?.map.get(closestBinding.canonicalName) === closestBinding;

/**
 * The closest binding is a method declared directly in a type body. Overloads bound this way are
 * not grouped by the scope lookup, so the member lookup chooses among them; a function declared
 * inside a method body is not a member and keeps its lexical binding.
 */
function bindsTypeMethod({ closestBinding, use }: NameLookupState): boolean {
  const declaration = closestBinding?.kind === "function" ? closestBinding.node?.parent : undefined;
  const container = declaration ? nearestMemberContainer(declaration) : null;
  return !!declaration && !!container && isDirectKeywordMemberDeclaration(declaration, container, use.parsed.sup.id);
}

/** An overload name at its declaration resolves to itself, not a later same-scope declaration. */
function ownOverloadDeclaration({ use, closestBinding }: NameLookupState): GoToResult | undefined {
  const { node, file, parsed } = use;
  for (let binding = closestBinding; binding; binding = binding.earlierSameScope ?? null) {
    if (binding.node?.startIndex !== node.startIndex || binding.node.endIndex !== node.endIndex) continue;
    const own = definitionForBinding(binding, file, node, parsed.sup, parsed.source, parsed.tree);
    return own ? okGoToResult(use.index, own, { resolution: "exact", confidence: "high" }) : undefined;
  }
  return undefined;
}

/** A nominal type is not a member of its own declaration or extension. */
function namesEnclosingSwiftType(state: NameLookupState, def: SymbolDef): boolean {
  if (!declaresMembers(def)) return false;
  const owner = nearestMemberContainer(state.use.node);
  return sliceText(owner?.childForFieldName("name"), state.use.parsed.source) === state.lookupName;
}

/**
 * A keyword or other token in a declaration header is not a use of the declared name. Resolving it as that name
 * reaches member selection and can prefer a same-named property (`var count` for the `func` of `count(of:)`).
 * The header token names its own declaration.
 */
function swiftHeaderNamesOwnDeclaration(use: BareNameUse): NameResolution | undefined {
  if (use.parsed.sup.nodeTypes.identifier?.includes(use.node.type)) return undefined;
  const nameNode = findDeclarationNameNode(use.parsed.sup, use.node);
  if (!nameNode) return undefined;
  const own = use.mod.locals.find(
    (local) =>
      !local.swiftExtensionOwner &&
      local.range.start.index === nameNode.startIndex &&
      local.range.end.index === nameNode.endIndex,
  );
  if (!own) return { status: "not_found", reason: "A keyword token is not a name" };
  return okGoToResult(use.index, own, { resolution: "exact", confidence: "high" });
}

/** An extension header names a type: a function or variable of that spelling is in another namespace. */
function extensionOwnerTypeOnly(resolved: GoToResult | null): GoToResult | null {
  if (resolved?.status !== "ok" || declaresMembers(resolved.definition)) return resolved;
  return { status: "not_found", reason: "A Swift extension names a type, not a function or variable" };
}

/** Contextual case lookup never falls back to a same-named lexical value. */
function swiftEnumCaseLookup(staticFallback: NameResolution | null): NameResolution {
  return {
    status: "deferred",
    request: { kind: "swift-enum-case", staticFallback },
    fallback: { status: "not_found", reason: "Swift enum case type is unproven" },
  };
}

export const swiftLookupPolicy: NameLookupPolicy = {
  beforeLexical(use) {
    const { node, parsed } = use;
    if (isSwiftCallArgumentLabel(node) || isSwiftDeclarationLabel(node)) {
      return { status: "not_found", reason: NON_LEXICAL_SELECTOR_REASON };
    }
    if (node.parent?.type === "navigation_suffix") {
      return { status: "not_found", reason: "No matching Swift member definition" };
    }
    if (isSwiftTypeName(node) && bindsTypeParameter(use.name, node, parsed.source, parsed.sup)) {
      return { status: "not_found", reason: "No indexed definition for this Swift type parameter" };
    }
    // A flattened case selector of `self` needs contextual lookup before lexical selector rejection.
    if (swiftConditionalSelfCaseSubject(node)) return swiftEnumCaseLookup(null);
    if (isSwiftQualifiedTypeSuffix(node)) {
      const unproven: NameResolution = { status: "not_found", reason: UNRESOLVED_QUALIFIED_TYPE_REASON };
      const segments = swiftQualifiedTypeSegments(node);
      if (!segments) return unproven;
      const root = segments[0]!;
      const names = segments.slice(1).map((segment) => sliceText(segment, parsed.source));
      return { status: "deferred", request: { kind: "swift-nested-type", root, names }, fallback: unproven };
    }
    // A later segment of a dotted owner (`Inner` in `extension Outer.Inner`) is a member of the segment before it.
    // No Swift nested-type lookup proves it, and a bare lookup of its own spelling would match any other `Inner`.
    if (isSwiftQualifiedExtensionSuffix(use.node)) {
      return { status: "not_found", reason: UNRESOLVED_QUALIFIED_TYPE_REASON };
    }
    return swiftHeaderNamesOwnDeclaration(use);
  },
  fromClosestBinding(state) {
    const own = ownOverloadDeclaration(state);
    if (own) return own;
    const { use, closestBinding, lookupName } = state;
    const name = use.parsed.sup.normalizeIdentifier(lookupName);
    if (!closestBinding && swiftImplicitErrorScope(use.node, name)) {
      return { status: "not_found", reason: "Swift catch binds an implicit error value" };
    }
    if (!closestBinding && name === "self" && (use.node.type === "self_expression" || isSwiftCaptureRead(use.node))) {
      return { status: "not_found", reason: "Swift self has no explicit binding" };
    }
    const unproven = swiftUnprovenPatternScope(use.node, name, !!use.mod.parseErrorRanges?.length);
    if (unproven && (!closestBinding?.node || closestBinding.node.startIndex < unproven.startIndex)) {
      return { status: "not_found", reason: "Swift pattern binding is unproven" };
    }
    return undefined;
  },
  wrapRest(state, rest) {
    const resolution = swiftFreeCallableLookup(state, rest(), bindsTypeMethod(state));
    // A leading-dot name needs its contextual type; a bare lookup alone proves only a static member.
    return isSwiftShorthandCase(state.use.node) ? swiftEnumCaseLookup(resolution) : resolution;
  },
  // Swift checks every bare name through `self`; method-local bindings still win.
  onLocal(state, local) {
    // An extension header sits outside the extension's members, so its name never reaches one through `self`.
    if (isSwiftExtensionTypeName(state.use.node)) return undefined;
    if (namesEnclosingSwiftType(state, local) || (!bindsAtFileScope(state) && !bindsTypeMethod(state)))
      return undefined;
    return implicitSelf(state, lexical(state, local));
  },
  afterCrossModule(state, resolved: GoToResult | null) {
    if (isSwiftExtensionTypeName(state.use.node)) return extensionOwnerTypeOnly(resolved);
    if (resolved?.status === "ok" && namesEnclosingSwiftType(state, resolved.definition)) return resolved;
    // A member reached only by name, not through `self`, is not a module-level target.
    const memberOnly = resolved?.status === "ok" && !!resolved.definition.isMember;
    return implicitSelf(
      state,
      memberOnly ? { status: "not_found", reason: "No matching Swift member definition" } : resolved,
    );
  },
};
