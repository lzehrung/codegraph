/**
 * Swift, C#, Java, and Kotlin additions to the shared name lookup order: inside a type, a member
 * reached through the implicit `self`/`this` (including an inherited one) is settled by the
 * member lookup, which applies static scope and overload selection, and it takes precedence over
 * a same-named module-level name or import.
 */
import {
  NON_LEXICAL_SELECTOR_REASON,
  UNPLACED_NAME_REASON,
  UNPROVEN_JAVA_ANNOTATION_ELEMENT_REASON,
  UNRESOLVED_QUALIFIED_TYPE_REASON,
} from "../ambiguous-resolution.js";
import { declaresMembers, nearestMemberContainer } from "../../graphs/symbol-graph-detailed/receiver-calls.js";
import { sliceText } from "../../util/ast.js";
import {
  isJavaAnnotationElementName,
  isJavaSwitchLabelName,
  javaAnnotationTypeForElement,
} from "../../util/java-designators.js";
import { MEMBER_LOOKUP_POLICIES } from "../member-lookup-policies/index.js";
import { implicitSelfCallee, isDirectKeywordMemberDeclaration } from "../navigation-goto.js";
import { definitionForBinding, findDeclarationNameNode } from "../navigation-local.js";
import { kotlinEnclosingReceiverScopes } from "../../languages/kotlin-graph.js";
import { javaPatternVariableFallback, javaRecordComponentUse } from "./java-record-components.js";
import { javaSwitchCase } from "./java-switch-cases.js";
import { okGoToResult } from "../navigation-provenance.js";
import {
  definitionWithoutDeferredSteps,
  type BareNameUse,
  type NameLookupPolicy,
  type NameLookupState,
  type NameResolution,
} from "../name-resolution-types.js";
import { SymbolKind, type GoToResult, type SymbolDef } from "../types.js";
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
import type { Binding } from "../scope-types.js";
import {
  isSwiftCaptureRead,
  swiftConditionalSelfCaseSubject,
  swiftImplicitErrorScope,
  swiftUnprovenPatternScope,
} from "../scope-binding-policies/swift-binding.js";
import { scopeNodesFor } from "../scope-nodes.js";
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

/** The use is the callee of a receiverless call (`f()`). */
const namesCallee = (use: BareNameUse): boolean =>
  implicitSelfCallee(
    MEMBER_LOOKUP_POLICIES[use.parsed.sup.id]?.receiverResolution?.implicit?.call,
    use.node.parent ?? use.node,
  )?.id === use.node.id;
const isImplicitSelfCall = ({ use }: NameLookupState): boolean => namesCallee(use);

/** A Kotlin callable reference can name either a member function or a property. */
const namesKotlinMemberReference = (use: BareNameUse): boolean =>
  use.node.parent?.type === "callable_reference" && use.node.parent.namedChildren.at(-1)?.id === use.node.id;

/** Whether the same scope declared a variable, field, or property before this function binding. */
function hasEarlierValueBinding(binding: Binding): boolean {
  for (let earlier = binding.earlierSameScope; earlier; earlier = earlier.earlierSameScope) {
    if (earlier.kind === "local" || earlier.kind === "param") return true;
  }
  return false;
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

/**
 * Java and Kotlin: a type method bound lexically still needs static-scope and overload checks,
 * and an inherited member beats a same-file top-level (Kotlin) function, a same-package
 * declaration, or an import.
 */
export const jvmLookupPolicy: NameLookupPolicy = {
  fromClosestBinding: ownOverloadDeclaration,
  onLocal(state, local) {
    if (state.closestBinding?.kind !== "function" || !isImplicitSelfCall(state)) return undefined;
    if (!bindsAtFileScope(state) && !bindsTypeMethod(state)) return undefined;
    return implicitSelf(state, lexical(state, local));
  },
  afterCrossModule: (state, resolved) => implicitSelf(state, resolved),
};

/** Java: a record component binds in its record's scope, except where a pattern variable or annotation element may own the name. */
export const javaLookupPolicy: NameLookupPolicy = {
  ...jvmLookupPolicy,
  // Java methods and variables occupy separate namespaces, including at an unqualified call.
  ignoresBinding(use, binding) {
    if (namesCallee(use)) return binding.kind !== "function";
    if (binding.kind !== "function" || use.parsed.sup.isDeclarationName(use.node)) return false;
    if (use.node.parent?.type === "method_reference") return false;
    if (MEMBER_LOOKUP_POLICIES.java?.receiverResolution?.implicit?.memberRoot?.(use.node)) return true;
    return hasEarlierValueBinding(binding);
  },
  beforeLexical(use) {
    if (!isJavaAnnotationElementName(use.node)) return undefined;
    const fallback = { status: "not_found", reason: UNPROVEN_JAVA_ANNOTATION_ELEMENT_REASON } as const;
    const owner = javaAnnotationTypeForElement(use.node);
    if (!owner) return fallback;
    return {
      status: "deferred",
      request: { kind: "contextual-member", owner, expectedKind: SymbolKind.Function, jvmTypeOnly: true },
      fallback,
    };
  },
  fromClosestBinding: (state) =>
    isJavaSwitchLabelName(state.use.node)
      ? undefined
      : (ownOverloadDeclaration(state) ?? javaPatternVariableFallback(state) ?? javaRecordComponentUse(state)),
  wrapRest: (state, rest) => {
    const result = javaSwitchCase(state, rest);
    return result === undefined ? rest() : result;
  },
};

/** A scope whose names a lambda's implicit receiver outranks: a type body or the file itself. */
const RECEIVER_OUTRANKED_SCOPE_TYPES: Readonly<Record<string, true>> = {
  class_body: true,
  enum_class_body: true,
  source_file: true,
};

/**
 * The closest binding is declared where a lambda's implicit receiver outranks it: a member of a named, anonymous, or
 * local type, a file-level function, an import, or no declaration at all. A local function or parameter binds before
 * every receiver.
 */
function bindsBelowLambdaReceivers({ closestBinding }: NameLookupState): boolean {
  if (!closestBinding || closestBinding.import) return true;
  let declaration = closestBinding.node?.parent;
  if (declaration?.type === "class_parameter") return true;
  if (closestBinding.kind === "local" && declaration?.type === "variable_declaration") {
    declaration = declaration.parent ?? undefined;
  } else if (closestBinding.kind !== "function") {
    return false;
  }
  const scope = declaration?.parent;
  return !!scope && !!RECEIVER_OUTRANKED_SCOPE_TYPES[scope.type];
}

/**
 * Kotlin: a lambda between a bare call and its enclosing type may carry an implicit receiver, whose members bind
 * before the enclosing type's, an inherited member, a same-file function, or an import.
 */
export const kotlinLookupPolicy: NameLookupPolicy = {
  ...jvmLookupPolicy,
  beforeLexical({ node }) {
    if (scopeNodesFor("kotlin").nonLexicalUse?.(node)) {
      return { status: "not_found", reason: NON_LEXICAL_SELECTOR_REASON };
    }
  },
  // A Kotlin local holding a function is callable; callable references are not plain value reads.
  ignoresBinding(use, binding) {
    if (namesCallee(use)) return false;
    if (binding.kind !== "function" || use.parsed.sup.isDeclarationName(use.node)) return false;
    if (namesKotlinMemberReference(use) || use.node.parent?.type === "method_reference") return false;
    return hasEarlierValueBinding(binding);
  },
  onLocal(state, local) {
    // A function declaration is not a value receiver. It can hide an outer property in lexical lookup.
    if (
      local.kind === SymbolKind.Function &&
      MEMBER_LOOKUP_POLICIES.kotlin?.receiverResolution?.implicit?.memberRoot?.(state.use.node)
    ) {
      return { status: "not_found", reason: UNPLACED_NAME_REASON };
    }
    if (namesCallee(state.use) || namesKotlinMemberReference(state.use)) {
      const declaration = state.closestBinding?.node?.parent;
      const container = declaration ? nearestMemberContainer(declaration) : null;
      if (
        declaration &&
        container &&
        isDirectKeywordMemberDeclaration(declaration, container, state.use.parsed.sup.id)
      ) {
        return implicitSelf(state, lexical(state, local));
      }
    }
    if (state.closestBinding?.kind !== "function" || !isImplicitSelfCall(state)) return undefined;
    if (!bindsAtFileScope(state) && !bindsTypeMethod(state)) return undefined;
    return implicitSelf(state, lexical(state, local));
  },
  wrapRest(state, rest) {
    const node = state.use.node;
    const getterValue = node.parent?.type === "function_body" && node.parent.parent?.type === "getter";
    const value = getterValue || !!MEMBER_LOOKUP_POLICIES.kotlin?.receiverResolution?.implicit?.memberRoot?.(node);
    if ((!value && !isImplicitSelfCall(state)) || !bindsBelowLambdaReceivers(state)) return rest();
    const receivers = kotlinEnclosingReceiverScopes(state.use.node);
    if (!receivers.length) return rest();
    const resolution = rest();
    // A class or alias name is a constructor call, which no receiver's member can be.
    const named = definitionWithoutDeferredSteps(resolution);
    if (named && declaresMembers(named)) return resolution;
    return {
      status: "deferred",
      request: { kind: "kotlin-lambda-receiver-member", lookupName: state.lookupName, receivers, value },
      fallback: resolution,
    };
  },
};
